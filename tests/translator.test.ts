import { test, expect } from 'bun:test';
import { Window } from 'happy-dom';
import { readFileSync } from 'node:fs';
import { watchSteamDocument } from '../webview/lifecycle';
import { collectTargets, isWorkshopURL, isSupportedSteamURL, isSupportedSteamDocument, mountTranslator, originalText, panelLift, splitText } from '../webview/translator';

const page = (html = '<div class="workshopItemTitle">Field Tents</div>') => {
  const w = new Window({ url: 'https://steamcommunity.com/app/294100/workshop/' });
  w.document.body.innerHTML = html;
  return w;
};
const tick = () => new Promise(resolve => setTimeout(resolve, 20));
const waitFor = async (ready: () => boolean, timeout = 3000) => {
  const deadline = Date.now() + timeout;
  while (!ready() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  expect(ready()).toBe(true);
};
// The panel lives in a shadow root so theme CSS cannot restyle it; tests query through it.
const panelRoot = (w: Window): ParentNode => {
  const panel = w.document.querySelector('#swt-panel') as (HTMLElement & { shadowRoot: ShadowRoot | null }) | null;
  return panel ? (panel.shadowRoot ?? panel) : w.document;
};
const click = (w: Window, label: string) => {
  // Panel buttons live in the shadow root; failure/retry buttons are appended in the page itself.
  const panel = [...panelRoot(w).querySelectorAll('button')].find(b => b.textContent === label);
  const pageButtons = panelRoot(w) === w.document ? [] : [...w.document.querySelectorAll('button')];
  const b = (panel ?? pageButtons.find(b => b.textContent === label))!;
  expect(b).toBeDefined(); b.click();
};
const q = (w: Window, selector: string) => panelRoot(w).querySelector(selector) as HTMLElement;
const qa = (w: Window, selector: string) => [...panelRoot(w).querySelectorAll(selector)] as HTMLElement[];
const good = async (s: string) => JSON.stringify({ ok: true, text: `中文 ${s}` });

test('first use explains scope and sources without translating or forgetting the acknowledgement', () => {
  const w = page(); let calls = 0;
  const bridge = async (s: string) => { calls++; return good(s); };
  let stop = mountTranslator(w.document as any, bridge, async () => true);
  expect(q(w, '.swt-intro').textContent).toContain('需联网');
  expect(panelRoot(w).textContent).toContain('不生成 Mod 汉化文件');
  expect(calls).toBe(0); click(w, '知道了'); stop();
  stop = mountTranslator(w.document as any, bridge, async () => true);
  expect(q(w, '.swt-intro')).toBeNull(); stop();
});

test('failed paragraph can retry alone while later batches and successful parts survive', async () => {
  const w = page(Array.from({ length: 4 }, (_, i) => `<div class="workshopItemTitle">Paragraph number ${i}</div>`).join(''));
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  const calls: string[][] = []; let fail = true;
  const stop = mountTranslator(w.document as any, good, async () => true, async texts => {
    calls.push(texts);
    return { ok: true, items: texts.map(s => fail && s.endsWith('0') ? { ok: false, error: '这一段暂时失败' }
      : { ok: true, text: `译文 ${s}`, provider: 'offline' }) };
  });
  click(w, '翻译本页'); await tick(); await tick();
  expect(w.document.querySelectorAll('.swt-translation').length).toBe(3);
  expect(w.document.querySelectorAll('.swt-failure').length).toBe(1);
  fail = false; click(w, '重试此段'); await tick();
  expect(calls.at(-1)).toEqual(['Paragraph number 0']);
  expect(w.document.querySelectorAll('.swt-translation').length).toBe(4);
  expect(w.document.querySelector('.swt-failure')).toBeNull(); stop();
});

test('two Steam documents serialize requests; restoring a queued page removes its request', async () => {
  const a = page(' <div class="workshopItemTitle">First article</div>');
  const b = page(' <div class="workshopItemTitle">Second article</div>');
  let release!: (v: unknown) => void; let calls = 0;
  const bridge = async (texts: string[]) => {
    calls++;
    if (calls === 1) return await new Promise(resolve => release = resolve);
    return { ok: true, items: texts.map(() => ({ ok: true, text: '第二页译文' })) };
  };
  const stopA = mountTranslator(a.document as any, good, async () => true, bridge);
  const stopB = mountTranslator(b.document as any, good, async () => true, bridge);
  click(a, '翻译本页'); await tick(); click(b, '翻译本页'); await tick();
  expect(calls).toBe(1); click(b, '还原');
  release({ ok: true, items: [{ ok: true, text: '第一页译文' }] }); await tick();
  expect(calls).toBe(1); expect(b.document.querySelector('.swt-translation')).toBeNull(); stopA(); stopB();
});

test('retrying a split paragraph reuses successful chunks instead of retranslating them', async () => {
  const w = page(`<div class="workshopItemDescription">${'First sentence of this long description. '.repeat(35)}</div>`);
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  const calls: string[][] = []; let broken = true;
  const text = originalText(w.document.querySelector('.workshopItemDescription') as any);
  const chunks = splitText(text, 550), failedChunk = chunks.at(-1)!;
  const stop = mountTranslator(w.document as any, good, async () => true, async texts => {
    calls.push(texts); return { ok: true, items: texts.map(s => broken && s === failedChunk ? { ok: false, error: '分片失败' }
      : { ok: true, text: '中文分片', provider: 'offline' }) };
  });
  click(w, '翻译本页'); await waitFor(() => !!w.document.querySelector('.swt-failure'));
    await waitFor(() => !(q(w, '.swt-primary') as HTMLButtonElement).disabled);
  const previous = calls.length; broken = false; click(w, '重试此段');
  await waitFor(() => !!w.document.querySelector('.swt-translation'));
  expect(calls.slice(previous)).toEqual([[failedChunk]]); stop();
});

test('pending batches follow the new viewport after scrolling', async () => {
  const w = page(Array.from({ length: 8 }, (_, i) => `<div class="workshopItemTitle">Article number ${i}</div>`).join(''));
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  let moved = false;
  w.document.querySelectorAll('.workshopItemTitle').forEach((el, i) => {
    el.getBoundingClientRect = () => { const y = (moved ? i >= 6 : i < 2) ? 20 : 10000 + i * 100;
      return { x: 0, y, top: y, bottom: y + 20, width: 200, height: 20, left: 0, right: 200, toJSON() {} }; };
  });
  let release!: (v: unknown) => void; const calls: string[][] = [];
  const result = (texts: string[]) => ({ ok: true, items: texts.map(() => ({ ok: true, text: '中文段落', provider: 'offline' })) });
  const stop = mountTranslator(w.document as any, good, async () => true, async texts => {
    calls.push(texts); if (calls.length === 1) return await new Promise(r => release = r); return result(texts);
  });
  click(w, '翻译本页'); await waitFor(() => calls.length === 1);
  moved = true; release(result(calls[0])); await waitFor(() => calls.length === 4);
  expect(calls[0]).toEqual(['Article number 0', 'Article number 1']);
  expect(calls[1]).toEqual(['Article number 6', 'Article number 7']); stop();
});

test('offline translation starts an installed service and waits for readiness', async () => {
  const w = page(); w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  let checks = 0, ready = false;
  const stop = mountTranslator(w.document as any, good, async () => true, async texts => {
    expect(ready).toBe(true);
    return { ok: true, items: texts.map(() => ({ ok: true, text: '野外帐篷', provider: 'offline' })) };
  }, { importDictionary: async () => true, prepareOffline: async () => {
    if (++checks < 2) return { ok: true, state: 'starting' };
    ready = true; return { ok: true, state: 'ready' };
  } } as any);
  click(w, '翻译本页'); await waitFor(() => !!w.document.querySelector('.swt-translation'));
  expect(checks).toBe(2); stop();
});

test('missing offline installation gives guidance and never translates online in strict local mode', async () => {
  const w = page(); w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  let translated = false;
  const stop = mountTranslator(w.document as any, good, async () => true, async () => {
    translated = true; return { ok: true, items: [{ ok: true, text: 'unexpected' }] };
  }, { importDictionary: async () => true, prepareOffline: async () => ({ ok: true, state: 'missing' }) } as any);
  click(w, '翻译本页'); await tick();
  expect(translated).toBe(false); expect(q(w, '[role=status]').textContent).toContain('安装离线翻译'); stop();
});

test('restoring while offline service starts cancels translation without late results', async () => {
  const w = page(); w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  let release!: (value: unknown) => void; let translated = false;
  const stop = mountTranslator(w.document as any, good, async () => true, async () => { translated = true; return {}; },
    { importDictionary: async () => true, prepareOffline: () => new Promise(resolve => release = resolve) });
  click(w, '翻译本页'); click(w, '还原'); release({ ok: true, state: 'ready' }); await tick();
  expect(translated).toBe(false); expect(w.document.querySelector('.swt-translation')).toBeNull(); stop();
});

test('choosing Google does not start a local model', async () => {
  const w = page(); w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'google' }));
  let checked = false;
  const stop = mountTranslator(w.document as any, good, async () => true,
    async () => ({ ok: true, items: [{ ok: true, text: '在线结果', provider: 'google' }] }),
    { importDictionary: async () => true, prepareOffline: async () => { checked = true; return {}; } });
  click(w, '翻译本页'); await tick(); expect(checked).toBe(false);
  expect(w.document.querySelector('.swt-translation')!.textContent).toBe('在线结果'); stop();
});

