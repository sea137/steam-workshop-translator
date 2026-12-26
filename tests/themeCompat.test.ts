import { test, expect } from 'bun:test';
import { Window } from 'happy-dom';
import { watchSteamDocument } from '../webview/lifecycle';
import { mountTranslator } from '../webview/translator';
import { runtimeLog } from '../webview/runtimeLog';

const URL = 'https://steamcommunity.com/app/294100/workshop/';
const page = () => {
  const w = new Window({ url: URL });
  w.document.body.innerHTML = '<div class="workshopItemTitle">Field Tents</div>';
  return w;
};
const tick = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (ready: () => boolean, timeout = 3000) => {
  const deadline = Date.now() + timeout;
  while (!ready() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  expect(ready()).toBe(true);
};
const good = async (s: string) => JSON.stringify({ ok: true, text: `中文 ${s}` });
const services = (w: Window) => ({
  translate: good, clearCache: async () => true,
  translateBatch: async (texts: string[]) => ({ ok: true, items: texts.map(s => ({ ok: true, text: `中文 ${s}`, provider: 'offline' })) }),
  importDictionary: async () => true,
});
const panelRoot = (w: Window): ParentNode => {
  const panel = w.document.querySelector('#swt-panel') as (HTMLElement & { shadowRoot: ShadowRoot | null }) | null;
  return panel ? (panel.shadowRoot ?? panel) : w.document;
};

test('panel is isolated in a shadow root and theme CSS cannot restyle its controls', () => {
  const w = page();
  const theme = w.document.createElement('style');
  // Aggressive theme rules that used to hide or restyle the panel.
  theme.textContent = 'aside, #swt-panel, [aria-label="海京翻译工具"] { display:none !important; visibility:hidden !important; opacity:0 !important; }';
  w.document.head.append(theme);
  const stop = mountTranslator(w.document as any, good, async () => true);
  const host = w.document.querySelector('#swt-panel') as HTMLElement;
  expect(host.shadowRoot).not.toBeNull();
  expect(host.style.getPropertyValue('display')).toBe('block');
  expect(host.style.getPropertyPriority('display')).toBe('important');
  expect(host.style.getPropertyValue('visibility')).toBe('visible');
  expect(host.style.getPropertyValue('opacity')).toBe('1');
  // Controls are reachable inside the shadow root.
  const buttons = [...panelRoot(w).querySelectorAll('button')].map(b => b.textContent);
  expect(buttons).toContain('翻译本页');
  expect(buttons).toContain('还原');
  // Theme rules do not reach the shadow DOM: the shadow stylesheet is the only style there.
  const shell = (host.shadowRoot as ShadowRoot).querySelector('.swt-shell') as HTMLElement;
  expect(shell).not.toBeNull();
  expect((host.shadowRoot as ShadowRoot).querySelectorAll('style').length).toBe(1);
  stop();
  expect(w.document.querySelector('#swt-panel')).toBeNull();
});

test('a theme hiding the host is repaired on the next watcher tick', async () => {
  const w = page();
  const log = runtimeLog(w as any);
  const stop = watchSteamDocument(w.document as any, services(w));
  const host = () => w.document.querySelector('#swt-panel') as HTMLElement;
  await waitFor(() => !!host());
  host().style.setProperty('display', 'none', 'important');
  // The repair check restores inline visibility without needing a remount.
  await waitFor(() => host()?.style.getPropertyValue('display') === 'block');
  expect(host().style.getPropertyPriority('display')).toBe('important');
  expect(log.entries().some(e => e.event === 'panel.repair')).toBe(true);
  expect(w.document.querySelectorAll('#swt-panel').length).toBe(1);
  stop();
});

test('a panel removed by a theme is remounted automatically and keeps the translation usable', async () => {
  const w = page();
  const log = runtimeLog(w as any);
  const stop = watchSteamDocument(w.document as any, services(w));
  const host = () => w.document.querySelector('#swt-panel') as HTMLElement | null;
  await waitFor(() => !!host());
  const first = host()!;
  first.remove();
  await waitFor(() => !!host() && host() !== first);
  expect(w.document.querySelectorAll('#swt-panel').length).toBe(1);
  const root = panelRoot(w);
  [...root.querySelectorAll('button')].find(b => b.textContent === '翻译本页')!.click();
  await waitFor(() => !!w.document.querySelector('.swt-translation'));
  expect(w.document.querySelector('.swt-translation')!.textContent).toBe('中文 Field Tents');
  expect(log.entries().some(e => e.event === 'lifecycle.remount')).toBe(true);
  stop();
  expect(host()).toBeNull();
});

test('Alt+Shift+T re-shows a folded or hidden panel and remounts a removed one', async () => {
  const w = page();
  const stop = watchSteamDocument(w.document as any, services(w));
  const host = () => w.document.querySelector('#swt-panel') as HTMLElement | null;
  await waitFor(() => !!host());
  // Fold the panel.
  [...panelRoot(w).querySelectorAll('button')].find(b => b.textContent === '−')!.click();
  expect(host()!.classList.contains('swt-folded')).toBe(true);
  const key = (type: string) => new w.KeyboardEvent(type, { key: 'T', code: 'KeyT', altKey: true, shiftKey: true, bubbles: true });
  w.dispatchEvent(key('keydown'));
  expect(host()!.classList.contains('swt-folded')).toBe(false);
  expect((panelRoot(w).querySelector('.swt-body') as HTMLElement).hidden).toBe(false);
  // Without Alt+Shift the hotkey does nothing.
  [...panelRoot(w).querySelectorAll('button')].find(b => b.textContent === '−')!.click();
  w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 't', bubbles: true }));
  expect(host()!.classList.contains('swt-folded')).toBe(true);
  // A theme that removes the panel: the hotkey forces a fresh mount.
  host()!.remove();
  w.dispatchEvent(key('keydown'));
  await waitFor(() => !!host());
  expect(w.document.querySelectorAll('#swt-panel').length).toBe(1);
  expect(host()!.classList.contains('swt-folded')).toBe(false);
  stop();
});

