import { PAGE_BUNDLE } from './pageBundle';
import { VERSION } from '../webview/translator';

// Kept in sync with BRIDGE_ALLOWED_HOSTS in webview/pageBridge.ts.
const BRIDGE_ALLOWED_HOSTS = new Set(['steamcommunity.com', 'store.steampowered.com']);

type CdpLike = {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
};

type LogLike = {
  info(event: string, detail?: unknown): void;
  warn(event: string, detail?: unknown): void;
  error(event: string, detail?: unknown): void;
};

type AttachedEntry = {
  sessionId: string;
  scriptId?: string;
  url: string;
  lastHeartbeat: number;
  lastErrorAt: number;
  loggedAttach?: boolean;
};

export type PageBridgeHostOptions = {
  cdp?: CdpLike | null;
  log: LogLike;
  intervalMs?: number;
};

export function isBridgeTargetUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && BRIDGE_ALLOWED_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function isDeadSessionError(error: unknown): boolean {
  const msg = String((error as { message?: unknown })?.message ?? error ?? '');
  return /No session with given id|Session with given id not found|Session closed|Target closed|Session with given id does not belong|session_id/i.test(msg)
    || /No target with given id|Target doesn't exist/i.test(msg);
}

/**
 * Injects PAGE_BUNDLE into the MAIN world of Steam community/store pages via CDP.
 *
 * - Uses `Page.addScriptToEvaluateOnNewDocument` (no `worldName` → main world) so full navigations
 *   and SPA reloads keep the bridge alive without any refresh or user action.
 * - Deliberately NEVER calls `Runtime.addBinding` (nor `Runtime.enable`): Millennium has already
 *   bound `__private_millennium_ffi_do_not_use__` on its own session. Registering the same binding
 *   name on an extra session makes Chromium deliver every `Runtime.bindingCalled` event to all
 *   bound sessions, executing Lua methods twice and corrupting responses. `Page.*` and
 *   `Runtime.evaluate` work without either call.
 * - Verifies periodically via a tiny `Runtime.evaluate` probe and re-attaches on dead sessions.
 */