test('library update popup is eligible even though the client URL stays unchanged', () => {
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  expect(isSupportedSteamDocument(w.document as any)).toBe(false);
  w.document.body.innerHTML = '<div class="EventDetailsBody">Example game update.</div>';
  expect(isSupportedSteamDocument(w.document as any)).toBe(true);
});

test('library update paragraphs translate directly below each original and restore exact markup', async () => {
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  w.document.body.innerHTML = '<div class="PartnerEvent InLibraryView"><div class="LibraryEventTitleContainer"><div>News</div><div>Example update title</div></div>' +
    '<div class="EventDetailsBody">First <b>important</b> paragraph.<br><br>Second <a href="https://example.com/">linked</a> paragraph.<br><h3>Compatibility</h3><p>Third paragraph.</p><ul><li>First item.</li><li>Second item.<ul><li>Nested item.</li></ul></li></ul></div></div>';
  const original = w.document.body.innerHTML;
  const link = w.document.querySelector('a');
  const stop = mountTranslator(w.document as any, good, async () => true,
    async texts => ({ ok: true, items: texts.map(text => ({ ok: true, text: '中文 ' + text, provider: 'offline' })) }));
  click(w as any, '翻译本页');
  await waitFor(() => q(w, '[role=status]').textContent!.includes('已完成'));
  const body = w.document.querySelector('.EventDetailsBody')!;
  expect(body.querySelectorAll('.swt-translation')).toHaveLength(7);
  const segments = [...body.querySelectorAll('[data-swt-segment]')];
  expect(segments.map(e => originalText(e as any))).toEqual(['First important paragraph.', 'Second linked paragraph.', 'Compatibility', 'Third paragraph.', 'First item.', 'Second item.', 'Nested item.']);
  expect(body.querySelector('h3 > [data-swt-segment] > .swt-translation')).not.toBeNull();
  expect(body.querySelector('a')).toBe(link);
  click(w as any, '还原'); stop();
  expect(w.document.body.innerHTML).toBe(original);
  expect(w.document.querySelector('a')).toBe(link);
});

test('library watcher opens, closes and reopens in-place without duplicate panels', async () => {
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  const stop = watchSteamDocument(w.document as any, { translate: good, clearCache: async () => true,
    translateBatch: async texts => ({ ok: true, items: texts.map(text => ({ ok: true, text: '中文 ' + text })) }),
    importDictionary: async () => ({ ok: true }) });
  expect(w.document.querySelector('#swt-panel')).toBeNull();
  const body = w.document.createElement('div'); body.className = 'EventDetailsBody'; body.textContent = 'First update.'; w.document.body.append(body);
  await waitFor(() => !!w.document.querySelector('#swt-panel'));
  click(w as any, '翻译本页'); await waitFor(() => !!body.querySelector('.swt-translation'));
  body.remove(); await waitFor(() => !w.document.querySelector('#swt-panel'));
  w.document.body.append(body); await waitFor(() => !!w.document.querySelector('#swt-panel'));
  expect(w.document.querySelectorAll('#swt-panel')).toHaveLength(1);
  stop(); expect(w.document.querySelector('#swt-panel')).toBeNull();
});