test('runtime log UI shows entries, supports clear and export without page text', async () => {
  const w = page();
  const log = runtimeLog(w as any);
  log.clear();
  const stop = mountTranslator(w.document as any, good, async () => true, undefined, { log: log as any });
  const root = panelRoot(w);
  const box = root.querySelector('.swt-logbox') as HTMLDetailsElement;
  expect(box).not.toBeNull();
  expect(box.open).toBe(false);
  const summary = box.querySelector('summary') as HTMLElement;
  summary.click();
  await tick();
  expect(box.open).toBe(true);
  const view = box.querySelector('textarea') as HTMLTextAreaElement;
  expect(view.value).toContain('panel.mount');
  // Translate one paragraph and confirm no source/translation text leaks into the log.
  [...root.querySelectorAll('button')].find(b => b.textContent === '翻译本页')!.click();
  await waitFor(() => !!w.document.querySelector('.swt-translation'));
  const all = log.entries().map(e => e.event + ' ' + e.detail).join('\n');
  expect(all).not.toContain('Field Tents');
  expect(all).not.toContain('中文');
  expect(all).toContain('translate.finish');
  expect(view.value).toContain('translate.start');
  expect(summary.textContent).toContain('运行日志（排查问题用）');
  // Export creates a downloadable text file; blob URL is created for the export.
  let exported: Blob | undefined;
  const originalCreate = w.URL.createObjectURL;
  w.URL.createObjectURL = ((blob: Blob) => { exported = blob; return 'blob:test'; }) as any;
  (w.URL as any).revokeObjectURL = () => {};
  [...box.querySelectorAll('button')].find(b => b.textContent === '导出日志')!.click();
  expect(exported).toBeDefined();
  expect(await exported!.text()).toContain('海京Tools 运行日志');
  w.URL.createObjectURL = originalCreate;
  // Clear empties the view.
  [...box.querySelectorAll('button')].find(b => b.textContent === '清空日志')!.click();
  expect(log.entries().length).toBe(0);
  expect(view.value).toBe('（暂无运行日志）');
  stop();
});
