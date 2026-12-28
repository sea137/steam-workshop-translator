import { isSupportedSteamDocument, mountTranslator, Translate, TranslateBatch, TranslatorHandle } from './translator';
import { mountNewsReader, NewsReaderHandle } from './newsReader';
import { runtimeLog } from './runtimeLog';

type Services = {
  translate: Translate;
  clearCache: () => Promise<unknown>;
  translateBatch: TranslateBatch;
  importDictionary: (payload: string) => Promise<unknown>;
  prepareOffline?: () => Promise<unknown>;
  version?: string;
  log?: ReturnType<typeof runtimeLog>;
  /** Millennium's classMapList (semantic → hashed CSS module names) for the current client build. */
  classMapList?: unknown;
  /** Optional JSON getter (defaults to page fetch; tests inject a stub). Used by the news reader. */
  getJson?: (url: string) => Promise<unknown>;
};

type Mounted = {
  doc: Document; cleanup: () => void; handle: TranslatorHandle;
  reader?: NewsReaderHandle;
};

const active = new WeakMap<Document, Mounted>();
const panelIn = (doc: Document): Element | null => {
  const direct = doc.querySelector('#swt-panel');
  if (direct) return direct;
  // A theme plugin may move the panel into another element's shadow root. querySelector above
  // already finds it anywhere in the light DOM, so only shadow hosts need a closer look.
  for (const el of doc.querySelectorAll('aside')) {
    if (el.shadowRoot?.querySelector('#swt-panel')) return el.shadowRoot.querySelector('#swt-panel');
  }
  return null;
};
const panelUsable = (mounted: Mounted): boolean => {
  if (mounted.doc !== mounted.doc.defaultView?.document) return false;
  if (mounted.handle.repair && !mounted.handle.repair()) return false;
  return panelIn(mounted.doc) !== null;
};

/** Alt+Shift+T re-shows the panel on the current document; works even if the watcher lost track. */
export function bindHotkey(doc: Document, show: () => void): () => void {
  const win = doc.defaultView;
  if (!win) return () => {};
  const onKey = (event: KeyboardEvent) => {
    if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && (event.key === 'T' || event.key === 't' || event.code === 'KeyT')) {
      event.preventDefault(); show();
    }
  };
  win.addEventListener('keydown', onKey);
  return () => win.removeEventListener('keydown', onKey);
}

/** Default JSON getter for the reader: fetch with cookies from the page context. */
function pageGetJson(doc: Document, url: string): Promise<unknown> {
  const win = doc.defaultView!;
  return Promise.resolve(win.fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } }))
    .then(response => {
      if (!response.ok) throw new Error(`Steam 公告接口返回 ${response.status}。`);
      return response.json();
    });
}

/** The library opens news in-place, without a URL change or a WebKit navigation. */
export function watchSteamDocument(doc: Document, services: Services) {
  const win = doc.defaultView!;
  const log = services.log ?? runtimeLog(win);
  let mounted: Mounted | undefined;
  let previous = '';
  let disposed = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const sync = () => {
    if (disposed) return;
    const supported = isSupportedSteamDocument(doc, services.classMapList);
    if (mounted && (!supported || previous !== doc.URL || !panelUsable(mounted))) {
      if (supported && previous === doc.URL) log.warn('lifecycle.remount', `url=${doc.URL.split('?')[0]}`);
      try { mounted.cleanup(); } catch (error) { log.warn('lifecycle.cleanup_failed', error); }
      active.delete(doc);
      mounted = undefined;
    }
    previous = doc.URL;
    if (supported && !mounted) {
      try {
        const reader = mountNewsReader(doc, {
          translate: services.translate,
          translateBatch: services.translateBatch,
          getJson: services.getJson ?? (url => pageGetJson(doc, url)),
          log,
        });
        const handle = mountTranslator(doc, services.translate, services.clearCache,
          services.translateBatch, { importDictionary: services.importDictionary, prepareOffline: services.prepareOffline, log, classMapList: services.classMapList, openReader: () => reader.open() });
        mounted = {
          doc,
          cleanup: () => { try { reader.dispose(); } finally { handle(); } },
          handle,
          reader,
        };
        active.set(doc, mounted);
      } catch (error) {
        log.error('lifecycle.mount_failed', error);
        try { doc.querySelector('#swt-panel')?.remove(); } catch { /* ignore */ }
      }
    }
  };
  const observer = new win.MutationObserver(changes => {
    if (changes.every(c => (c.target as Element).closest?.('[data-swt-owned]'))) return;
    if (pending !== undefined) return;
    pending = setTimeout(() => { pending = undefined; sync(); }, 80);
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  const timer = setInterval(sync, 1200);
  const unbind = bindHotkey(doc, () => {
    const current = mounted;
    if (current && panelUsable(current)) {
      current.handle.show?.();
      return;
    }
    log.info('lifecycle.hotkey_mount');
    sync();
    // A fresh mount restores the persisted fold state; the hotkey always asks for a visible panel.
    if (mounted && mounted !== current) mounted.handle.show?.();
  });
  sync();
  const stop = () => {
    disposed = true; clearInterval(timer); clearTimeout(pending); observer.disconnect(); unbind();
    try { mounted?.cleanup(); } catch (error) { log.warn('lifecycle.cleanup_failed', error); }
    active.delete(doc);
    win.removeEventListener('pagehide', stop);
  };
  win.addEventListener('pagehide', stop, { once: true });
  return stop;
}