test('completed news paragraphs appear before later translation batches finish', async () => {
  const w = page('<div class="EventDetailsBody"><p>First paragraph.</p><p>Second paragraph.</p><p>Third paragraph.</p></div>');
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  let release!: (value: unknown) => void; let calls = 0;
  const stop = mountTranslator(w.document as any, good, async () => true, async texts => {
    if (++calls === 2) return new Promise(resolve => release = resolve);
    return { ok: true, items: texts.map(text => ({ ok: true, text: '中文 ' + text })) };
  });
  click(w, '翻译本页'); await waitFor(() => calls === 2);
  expect(w.document.querySelectorAll('p > [data-swt-segment] > .swt-translation')).toHaveLength(2);
  expect(w.document.querySelector('p:last-child .swt-translation')).toBeNull();
  release({ ok: true, items: [{ ok: true, text: '中文 Third paragraph.' }] });
  await waitFor(() => w.document.querySelectorAll('.EventDetailsBody .swt-translation').length === 3); stop();
});

test('library translates the visible article instead of preloaded previous and next articles', () => {
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  w.document.body.innerHTML = '<div class="PartnerEvent"><div class="EventDetailsBody">Previous article.</div></div>' +
    '<div class="PartnerEvent"><div class="LibraryEventTitleContainer"><div>Current update title</div></div><div class="EventDetailsBody">Current article.</div></div>' +
    '<div class="PartnerEvent"><div class="EventDetailsBody">Next article.</div></div>';
  const events = w.document.querySelectorAll('.PartnerEvent');
  [events[0], events[1], events[2]].forEach((e, i) => {
    e.getBoundingClientRect = () => ({ top: (i - 1) * 2000, bottom: (i - 1) * 2000 + 900 } as any);
  });
  expect(collectTargets(w.document as any).map(originalText)).toEqual(['Current article.', 'Current update title']);
  events[1].setAttribute('hidden', '');
  expect(collectTargets(w.document as any).map(originalText)).not.toContain('Current article.');
});

test('a foreign page cannot opt into the library translator by copying Steam classes', () => {
  const w = new Window({ url: 'https://steamloopback.host.evil.test/index.html' });
  w.document.body.innerHTML = '<div class="EventDetailsBody">Example update.</div>';
  expect(isSupportedSteamDocument(w.document as any)).toBe(false);
});

test('news, announcements and change notes are supported without matching unrelated sites', () => {
  for (const url of ['https://steamcommunity.com/app/294100/news/',
    'https://steamcommunity.com/ogg/294100/announcements/detail/123',
    'https://steamcommunity.com/games/rimworld/announcements/',
    'https://store.steampowered.com/news/app/294100/view/123',
    'https://steamcommunity.com/sharedfiles/filedetails/changelog/123']) expect(isSupportedSteamURL(url)).toBe(true);
  for (const url of ['https://store.steampowered.com/app/294100/', 'https://steamcommunity.com/chat/',
    'https://steamcommunity.com.evil.test/ogg/294100/announcements/detail/123',
    'http://store.steampowered.com/news/app/294100/']) expect(isSupportedSteamURL(url)).toBe(false);
});

test('workshop news cards include their title and visible summary without duplicate hidden copies', () => {
  const w = page('<a class="OtherEvents_EventCtn" href="https://steamcommunity.com/ogg/294100/announcements/detail/1">' +
    '<div>Update 1.7</div><div>New performance improvements.</div><div hidden>New performance improvements.</div></a>');
  const targets = collectTargets(w.document as any);
  expect(targets).toHaveLength(1);
  expect(originalText(targets[0])).toContain('Update 1.7');
  expect(originalText(targets[0]).match(/New performance/g)).toHaveLength(1);
});

test('announcement detail selects its actual headline and body while preserving links', async () => {
  const w = page(); w.location.href = 'https://steamcommunity.com/ogg/294100/announcements/detail/1';
  w.document.title = 'Steam :: RimWorld :: New update';
  w.document.body.innerHTML = '<div class="hashed-title">New update</div><div class="EventDetailsBody">New weapons.<br>Read <a href="https://example.com/">the details</a>.</div><div class="author">Author Name</div>';
  const stop = mountTranslator(w.document as any, good, async () => true);
  click(w, '翻译本页'); await tick();
  expect(w.document.querySelectorAll('.swt-translation')).toHaveLength(3);
  expect(w.document.querySelector('.EventDetailsBody a')!.getAttribute('href')).toBe('https://example.com/');
  expect(w.document.querySelector('.author .swt-translation')).toBeNull();
  click(w, '还原'); expect(w.document.querySelectorAll('.swt-translation')).toHaveLength(0); stop();
});

test('Steam announcement structure fixture selects the complete BBCode body', () => {
  const html = readFileSync(new URL('./fixtures/announcement-detail.html', import.meta.url), 'utf8');
  const w = page(html); w.location.href = 'https://steamcommunity.com/ogg/294100/announcements/detail/672882362547178634';
  const targets = collectTargets(w.document as any);
  const body = targets.find(e => e.classList.contains('EventDetailsBody'));
  expect(body).toBeDefined();
  expect(originalText(body!)).toContain('Performance improvements');
  expect(originalText(body!)).toContain('Testing update 1.7');
  expect(originalText(body!).length).toBeGreaterThan(3000);
});

test('Steam store news headline metadata is matched without translating navigation', () => {
  const w = page('<div>RimWorld</div><div>New update</div><div class="EventDetailsBody">Full patch notes here.</div>');
  w.location.href = 'https://store.steampowered.com/news/app/294100/view/123';
  w.document.title = 'RimWorld - New update - Steam News';
  const targets = collectTargets(w.document as any);
  expect(targets.map(originalText)).toContain('New update');
  expect(targets.map(originalText)).not.toContain('RimWorld');
});

test('native RPC timeout is explained in Chinese without exposing framework English', async () => {
  const w = page();
  const stop = mountTranslator(w.document as any, async () => { throw new Error('Millennium Error: RPC timeout for child: local.workshop.translator'); }, async () => true);
  click(w, '翻译本页'); await tick();
  const text = q(w, '[role=status]').textContent!;
  expect(text).toContain('超时'); expect(text).not.toContain('Millennium Error'); expect(text).not.toContain('local.workshop.translator');
  stop();
});