export function startPageBridgeHost(options: PageBridgeHostOptions): { scanOnce: () => Promise<void>; stop: () => void } {
  const { log } = options;
  const intervalMs = options.intervalMs ?? 2500;
  const entries = new Map<string, AttachedEntry>(); // key: targetId
  const targetUrls = new Map<string, string>(); // last known url for logging cleanup
  let stopped = false;
  let scanning = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> => {
    if (!options.cdp || typeof options.cdp.send !== 'function') {
      return Promise.reject(new Error('CDP bridge unavailable'));
    }
    return options.cdp.send(method, params, sessionId);
  };

  const shortUrl = (raw: string): string => {
    try {
      const u = new URL(raw);
      return u.hostname + u.pathname;
    } catch { return 'unknown'; }
  };

  const attachAndInject = async (targetId: string, url: string): Promise<void> => {
    const prev = entries.get(targetId);
    if (prev) {
      try { await send('Target.detachFromTarget', { sessionId: prev.sessionId }); } catch { /* already gone */ }
      entries.delete(targetId);
    }

    const attachRes = (await send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId?: string };
    const sessionId = attachRes?.sessionId;
    if (!sessionId) throw new Error('attachToTarget returned no sessionId');

    // Track partial session so errors mid-way can clean up.
    const entry: AttachedEntry = { sessionId, url, lastHeartbeat: Date.now(), lastErrorAt: 0 };
    entries.set(targetId, entry);
    try {
      try { await send('Page.enable', {}, sessionId); } catch { /* optional */ }

      const addRes = (await send('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_BUNDLE }, sessionId)) as { identifier?: string };
      entry.scriptId = addRes?.identifier;
      await send('Runtime.evaluate', { expression: PAGE_BUNDLE, returnByValue: false }, sessionId);
      entry.lastHeartbeat = Date.now();
      if (!entry.loggedAttach) {
        entry.loggedAttach = true;
        log.info('bridge.attach', `version=${VERSION} url=${shortUrl(url)}`);
      }
    } catch (error) {
      entries.delete(targetId);
      try { await send('Target.detachFromTarget', { sessionId }); } catch { /* ignore */ }
      throw error;
    }
  };

  const probeOrHeal = async (targetId: string, entry: AttachedEntry): Promise<void> => {
    const now = Date.now();
    if (now - entry.lastHeartbeat < 5000) return;
    entry.lastHeartbeat = now;
    try {
      const res = (await send('Runtime.evaluate', {
        expression: '!!(window.__haijingToolsBridge && window.__haijingToolsBridge.version)',
        returnByValue: true,
      }, entry.sessionId)) as { result?: { value?: unknown } } | undefined;
      // Unwrap possible nested CDP response shapes defensively.
      const value = res && 'result' in res && res.result && typeof res.result === 'object' && 'value' in res.result
        ? res.result.value
        : (res as { value?: unknown } | undefined)?.value;
      if (value === false) {
        log.warn('bridge.reinject', `url=${shortUrl(entry.url)}`);
        await send('Runtime.evaluate', { expression: PAGE_BUNDLE, returnByValue: false }, entry.sessionId);
        entry.lastHeartbeat = Date.now();
      }
    } catch (error) {
      entries.delete(targetId);
      if (isDeadSessionError(error)) {
        // Target navigated away or closed; next scan will re-attach if still present.
        log.info('bridge.session_reset', `url=${shortUrl(entry.url)}`);
        return;
      }
      log.warn('bridge.probe_failed', String((error as Error)?.message ?? error).slice(0, 120));
    }
  };

  const scanOnce = async (): Promise<void> => {
    if (stopped || scanning) return;
    scanning = true;
    try {
      const listRes = (await send('Target.getTargets')) as { targetInfos?: Array<{ targetId?: string; type?: string; url?: string }> } | undefined;
      const infos = Array.isArray(listRes?.targetInfos) ? listRes!.targetInfos! : [];
      const livePageIds = new Set<string>();
      const wanted = new Map<string, string>();

      for (const info of infos) {
        if (!info || info.type !== 'page' || !info.targetId) continue;
        livePageIds.add(info.targetId);
        targetUrls.set(info.targetId, info.url ?? '');
        if (isBridgeTargetUrl(info.url)) wanted.set(info.targetId, info.url as string);
      }

      for (const targetId of [...entries.keys()]) {
        if (!livePageIds.has(targetId)) {
          const gone = entries.get(targetId);
          entries.delete(targetId);
          if (gone?.sessionId) void send('Target.detachFromTarget', { sessionId: gone.sessionId }).catch(() => {});
          log.info('bridge.target_closed', shortUrl(targetUrls.get(targetId) ?? ''));
        }
      }

      // First pass: attach/inject missing targets.
      for (const [targetId, url] of wanted) {
        if (stopped) return;
        if (entries.has(targetId)) continue;
        try {
          await attachAndInject(targetId, url);
        } catch (error) {
          const entry = entries.get(targetId);
          if (entry) entry.lastErrorAt = Date.now();
          log.warn('bridge.inject_failed', `${shortUrl(url)} reason=${String((error as Error)?.message ?? error).slice(0, 120)}`);
          // Rate-limit broken targets to one retry per 15s without stalling other targets.
          entries.set(targetId, { sessionId: '', url, lastHeartbeat: 0, lastErrorAt: Date.now() });
        }
      }

      // Second pass: heartbeat/self-heal existing healthy entries, retry throttled failures.
      for (const [targetId, url] of wanted) {
        if (stopped) return;
        const entry = entries.get(targetId);
        if (!entry) continue;
        if (!entry.sessionId) {
          if (Date.now() - entry.lastErrorAt >= 15000) {
            entries.delete(targetId);
            try { await attachAndInject(targetId, url); } catch { /* will be logged next cycle */ }
          }
          continue;
        }
        await probeOrHeal(targetId, entry);
      }
    } catch (error) {
      log.warn('bridge.scan_failed', String((error as Error)?.message ?? error).slice(0, 120));
    } finally {
      scanning = false;
    }
  };

  if (!options.cdp || typeof options.cdp.send !== 'function') {
    log.error('bridge.no_cdp', 'ChromeDevToolsProtocol unavailable in frontend context');
  } else {
    log.info('bridge.host_start', `version=${VERSION}`);
  }


  void scanOnce();
  timer = setInterval(() => { void scanOnce(); }, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
    for (const entry of entries.values()) {
      if (entry.sessionId) void send('Target.detachFromTarget', { sessionId: entry.sessionId }).catch(() => {});
    }
    entries.clear();
  };

  return { scanOnce, stop };
}
