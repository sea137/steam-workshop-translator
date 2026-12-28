import { queueRequest } from './requestQueue';
import { keepReadingPosition, readingDistance } from './readingPosition';
import { formatLogEntry, pageLocation, runtimeLog, RuntimeLog, sanitizeLogDetail } from './runtimeLog';
import { classMapListOf, collectSteamClasses } from './steamClasses';
// Millennium may decode a backend JSON string before passing it to WebKit.
export type Translate = (text: string) => Promise<unknown>;
export type TranslateBatch = (texts: string[], provider?: string) => Promise<unknown>;
export const VERSION = '0.4.2';
type Tools = { importDictionary: (payload: string) => Promise<unknown>; prepareOffline?: () => Promise<unknown>; log?: RuntimeLog; classMapList?: unknown; openReader?: () => void };
export type TranslatorHandle = (() => void) & { repair?: () => boolean; show?: () => void };

/** Module-scoped Steam class hashes (fallback + current classMapList) for one semantic group. */
function steamGroup(doc: Document, classes: unknown, group: string): Record<string, string> {
  return collectSteamClasses(classes ?? classMapListOf(doc), group);
}
const esc = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '\\$&');
/**
 * Selector list for the semantic keys of a group. Each key contributes its
 * stable semantic name (used by classic Steam pages and tests) and its hashed
 * CSS-module name for the current client build, e.g. `.PartnerEvent,.mODD0iSWLEQ-`.
 */
const groupSelector = (doc: Document, classes: unknown, group: string, keys: string[]) => {
  const map = steamGroup(doc, classes, group);
  const out: string[] = [];
  for (const key of keys) {
    if (/^[A-Za-z_][\w-]*$/.test(key)) out.push(`.${key}`);
    if (map[key]) out.push(`.${esc(map[key])}`);
  }
  return [...new Set(out)].join(',');
};
const bodySelector = (doc: Document, classes: unknown) => {
  const map = steamGroup(doc, classes, 'events');
  const feed = steamGroup(doc, classes, 'feed');
  // library event page (module events) + 新情报速递 details (module feed) + classic names
  return ['.EventDetailsBody', '.eventdetails_body', ...new Set([map.EventDetailsBody, feed.EventDetailsBody].filter(Boolean).map(h => `.${esc(h)}`))].join(',');
};
const SOURCES: Record<string, string> = { offline: '本地模型', auto: '自动切换', google: 'Google', mymemory: 'MyMemory', dictionary: '本地词库' };
const OWN = '[data-swt-owned]';
const PREFS = 'swt.preferences.v1';
const ARTICLE = '.EventDetailsBody,.eventdetails_body,.announcement_body,.changeLogBody,.workshopAnnouncement';
// Containers whose text is made of paragraphs that should be translated (and
// can fail/retry) independently instead of as one monolithic block.
const paragraphedSelector = (doc: Document, classes: unknown) => {
  const events = steamGroup(doc, classes, 'events');
  const feed = steamGroup(doc, classes, 'feed');
  const hashes = [...new Set([events.EventDetailsBody, feed.EventDetailsBody].filter(Boolean).map(h => `.${esc(h)}`))];
  return [ARTICLE, ...hashes, '.workshopItemDescription', '.workshopItemPreviewDescription',
    '.workshopItemShortDescription', '.workshopItemCollectionDescription'].join(',');
};
const SEGMENT = '[data-swt-segment]';
// 新情报速递 feed rows: the summary snippet and the card title are the only
// user-content text on a card (type badge, game name and time are left alone).
const FEED_TEXT_KEYS = ['EventSummaryText', 'PartnerEventRowCapsule_TextTitle'];
const feedTextSelector = (doc: Document, classes: unknown) => groupSelector(doc, classes, 'feed', FEED_TEXT_KEYS);

function hiddenStyle(style: CSSStyleDeclaration | undefined | null): boolean {
  return style?.display === 'none' || style?.visibility === 'hidden';
}

function visible(element: Element): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (current.hasAttribute('hidden') || current.getAttribute('aria-hidden') === 'true'
      || hiddenStyle(element.ownerDocument.defaultView?.getComputedStyle(current))) return false;
  }
  return true;
}

function libraryArticle(doc: Document, classes?: unknown): Element | undefined {
  if (new URL(doc.URL).hostname !== 'steamloopback.host') return undefined;
  const height = doc.defaultView!.innerHeight;
  // Library event pages (module events) and 新情报速递 detail cards (module feed)
  // both use EventDetailsBody, with different hashes. Treat visible detail bodies
  // as one pool and pick the card with the largest visible overlap; preloaded
  // previous/next articles stay untouched.
  const bodies = doc.querySelectorAll(bodySelector(doc, classes));
  const cards: Element[] = [];
  const cardSelector = [groupSelector(doc, classes, 'events', ['PartnerEvent']),
    groupSelector(doc, classes, 'feed', ['PartnerEvent'])].join(',');
  for (const body of bodies) {
    if (!visible(body)) continue;
    const card = body.closest(cardSelector) || body;
    if (!cards.includes(card)) cards.push(card);
  }
  return cards.sort((a, b) => {
    const score = (el: Element) => {
      const r = el.getBoundingClientRect();
      return Math.max(0, Math.min(r.bottom, height) - Math.max(r.top, 0));
    };
    return score(b) - score(a);
  })[0];
}

/** Visible 新情报速递 feed cards (summary snippets and titles) on the library page. */
function feedCards(doc: Document, classes?: unknown): Element[] {
  if (new URL(doc.URL).hostname !== 'steamloopback.host') return [];
  const selector = feedTextSelector(doc, classes);
  if (!selector) return [];
  const found: Element[] = [];
  for (const el of doc.querySelectorAll(selector)) {
    if (el.closest(OWN) || !visible(el)) continue;
    const text = (el.textContent || '').trim();
    if (!text || text.length > 1200) continue;
    found.push(el);
  }
  return found;
}

/** Move the original nodes, preserving link handlers and Steam's markup. */
function prepareParagraphs(doc: Document, wrappers: Set<Element>, classes?: unknown) {
  const blocks = /^(P|DIV|H[1-6]|LI|UL|OL|BLOCKQUOTE|SECTION|ARTICLE|TABLE|THEAD|TBODY|TR|TD|TH|FIGURE|FIGCAPTION|HR|PRE)$/;
  const visit = (parent: Element) => {
    let group: Node[] = [];
    const flush = () => {
      if (group.length && group.some(n => /\S/.test(n.textContent || ''))) {
        const span = doc.createElement('span'); span.setAttribute('data-swt-segment', '');
        parent.insertBefore(span, group[0]); group.forEach(n => span.append(n)); wrappers.add(span);
      }
      group = [];
    };
    for (const node of [...parent.childNodes]) {
      const el = node.nodeType === 1 ? node as Element : undefined;
      if (el?.matches(`${OWN},${SEGMENT},script,style,textarea,code,pre,button,input,select`)) { flush(); continue; }
      if (el?.tagName === 'BR') { flush(); continue; }
      if (el && blocks.test(el.tagName)) { flush(); visit(el); }
      else group.push(node);
    }
    flush();
  };
  const selector = paragraphedSelector(doc, classes);
  const activeRoots: Element[] = [];
  doc.querySelectorAll(selector).forEach(root => {
    if (!root.parentElement?.closest(selector)) activeRoots.push(root);
  });
  if (!activeRoots.length) return;
  const active = libraryArticle(doc, classes);
  // An element can carry two hashed classes from different modules (Event body
  // hashes from both event modules); querySelectorAll yields it once, but make
  // sure nested roots under another selected root are skipped in the visit loop.
  for (const root of activeRoots) {
    if (active && !active.contains(root) && active !== root) continue;
    if (activeRoots.some(other => other !== root && other.contains(root))) continue;
    visit(root);
  }
}

function unwrapParagraphs(wrappers: Set<Element>) {
  wrappers.forEach(el => el.replaceWith(...el.childNodes)); wrappers.clear();
}
// Classic Steam controls have stable names; current React carousel arrows are
// small icon buttons with hashed classes, so inspect those semantically below.
const PAGING = '.pagebtn,.workshop_paging_controls,.workshopBrowsePagingControls,.slider_button,[class*="paging"],[class*="Paging"],[class*="pagination"],a[rel="next"],a[rel="prev"],[aria-label*="下一"],[aria-label*="上一"],[aria-label*="Next"],[aria-label*="Previous"]';
const PANEL_MARGIN = 24;