test('source recommendations put the local model first and explain every option', () => {
  const w = page(); const stop = mountTranslator(w.document as any, good, async () => true);
  const options = qa(w, 'select option');
  expect(options[0].getAttribute('value')).toBe('offline');
  expect(options[0].textContent).toContain('首选推荐');
  expect(options.every(o => /首选推荐|推荐|备用|应急/.test(o.textContent!))).toBe(true);
  stop();
});

test('provider selection cancels old work, clears prior results and persists source', async () => {
  const w = page(); const providers: string[] = [];
  const stop = mountTranslator(w.document as any, good, async () => true,
    async (texts, provider) => { providers.push(provider!); return { ok: true, items: texts.map(() => ({ ok: true, text: '备用结果', provider: provider === 'auto' ? 'mymemory' : provider })) }; });
  click(w, '翻译本页'); await tick();
  expect(providers).toEqual(['auto']);
  expect(w.document.querySelector('.swt-translation')!.getAttribute('data-swt-label')).toContain('MyMemory');
  click(w, '还原'); click(w, '翻译本页'); await tick();
  expect(w.document.querySelector('.swt-translation')!.getAttribute('data-swt-label')).toContain('MyMemory');
  const select = q(w, 'select')!;
  select.value = 'offline'; select.dispatchEvent(new w.Event('change'));
  expect(w.document.querySelector('.swt-translation')).toBeNull();
  click(w, '翻译本页'); await tick();
  expect(providers).toEqual(['auto', 'offline']);
  expect(JSON.parse(w.localStorage.getItem('swt.preferences.v1')!).provider).toBe('offline');
  expect(w.document.querySelector('.swt-translation')!.getAttribute('data-swt-label')).toContain('本地模型'); stop();
});

test('batch partial failures preserve successful results and label glossary matches honestly', async () => {
  const w = page('<div class="workshopItemTitle">Field Tents</div><div class="workshopItemTitle">Unknown words here</div>');
  const stop = mountTranslator(w.document as any, good, async () => true, async () => ({ ok: true, items: [
    { ok: true, text: '野外帐篷', provider: 'dictionary', kind: 'dictionary' }, { ok: false, error: '本地词库未命中' },
  ] }));
  click(w, '翻译本页'); await tick();
  expect(w.document.querySelectorAll('.swt-translation')).toHaveLength(1);
  expect(w.document.querySelector('.swt-translation')!.getAttribute('data-swt-label')).toContain('词库匹配');
  expect(w.document.querySelector('.swt-failure')!.textContent).toContain('本地词库未命中');
  expect(q(w, '[role=status]').textContent).toContain('1 段未完成'); stop();
});

test('switching source during an in-flight response cannot render the previous source result', async () => {
  const w = page(); let resolve!: (x: unknown) => void;
  const stop = mountTranslator(w.document as any, good, async () => true, () => new Promise(r => resolve = r));
  click(w, '翻译本页');
  const select = q(w, 'select')!; select.value = 'dictionary'; select.dispatchEvent(new w.Event('change'));
  resolve({ ok: true, items: [{ ok: true, text: '旧结果', provider: 'google' }] }); await tick();
  expect(w.document.querySelector('.swt-translation')).toBeNull(); stop();
});

test('automatic mode resumes the new source after cancelling the previous in-flight request', async () => {
  const w = page(); w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ auto: true, provider: 'google' }));
  let release!: (v: unknown) => void; const providers: string[] = [];
  const stop = mountTranslator(w.document as any, good, async () => true, async (texts, provider) => {
    providers.push(provider!);
    if (providers.length === 1) return await new Promise(resolve => release = resolve);
    return { ok: true, items: texts.map(() => ({ ok: true, text: '新来源译文', provider })) };
  });
  await waitFor(() => providers.length === 1);
  const select = q(w, 'select')!; select.value = 'dictionary'; select.dispatchEvent(new w.Event('change'));
  release({ ok: true, items: [{ ok: true, text: '旧来源译文', provider: 'google' }] });
  await tick(); await tick(); expect(providers).toEqual(['google', 'dictionary']);
  expect(w.document.querySelector('.swt-translation')!.textContent).toBe('新来源译文'); stop();
});

test('automatic source change also resumes when an offline readiness check was pending', async () => {
  const w = page(); w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ auto: true, provider: 'offline' }));
  let release!: (v: unknown) => void; const providers: string[] = [];
  const stop = mountTranslator(w.document as any, good, async () => true, async (texts, provider) => {
    providers.push(provider!); return { ok: true, items: texts.map(() => ({ ok: true, text: '新来源译文', provider })) };
  }, { importDictionary: async () => true, prepareOffline: () => new Promise(resolve => release = resolve) });
  await waitFor(() => !!release);
  const select = q(w, 'select')!; select.value = 'dictionary'; select.dispatchEvent(new w.Event('change'));
  release({ ok: true, state: 'ready' }); await tick(); await tick();
  expect(providers).toEqual(['dictionary']); stop();
});

test('24 workshop titles use three batch RPCs and render all translations', async () => {
  const w = page(Array.from({ length: 24 }, (_, i) => `<div class="workshopItemTitle">Workshop title ${i}</div>`).join(''));
  let singleCalls = 0, batchCalls = 0;
  const stop = mountTranslator(w.document as any,
    async s => { singleCalls++; return good(s); }, async () => true,
    async (texts: string[]) => { batchCalls++; return { ok: true, items: texts.map(text => ({ ok: true, text: `中文 ${text}` })) }; });
  click(w, '翻译本页'); await waitFor(() => w.document.querySelectorAll('.swt-translation').length === 24);
  expect(singleCalls).toBe(0); expect(batchCalls).toBe(3);
  expect(w.document.querySelectorAll('.swt-translation')).toHaveLength(24); stop();
});

test('Steam bridge decoded objects render successfully without parsing object as JSON', async () => {
  const w = page();
  const stop = mountTranslator(w.document as any,
    async () => ({ ok: true, text: '野外帐篷', cached: true }), async () => true);
  click(w, '翻译本页'); await tick();
  const message = q(w, '[role=status]').textContent;
  expect(w.document.querySelector('.swt-translation')?.textContent).toBe('野外帐篷');
  expect(message).toContain('已完成');
  stop();
});

