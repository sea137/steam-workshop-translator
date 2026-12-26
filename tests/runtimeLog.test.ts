import { test, expect } from 'bun:test';
import { Window } from 'happy-dom';
import { formatLogEntry, pageLocation, runtimeLog, sanitizeLogDetail } from '../webview/runtimeLog';

const page = (url = 'https://steamcommunity.com/app/294100/workshop/?id=1#secret') => {
  const w = new Window({ url });
  return w;
};

test('sanitizeLogDetail strips line breaks, user paths, emails and secrets', () => {
  expect(sanitizeLogDetail('C:\\Users\\alice\\AppData\\Roaming\nline2')).toBe('C:\\Users\\<user>\\AppData\\Roaming line2');
  expect(sanitizeLogDetail('/Users/bob/Library/foo')).toBe('/Users/<user>/Library/foo');
  expect(sanitizeLogDetail('mail me at bob@example.com please')).toBe('mail me at <email> please');
  expect(sanitizeLogDetail('token=abc123&x=1')).toBe('token=<redacted>&x=1');
  expect(sanitizeLogDetail('Authorization: Bearer abc.def.ghi')).toContain('<redacted>');
  expect(sanitizeLogDetail('x'.repeat(600)).length).toBe(501);
  expect(sanitizeLogDetail(null)).toBe('');
  expect(sanitizeLogDetail({ message: 'boom' })).toBe('boom');
});

test('pageLocation keeps only host and path', () => {
  expect(pageLocation(page().document as any)).toBe('steamcommunity.com/app/294100/workshop/');
});

test('runtimeLog records events, persists them and exports a readable header', async () => {
  const w = page();
  const log = runtimeLog(w as any);
  log.info('panel.mount', 'version=0.4.0 url=steamcommunity.com/app/1/workshop/');
  log.warn('panel.repair', 'hidden');
  log.error('translate.failed', new Error('network down'));
  const entries = log.entries();
  expect(entries.length).toBe(3);
  expect(entries[2].level).toBe('error');
  expect(entries[2].detail).toBe('network down');
  expect(entries[0].time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(formatLogEntry(entries[1])).toContain('[WARN] panel.repair hidden');
  // Persisted in localStorage and restored by a fresh window with the same storage.
  const raw = w.localStorage.getItem('swt.runtime-log.v1')!;
  expect(raw).toContain('panel.mount');
  const exported = log.exportText('0.4.0', 'steamcommunity.com/app/1/workshop/');
  expect(exported).toContain('版本：0.4.0');
  expect(exported).toContain('不记录原文、译文、账号、Cookie 或密钥');
  expect(exported).toContain('panel.mount');
  expect(exported).toContain('translate.failed network down');
  // Clearing removes everything.
  log.clear();
  expect(log.entries().length).toBe(0);
  expect(log.exportText('0.4.0', 'x')).toContain('---');
});

test('runtimeLog ring keeps only the newest 300 entries', () => {
  const w = page();
  const log = runtimeLog(w as any);
  for (let i = 0; i < 305; i++) log.info('tick', String(i));
  const entries = log.entries();
  expect(entries.length).toBe(300);
  expect(entries[0].detail).toBe('5');
  expect(entries.at(-1)!.detail).toBe('304');
});

test('runtimeLog flushes pending entries to the saver once and backs off on failure', async () => {
  const w = page();
  const log = runtimeLog(w as any);
  log.clear();
  const payloads: string[] = [];
  let fail = true;
  log.attachSaver(async payload => { if (fail) throw new Error('backend down'); payloads.push(payload); });
  log.info('one', 'first');
  log.info('two', 'second');
  // First flush fails and restores pending entries.
  await log.flush();
  expect(payloads.length).toBe(0);
  fail = false;
  await log.flush();
  expect(payloads.length).toBe(1);
  expect(payloads[0]).toContain('one first');
  expect(payloads[0]).toContain('two second');
  // Nothing pending: a second flush is a no-op.
  await log.flush();
  expect(payloads.length).toBe(1);
  log.detachSaver();
});

test('runtimeLog listeners are notified on append and clear', () => {
  const w = page();
  const log = runtimeLog(w as any);
  log.clear();
  let calls = 0;
  const stop = log.onChange(() => calls++);
  log.info('a', 'b');
  expect(calls).toBe(1);
  log.clear();
  expect(calls).toBe(2);
  stop();
  log.info('c', 'd');
  expect(calls).toBe(2);
});

test('runtimeLog splits large flushes under the backend byte limit and keeps unsent entries on failure', async () => {
  const w = page();
  const log = runtimeLog(w as any);
  log.clear();
  const payloads: string[] = [];
  let reject = false;
  log.attachSaver(async payload => {
    if (reject) throw new Error('backend down');
    payloads.push(payload);
    return JSON.stringify({ ok: true });
  });
  // Keep below the 100-entry pending window; each line is still ~1.5 KB in UTF-8.
  for (let i = 0; i < 60; i++) log.info('bulk', `${i} ` + '中'.repeat(200));
  await log.flush();
  expect(payloads.length).toBeGreaterThan(1);
  for (const p of payloads) expect(new TextEncoder().encode(p).length).toBeLessThanOrEqual(20000);
  expect(payloads.join('')).toContain('bulk 0 ');
  expect(payloads.join('')).toContain('bulk 59 ');
  // Backend {ok:false} is treated as failure and entries are kept for retry.
  log.clear();
  log.info('retry.me', 'detail');
  let ok = false;
  const attempts: string[] = [];
  const saved: string[] = [];
  log.attachSaver(async payload => {
    attempts.push(payload);
    if (ok) saved.push(payload);
    return JSON.stringify(ok ? { ok: true } : { ok: false, error: 'log payload invalid' });
  });
  await log.flush();
  expect(attempts.length).toBe(1);
  expect(saved.length).toBe(0); // rejected payload never counts as saved
  ok = true;
  await log.flush();
  expect(attempts.length).toBe(2);
  expect(saved.length).toBe(1);
  expect(saved[0]).toContain('retry.me detail');
  log.detachSaver();
});