export type Box = { left: number; top: number; right: number; bottom: number };

const laidOut = (b: Box) => b.right - b.left > 0 && b.bottom - b.top > 0;
const overlaps = (a: Box, b: Box) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** How far the panel must move up to stop covering a paging control, capped so it stays usable. */
export function panelLift(panel: Box, blockers: Box[], viewportHeight: number): number {
  let lift = 0;
  for (const b of blockers) {
    if (!laidOut(b) || !overlaps(panel, b)) continue; // hidden, unlaid-out, or out of the way
    lift = Math.max(lift, panel.bottom - b.top + 12);
  }
  return lift <= 0 ? 0 : Math.min(lift, Math.max(0, Math.round(viewportHeight * 0.55)));
}

function userError(error: unknown): string {
  const raw = typeof error === 'string' ? error : error && typeof error === 'object' && 'message' in error
    ? String(error.message) : '';
  if (/RPC.*timeout|timed?\s*out|timeout/i.test(raw))
    return '翻译等待超时，已保留完成的结果。建议优先选择「本地模型」；若持续出现，请重启 Steam 和离线翻译服务。';
  if (/429|too many requests|rate.?limit/i.test(raw) && !/[\u4e00-\u9fff]/.test(raw))
    return '翻译服务暂时限流，请稍后重试，或切换到本地模型。';
  if (/RPC|child.*(?:exit|crash)|backend.*(?:unavailable|not.*running)|Millennium Error/i.test(raw))
    return '翻译插件后端暂未响应，请重启 Steam 后再试。';
  if (/fetch|network|connection|resolve|SSL|certificate/i.test(raw) && !/[\u4e00-\u9fff]/.test(raw))
    return '翻译服务连接失败，请检查网络，或切换到本地模型。';
  return /[\u4e00-\u9fff]/.test(raw) ? raw : '翻译失败，请稍后重试或切换翻译源。';
}

function responseObject(value: unknown): Record<string, unknown> {
  let payload: unknown = value;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); }
    catch { throw new Error('翻译服务返回格式异常，请稍后重试。'); }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new Error('翻译服务返回格式异常，请稍后重试。');
  return payload as Record<string, unknown>;
}

function translationText(value: unknown): string {
  const response = responseObject(value);
  if (response.ok !== true)
    throw new Error(typeof response.error === 'string' ? response.error : '翻译服务未返回文字。');
  if (typeof response.text !== 'string' || !response.text.trim())
    throw new Error('翻译服务未返回文字。');
  return response.text;
}

export function isWorkshopURL(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'steamcommunity.com' &&
      (/^\/app\/\d+\/workshop(?:\/|$)/.test(u.pathname) ||
       /^\/workshop(?:\/|$)/.test(u.pathname) ||
       /^\/sharedfiles\/filedetails\/?$/.test(u.pathname) ||
       /^\/sharedfiles\/filedetails\/changelog\/\d+\/?$/.test(u.pathname));
  } catch { return false; }
}

export function isSupportedSteamURL(url: string): boolean {
  if (isWorkshopURL(url)) return true;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    if (u.hostname === 'store.steampowered.com') return /^\/news\/app\/\d+(?:\/|$)/.test(u.pathname);
    return u.hostname === 'steamcommunity.com' && (
      /^\/app\/\d+\/(?:news|allnews|announcements|events)(?:\/|$)/.test(u.pathname) ||
      /^\/(?:games|ogg|gid|groups)\/[^/]+\/(?:announcements|events)(?:\/|$)/.test(u.pathname));
  } catch { return false; }
}

/**
 * Resolve a steam:// URL (new Steam library links use `steam://openurl/<url>`)
 * and return the underlying https URL when it is a supported Steam page.
 */
export function resolveSteamURL(raw: string): string | undefined {
  let value = (raw || '').trim();
  const wrapper = /^steam:\/\/openurl(?:_external)?\/(.+)$/i.exec(value);
  if (wrapper) {
    value = wrapper[1];
    try { value = decodeURIComponent(value); } catch { /* keep raw target */ }
  }
  try {
    const url = new URL(value).href;
    return isSupportedSteamURL(url) ? url : undefined;
  } catch { return undefined; }
}

export function isSupportedSteamDocument(doc: Document, classes?: unknown): boolean {
  if (isSupportedSteamURL(doc.URL)) return true;
  try {
    const u = new URL(doc.URL);
    return u.protocol === 'https:' && u.hostname === 'steamloopback.host'
      && (!!libraryArticle(doc, classes) || feedCards(doc, classes).length > 0);
  } catch { return false; }
}

// Iterate Unicode code points so a surrogate pair never splits across requests.
/**
 * Filter out snippets that need no machine translation: pure numbers/symbols and
 * text that is already predominantly Chinese. Chinese posts often embed short
 * Latin fragments such as a mod name ("Rimworld最伟大的mod") or an abbreviation;
 * those are still Chinese and must be skipped. Latin/other-script text whose
 * Chinese characters are only a minority (or absent) is translated as usual.
 * Japanese text with kana is always kept.
 */