test('Steam bridge object errors preserve the service error and allow retry', async () => {
  const w = page(); let fail = true;
  const stop = mountTranslator(w.document as any, async () => fail
    ? { ok: false, error: '翻译服务连接失败（429）' }
    : { ok: true, text: '野外帐篷' }, async () => true);
  click(w, '翻译本页'); await tick();
  expect(q(w, '[role=status]').textContent).toBe('翻译服务连接失败（429）');
  fail = false; click(w, '重试翻译'); await tick();
  expect(w.document.querySelector('.swt-translation')!.textContent).toBe('野外帐篷'); stop();
});

test('invalid bridge payloads show readable errors without altering original text', async () => {
  for (const payload of [null, [], 42, 'not JSON', { ok: true, text: 123 }, { ok: true, text: '' }]) {
    const w = page(); const stop = mountTranslator(w.document as any, async () => payload, async () => true);
    click(w, '翻译本页'); await tick();
    expect(w.document.querySelector('.swt-translation')).toBeNull();
  expect(q(w, '[role=status]').textContent).toMatch(/翻译服务/);
    expect(originalText(w.document.querySelector('.workshopItemTitle') as any)).toBe('Field Tents'); stop();
  }
});

test('runs only on HTTPS Steam workshop routes', () => {
  for (const path of ['/app/294100/workshop/', '/workshop/browse/?appid=294100', '/sharedfiles/filedetails/?id=1'])
    expect(isWorkshopURL(`https://steamcommunity.com${path}`)).toBe(true);
  for (const u of ['https://steamcommunity.com/chat/', 'https://steamcommunity.com.evil.test/workshop/',
    'http://steamcommunity.com/workshop/', 'https://store.steampowered.com/', 'not a URL'])
    expect(isWorkshopURL(u)).toBe(false);
});

test('splits long multilingual descriptions without lost text or broken emoji', () => {
  const source = ('Animals.\n野营 ⛺🐈 abc '.repeat(230));
  const parts = splitText(source);
  expect(parts.join('')).toBe(source);
  expect(parts.every(p => Array.from(p).length <= 1100)).toBe(true);
  expect(parts.every(p => !/[\uD800-\uDBFF]$/.test(p))).toBe(true);
});

test('selects legacy titles and descriptions, preserves links, excludes authors and comments', () => {
  const w = page('<div class="workshopItemTitle"><a href="/sharedfiles/filedetails/?id=1">Field Tents</a></div>' +
    '<div class="workshopItemDescription">First<br>Second <b>bold</b><pre>code()</pre></div>' +
    '<div class="friendBlockContent">Author Name</div><div class="commentthread_comment_text">Hello there</div>');
  expect(collectTargets(w.document as any)).toHaveLength(2);
  expect(collectTargets(w.document as any, true)).toHaveLength(3);
  expect(originalText(w.document.querySelector('.workshopItemDescription') as any)).toBe('First\nSecond bold');
});

test('new React workshop title URLs work without relying on hashed classes', () => {
  const w = page('<a class="abc-xyz" href="/sharedfiles/filedetails/?id=42">Field Tents</a>' +
    '<a href="/sharedfiles/filedetails/?id=42"><img alt="Field Tents"></a><a href="/id/author">Author</a>');
  expect(collectTargets(w.document as any)).toHaveLength(1);
});

test('captured real workshop homepage contains recognizable item titles', () => {
  const html = readFileSync(new URL('./fixtures/workshop-home.html', import.meta.url), 'utf8');
  const w = page(html);
  const targets = collectTargets(w.document as any);
  expect(targets.length).toBeGreaterThan(10);
  expect(targets.some(e => originalText(e).includes('Field Tents'))).toBe(true);
});

test('keeps original markup, treats translated HTML as text, and restores cleanly', async () => {
  const w = page('<div class="workshopItemTitle"><a href="/sharedfiles/filedetails/?id=1">Field Tents</a></div>');
  const original = w.document.body.innerHTML;
  const stop = mountTranslator(w.document as any, async () => JSON.stringify({ ok: true, text: '<img src=x onerror=alert(1)>野外帐篷' }), async () => true);
  click(w, '翻译本页'); await tick();
  expect(w.document.querySelector('.swt-translation')!.textContent).toContain('野外帐篷');
  expect(w.document.querySelector('.swt-translation img')).toBeNull();
  expect(w.document.querySelector('a')!.getAttribute('href')).toBe('/sharedfiles/filedetails/?id=1');
  click(w, '还原');
  expect(w.document.querySelector('.swt-translation')).toBeNull();
  stop(); expect(w.document.body.innerHTML).toBe(original);
});

test('restore cancels an in-flight response', async () => {
  const w = page(); let resolve!: (s: string) => void;
  const stop = mountTranslator(w.document as any, () => new Promise(r => resolve = r), async () => true);
  click(w, '翻译本页'); click(w, '还原'); resolve(await good('Field Tents')); await tick();
  expect(w.document.querySelector('.swt-translation')).toBeNull(); stop();
});

test('errors preserve originals and allow retry', async () => {
  const w = page(); let fail = true;
  const stop = mountTranslator(w.document as any, async s => {
    if (fail) return JSON.stringify({ ok: false, error: '网络不通' });
    return good(s);
  }, async () => true);
  click(w, '翻译本页'); await tick();
  expect(q(w, '[role=status]').textContent).toBe('网络不通');
  expect(originalText(w.document.querySelector('.workshopItemTitle') as any)).toBe('Field Tents');
  fail = false; click(w, '重试翻译'); await tick();
  expect(w.document.querySelectorAll('.swt-translation')).toHaveLength(1); stop();
});

test('repeated scans do not retranslate or duplicate inserted translations', async () => {
  const w = page(); let calls = 0;
  const stop = mountTranslator(w.document as any, async s => { calls++; return good(s); }, async () => true);
  click(w, '翻译本页'); await tick(); click(w, '翻译本页'); await tick();
  expect(calls).toBe(1); expect(w.document.querySelectorAll('.swt-translation')).toHaveLength(1);
  // Simulate React replacing title text while retaining the same root.
  w.document.querySelector('.workshopItemTitle')!.textContent = "Worker's Assistant";
  click(w, '翻译本页'); await tick();
  expect(calls).toBe(2); expect(w.document.querySelector('.swt-translation')!.textContent).toContain("Worker's Assistant"); stop();
});

