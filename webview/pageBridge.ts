import { watchSteamDocument } from './lifecycle';
import { runtimeLog } from './runtimeLog';
import { VERSION } from './translator';

/**
 * Runs inside the MAIN world of a Steam web page (steamcommunity.com / store.steampowered.com).
 *
 * Why this exists: Millennium's built-in `webkit` injection loads SDK modules from
 * `https://millennium.ftp` in an ISOLATED world. After a full navigation, Chromium drops the
 * per-session CSP bypass and Steam's `script-src` blocks `millennium.ftp`, so the webkit bundle
 * never runs. This bridge is injected inline via CDP (`Runtime.evaluate` +
 * `Page.addScriptToEvaluateOnNewDocument`) in the main world (no `worldName`), which is exempt
 * from page CSP and is also the only world Millennium's `ffi_access::classify` accepts (`caller::web`).
 *
 * It calls Lua through Millennium's official SDK `window.MILLENNIUM_API.ffi` (or the already
 * installed `ffiBinder.call` instance) in the main world. It deliberately never calls
 * `Runtime.addBinding` and never overwrites the global `__handleResponse` object: doing so on
 * extra CDP sessions makes Chromium deliver `Runtime.bindingCalled` to multiple sessions,
 * which executes Lua twice and breaks both Millennium's SDK and this bridge.
 */

const PLUGIN_NAME = 'local.workshop.translator';
const FFI_BINDER_PROP = 'MILLENNIUM_PRIVATE_INTERNAL_FOREIGN_FUNCTION_INTERFACE_DO_NOT_USE';

export const BRIDGE_ALLOWED_HOSTS = new Set(['steamcommunity.com', 'store.steampowered.com']);

export type PageBridgeState = {
  version: string;
  state: 'booting' | 'ready' | 'stopped';
  error?: string;
  stop?: () => void;
  callBackend?: (methodName: string, argumentList: unknown[], timeoutMs?: number) => Promise<unknown>;
};

export function isBridgeSupportedLocation(win: Window): boolean {
  try {
    if (win.top !== win) return false;
    const u = new URL(win.location.href);
    return u.protocol === 'https:' && BRIDGE_ALLOWED_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function installPageBridge(win: Window = window): PageBridgeState | null {
  if (!isBridgeSupportedLocation(win)) return null;
  const existing = (win as unknown as Record<string, PageBridgeState | undefined>).__haijingToolsBridge;
  if (existing) return existing;

  const state: PageBridgeState = { version: VERSION, state: 'booting' };
  (win as unknown as Record<string, PageBridgeState | undefined>).__haijingToolsBridge = state;

  const log = runtimeLog(win);

  type FfiInvoker = (...args: unknown[]) => Promise<unknown>;
  type FfiBinderLike = { call: (type: number, plugin: string, method: string, args: unknown[], callSite?: Error, raw?: boolean) => Promise<unknown> };

  /** Resolve an invoker for one method from Millennium's official SDK/binder (never rebinds globals). */
  const resolveInvoker = (methodName: string): FfiInvoker | null => {
    const api = (win as unknown as { MILLENNIUM_API?: { ffi?: (plugin: string, method: string) => FfiInvoker } }).MILLENNIUM_API;
    if (api && typeof api.ffi === 'function') {
      try {
        const fn = api.ffi(PLUGIN_NAME, methodName);
        if (typeof fn === 'function') return (...args: unknown[]) => Promise.resolve(fn(...args));
      } catch { /* fall through to binder instance */ }
    }
    const binder = (win as unknown as Record<string, FfiBinderLike | undefined>)[FFI_BINDER_PROP];
    if (binder && typeof binder.call === 'function') {
      return (...args: unknown[]) => Promise.resolve(binder.call(0, PLUGIN_NAME, methodName, args, undefined, true));
    }
    return null;
  };

  function waitForInvoker(methodName: string, waitMs: number): Promise<FfiInvoker> {
    return new Promise<FfiInvoker>((resolve, reject) => {
      const deadline = Date.now() + Math.max(0, waitMs);
      const poll = () => {
        const invoker = resolveInvoker(methodName);
        if (invoker) { resolve(invoker); return; }
        if (Date.now() >= deadline) {
          reject(new Error('Millennium FFI SDK not available in page world for ' + methodName));
          return;
        }
        win.setTimeout(poll, 150);
      };
      poll();
    });
  }

  function callBackend(methodName: string, argumentList: unknown[], timeoutMs = 120000): Promise<unknown> {
    const budget = Math.max(1000, timeoutMs);
    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const timer = win.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('RPC timeout: ' + methodName));
      }, budget);
      waitForInvoker(methodName, Math.min(30000, budget - 100))
        .then(invoker => {
          if (settled) return;
          void invoker(...argumentList).then(
            value => {
              if (settled) return;
              settled = true;
              win.clearTimeout(timer);
              resolve(value === undefined ? null : value);
            },
            error => {
              if (settled) return;
              settled = true;
              win.clearTimeout(timer);
              reject(error instanceof Error ? error : new Error(String(error)));
            },
          );
        })
        .catch(error => {
          if (settled) return;
          settled = true;
          win.clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        });
    });
  }

  const parseIfString = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value; }
  };

  const translateBatch = (texts: string[], provider?: string): Promise<unknown> =>
    callBackend('translateTexts', [JSON.stringify({ texts, provider: provider || 'auto' })]).then(parseIfString);

  const translate = (text: string): Promise<unknown> =>
    translateBatch([text], 'auto').then(raw => {
      const obj = parseIfString(raw) as { items?: unknown[] } | null;
      if (obj && Array.isArray(obj.items) && obj.items.length) return obj.items[0];
      return obj;
    });

  log.attachSaver(payload => callBackend('appendRuntimeLog', [payload], 30000));

  let started = false;
  const startWhenBodyReady = () => {
    if (started || state.state === 'stopped') return;
    if (!win.document.body) {
      win.setTimeout(startWhenBodyReady, 100);
      return;
    }
    started = true;
    state.state = 'ready';
    state.callBackend = callBackend;
    const stopWatcher = watchSteamDocument(win.document, {
      translate,
      translateBatch,
      clearCache: () => callBackend('clearTranslationCache', []),
      importDictionary: payload => callBackend('importDictionary', [payload]),
      prepareOffline: () => callBackend('prepareOffline', [], 120000),
      version: VERSION,
      log,
    });
    state.stop = () => {
      state.state = 'stopped';
      stopWatcher();
      log.detachSaver();
    };
    log.info('bridge.page_start', `version=${VERSION} host=${win.location.hostname}`);
    // Persist boot diagnostics promptly so a missing UI is still visible in haijing-tools.log.
    win.setTimeout(() => { void log.flush(); }, 1200);
  };

  if (win.document.readyState === 'loading') {
    win.document.addEventListener('DOMContentLoaded', startWhenBodyReady, { once: true });
    // Fallback if DOMContentLoaded was already missed in an unusual embed.
    win.setTimeout(startWhenBodyReady, 3000);
  } else {
    startWhenBodyReady();
  }

  return state;
}
