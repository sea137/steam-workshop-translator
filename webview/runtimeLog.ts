export type RuntimeLogLevel = 'info' | 'warn' | 'error';
export type RuntimeLogEntry = { time: string; level: RuntimeLogLevel; event: string; detail: string };

const STORAGE_KEY = 'swt.runtime-log.v1';
const MAX_ENTRIES = 300;
const MAX_DETAIL = 500;
const FLUSH_DELAY = 4000;
const MAX_FLUSH_FAILURES = 3;
/** Must stay below backend `appendRuntimeLog`'s 20000-byte payload limit (UTF-8). */
const MAX_FLUSH_BYTES = 16000;

const utf8Length = (text: string): number => {
  const Encoder = (globalThis as { TextEncoder?: new () => { encode(input: string): { length: number } } }).TextEncoder;
  return Encoder ? new Encoder().encode(text).length : text.length * 3;
};

const logs = new WeakMap<Window, RuntimeLog>();

/** Keep diagnostics readable and free of obvious personal data. Never pass page text or translations here. */
export function sanitizeLogDetail(value: unknown): string {
  let text = typeof value === 'string' ? value
    : value instanceof Error ? value.message
    : value && typeof value === 'object' && 'message' in value ? String((value as { message: unknown }).message)
    : value == null ? '' : String(value);
  text = text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  text = text.replace(/[A-Za-z]:\\Users\\[^\\\s]+/gi, 'C:\\Users\\<user>');
  text = text.replace(/\/Users\/[^/\s]+/g, '/Users/<user>');
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>');
  text = text.replace(/((?:token|password|passwd|secret|cookie|authorization)\s*[=:]\s*)[^\s&;]+/gi, '$1<redacted>');
  text = text.replace(/\b(?:Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, 'Bearer <redacted>');
  return text.length > MAX_DETAIL ? text.slice(0, MAX_DETAIL) + '…' : text;
}

/** Host + path only: no query strings, fragments, page titles or article text. */
export function pageLocation(doc: Document): string {
  try {
    const url = new URL(doc.URL);
    return `${url.hostname}${url.pathname}`;
  } catch { return 'unknown'; }
}

export function formatLogEntry(entry: RuntimeLogEntry): string {
  return `${entry.time} [${entry.level.toUpperCase()}] ${entry.event}${entry.detail ? ' ' + entry.detail : ''}`;
}

function validEntry(value: unknown): value is RuntimeLogEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<RuntimeLogEntry>;
  return typeof entry.time === 'string' && (entry.level === 'info' || entry.level === 'warn' || entry.level === 'error') &&
    typeof entry.event === 'string' && typeof entry.detail === 'string';
}

export class RuntimeLog {
  private memory: RuntimeLogEntry[] = [];
  private listeners = new Set<() => void>();
  private pending: RuntimeLogEntry[] = [];
  private saver?: (payload: string) => Promise<unknown>;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private flushing = false;
  private flushFailures = 0;

  constructor(private readonly win: Window) {
    this.load();
  }

  private load(): RuntimeLogEntry[] {
    try {
      const raw = this.win.localStorage?.getItem(STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) this.memory = parsed.filter(validEntry).slice(-MAX_ENTRIES);
      }
    } catch { /* localStorage unavailable: keep the in-memory ring */ }
    return this.memory;
  }

  private persist() {
    try { this.win.localStorage?.setItem(STORAGE_KEY, JSON.stringify(this.memory)); } catch { /* quota or disabled */ }
  }

  private append(level: RuntimeLogLevel, event: string, detail?: unknown) {
    // Re-read so two Steam webviews sharing an origin do not drop each other's entries.
    this.load();
    const entry: RuntimeLogEntry = {
      time: new Date().toISOString(), level, event: sanitizeLogDetail(event), detail: sanitizeLogDetail(detail ?? ''),
    };
    this.memory = [...this.memory, entry].slice(-MAX_ENTRIES);
    this.persist();
    this.pending = [...this.pending, entry].slice(-100);
    this.listeners.forEach(listener => { try { listener(); } catch { /* UI listener */ } });
    this.scheduleFlush();
  }

  info(event: string, detail?: unknown) { this.append('info', event, detail); }
  warn(event: string, detail?: unknown) { this.append('warn', event, detail); }
  error(event: string, detail?: unknown) { this.append('error', event, detail); }

  entries(): RuntimeLogEntry[] { return [...this.load()]; }
  count(): number { return this.load().length; }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  exportText(version: string, location: string): string {
    const header = [
      '海京Tools 运行日志',
      `版本：${version}`,
      `导出时间：${new Date().toISOString()}`,
      `页面：${sanitizeLogDetail(location)}`,
      '说明：仅包含运行事件与错误摘要，不记录原文、译文、账号、Cookie 或密钥。发送前仍请自行检查。',
      '---',
    ];
    return [...header, ...this.entries().map(formatLogEntry)].join('\n') + '\n';
  }

  clear() {
    this.memory = [];
    this.pending = [];
    this.persist();
    this.listeners.forEach(listener => { try { listener(); } catch { /* UI listener */ } });
  }

  /** Periodically mirror entries to the plugin's log file so a missing panel can still be diagnosed. */
  attachSaver(saver: (payload: string) => Promise<unknown>) {
    this.saver = saver;
    this.flushFailures = 0;
    this.scheduleFlush();
  }

  private scheduleFlush(delay = FLUSH_DELAY) {
    if (!this.saver || !this.pending.length || this.flushTimer !== undefined || this.flushFailures >= MAX_FLUSH_FAILURES) return;
    const timer = setTimeout(() => { this.flushTimer = undefined; void this.flush(); }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.flushTimer = timer;
  }

  async flush(): Promise<void> {
    if (!this.saver || !this.pending.length || this.flushing || this.flushFailures >= MAX_FLUSH_FAILURES) return;
    this.flushing = true;
    const batch = this.pending.splice(0, this.pending.length);
    // The backend rejects payloads over 20000 bytes, so split large batches into several calls.
    const chunks: string[] = [];
    let current = '';
    for (const entry of batch) {
      const line = formatLogEntry(entry) + '\n';
      if (current && utf8Length(current + line) > MAX_FLUSH_BYTES) { chunks.push(current); current = ''; }
      current += line;
    }
    if (current) chunks.push(current);
    let sent = 0;
    try {
      for (const chunk of chunks) {
        const response = await this.saver(chunk);
        // The Lua backend reports rejected payloads as {ok:false} without throwing.
        if (typeof response === 'string' && response.includes('"ok":false')) throw new Error('log payload rejected');
        if (response && typeof response === 'object' && (response as { ok?: unknown }).ok === false) throw new Error('log payload rejected');
        sent++;
      }
      this.flushFailures = 0;
    } catch {
      this.flushFailures++;
      // Keep the entries that were not written yet; entries already saved stay saved.
      const written = new Set(batch.slice(0, sent));
      this.pending = [...batch.filter(entry => !written.has(entry)), ...this.pending].slice(-100);
      if (this.flushFailures < MAX_FLUSH_FAILURES) this.scheduleFlush(10000);
    } finally {
      this.flushing = false;
    }
  }

  detachSaver() {
    this.saver = undefined;
    if (this.flushTimer !== undefined) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
  }
}

export function runtimeLog(win: Window): RuntimeLog {
  let log = logs.get(win);
  if (!log) { log = new RuntimeLog(win); logs.set(win, log); }
  return log;
}