test('automatic mode picks up newly loaded items and comments stay opt-in', async () => {
  const w = page(); const stop = mountTranslator(w.document as any, good, async () => true);
  const inputs = qa(w, 'input') as HTMLInputElement[];
  inputs[0].click(); await tick();
  const next = w.document.createElement('div'); next.className = 'workshopItemTitle'; next.textContent = 'Animal Cuddling';
  w.document.body.append(next);
  await waitFor(() => next.querySelector('.swt-translation') !== null);
  expect(next.querySelector('.swt-translation')).not.toBeNull();
  expect(inputs[1].checked).toBe(false); stop();
});

// The panel is anchored in the corner where Steam draws its paging links (#issue: 会拦住翻页按钮).
test('originalText skips hidden nodes without measuring icon-only wrappers', () => {
  const w = page('<div class="workshopItemDescription">Visible <span><svg><path d="M0 0"/></svg></span>text<span hidden>Hidden</span></div>');
  const body = w.document.querySelector('.workshopItemDescription') as Element;
  expect(originalText(body)).toContain('Visible');
  expect(originalText(body)).toContain('text');
  expect(originalText(body)).not.toContain('Hidden');
});

test('the panel lifts only as far as needed to clear the paging controls', () => {
  const panel = { left: 900, right: 1192, top: 600, bottom: 900 };
  expect(panelLift(panel, [], 900)).toBe(0);
  // Overlapping the paging row by 60px lifts it 60px plus a small gap.
  expect(panelLift(panel, [{ left: 880, right: 1200, top: 840, bottom: 880 }], 900)).toBe(72);
  // Lifting never pushes more than half the window out of place.
  expect(panelLift(panel, [{ left: 0, right: 1200, top: 0, bottom: 900 }], 900)).toBe(495);
  // Controls elsewhere on the page, and hidden ones, move nothing.
  expect(panelLift(panel, [{ left: 10, right: 100, top: 10, bottom: 60 }], 900)).toBe(0);
  expect(panelLift(panel, [{ left: 0, right: 0, top: 0, bottom: 0 }], 900)).toBe(0);
});

test('the fold button shrinks the panel and the choice survives a page navigation', () => {
  const w = page();
  let stop = mountTranslator(w.document as any, good, async () => true);
  const panel = () => w.document.querySelector('#swt-panel') as HTMLElement;
  expect(panel().classList.contains('swt-folded')).toBe(false);
  click(w, '−');
  expect(panel().classList.contains('swt-folded')).toBe(true);
  expect(q(w, '.swt-body').hidden).toBe(true);
  expect(w.localStorage.getItem('swt.preferences.v1')).toContain('"folded":true');
  stop();
  stop = mountTranslator(w.document as any, good, async () => true);
  expect(panel().classList.contains('swt-folded')).toBe(true);
  expect(q(w, '.swt-body').hidden).toBe(true);
  stop();
});

test('the panel can be dragged off the corner and stays where the player put it', () => {
  const w = page();
  let stop = mountTranslator(w.document as any, good, async () => true);
  const panel = () => w.document.querySelector('#swt-panel') as HTMLElement;
  const handle = q(w, 'strong')!;
  handle.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }));
  w.dispatchEvent(new w.MouseEvent('mousemove', { clientX: 200, clientY: 150 }));
  w.dispatchEvent(new w.MouseEvent('mouseup', {}));
  expect(panel().style.left).toBe('100px'); expect(panel().style.top).toBe('50px');
  expect(w.localStorage.getItem('swt.preferences.v1')).toContain('"panel":{"x":100,"y":50}');
  stop();
  stop = mountTranslator(w.document as any, good, async () => true);
  expect(panel().style.left).toBe('100px'); expect(panel().style.top).toBe('50px');
  // The reset button in the help section returns it to the corner.
  click(w, '面板位置复位');
  expect(panel().style.left).toBe(''); expect(panel().style.top).toBe('');
  expect(w.localStorage.getItem('swt.preferences.v1')).not.toContain('"panel"');
  stop();
});

test('a dragged panel is clamped back inside a smaller Steam window', async () => {
  const w = page();
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ panel: { x: 950, y: 580 } }));
  const stop = mountTranslator(w.document as any, good, async () => true);
  const panel = w.document.querySelector('#swt-panel') as HTMLElement;
  Object.defineProperty(panel, 'offsetWidth', { value: 292 });
  Object.defineProperty(panel, 'offsetHeight', { value: 320 });
  w.innerWidth = 760; w.innerHeight = 520;
  w.dispatchEvent(new w.Event('resize'));
  await new Promise(resolve => setTimeout(resolve, 180));
  expect(parseFloat(panel.style.left) + 292).toBeLessThanOrEqual(760);
  expect(parseFloat(panel.style.top) + 320).toBeLessThanOrEqual(520);
  stop();
});

test('expanding help reclamps a saved panel after its height changes', async () => {
  const w = page(); w.innerWidth = 760; w.innerHeight = 520;
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ panel: { x: 300, y: 250 } }));
  const stop = mountTranslator(w.document as any, good, async () => true);
  const panel = w.document.querySelector('#swt-panel') as HTMLElement;
  Object.defineProperty(panel, 'offsetHeight', { value: 400 });
  const help = q(w, 'details')!;
  help.dispatchEvent(new w.Event('toggle'));
  await new Promise(resolve => setTimeout(resolve, 180));
  expect(parseFloat(panel.style.top) + 400).toBeLessThanOrEqual(520);
  stop();
});

test('click jitter on a title does not pin the panel position', () => {
  const w = page(); const stop = mountTranslator(w.document as any, good, async () => true);
  const handle = q(w, 'strong')!;
  handle.dispatchEvent(new w.MouseEvent('mousedown', { button: 0, clientX: 100, clientY: 100 }));
  w.dispatchEvent(new w.MouseEvent('mousemove', { clientX: 101, clientY: 101 }));
  w.dispatchEvent(new w.MouseEvent('mouseup'));
  expect(w.localStorage.getItem('swt.preferences.v1')).not.toContain('"panel"'); stop();
});


