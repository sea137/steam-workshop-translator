import { test, expect } from 'bun:test';
import { Window } from 'happy-dom';
import {
  detectNewsContext, eventsApiUrl, fetchEventDetail, fetchNewsList, isOfficialChinese,
  parseEvents, parseNewsInput, requestEvents, steamJsonFetcher,
} from '../webview/newsData';
import { renderBBCode, decodeEntities, safeHttpUrl } from '../webview/bbcode';
import {
  detectContextFromDom, formatDate, mountNewsReader, renderNewsArticle,
} from '../webview/newsReader';

const waitFor = async (ready: () => boolean, timeout = 3000) => {
  const deadline = Date.now() + timeout;
  while (!ready() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  expect(ready()).toBe(true);
};

const GID = '760708993051002418';
const eventJson = (over: Record<string, unknown> = {}) => ({
  appid: 593110,
  announcement_body: {
    gid: GID, headline: 'Steam Client Update - December 22', body: '[p]Hi,[/p][p]This is an update.[/p]',
    language: 0, posttime: 1703200000, updatetime: 1703200000, ...over,
  },
});

/** Fake getJson: records requests and answers zh / en variants. */
function makeApi(zh: unknown, en: unknown) {
  const urls: string[] = [];
  const getJson = async (url: string) => {
    urls.push(url);
    return /l=schinese|&l=schinese/.test(url) || url.includes('l=schinese') ? zh : en;
  };
  return { getJson, urls };
}

test('eventsApiUrl builds the official events endpoint', () => {
  const url = eventsApiUrl(593110, { gid: GID, count: 3, offset: 5 });
  expect(url.startsWith('https://store.steampowered.com/events/ajaxgetpartnereventspageable/?')).toBe(true);
  expect(url.includes('appid=593110')).toBe(true);
  expect(url.includes('count=3')).toBe(true);
  expect(url.includes('offset=5')).toBe(true);
  expect(url.includes(`gid=${GID}`)).toBe(true);
  expect(url.includes('l=schinese')).toBe(true);
});

test('parseEvents keeps only events with a numeric gid and non-empty body', () => {
  const parsed = parseEvents({
    success: 1,
    events: [
      eventJson(),
      { appid: 593110, announcement_body: { gid: '1', headline: 'No body', body: '   ' } },
      { appid: 593110, announcement_body: { gid: 'not-a-number', headline: 'x', body: 'y' } },
    ],
  });
  expect(parsed.length).toBe(1);
  expect(parsed[0].gid).toBe(GID);
  expect(parsed[0].title).toBe('Steam Client Update - December 22');
  expect(parsed[0].language).toBe(0);
});

test('requestEvents rejects failed payloads and invalid appids', async () => {
  let failed = false;
  try { await requestEvents(async () => ({ success: 0 }), 593110); } catch { failed = true; }
  expect(failed).toBe(true);
  let invalid = false;
  try { await requestEvents(async () => ({ success: 1 }), 0); } catch { invalid = true; }
  expect(invalid).toBe(true);
});

test('fetchNewsList asks for schinese and drops events of other apps', async () => {
  const api = makeApi({ success: 1, events: [eventJson(), { ...eventJson(), appid: 999 }] }, { success: 1, events: [] });
  const list = await fetchNewsList(api.getJson, 593110);
  expect(list.length).toBe(1);
  expect(api.urls[0].includes('l=schinese')).toBe(true);
});

test('fetchEventDetail returns official Chinese without a second request or translation', async () => {
  const zh = { success: 1, events: [eventJson({ headline: 'Steam 客户端更新', body: '[p]大家好，这是一次更新。[/p]', language: 6 })] };
  const api = makeApi(zh, { success: 1, events: [] });
  const detail = await fetchEventDetail(api.getJson, 593110, GID);
  expect(detail.official).toBe(true);
  expect(detail.event.title).toBe('Steam 客户端更新');
  expect(detail.event.body.includes('大家好')).toBe(true);
  expect(api.urls.length).toBe(1);
});

test('fetchEventDetail falls back to English original when no official Chinese exists', async () => {
  const zh = { success: 1, events: [eventJson({ headline: 'Steam Client Update', language: 0 })] };
  const en = { success: 1, events: [eventJson({ headline: 'Steam Client Update', body: '[p]Hi,[/p][p]This is an update.[/p]' })] };
  const api = makeApi(zh, en);
  const detail = await fetchEventDetail(api.getJson, 593110, GID);
  expect(detail.official).toBe(false);
  expect(detail.lang).toBe('english');
  expect(api.urls.length).toBe(2);
  expect(api.urls[1].includes('l=english')).toBe(true);
});

test('fetchEventDetail rejects a mismatched gid (endpoint falls back to latest event)', async () => {
  const en = { success: 1, events: [eventJson({ gid: '999999999999', headline: 'Other' })] };
  const api = makeApi({ success: 1, events: [] }, en);
  let message = '';
  try { await fetchEventDetail(api.getJson, 593110, GID); } catch (error) { message = String((error as Error).message); }
  expect(message.includes('没有找到这篇公告')).toBe(true);
});

test('language flag alone is not enough for official Chinese when the body is English', async () => {
  const event = { gid: GID, appid: 593110, title: 'Steam Client Update', body: 'This is a long English-only body.', language: 6, posttime: 0, updatetime: 0 };
  expect(isOfficialChinese(event)).toBe(false);
  expect(isOfficialChinese({ ...event, title: 'Steam 客户端更新', body: '本次更新包含若干修复与改进。' })).toBe(true);
});

test('steamJsonFetcher unwraps JSON strings, parses responses and reports HTTP errors', async () => {
  const ok = steamJsonFetcher(async () => ({ ok: true, json: async () => '{"success":1}' }));
  expect((await ok('https://x') as Record<string, unknown>).success).toBe(1);
  let message = '';
  try { await steamJsonFetcher(async () => ({ ok: false, status: 500 }))('https://x'); } catch (error) { message = String((error as Error).message); }
  expect(message.includes('500')).toBe(true);
});

test('parseNewsInput understands AppID, store links, community links and openurl wrappers', () => {
  expect(parseNewsInput('593110')).toEqual({ appid: 593110 });
  expect(parseNewsInput(`steam://openurl/https://store.steampowered.com/news/app/593110/view/${GID}`)).toEqual({ appid: 593110, gid: GID });
  expect(parseNewsInput(`https://steamcommunity.com/app/593110/announcements/detail/${GID}`)).toEqual({ appid: 593110, gid: GID });
  expect(parseNewsInput('https://example.com/foo')).toEqual({});
});

test('detectNewsContext finds appid and gid from the news modal title button', () => {
  const w = new Window({ url: 'https://steamcommunity.com/app/593110/workshop/' });
  w.document.body.innerHTML = `
    <div class="_hash_card">
      <a class="_3wNjVve5vqc- Focusable" role="button" href="steam://openurl/https://store.steampowered.com/news/app/593110/view/${GID}?snr=">Steam Client Update</a>
      <a class="Ef8xOk5PJbg- Link Focusable" href="steam://openurl/https://play.google.com/store">link</a>
    </div>`;
  expect(detectNewsContext(w.document as any)).toEqual({ appid: 593110, gid: GID });
});

test('detectContextFromDom works without any hashed class names', () => {
  const w = new Window({ url: 'about:blank' });
  w.document.body.innerHTML = `
    <div>
      <div><span>Steam 客户端更新 - 12 月 22 日</span></div>
      <a role="button" href="steam://openurl/https://store.steampowered.com/news/app/593110/view/${GID}?snr=">Steam 客户端更新 - 12 月 22 日</a>
    </div>`;
  expect(detectContextFromDom(w.document as any)).toEqual({ appid: 593110, gid: GID });
});

test('renderBBCode renders paragraphs, inline tags, lists, safe links and drops scripts', () => {
  const w = new Window({ url: 'https://steamcommunity.com/' });
  const frag = renderBBCode(w.document as any, '[h2]Title[/h2][p]Hello [b]bold[/b] [url=https://example.com/a]link[/url] [url=javascript:alert(1)]bad[/url][/p][list][*]one[*]two[/list][p][color=#ff0000]red[/color][/p]');
  const host = w.document.createElement('div'); host.append(frag);
  expect(host.querySelectorAll('.swt-nb-p').length).toBe(2);
  expect(host.querySelector('h2')?.textContent).toBe('Title');
  expect(host.querySelector('b')?.textContent).toBe('bold');
  const anchors = [...host.querySelectorAll('a')];
  expect(anchors.length).toBe(1);
  expect(anchors[0].getAttribute('href')).toBe('https://example.com/a');
  expect(anchors[0].getAttribute('rel')?.includes('noopener')).toBe(true);
  expect(host.querySelectorAll('li').length).toBe(2);
  const colored = host.querySelector('.swt-nb-color') as HTMLElement | null;
  expect(colored).not.toBeNull();
  expect(colored!.textContent).toBe('red');
  expect(safeHttpUrl('https://example.com/x')).toBe('https://example.com/x');
  expect(safeHttpUrl('javascript:alert(1)')).toBeUndefined();
  expect(safeHttpUrl('https://evil.com/" onclick="x')).toBe('https://evil.com/%22%20onclick=%22x');
});

test('renderBBCode decodes entities and ignores script tags', () => {
  const w = new Window({ url: 'https://steamcommunity.com/' });
  const frag = renderBBCode(w.document as any, '<script>alert(1)</script>[p]Tom &amp; Jerry[/p]');
  const host = w.document.createElement('div'); host.append(frag);
  expect(host.querySelector('script')).toBeNull();
  expect(host.textContent?.includes('Tom & Jerry')).toBe(true);
  expect(decodeEntities('&lt;a&gt; &quot;x&quot;')).toBe('<a> "x"');
});

test('renderNewsArticle returns translatable paragraph units and the title/byline', () => {
  const w = new Window({ url: 'https://steamcommunity.com/' });
  const host = w.document.createElement('div');
  const detail = {
    official: false, lang: 'english' as const,
    event: { gid: GID, appid: 593110, title: 'Steam Client Update - December 22', body: '[p]Hi,[/p][p]This is an update.[/p][list][*]Fix one[*]Fix two[/list]', language: 0, posttime: 1703200000, updatetime: 1703200000 },
  };
  const result = renderNewsArticle(w.document as any, host, detail);
  expect(host.querySelector('.swt-nr-title')?.textContent).toBe('Steam Client Update - December 22');
  const texts = result.units.map(u => u.text);
  expect(texts).toContain('Hi,');
  expect(texts).toContain('This is an update.');
  expect(texts).toContain('Fix one');
  expect(texts).toContain('Fix two');
  expect(result.units.length).toBe(4);
});

test('formatDate renders local YYYY-MM-DD and handles empty timestamps', () => {
  const d = new Date(2024, 0, 2, 3, 4, 5);
  expect(formatDate(Math.floor(d.getTime() / 1000))).toBe('2024-01-02');
  expect(formatDate(0)).toBe('');
  expect(formatDate(NaN)).toBe('');
});

// ---------------------------------------------------------------------------
// Mounted reader (Shadow DOM)
// ---------------------------------------------------------------------------

const readerHost = (w: Window) => w.document.querySelector('#swt-news-reader') as (HTMLElement & { shadowRoot: ShadowRoot }) | null;
const root = (w: Window): ShadowRoot => readerHost(w)!.shadowRoot;

function setupReader(mode: 'official' | 'translate') {
  const w = new Window({ url: 'https://steamcommunity.com/app/593110/workshop/' });
  w.document.body.innerHTML = `<a role="button" href="steam://openurl/https://store.steampowered.com/news/app/593110/view/${GID}">Steam 客户端更新</a>`;
  const calls: Array<{ texts: string[]; provider?: string }> = [];
  const getJson = async (url: string) => {
    if (url.includes(`gid=${GID}`)) {
      const zh = mode === 'official'
        ? { success: 1, events: [eventJson({ headline: 'Steam 客户端更新', body: '[p]大家好，这是官方中文。[/p]', language: 6 })] }
        : { success: 1, events: [eventJson({ headline: 'Steam Client Update', language: 0 })] };
      if (url.includes('l=schinese')) return zh;
      return { success: 1, events: [eventJson({ headline: 'Steam Client Update', body: '[p]Hi,[/p][p]This is an update.[/p]', language: 0 })] };
    }
    return { success: 1, events: [
      eventJson({ headline: 'Steam Client Update - December 22', language: 0 }),
      eventJson({ gid: '123456789012345678', headline: 'Steam 客户端更新 - 12 月 16 日', body: '[p]官方中文公告。[/p]', language: 6 }),
    ] };
  };
  const translateBatch = async (texts: string[], provider?: string) => {
    calls.push({ texts, provider });
    return { ok: true, items: texts.map(s => ({ ok: true, text: `【译】${s}`, provider: 'offline' })) };
  };
  const handle = mountNewsReader(w.document as any, { translate: async (t: string) => JSON.stringify({ ok: true, text: `T:${t}` }), translateBatch, getJson });
  return { w, handle, calls };
}

test('reader mounts hidden in a shadow root and theme CSS cannot restyle it', () => {
  const w = new Window({ url: 'https://steamcommunity.com/app/593110/workshop/' });
  const theme = w.document.createElement('style');
  theme.textContent = 'aside, #swt-news-reader, section { display:none !important; visibility:hidden !important; }';
  w.document.head.append(theme);
  const handle = mountNewsReader(w.document as any, { translate: async () => '{}', getJson: async () => ({ success: 1, events: [] }) });
  const host = readerHost(w)!;
  expect(host.hidden).toBe(true);
  expect(host.shadowRoot).not.toBeNull();
  expect(host.getAttribute('aria-label')).toBe('海京公告阅读器');
  expect(root(w).querySelectorAll('style').length).toBe(1);
  handle.dispose();
  expect(readerHost(w)).toBeNull();
});

test('open() with context lists events, marks official Chinese entries and opens an article', async () => {
  const { w, handle } = setupReader('official');
  handle.open({ appid: 593110 });
  const host = readerHost(w)!;
  expect(host.hidden).toBe(false);
  expect(handle.isOpen()).toBe(true);
  await waitFor(() => root(w).querySelectorAll('.swt-nr-item').length === 2);
  const items = [...root(w).querySelectorAll('.swt-nr-item')];
  expect(items[0].textContent?.includes('Steam Client Update - December 22')).toBe(true);
  expect(items[1].textContent?.includes('官方中文')).toBe(true);
  expect(root(w).querySelector('.swt-nr-status')?.textContent?.includes('共 2 条公告')).toBe(true);
  // Open the official Chinese article: no machine translation buttons, official badge in byline.
  (items[1] as HTMLElement).click();
  await waitFor(() => root(w).querySelector('.swt-nr-title') !== null);
  expect(root(w).querySelector('.swt-nr-title')?.textContent).toBe('Steam 客户端更新 - 12 月 16 日');
  expect(root(w).querySelector('.swt-nr-byline')?.textContent?.includes('官方简体中文')).toBe(true);
  expect(root(w).querySelector('.swt-nr-content')?.textContent?.includes('官方中文公告')).toBe(true);
  expect((root(w).querySelector('.swt-nr-meta button.swt-nr-primary') as HTMLElement).hidden).toBe(true);
  expect(root(w).querySelector('.swt-nr-status')?.textContent?.includes('无需机器翻译')).toBe(true);
  handle.dispose();
});

test('non-official article shows English original, translates paragraph by paragraph and restores', async () => {
  const { w, handle, calls } = setupReader('translate');
  handle.open({ appid: 593110 });
  await waitFor(() => root(w).querySelectorAll('.swt-nr-item').length === 2);
  (root(w).querySelectorAll('.swt-nr-item')[0] as HTMLElement).click();
  await waitFor(() => root(w).querySelector('.swt-nr-title') !== null);
  expect(root(w).querySelector('.swt-nr-byline')?.textContent?.includes('原文')).toBe(true);
  expect(root(w).querySelector('.swt-nr-content')?.textContent?.includes('This is an update.')).toBe(true);
  const translateAll = root(w).querySelector('.swt-nr-meta button.swt-nr-primary') as HTMLElement;
  expect(translateAll.hidden).toBe(false);
  expect(translateAll.textContent).toBe('翻译本页');
  translateAll.click();
  await waitFor(() => root(w).querySelectorAll('.swt-nr-translation').length === 2);
  const nodes = [...root(w).querySelectorAll('.swt-nr-translation')];
  expect(nodes[0].textContent).toBe('【译】Hi,');
  expect(nodes[1].textContent).toBe('【译】This is an update.');
  expect(nodes[0].getAttribute('data-swt-label')?.includes('本地模型')).toBe(true);
  expect(calls.length).toBe(2);
  expect(calls[0].provider).toBe('auto');
  expect(root(w).querySelector('.swt-nr-status')?.textContent?.includes('已完成')).toBe(true);
  // Restore removes translations but keeps the original text.
  (root(w).querySelector('.swt-nr-meta button[title="移除机器译文"]') as HTMLElement).click();
  expect(root(w).querySelectorAll('.swt-nr-translation').length).toBe(0);
  expect(root(w).querySelector('.swt-nr-content')?.textContent?.includes('This is an update.')).toBe(true);
  handle.dispose();
});

test('open() without route opens the article detected from the current Steam page link', async () => {
  const { w, handle } = setupReader('official');
  handle.open();
  await waitFor(() => root(w).querySelector('.swt-nr-title') !== null);
  expect(root(w).querySelector('.swt-nr-title')?.textContent).toBe('Steam 客户端更新');
  expect(root(w).querySelector('.swt-nr-byline')?.textContent?.includes('官方简体中文')).toBe(true);
  handle.dispose();
});

test('reader closes with Escape, clears state, and can reopen cleanly', async () => {
  const { w, handle } = setupReader('translate');
  const host = () => readerHost(w)!;
  handle.open({ appid: 593110 });
  await waitFor(() => root(w).querySelectorAll('.swt-nr-item').length === 2);
  (root(w).querySelectorAll('.swt-nr-item')[0] as HTMLElement).click();
  await waitFor(() => root(w).querySelector('.swt-nr-title') !== null);
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(handle.isOpen()).toBe(false);
  expect(host().hidden).toBe(true);
  expect(root(w).querySelectorAll('.swt-nr-item').length).toBe(0);
  expect(root(w).querySelector('.swt-nr-title')).toBeNull();
  // Reopen: still connected and functional (previously disposed blocked reopen).
  handle.open({ appid: 593110 });
  expect(host().isConnected).toBe(true);
  expect(host().hidden).toBe(false);
  await waitFor(() => root(w).querySelectorAll('.swt-nr-item').length === 2);
  handle.dispose();
  expect(readerHost(w)).toBeNull();
});

test('reader shows a manual AppID entry hint when no game context is detected', async () => {
  const w = new Window({ url: 'https://steamcommunity.com/' });
  const urls: string[] = [];
  const handle = mountNewsReader(w.document as any, {
    translate: async () => '{}',
    getJson: async (url: string) => {
      urls.push(url);
      return { success: 1, events: [eventJson({ headline: 'Manual Game News' })] };
    },
  });
  handle.open();
  expect(root(w).querySelector('.swt-nr-empty')?.textContent?.includes('未检测到游戏 AppID')).toBe(true);
  const input = root(w).querySelector('input') as HTMLInputElement;
  const go = root(w).querySelector('.swt-nr-headfields button') as HTMLElement;
  input.value = '593110';
  go.click();
  await waitFor(() => root(w).querySelectorAll('.swt-nr-item').length === 1);
  expect(urls.length).toBe(1);
  expect(urls[0].includes('appid=593110')).toBe(true);
  handle.dispose();
});

test('reader shows an error when the events endpoint fails and keeps the panel usable', async () => {
  const w = new Window({ url: 'https://steamcommunity.com/app/593110/' });
  const handle = mountNewsReader(w.document as any, {
    translate: async () => '{}',
    getJson: async () => ({ success: 0 }),
  });
  handle.open({ appid: 593110 });
  await waitFor(() => root(w).querySelector('.swt-nr-empty')?.textContent?.includes('公告列表读取失败') === true);
  expect(root(w).querySelector('.swt-nr-status')?.textContent?.includes('暂时不可用')).toBe(true);
  expect(readerHost(w)!.hidden).toBe(false);
  handle.dispose();
});