export function isTranslatableText(text: string): boolean {
  const source = text.trim();
  if (!/[a-zA-Z\u0370-\u03ff\u0400-\u052f\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f\u3040-\u30ff\uac00-\ud7af]{2}/.test(source)) return false;
  const kana = (source.match(/[\u3040-\u30ff]/g) || []).length;
  if (kana >= 2) return true;
  const han = (source.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinWords: string[] = source.match(/[A-Za-z]{2,}/g) ?? [];
  const latin = latinWords.reduce((n, w) => n + w.length, 0);
  // Chinese-dominant text: measuring in words (not letters) keeps posts like
  // "Rimworld最伟大的mod" or "这个mod的UI很棒" Chinese even when they embed names
  // and abbreviations, while an English sentence that merely quotes a Chinese
  // word still has far more Latin words than Han characters.
  if (han >= 2 && (han >= latinWords.length || han >= latin * 0.8)) return false;
  return true;
}

export function splitText(text: string, limit = 1100): string[] {
  const chars = Array.from(text);
  const parts: string[] = [];
  for (let offset = 0; offset < chars.length;) {
    let end = Math.min(offset + limit, chars.length);
    if (end < chars.length) {
      const tail = chars.slice(offset, end).join('');
      const boundary = Math.max(tail.lastIndexOf('\n'), tail.lastIndexOf('. '), tail.lastIndexOf('。'));
      if (boundary > limit / 2) end = offset + Array.from(tail.slice(0, boundary + 1)).length;
    }
    parts.push(chars.slice(offset, end).join(''));
    offset = end;
  }
  return parts;
}

export function originalText(element: Element): string {
  const clone = element.cloneNode(true) as Element;
  // News cards contain both desktop and mobile summaries. Drop hidden copies.
  const live = [...element.querySelectorAll('*')], copies = [...clone.querySelectorAll('*')];
  live.forEach((node, i) => {
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') { copies[i].remove(); return; }
    // Icon wrappers and inline SVGs have no text to contribute; reading their
    // computed style only to discard nothing was the hottest part of large cards.
    if (!(node.textContent || '').trim()) return;
    const style = element.ownerDocument.defaultView?.getComputedStyle(node);
    if (hiddenStyle(style)) copies[i].remove();
  });
  clone.querySelectorAll(`${OWN},script,style,textarea,pre,code,button,input,select`).forEach(e => e.remove());
  clone.querySelectorAll('br').forEach(e => e.replaceWith('\n'));
  clone.querySelectorAll('p,div,li,h1,h2,h3,h4,blockquote').forEach(e => e.append('\n'));
  return (clone.textContent || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n/g, '\n\n').trim();
}

export function collectTargets(doc: Document, comments = false, classes?: unknown): Element[] {
  const active = libraryArticle(doc, classes);
  const events = steamGroup(doc, classes, 'events');
  const feed = steamGroup(doc, classes, 'feed');
  const hashSelector = (map: Record<string, string>, keys: string[]) =>
    keys.map(k => map[k]).filter(Boolean).map(h => `.${esc(h)}`);
  const selectors = [
    '.workshopItemTitle', '.workshopItemDescription', '.workshopItemPreviewDescription',
    '.workshopItemShortDescription', '.workshopItemCollectionTitle', '.workshopItemCollectionDescription',
    '.eventListingTitle', '.eventListingSummary',
    '.EventDetailsBody', '.eventdetails_body', '.announcement_body', '.announcement_title',
    '.workshopAnnouncement', '.changeLogBody', '.changeLogTitle', '.changeLogRow',
    // Hashed library classes of the current client build.
    ...hashSelector(events, ['EventDetailsBody', 'PartnerEventUpdate', 'EventHeadline',
      'EventDetailsSubTitle', 'EventDescriptionRichField', 'PartnerEventLargeImage_Title',
      'PartnerEventLargeImage_Summary', 'PartnerEventMediumImage_Title', 'PartnerEventMediumImage_Summary']),
    ...hashSelector(feed, ['EventDetailsBody']),
    ...hashSelector(feed, FEED_TEXT_KEYS),
  ];
  if (!isWorkshopURL(doc.URL) && isSupportedSteamURL(doc.URL))
    selectors.push('.apphub_CardContentTitle', '.apphub_CardTextContent', '.apphub_CardContentNews');
  if (comments) selectors.push('.commentthread_comment_text');
  const candidates = new Set<Element>(doc.querySelectorAll([...new Set(selectors)].join(',')));
  const paragraphed = paragraphedSelector(doc, classes);
  doc.querySelectorAll(paragraphed).forEach(root => {
    const segments = root.querySelectorAll(SEGMENT);
    if (segments.length) { candidates.delete(root); segments.forEach(e => candidates.add(e)); }
  });
  // 新情报速递 feed rows: only the summary snippet and the card title.
  feedCards(doc, classes).forEach(e => candidates.add(e));
  // The library's own document title is simply Steam; its article title is in
  // this stable container, alongside short date/category labels.
  const titleSelector = groupSelector(doc, classes, 'events', ['EventDetailTitle']);
  const titleContainers = ['.LibraryEventTitleContainer', ...hashSelector(events, ['LibraryEventTitleContainer'])].join(',');
  doc.querySelectorAll(titleContainers).forEach(container => {
    let best: Element | undefined, bestLength = -1;
    for (const e of container.querySelectorAll('h1,h2,h3,div')) {
      if (e.closest(OWN)) continue;
      // 新情报速递 wraps the headline in EventDetailTitleContainer; its other
      // children are the type/date row and decorative media, which stay untranslated.
      const inner = e.querySelector(titleSelector);
      if (inner && !inner.closest(OWN)) { candidates.add(inner); continue; }
      if (![...e.children].every(c => c.matches(OWN))) continue;
      const length = originalText(e).length;
      if (length > bestLength) { best = e; bestLength = length; }
    }
    if (best) candidates.add(best);
  });
  // Steam's newer React workshop uses hashed classes; item URLs provide a stable seam.
  doc.querySelectorAll<HTMLAnchorElement>('a[href*="/sharedfiles/filedetails/"]').forEach(a => {
    if (a.closest(OWN) || a.querySelector('img,button') || !(a.textContent || '').trim()) return;
    const u = new URL(a.href, doc.URL);
    if (u.hostname !== 'steamcommunity.com' || !/^\/sharedfiles\/filedetails\/$/.test(u.pathname)) return;
    if (u.searchParams.has('id') && a.textContent!.trim().length < 350) candidates.add(a);
  });
  // Semantic card hook observed in the current Steam workshop; inner class
  // names are hashed. The live visibility filter excludes duplicate summaries.
  doc.querySelectorAll('.OtherEvents_EventCtn').forEach(e => candidates.add(e));
  // News/announcement links; the Steam library opens them through
  // `steam://openurl/https://...`, which must be unwrapped before validation.
  doc.querySelectorAll<HTMLAnchorElement>('a[href*="/announcements/detail/"],a[href*="/news/app/"],a[href*="steam://openurl"]').forEach(a => {
    if (a.closest(OWN) || !(a.textContent || '').trim()) return;
    try {
      if (resolveSteamURL(a.getAttribute('href') || '') && a.textContent!.trim().length < 15000) candidates.add(a);
    } catch { /* malformed link */ }
  });
  if (doc.querySelector('.EventDetailsBody,.announcement_body')) {
    // Headlines are plain divs in the live client. Match actual page metadata,
    // avoiding a dependency on the current build's hashed title class.
    const titles = new Set<string>();
    for (const raw of [doc.querySelector<HTMLMetaElement>('meta[property="og:title"]')?.content, doc.title]) {
      const title = raw?.split(' :: ').pop()?.replace(/ - Steam News$/, '').trim();
      if (title) {
        titles.add(title);
        const separator = title.indexOf(' - ');
        if (separator >= 0) titles.add(title.slice(separator + 3));
      }
    }
    if (titles.size) doc.querySelectorAll('h1,h2,h3,[role="heading"],div').forEach(e => {
      if (!e.closest(OWN) && !e.childElementCount && titles.has(e.textContent?.trim() || '')) candidates.add(e);
    });
  }
  // Avoid translating both an anchor and its title container.
  const chosen = [...candidates].filter(e => {
    if (e.closest(OWN)) return false;
    if (active && e !== active && !active.contains(e)) return false;
    if (!visible(e)) return false;
    for (let parent = e.parentElement; parent; parent = parent.parentElement)
      if (candidates.has(parent)) return false;
    return true;
  });
  // Skip already-Chinese snippets, standalone numbers and tiny punctuation cards
  // (e.g. "1234 字" workshop link text) before batches are formed.
  // A link that lives inside another selected text block (a news card paragraph
  // or a feed summary) is redundant: its containing block is translated whole.
  return chosen.filter(e => {
    if (chosen.some(other => other !== e && other.contains(e))) return false;
    return isTranslatableText(originalText(e));
  });
}

// The panel lives in a shadow root so theme CSS cannot restyle or hide its controls.
const PANEL_CSS = `
:host{position:fixed;right:20px;bottom:24px;z-index:2147483647;display:block;width:292px;box-sizing:border-box}
.swt-shell{width:292px;padding:14px;background:#1b2838;color:#c7d5e0;border:1px solid #426378;border-radius:8px;box-shadow:0 6px 24px #0009;font:13px/1.5 'Microsoft YaHei',sans-serif;box-sizing:border-box;max-height:85vh;overflow:auto}
.swt-shell *{box-sizing:border-box} .swt-shell strong{font-size:15px;color:#fff}
.swt-shell button{font:inherit;border:0;border-radius:3px;padding:6px 10px;cursor:pointer;background:#32495f;color:#dce8f2;margin:8px 5px 4px 0}
.swt-shell .swt-primary{background:#156b96;color:white} .swt-shell button:disabled{opacity:.5;cursor:default}
.swt-shell label{display:inline-flex;align-items:center;gap:4px;margin-right:14px;cursor:pointer}
.swt-shell input{margin:0;accent-color:#67c1f5} .swt-shell small{display:block;color:#93a9bb;font-size:11px;margin-top:7px}
.swt-shell [role=status]{margin-top:8px;overflow-wrap:anywhere} .swt-shell .swt-fold{float:right;margin:0;padding:1px 7px}
.swt-shell select{display:block;width:100%;padding:5px;margin:7px 0;background:#243b50;color:#fff;border:1px solid #426378;border-radius:3px;font:inherit}
.swt-shell strong{cursor:move;user-select:none;-webkit-user-select:none}
:host(.swt-folded){width:auto} :host(.swt-folded) .swt-shell{width:auto;padding:7px 10px}
:host(.swt-folded) strong{font-size:13px} .swt-shell .swt-reset{background:#243b50;color:#cfe3f0;margin:6px 0 0}
.swt-shell summary{cursor:pointer;color:#9fd9f4;margin-top:8px} .swt-shell .swt-source{display:block;margin:7px 0 0} .swt-shell [role=status]{white-space:pre-line}
`;
const PAGE_CSS = `
.swt-failure{display:block!important;color:#f2bb80!important;white-space:pre-wrap;line-height:1.6;margin-top:5px;padding:4px 6px;border-left:2px solid #b98b49;background:#14222d80}.swt-failure button{cursor:pointer;margin-left:6px}
.swt-translation{display:block!important;white-space:pre-wrap;color:#9fd9f4!important;font-size:13px!important;font-weight:normal!important;line-height:1.6!important;overflow-wrap:anywhere;max-height:none!important;margin-top:5px;padding:4px 6px;border-left:2px solid #4994b9;background:#14222d80}
.swt-translation:before{content:attr(data-swt-label);color:#76abc7;font-size:11px} .swt-error{color:#f2bb80!important}
[data-swt-host]{height:auto!important;max-height:none!important;overflow:visible!important;white-space:normal!important}
`;

export function mountTranslator(doc: Document, translate: Translate, clearCache: () => Promise<unknown>, translateBatch?: TranslateBatch, tools?: Tools): TranslatorHandle {
  const win = doc.defaultView!;
  const log = tools?.log ?? runtimeLog(win);
  const existing = doc.querySelector('#swt-panel');
  if (existing) {
    // A stale node with our id but no mounted UI (for example left by a theme) is replaced.
    if ((existing as HTMLElement).shadowRoot) return () => {};
    log.warn('panel.stale_host', 'existing #swt-panel without shadow UI removed before mount');
    existing.remove();
  }
  log.info('panel.mount', `version=${VERSION} url=${pageLocation(doc)}`);
  let prefs: { auto: boolean; comments: boolean; provider: string; introSeen?: boolean; folded?: boolean; panel?: { x: number; y: number } } =
    { auto: false, comments: false, provider: 'auto' };
  try { prefs = { ...prefs, ...JSON.parse(win.localStorage.getItem(PREFS) || '{}') }; } catch {}
  if (!Object.prototype.hasOwnProperty.call(SOURCES, prefs.provider)) prefs.provider = 'auto';
  const save = () => { try { win.localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch {} };
  const pageStyle = doc.createElement('style'); pageStyle.dataset.swtOwned = ''; pageStyle.textContent = PAGE_CSS;
  doc.head.append(pageStyle);
  const panel = doc.createElement('aside'); panel.id = 'swt-panel'; panel.dataset.swtOwned = '';
  panel.setAttribute('aria-label', '海京翻译工具');
  const shadow = typeof panel.attachShadow === 'function' ? panel.attachShadow({ mode: 'open' }) : undefined;
  const root: ParentNode = shadow ?? panel;
  // DOM helpers shared by the mount logic and the self-repair hook (which runs after a theme
  // may have moved or replaced nodes).
  const panelParts = () => {
    const scope: ParentNode = (panel as HTMLElement).shadowRoot ?? panel;
    return { scope, shell: scope.querySelector('.swt-shell') as HTMLElement | null,
      body: scope.querySelector('.swt-body') as HTMLElement | null,
      title: scope.querySelector('strong') as HTMLElement | null };
  };
  const style = doc.createElement('style'); style.dataset.swtOwned = '';
  style.textContent = shadow ? PANEL_CSS
    : PANEL_CSS.replace(/:host\(\.swt-folded\)/g, '#swt-panel.swt-folded').replace(/:host/g, '#swt-panel');
  root.append(style);
  const shell = doc.createElement('div'); shell.className = 'swt-shell'; root.append(shell);
  const title = doc.createElement('strong'); title.textContent = `海京翻译工具 · ${VERSION}`; title.title = '按住可拖动面板（Alt+Shift+T 可重新显示）'; title.tabIndex = -1; shell.append(title);
  const fold = doc.createElement('button'); fold.textContent = '−'; fold.className = 'swt-fold'; fold.title = '收起 / 展开'; shell.append(fold);
  const content = doc.createElement('div'); content.className = 'swt-body'; shell.append(content);

  // Inline !important declarations beat any theme stylesheet targeting our host element.
  const enforceVisible = () => {
    const props: Array<[string, string]> = [
      ['display', 'block'], ['position', 'fixed'], ['visibility', 'visible'], ['opacity', '1'],
      ['pointer-events', 'auto'], ['z-index', '2147483647'],
    ];
    for (const [name, value] of props) {
      if (panel.style.getPropertyValue(name) !== value || panel.style.getPropertyPriority(name) !== 'important')
        panel.style.setProperty(name, value, 'important');
    }
  };
  const isHidden = (): boolean => {
    if (!panel.isConnected) return true;
    const computed = win.getComputedStyle?.(panel);
    if (computed && (computed.display === 'none' || computed.visibility === 'hidden' || computed.opacity === '0')) return true;
    return false;
  };

  // The panel is anchored bottom-right, where Steam puts its paging links; unless the player has
  // dragged it somewhere themselves, lift it clear of those controls after every layout change.
  let dragged = false;
  let drag: { dx: number; dy: number; moved: boolean } | null = null;
  const clamp = (value: number, max: number) => Math.min(Math.max(8, value), Math.max(8, max));
  const placeAt = (left: number, top: number) => {
    panel.style.setProperty('left', `${clamp(left, (win.innerWidth || 0) - (panel.offsetWidth || 292) - 8)}px`, 'important');
    panel.style.setProperty('top', `${clamp(top, (win.innerHeight || 0) - (panel.offsetHeight || 240) - 8)}px`, 'important');
    panel.style.setProperty('right', 'auto', 'important');
    panel.style.setProperty('bottom', 'auto', 'important');
    dragged = true;
  };
  const place = () => {
    if (!panel.isConnected) return;
    enforceVisible();
    const { shell: liveShell, body: liveBody, title: liveTitle } = panelParts();
    if (!liveShell || !liveBody || !liveTitle) {
      // The theme replaced our inner DOM; drop the husk so the watcher mounts a fresh panel.
      if (panel.parentNode) panel.remove();
      return;
    }
    if (liveBody.hidden !== !!prefs.folded) liveBody.hidden = !!prefs.folded;
    panel.classList.toggle('swt-folded', !!prefs.folded);
    if (dragged) {
      placeAt(parseFloat(panel.style.left) || 8, parseFloat(panel.style.top) || 8);
      return;
    }
    // Touch the style only when a value actually changes: scroll events call place()
    // often and redundant inline writes force a style recalculation each time.
    const pin = (name: string, value: string) => {
      if (panel.style.getPropertyValue(name) !== value || panel.style.getPropertyPriority(name) !== 'important')
        panel.style.setProperty(name, value, 'important');
    };
    const reset = (name: string) => { if (panel.style.getPropertyValue(name)) panel.style.removeProperty(name); };
    reset('left'); reset('top');
    pin('right', `${PANEL_MARGIN - 4}px`); pin('bottom', '24px');
    const rect = panel.getBoundingClientRect() as Box;
    // Semantic paging selectors plus icon-only carousel arrows found by hit-testing the
    // panel's own area. The old approach measured every button on the page (forcing a
    // full layout read on each scroll); elementFromPoint only inspects what is under us.
    const controls = new Set<Element>();
    doc.querySelectorAll(PAGING).forEach(el => { if (!el.closest(OWN)) controls.add(el); });
    iconControlsAt(rect).forEach(el => controls.add(el));
    const blockers = [...controls].map(el => el.getBoundingClientRect() as Box);
    // If Steam renames those classes, hit-test the panel's lower edge instead: whatever clickable
    // control sits under it there is what the player cannot reach.
    if (!blockers.some(b => laidOut(b) && overlaps(rect, b))) {
      const under = coveredControl(rect);
      if (under) blockers.push(under);
    }
    const lift = panelLift(rect, blockers, win.innerHeight || 0);
    if (lift > 0) {
      const top = rect.top - lift;
      if (top >= 8) pin('bottom', `${PANEL_MARGIN + lift}px`);
      else {
        // Lifting a tall panel can put its header outside the window. Try the
        // other corner instead, keeping both the panel and controls reachable.
        const width = panel.offsetWidth || 292, height = panel.offsetHeight || 240;
        const candidates = [
          { x: 8, y: Math.max(8, win.innerHeight - height - PANEL_MARGIN) },
          { x: Math.max(8, win.innerWidth - width - 20), y: 8 },
          { x: 8, y: 8 },
        ];
        const candidate = candidates.find(p => blockers.every(b => !laidOut(b) || !overlaps(
          { left: p.x, right: p.x + width, top: p.y, bottom: p.y + height }, b)));
        if (candidate) {
          pin('left', `${candidate.x}px`);
          pin('top', `${candidate.y}px`);
          pin('right', 'auto');
          pin('bottom', 'auto');
        }
      }
    }
  };
  // Small icon-only buttons (Steam's React carousel arrows use hashed classes) that
  // intersect the panel rectangle. Returns at most one element per probed point.
  const iconControlsAt = (rect: Box): Element[] => {
    if (typeof doc.elementsFromPoint !== 'function') return [];
    const found = new Set<Element>();
    const previous = panel.style.pointerEvents;
    panel.style.pointerEvents = 'none';
    try {
      const xs = [rect.left + 6, (rect.left + rect.right) / 2, rect.right - 6];
      const ys = [rect.top + 6, (rect.top + rect.bottom) / 2, rect.bottom - 6];
      for (const y of ys) for (const x of xs) {
        for (const el of doc.elementsFromPoint(x, y)) {
          if (el.closest(OWN)) continue;
          const control = el.closest('button,a[role="button"]');
          if (!control || control.closest(OWN) || found.has(control)) continue;
          const b = control.getBoundingClientRect();
          if (control.querySelector('svg') && !(control.textContent || '').trim() && b.width <= 120 && b.height <= 120)
            found.add(control);
        }
      }
    } catch { /* elementsFromPoint unavailable */ } finally { panel.style.pointerEvents = previous; }
    return [...found];
  };
  const coveredControl = (rect: Box): Box | null => {
    if (typeof doc.elementFromPoint !== 'function') return null;
    const previous = panel.style.pointerEvents;
    panel.style.pointerEvents = 'none';
    try {
      for (const y of [rect.bottom - 14, rect.bottom - 42]) {
        for (const x of [rect.right - 14, (rect.left + rect.right) / 2]) {
          const el = doc.elementFromPoint(x, y);
          const target = el && !el.closest(OWN) ? el.closest('a,button,[role=button]') : null;
          if (target) return target.getBoundingClientRect() as Box;
        }
      }
    } catch { /* elementFromPoint unavailable */ } finally { panel.style.pointerEvents = previous; }
    return null;
  };
  if (prefs.panel && (!Number.isFinite(prefs.panel.x) || !Number.isFinite(prefs.panel.y))) delete prefs.panel;
  title.addEventListener('mousedown', event => {
    if (event.button !== 0) return;
    const rect = panel.getBoundingClientRect();
    drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top, moved: false };
    event.preventDefault();
  });
  const onMove = (event: MouseEvent) => {
    if (!drag) return;
    if (!drag.moved && Math.abs(event.clientX - drag.dx - panel.getBoundingClientRect().left) < 4 &&
      Math.abs(event.clientY - drag.dy - panel.getBoundingClientRect().top) < 4) return;
    drag.moved = true;
    placeAt(event.clientX - drag.dx, event.clientY - drag.dy);
  };
  const onUp = () => {
    if (!drag) return;
    // A click on the title must not pin the panel; only a real drag saves a position.
    if (drag.moved) { prefs.panel = { x: parseFloat(panel.style.left) || 0, y: parseFloat(panel.style.top) || 0 }; save(); }
    else dragged = false;
    drag = null;
  };
  win.addEventListener('mousemove', onMove);
  win.addEventListener('mouseup', onUp);
  const setFolded = (folded: boolean) => {
    const { body: liveBody } = panelParts();
    if (liveBody) liveBody.hidden = folded;
    const toggle = (root.querySelector('.swt-fold') as HTMLElement | null) ?? fold;
    toggle.textContent = folded ? '＋' : '−';
    panel.classList.toggle('swt-folded', folded);
    prefs.folded = folded; save();
    place();
  };
  fold.onclick = () => setFolded(!(panelParts().body?.hidden ?? false));
  setFolded(!!prefs.folded);
  const button = (text: string, handler: () => void, primary = false) => {
    const b = doc.createElement('button'); b.textContent = text; if (primary) b.className = 'swt-primary';
    b.onclick = handler; content.append(b); return b;
  };
  let epoch = 0, busy = false, disposed = false, rerun = false;
  let requestController = new AbortController();
  const cancelRun = () => { epoch++; requestController.abort(); requestController = new AbortController(); };
  const records = new Map<Element, { source: string; node: HTMLElement; provider: string }>();
  const failures = new Map<Element, HTMLElement>();
  const paragraphs = new Set<Element>();
  const removeTranslation = (el: Element, node: HTMLElement) => { node.remove(); el.removeAttribute('data-swt-host'); };
  const sessionCache = new Map<string, string>();
  const sessionOrigins = new Map<string, { providers: string[]; dictionary: boolean }>();
  const partCache = new Map<string, { text: string; provider: string; kind: string }>();
  const clearFailures = () => { failures.forEach((node, el) => removeTranslation(el, node)); failures.clear(); };
  const classes = tools?.classMapList ?? classMapListOf(doc);
  const preserveReading = (write: () => void) => keepReadingPosition(doc, collectTargets(doc, prefs.comments, classes), write);
  if (tools?.openReader) {
    const readerButton = button('公告阅读器', () => tools.openReader!());
    readerButton.title = '独立面板读取 Steam 官方公告：官方有简中直接显示，否则按段翻译（不依赖 Steam 弹窗类名）';
  }
  const go = button('翻译本页', () => { void run(); }, true);
  const restore = button('还原', () => {
    cancelRun(); prefs.auto = false; auto.checked = false; save();
    preserveReading(() => { clearFailures(); records.forEach((r, el) => removeTranslation(el, r.node)); records.clear(); });
    unwrapParagraphs(paragraphs); status.textContent = '已还原；自动翻译已关闭。';
  });
  restore.title = '移除译文，停止当前翻译，并关闭自动翻译';
  button('清缓存', () => {
    cancelRun(); prefs.auto = false; auto.checked = false; save();
    sessionCache.clear(); sessionOrigins.clear(); partCache.clear();
    preserveReading(() => { clearFailures(); records.forEach((r, el) => removeTranslation(el, r.node)); records.clear(); });
    status.textContent = '正在清除缓存…';
    void queueRequest(clearCache, requestController.signal).then(() => { status.textContent = '缓存已清空；自动翻译已关闭。'; })
      .catch(() => { status.textContent = '缓存清除失败，请稍后重试。'; });
  });
  const options = doc.createElement('div'); content.append(options);
  const checkbox = (text: string, checked: boolean, onChange: (value: boolean) => void) => {
    const label = doc.createElement('label'), input = doc.createElement('input');
    input.type = 'checkbox'; input.checked = checked; input.onchange = () => onChange(input.checked);
    label.append(input, doc.createTextNode(text)); options.append(label); return input;
  };
  const auto = checkbox('自动', !!prefs.auto, value => {
    prefs.auto = value; save(); if (value) void run(); else { cancelRun(); status.textContent = '自动翻译已关闭。'; }
  });
  checkbox('包括评论', !!prefs.comments, value => {
    prefs.comments = value; save();
    if (!value) for (const [el, r] of records) {
      if (el.matches('.commentthread_comment_text')) { removeTranslation(el, r.node); records.delete(el); }
    }
    cancelRun(); if (prefs.auto) void run();
  });
  const sourceLabel = doc.createElement('label'); sourceLabel.className = 'swt-source'; sourceLabel.textContent = '翻译源';
  const source = doc.createElement('select'); source.setAttribute('aria-label', '翻译源');
  for (const id of Object.keys(SOURCES)) {
    const option = doc.createElement('option'); option.value = id;
    option.textContent = id === 'offline' ? '本地模型（首选推荐 · 英→中）' : id === 'auto' ? '自动切换（推荐 · 本地优先）'
      : id === 'mymemory' ? 'MyMemory（备用 · 英中限额）' : id === 'dictionary' ? '本地词库（应急 · 词条匹配）' : 'Google（备用 · 多语种）';
    source.append(option);
  }
  source.value = prefs.provider; sourceLabel.append(source); content.append(sourceLabel);
  const status = doc.createElement('div'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  status.textContent = '保留原文，在下方显示简体中文。'; content.append(status);
  const note = doc.createElement('small'); content.append(note);
  const updateNote = () => {
    note.textContent = prefs.provider === 'auto' ? '推荐先用本地模型。自动模式先尝试本地模型，失败后依次尝试 Google、MyMemory、词库；在线阶段会发送所选文字。MyMemory 匿名额度约 5000 字符/天。'
      : prefs.provider === 'google' ? '所选文字发送给 Google。接口可能限流；图片文字暂不支持。'
      : prefs.provider === 'mymemory' ? '所选文字发送给 MyMemory；仅英语 → 简中。匿名额度约 5000 字符/天。'
      : prefs.provider === 'offline' ? '仅使用本机模型和该来源缓存，不发送给在线翻译服务。已安装离线环境时，点击翻译会自动检查并启动服务。'
      : '仅在本机匹配完整词条，不调用在线服务；未命中的整句不会被冒充为译文。';
  };
  updateNote();
  const scope = doc.createElement('small');
  scope.textContent = '翻译 Steam 页面文字；不生成 Mod 汉化文件，不识别图片或游戏画面文字。'; content.append(scope);
  if (!prefs.introSeen) {
    const intro = doc.createElement('section'); intro.className = 'swt-intro';
    const explanation = doc.createElement('small');
    explanation.textContent = '首次使用：首选推荐本地模型（英→中、无在线额度限制，术语可能误译），需先安装离线环境。Google 支持多语种，需联网且可能限流；自动切换会在本地失败后尝试在线来源。含模型包首次仍需联网配置运行环境。';
    const understood = doc.createElement('button'); understood.textContent = '知道了';
    understood.onclick = () => { prefs.introSeen = true; save(); intro.remove(); place(); };
    intro.append(explanation, understood); content.append(intro);
  }
  const recovery = doc.createElement('small'); recovery.hidden = true; content.append(recovery);
  const showRecovery = (error: unknown) => {
    const message = userError(error);
    recovery.textContent = /繁忙|超时/.test(message) ? '下一步：先等待当前请求结束，勿连续重试或清缓存；持续失败运行安装包「体检.cmd」。'
      : /本地|模型|服务.*启动/.test(message) ? '下一步：运行安装包「体检.cmd」区分模型与服务状态；已配置环境可运行「启动离线翻译.cmd」，无需立即重下模型。'
      : '下一步：检查所选翻译源及连接，或切换到已配置的本地模型。仍失败请导出诊断报告，并附完整错误截图。';
    recovery.hidden = false;
  };
  const report = doc.createElement('details'), reportTitle = doc.createElement('summary');
  reportTitle.textContent = '遇到错误？反馈前请截图'; report.append(reportTitle);
  const reportText = doc.createElement('small');
  reportText.textContent = '先运行安装包「体检.cmd」。反馈时运行「导出诊断报告.cmd」，并附完整出错窗口截图（版本、翻译源、完整报错）、页面链接、操作步骤及 302 / 加速器情况。Steam 无法打开时说明无窗口、闪退还是无法联网；有错误窗口请截图。遮住账号、邮箱和密钥，不要提供密码、Cookie、验证码。';
  report.append(reportText); content.append(report);
  source.onchange = () => {
    cancelRun(); prefs.provider = source.value; save(); sessionCache.clear(); sessionOrigins.clear(); partCache.clear(); clearFailures();
    records.forEach((r, el) => removeTranslation(el, r.node)); records.clear(); updateNote();
    status.classList.remove('swt-error'); status.textContent = `已切换到${SOURCES[prefs.provider]}，点击「翻译本页」应用。`;
    if (prefs.auto) { if (busy) rerun = true; else void run(); }
  };
  const help = doc.createElement('details'), summary = doc.createElement('summary'); summary.textContent = '离线模型 / 导入词库'; help.append(summary);
  const instructions = doc.createElement('small');
  instructions.textContent = '首次运行「安装离线翻译.cmd」配置模型和运行环境。以后点击本地翻译即可自动检查并启动服务。旧用户升级请运行新版 Install.cmd 更新辅助文件；手动排障仍可运行「启动离线翻译.cmd」。';
  help.append(instructions);
  const dictionaryHelp = doc.createElement('small'); dictionaryHelp.textContent = '词库示例：{"Field Tents":"野外帐篷"}。导入会替换自定义词库；内置词条保留。最大 2 MB / 10000 条。'; help.append(dictionaryHelp);
  const logHelp = doc.createElement('small');
  logHelp.textContent = '运行日志只记录插件事件和错误摘要（不含原文、译文、账号或密钥）。遇到面板不显示或翻译失败时，展开下方「运行日志」点「导出」或「复制日志」，把内容发给作者。';
  help.append(logHelp);
  const resetPosition = doc.createElement('button'); resetPosition.className = 'swt-reset'; resetPosition.textContent = '面板位置复位';
  resetPosition.title = '回到右下角，并自动避开翻页按钮';
  resetPosition.onclick = () => {
    delete prefs.panel; save(); dragged = false; drag = null; place();
    status.classList.remove('swt-error'); status.textContent = '面板已复位到右下角；如仍挡住翻页按钮可拖动标题栏移开。';
  };
  help.append(resetPosition);
  if (tools) {
    const upload = doc.createElement('input'); upload.type = 'file'; upload.accept = '.json,application/json'; upload.hidden = true;
    const importButton = doc.createElement('button'); importButton.textContent = '导入本地词库'; importButton.onclick = () => upload.click();
    upload.onchange = async () => {
      const file = upload.files?.[0]; if (!file) return;
      try {
        if (file.size > 2000000) throw new Error('词库不能超过 2 MB。');
        const response = responseObject(await tools.importDictionary(await file.text()));
        if (response.ok !== true) throw new Error(typeof response.error === 'string' ? response.error : '词库导入失败。');
        cancelRun(); sessionCache.clear(); sessionOrigins.clear(); partCache.clear(); clearFailures(); records.forEach((r, el) => removeTranslation(el, r.node)); records.clear();
        status.classList.remove('swt-error'); status.textContent = `已导入 ${response.count} 个自定义词条，点击「翻译本页」应用。`;
      } catch (e) { status.classList.add('swt-error'); status.textContent = userError(e); }
      upload.value = '';
    };
    help.append(importButton, upload);
  }
  content.append(help);
  // Runtime log viewer: shows recent plugin events even when the theme or the translation itself misbehaves.
  const logBox = doc.createElement('details'); logBox.className = 'swt-logbox';
  const logSummary = doc.createElement('summary'); logSummary.textContent = '运行日志（排查问题用）'; logBox.append(logSummary);
  const logActions = doc.createElement('div'); logBox.append(logActions);
  const logView = doc.createElement('textarea'); logView.className = 'swt-logview'; logView.readOnly = true;
  logView.setAttribute('aria-label', '运行日志'); logView.rows = 8;
  logView.style.cssText = 'display:block;width:100%;margin-top:6px;background:#14222d;color:#c7d5e0;border:1px solid #426378;border-radius:3px;font:11px/1.5 Consolas,monospace;resize:vertical;white-space:pre;';
  logBox.append(logView);
  const logNote = doc.createElement('small'); logBox.append(logNote);
  content.append(logBox);
  let logEntries = 0;
  const logViewText = () => log.entries().map(formatLogEntry).join('\n') || '（暂无运行日志）';
  const refreshLog = () => {
    logEntries = log.entries().length;
    if (logBox.open) logView.value = logViewText();
    const label = logSummary.textContent || '';
    const base = '运行日志（排查问题用）';
    const next = logEntries ? `${base} · ${logEntries} 条` : base;
    if (label !== next) logSummary.textContent = next;
    logNote.textContent = logEntries ? `最近 ${logEntries} 条；导出内容不含原文与译文。` : '暂无日志；翻译、报错和面板自愈事件会自动记录。';
  };
  logSummary.onclick = () => setTimeout(refreshLog, 0);
  const logButton = (text: string, handler: () => void) => {
    const b = doc.createElement('button'); b.textContent = text; b.onclick = handler; logActions.append(b); return b;
  };
  logButton('复制日志', () => {
    const text = log.exportText(VERSION, pageLocation(doc));
    logView.value = logViewText();
    const fallback = () => {
      try { logView.focus(); logView.select(); const ok = doc.execCommand?.('copy'); if (!ok) logNote.textContent = '复制失败，请手动全选文本框内容复制。'; } catch { logNote.textContent = '复制失败，请手动全选文本框内容复制。'; }
    };
    if (win.navigator?.clipboard?.writeText) win.navigator.clipboard.writeText(text).then(() => { logNote.textContent = '已复制运行日志，可直接粘贴给作者。'; }).catch(fallback);
    else fallback();
  });
  logButton('导出日志', () => {
    try {
      const text = log.exportText(VERSION, pageLocation(doc));
      const blob = new win.Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = win.URL.createObjectURL(blob);
      const a = doc.createElement('a'); a.href = url; a.download = `haijing-tools-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
      a.style.display = 'none'; doc.body.append(a); a.click(); a.remove();
      setTimeout(() => { try { win.URL.revokeObjectURL(url); } catch {} }, 5000);
      logNote.textContent = '已导出运行日志（.txt）。发送前可自行检查内容。';
    } catch { logNote.textContent = '导出失败；请展开日志并手动复制文本框内容。'; }
  });
  logButton('清空日志', () => { log.clear(); logView.value = logViewText(); logNote.textContent = '日志已清空。'; });
  const stopLogWatch = log.onChange(refreshLog);
  refreshLog();
  doc.body.append(panel);
  if (prefs.panel) placeAt(prefs.panel.x, prefs.panel.y);
  place();
  // Steam renders the paging controls after the items; re-check after layout settles and whenever
  // the page scrolls or the window resizes.
  let reflow: ReturnType<typeof setTimeout>;
  const onReflow = () => { clearTimeout(reflow); reflow = setTimeout(place, 150); };
  win.addEventListener('resize', onReflow);
  win.addEventListener('scroll', onReflow, true);
  const panelResize = typeof win.ResizeObserver === 'function' ? new win.ResizeObserver(onReflow) : undefined;
  panelResize?.observe(panel);
  help.addEventListener('toggle', onReflow);
  report.addEventListener('toggle', onReflow);

  async function run(only?: Element, retryFailed = true) {
    if (disposed) return;
    if (busy) { rerun = true; return; }
    busy = true; const generation = epoch, signal = requestController.signal; let done = 0; let failed = false;
    recovery.hidden = true;
    go.disabled = true; go.textContent = '翻译中…';
    try {
      for (const [el, r] of records) if (!el.isConnected) { removeTranslation(el, r.node); records.delete(el); }
      for (const [el, node] of failures) if (!el.isConnected) { node.remove(); failures.delete(el); }
      prepareParagraphs(doc, paragraphs, classes);
      const readingCandidates = collectTargets(doc, prefs.comments, classes);
      const withPosition = (write: () => void) => keepReadingPosition(doc, readingCandidates, write);
      const targets = readingCandidates.map(el => ({ el, source: originalText(el) })).filter(({ el, source }) => {
        if (only && el !== only || !retryFailed && failures.has(el)) return false;
        const previous = records.get(el);
        if (previous && (previous.source !== source || !previous.node.isConnected)) { removeTranslation(el, previous.node); records.delete(el); }
        return !records.has(el) && isTranslatableText(source) &&
          !el.closest('[hidden],[aria-hidden="true"]');
      });
      // Nearby visible content is rendered first; the rest follows in DOM order.
      const distance = readingDistance;
      const distances = new Map(targets.map(t => [t.el, distance(t.el)]));
      targets.sort((a, b) => distances.get(a.el)! - distances.get(b.el)!);
      const batch = targets.slice(0, 160);
      if (failures.size) withPosition(() => { for (const t of batch) { failures.get(t.el)?.remove(); failures.delete(t.el); } });
      const prepared = batch.map(t => ({ ...t, parts: splitText(t.source, prefs.provider === 'mymemory' ? 140 : 550), rendered: false }));
      log.info('translate.start', `provider=${prefs.provider} targets=${targets.length} batch=${batch.length} auto=${!!prefs.auto} comments=${!!prefs.comments}`);
      const partResults = new Map([...partCache].map(([key, value]) => [key, value.text]));
      const partSources = new Map([...partCache].map(([key, value]) => [key, { provider: value.provider, kind: value.kind }]));
      const partErrors = new Map<string, string>();
      const pending = new Set<string>();
      for (const t of prepared) if (!sessionCache.has(t.source)) for (const p of t.parts) if (!partResults.has(p)) pending.add(p);
      const renderFailures = () => {
        if (!prepared.some(t => !t.rendered && !failures.has(t.el) && t.parts.some(p => partErrors.has(p)))) return;
        withPosition(() => {
        for (const t of prepared) {
          const error = t.parts.map(p => partErrors.get(p)).find(Boolean);
          if (!error || t.rendered || failures.has(t.el) || !t.el.isConnected || originalText(t.el) !== t.source) continue;
          const node = doc.createElement('span'); node.dataset.swtOwned = ''; node.className = 'swt-failure swt-error';
          // Failure cards are separate from translated results and never cached as translations.
          node.textContent = `本段未完成：${error} `;
          const retry = doc.createElement('button'); retry.textContent = '重试此段';
          retry.onclick = () => { if (!busy) void run(t.el); else status.textContent = '正在翻译其他段落，请完成后重试此段。'; };
          node.append(retry); t.el.setAttribute('data-swt-host', ''); t.el.append(node); failures.set(t.el, node);
        }
        });
      };
      const renderReady = () => {
        if (!prepared.some(t => !t.rendered && (sessionCache.has(t.source) || t.parts.every(p => partResults.has(p))))) return;
        withPosition(() => {
        for (const t of prepared) {
          if (t.rendered || generation !== epoch || disposed) continue;
          const translated = sessionCache.get(t.source) ?? (t.parts.every(p => partResults.has(p))
            ? t.parts.map(p => partResults.get(p)).join('') : undefined);
          if (translated === undefined) continue;
          t.rendered = true;
          const { el, source } = t;
          if (!el.isConnected || originalText(el) !== source) continue;
          sessionCache.set(source, translated);
        const node = doc.createElement('span'); node.dataset.swtOwned = ''; node.className = 'swt-translation'; node.lang = 'zh-CN';
        const previousOrigin = sessionOrigins.get(source);
        const providers = previousOrigin?.providers ?? [...new Set(t.parts.map(p => partSources.get(p)?.provider || prefs.provider))];
        const origin = providers.map(id => SOURCES[id] || id).join(' / ');
        const dictionary = previousOrigin?.dictionary ?? t.parts.every(p => partSources.get(p)?.kind === 'dictionary');
        sessionOrigins.set(source, { providers, dictionary });
        node.dataset.swtLabel = `${dictionary ? '词库匹配' : '译文'} · ${origin}：`;
        node.dataset.swtProvider = providers.join(','); node.textContent = translated; // Never render service output as HTML.
        el.setAttribute('data-swt-host', ''); el.append(node); records.set(el, { source, node, provider: origin }); done++;
        }
        });
      };
      renderReady();
      const jobs = [...pending];
      const queuedOrder = new Map(jobs.map((part, i) => [part, i]));
      if (jobs.length && tools?.prepareOffline && (prefs.provider === 'offline' || prefs.provider === 'auto')) {
        for (let attempt = 0; attempt < 30; attempt++) {
          if (disposed || generation !== epoch) return;
          status.classList.remove('swt-error'); status.textContent = '正在检查并启动本地翻译服务，保留已安装的模型…';
          const state = responseObject(await queueRequest(() => tools.prepareOffline!(), signal));
          if (disposed || generation !== epoch) return;
          if (state.state === 'ready') break;
          if (state.state === 'missing') {
            if (prefs.provider === 'auto') break;
            log.warn('offline.missing', 'prepareOffline reported missing environment');
            throw new Error('尚未安装完整的离线环境，请运行「安装离线翻译.cmd」。已有模型会保留。');
          }
          if (state.state !== 'starting' || attempt === 29) {
            if (prefs.provider === 'auto') break;
            log.error('offline.start_failed', `state=${sanitizeLogDetail(state.state ?? 'unknown')} attempts=${attempt + 1}`);
            throw new Error('本地服务未能自动启动。请运行「启动离线翻译.cmd」，并查看离线目录的 on-demand-error.log 和 server-error.log；无需重新下载已有模型。');
          }
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
      let dispatched = 0;
      for (let index = 0; index < jobs.length;) {
        if (disposed || generation !== epoch) break;
        // Re-evaluate the remaining text after scrolling, but reserve every fourth
        // dispatch for the oldest queued part so background paragraphs still progress.
        {
          const oldestFirst = ++dispatched % 4 === 0;
          const priority = new Map<string, number>();
          for (const t of prepared) {
            const score = distance(t.el);
            for (const part of t.parts) priority.set(part, Math.min(priority.get(part) ?? Infinity, score));
          }
          const rest = jobs.slice(index).sort((a, b) => (oldestFirst ? 0 : (priority.get(a) ?? Infinity) - (priority.get(b) ?? Infinity)) || queuedOrder.get(a)! - queuedOrder.get(b)!);
          jobs.splice(index, rest.length, ...rest);
        }
        const group: string[] = []; let encoded = 0;
        // Keep offline batches small (2 paragraphs ≈1s on Argos CPU): this paints
        // the visible viewport fast and re-sorts pending batches when the user scrolls.
        const groupLimit = !translateBatch || prefs.provider === 'mymemory' ? 1 : prefs.provider === 'offline' ? 2 : 8;
        while (index < jobs.length && group.length < groupLimit) {
          const cost = encodeURIComponent(jobs[index]).length + 90;
          if (group.length && encoded + cost > 6500) break;
          group.push(jobs[index++]); encoded += cost;
        }
        status.classList.remove('swt-error'); status.textContent = `正在翻译 ${done} / ${batch.length}（每批最多 8 段）…`;
        try {
        if (translateBatch) {
          const response = responseObject(await queueRequest(() => translateBatch(group, prefs.provider), signal));
          if (response.ok !== true) translationText(response);
          if (!Array.isArray(response.items) || response.items.length !== group.length)
            throw new Error('批量翻译返回数量异常，请重试。');
          for (let i = 0; i < group.length; i++) {
            try {
              const item = responseObject(response.items[i]);
              partResults.set(group[i], translationText(item));
              partSources.set(group[i], { provider: typeof item.provider === 'string' ? item.provider : prefs.provider,
                kind: typeof item.kind === 'string' ? item.kind : 'translation' });
            } catch (e) { partErrors.set(group[i], userError(e)); }
          }
          if (disposed || generation !== epoch) break;
          renderReady();
        } else partResults.set(group[0], translationText(await queueRequest(() => translate(group[0]), signal)));
        } catch (error) {
          if (disposed || generation !== epoch) return;
          log.error('translate.batch_failed', `provider=${prefs.provider} parts=${group.length} reason=${sanitizeLogDetail(error)}`);
          for (const part of group) if (!partResults.has(part)) partErrors.set(part, userError(error));
          renderFailures(); throw error; // A transport/service outage should not hammer the remaining article.
        }
        if (disposed || generation !== epoch) break;
        for (const part of group) if (partResults.has(part)) partCache.set(part, { text: partResults.get(part)!,
          provider: partSources.get(part)?.provider || prefs.provider, kind: partSources.get(part)?.kind || 'translation' });
        renderReady();
        renderFailures();
        // Let Steam handle paint and input between cached batches as well.
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      if (generation === epoch && !disposed) {
        failed = failures.size > 0;
        if (failed) log.warn('translate.partial', `failed_parts=${failures.size} reason=${sanitizeLogDetail(partErrors.values().next().value)}`);
        log.info('translate.finish', `provider=${prefs.provider} shown=${records.size} failed=${failures.size} batch=${batch.length}`);
        if (failed) showRecovery(partErrors.values().next().value);
        const origins = [...new Set([...records.values()].map(r => r.provider))].join('、');
        status.classList.toggle('swt-error', failed);
        status.textContent = (failed ? `已显示 ${records.size} 处结果，${failures.size} 段未完成，可在原文下方重试。` : targets.length > batch.length ? `本轮完成 ${done} 处，点击继续翻译其余内容。` : `已完成，本页显示 ${records.size} 处结果。`) + (origins ? `来源：${origins}。` : '');
      }
    } catch (error) {
      // Cancellation is not a service failure; a queued automatic source change must resume.
      if (disposed || generation !== epoch) return;
      failed = true;
      log.error('translate.failed', `provider=${prefs.provider} reason=${sanitizeLogDetail(error)}`);
      showRecovery(error);
      if (generation === epoch && !disposed) {
        status.classList.add('swt-error'); status.textContent = userError(error);
      }
    } finally {
      busy = false; go.disabled = false; go.textContent = failed ? '重试翻译' : '翻译本页';
      if (rerun && prefs.auto && !failed && !disposed) { rerun = false; void run(); } else rerun = false;
    }
  }

  let timer: ReturnType<typeof setTimeout>;
  const observer = new win.MutationObserver(changes => {
    if (!prefs.auto || disposed || changes.every(c => (c.target as Element).closest?.(OWN))) return;
    // Ignore our own inserted spans; react to text and newly loaded Steam content.
    if (changes.every(c => c.type === 'childList' && [...c.addedNodes, ...c.removedNodes].every(n =>
      n.nodeType === 1 && (n as Element).matches(OWN)))) return;
    clearTimeout(timer); timer = setTimeout(() => { if (prefs.auto) void run(undefined, false); }, 700);
  });
  observer.observe(doc.body, { subtree: true, childList: true, characterData: true });
  if (prefs.auto) void run();
  // Self-repair: a theme may hide, move or replace our panel after it was mounted.
  // `repair()` is the cheap integrity check the watcher runs after DOM mutations; it reports
  // whether the panel is still usable and remounts a fresh one otherwise. `show()` is the
  // full "bring it back" path used by the Alt+Shift+T hotkey. The hotkey lives in lifecycle.ts
  // so one key press never triggers two handlers.
  const checkIntegrity = (): boolean => {
    const { shell: liveShell, body: liveBody, title: liveTitle } = panelParts();
    if (!panel.isConnected || !liveShell || !liveBody || !liveTitle) {
      log.warn('panel.repair', 'inner DOM missing or detached; remounting');
      if (panel.parentNode) panel.remove();
      return false;
    }
    return true;
  };
  const ensureShown = () => {
    if (!checkIntegrity()) return;
    const wasHidden = isHidden();
    enforceVisible();
    if (wasHidden || isHidden()) log.warn('panel.repair', 'panel was hidden by theme/page styles; visibility restored');
    if (prefs.folded) setFolded(false);
    place();
  };
  const cleanup = () => {
    if (disposed) return;
    disposed = true; cancelRun(); clearFailures(); clearTimeout(timer); clearTimeout(reflow); observer.disconnect(); panelResize?.disconnect();
    win.removeEventListener('resize', onReflow); win.removeEventListener('scroll', onReflow, true);
    win.removeEventListener('mousemove', onMove); win.removeEventListener('mouseup', onUp);
    stopLogWatch();
    records.forEach((r, el) => removeTranslation(el, r.node)); records.clear(); unwrapParagraphs(paragraphs);
    panel.remove(); pageStyle.remove();
    log.info('panel.unmount');
  };
  const handle = (() => cleanup()) as TranslatorHandle;
  handle.show = () => { if (!disposed) ensureShown(); };
  handle.repair = () => {
    if (disposed) return false;
    if (!checkIntegrity()) return false;
    if (isHidden()) {
      // The theme hid the host after mount; restore visibility without a full reflow.
      log.warn('panel.repair', 'panel was hidden by theme/page styles; visibility restored');
      enforceVisible();
    }
    return panel.isConnected;
  };
  return handle;
}