test('collectTargets skips Chinese comments with Latin words while keeping English, Russian and Japanese comments', () => {
  const w = page(
    '<div class="commentthread_comment_text">Rimworld最伟大的mod</div>' +
    '<div class="commentthread_comment_text">太强了，感谢作者</div>' +
    '<div class="commentthread_comment_text">Harmony compatibility question</div>' +
    '<div class="commentthread_comment_text">Русский комментарий без проблем</div>' +
    '<div class="commentthread_comment_text">日本語のコメントです</div>'
  );
  const found = collectTargets(w.document as any, true).map(originalText);
  expect(found).toEqual(['Harmony compatibility question', 'Русский комментарий без проблем', '日本語のコメントです']);
});

test('mixed-language batch with partial failure keeps English translations visible and reports per-item errors', async () => {
  const w = page(
    '<div class="workshopItemDescription">' +
    '<p class="para-a">Harmony patches games at runtime without recompiling.</p>' +
    '<p class="para-b">Привет мир, это проверка перевода.</p>' +
    '</div>'
  );
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  const batches: string[][] = [];
  const stop = mountTranslator(w.document as any, good, async () => true, async texts => {
    batches.push(texts);
    const items = texts.map(text => text.startsWith('Harmony')
      ? { ok: true, text: 'Harmony 在运行时修补游戏，无需重新编译。', provider: 'offline' }
      : { ok: false, error: '本地模型目前仅支持英语到简体中文；非英文段落已跳过，可改用 Google 或「自动切换」。' });
    return { ok: true, items };
  });
  click(w, '翻译本页');
  await waitFor(() => w.document.querySelectorAll('.swt-translation').length === 1);
  expect(batches.flat().some(t => t.includes('Harmony patches games at runtime'))).toBe(true);
  const enTranslated = w.document.querySelector('.para-a .swt-translation');
  expect(enTranslated?.textContent).toContain('Harmony 在运行时修补游戏');
  const ruFailure = w.document.querySelector('.para-b .swt-failure');
  expect(ruFailure?.textContent).toContain('英语');
  stop();
});

// ---- Steam 新版客户端（CSS Modules 哈希类名） ----
// Class hashes observed in Steam's 2026 library. Steam ships a classMapList at
// runtime; the layout below mimics the hash-only DOM so the fallback table is
// exercised exactly like the real "新情报速递" feed and article popup.
const feedCardHtml = (title: string, summary: string, game = 'Wallpaper Engine') =>
  '<div class="_3tZX7A6YJ4s- mWdALOLaxxc-"><div class="_3WDDgKauxfw-">重大更新</div>' +
  `<div class="xIprSwMzyC0-">${summary}</div>` +
  `<div class="uSTq2c5RP68- g94c1CBeTlQ-">${title}</div>` +
  '<span class="Focusable"><span>2 周前</span></span>' +
  `<span class="l-LiNZMxAiU-">${game}</span></div>`;
const feedDetailHtml = (title: string, paragraphs: string[]) =>
  '<div class="vO1QeI3w9Dk- zMH1K8bigkM-"><img class="V-UPj6R9FQU-">' +
  '<div class="DCoTBaIhgjA-"><div class="bD0kY0dKy3k-"><div class="W178nE7W-R0-">' +
  '<span class="KwOhtU9RR3w-">小型更新/补丁说明</span><span class="_9QcJ0ABITrA-">来自：Steam 新闻</span>' +
  '<div class="qpxV4nQHXMc- qpxV4nQHXMc-">12 月 22 日</div></div>' +
  `<a href="steam://openurl/https://store.steampowered.com/news/app/593110/view/1" role="button" class="_3wNjVve5vqc- Focusable">${title}</a></div></div>` +
  '<div class="Dw62Gq5AJZE-"><div class="aFhUTUuEGZ4- _3aW3Mxt8m1Q-">' +
  paragraphs.map(p => `<div class="JHqvAwJwrJY-" role="paragraph">${p}</div>`).join('') +
  '</div><div class="m6H2njbbWSs-"></div></div>' +
  '<div class="hZ-dKtI-DOE- Panel Focusable"><div class="gFqPN18pEI8-">' +
  '<div class="yYL-OrX9PtQ-" role="button"><span>赞</span></div>' +
  '<div class="yYL-OrX9PtQ-" role="button"><span>分享</span></div></div></div></div>';

test('新版库「新情报速递」列表：只取英文摘要与标题，不翻类型、时间、游戏名和界面文字', () => {
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  w.document.body.innerHTML = '<div class="txLryFC2Jig-"><div class="eDGtQw63G7w- Panel Focusable">' +
    '<div class="tnPNdVoAYFw-">新情报速递</div>' +
    '<div class="l-LiNZMxAiU-">Steam Deck 支持</div>' +
    feedCardHtml('Wallpaper Engine 2.9: Paths, Quick Effects, Day &amp; Night Playback',
      'Wallpaper Engine 2.9 brings some substantial improvements, c…') +
    feedCardHtml('Godot 4.8 – Putting all the pieces together!',
      'Like any good jigsaw, the excitement of sharing Godot 4.8 is still fresh! But yes…', 'Godot Engine') +
    feedCardHtml('圣诞快乐，来装饰你的圣诞小店吧~', '这次小更新给大家带来了圣诞装饰、自动存档。', '深空当铺') +
    '</div></div>';
  expect(isSupportedSteamDocument(w.document as any)).toBe(true);
  const targets = collectTargets(w.document as any);
  expect(targets).toHaveLength(4);
  expect(targets.map(originalText)).toEqual([
    'Wallpaper Engine 2.9 brings some substantial improvements, c…',
    'Wallpaper Engine 2.9: Paths, Quick Effects, Day & Night Playback',
    'Like any good jigsaw, the excitement of sharing Godot 4.8 is still fresh! But yes…',
    'Godot 4.8 – Putting all the pieces together!',
  ]);
  expect(targets.some(e => originalText(e) === '重大更新' || originalText(e) === '2 周前'
    || originalText(e) === 'Godot Engine' || originalText(e) === '新情报速递')).toBe(false);
});

test('新版库更新弹窗：哈希类名下只翻译当前可见卡的标题与每段正文，界面控件不动', async () => {
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  w.document.body.innerHTML = '<div class="CmGdbGDNSV4-"><div class="LwJMhK0HNVM- Panel Focusable">' +
    '<div class="oN6p82rKRck-">' +
    feedDetailHtml('Previous update', ['Previous paragraph.']) +
    feedDetailHtml('Steam Client Update - December 22', ['<b>General</b><br>Improved offline mode for workshop items.',
      'Fixed a crash when opening the news feed.']) +
    feedDetailHtml('Next update', ['Next paragraph.']) +
    '</div></div></div>';
  const cards = w.document.querySelectorAll('.vO1QeI3w9Dk-');
  // Only the middle card overlaps the viewport; previous/next are preloaded off-screen.
  [2500, 100, -4000].forEach((top, i) => {
    cards[i].getBoundingClientRect = () => ({ top, bottom: top + 900, left: 750, right: 1600, width: 850, height: 900 } as any);
  });
  expect(isSupportedSteamDocument(w.document as any)).toBe(true);
  const preTargets = collectTargets(w.document as any).map(originalText);
  expect(preTargets.some(t => t.includes('Previous') || t.includes('Next paragraph'))).toBe(false);
  expect(preTargets.some(t => t.includes('Improved offline mode') && t.includes('Fixed a crash'))).toBe(true);
  expect(preTargets).toContain('Steam Client Update - December 22');
  const original = w.document.body.innerHTML;
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  const stop = mountTranslator(w.document as any, good, async () => true,
    async texts => ({ ok: true, items: texts.map(text => ({ ok: true, text: '中文 ' + text, provider: 'offline' })) }));
  click(w as any, '翻译本页');
  await waitFor(() => q(w, '[role=status]').textContent!.includes('已完成'));
  const current = cards[1];
  expect(current.querySelectorAll('.swt-translation')).toHaveLength(4);
  // The hidden/preloaded cards are left untouched.
  expect(cards[0].querySelectorAll('.swt-translation')).toHaveLength(0);
  expect(cards[2].querySelectorAll('.swt-translation')).toHaveLength(0);
  // Paragraphs translate segment-by-segment; links stay inside the original and
  // control labels (like/share) are never translated.
  const translated = [...current.querySelectorAll('.swt-translation')].map(e => e.textContent);
  expect(translated).toContain('中文 Improved offline mode for workshop items.');
  expect(translated).toContain('中文 Fixed a crash when opening the news feed.');
  expect(translated).toContain('中文 Steam Client Update - December 22');
  expect(translated.some(t => t!.includes('赞'))).toBe(false);
  click(w as any, '还原'); stop();
  expect(w.document.body.innerHTML).toBe(original);
});

test('新版库 feed 卡在页面里也能翻译摘要和标题，还原后 DOM 与原文一致', async () => {
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  w.document.body.innerHTML = '<div class="txLryFC2Jig-">' +
    feedCardHtml('Godot 4.8 – Putting all the pieces together!',
      'Like any good jigsaw, the excitement of sharing Godot 4.8 is still fresh!') + '</div>';
  w.localStorage.setItem('swt.preferences.v1', JSON.stringify({ provider: 'offline' }));
  const original = w.document.body.innerHTML;
  const stop = mountTranslator(w.document as any, good, async () => true,
    async texts => ({ ok: true, items: texts.map(text => ({ ok: true, text: '中文 ' + text, provider: 'offline' })) }));
  click(w as any, '翻译本页');
  await waitFor(() => w.document.body.querySelectorAll('.swt-translation').length === 2);
  expect(w.document.body.querySelector('.xIprSwMzyC0- .swt-translation')!.textContent)
    .toContain('中文 Like any good jigsaw');
  click(w as any, '还原'); stop();
  expect(w.document.body.innerHTML).toBe(original);
});

test('新版库旧式字面类名依然可用：哈希与语义类同时选择', () => {
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  w.document.body.innerHTML = '<div class="PartnerEvent"><div class="EventDetailsBody">Classic markup paragraph.</div></div>';
  expect(collectTargets(w.document as any).map(originalText)).toEqual(['Classic markup paragraph.']);
  // No conflicting .FrSAq2S4sgc- (the unrelated update dialog's EventDetailsBody) is picked.
  w.document.body.innerHTML = '<div class="FrSAq2S4sgc-">Update dialog text should not be collected.</div>';
  expect(isSupportedSteamDocument(w.document as any)).toBe(false);
});

test('classMapList 动态哈希优先于内置表，并按模块区分同名键', () => {
  const list = [
    { EventDetailsBody: 'NEWeventsBody-', LibraryEventTitleContainer: 'NEWtitleWrap-', EventDetailTitle: 'NEWtitle-', PartnerEvent: 'NEWcard-' },
    { AppPartnerEventsContainer: 'NEWfeedWrap-', PartnerEvent: 'NEWfeedCard-', EventDetailsBody: 'NEWfeedBody-', EventSummaryText: 'NEWsummary-', PartnerEventRowCapsule_TextTitle: 'NEWrowTitle-' },
  ];
  const w = new Window({ url: 'https://steamloopback.host/index.html' });
  w.document.body.innerHTML = '<div class="NEWfeedCard-"><div class="NEWfeedBody-">' +
    '<div class="NEWsummary-">A brand new English summary from the live class map.</div></div></div>';
  expect(isSupportedSteamDocument(w.document as any, list)).toBe(true);
  expect(collectTargets(w.document as any, false, list).map(originalText)).toEqual(['A brand new English summary from the live class map.']);
  // Old built-in hash no longer matches when a different classMapList is supplied.
  expect(collectTargets(w.document as any, false, list)).toHaveLength(1);
  w.document.body.innerHTML = '<div class="xIprSwMzyC0-">Old built-in summary.</div>';
  expect(collectTargets(w.document as any, false, list)).toHaveLength(0);
});

test('steam://openurl 包裹的受支持链接会被识别，外链仍被拒绝', async () => {
  const { resolveSteamURL } = await import('../webview/translator');
  expect(resolveSteamURL('steam://openurl/https://store.steampowered.com/news/app/593110/view/760708993051002418?snr='))
    .toBe('https://store.steampowered.com/news/app/593110/view/760708993051002418?snr=');
  expect(resolveSteamURL('steam://openurl/https://steamcommunity.com/ogg/294100/announcements/detail/1'))
    .toBe('https://steamcommunity.com/ogg/294100/announcements/detail/1');
  expect(resolveSteamURL('steam://openurl/https://example.com/')).toBeUndefined();
  expect(resolveSteamURL('steam://openurl_external/https://steamcommunity.com/linkfilter/?u=https%3A%2F%2Fexample.com')).toBeUndefined();
});
