/**
 * 公告阅读器的数据层（纯函数 + 可注入的 JSON 获取函数，便于单测）。
 *
 * 通过 Steam 官方 events 接口按 AppID / 公告 GID 读取公告：
 *   /events/ajaxgetpartnereventspageable/?appid=<appid>&count=<n>&l=<lang>&offset=<off>[&gid=<gid>]
 * 接口的 l=schinese 在官方提供简体中文译文时返回中文（announcement_body.language = 6），
 * 否则回退英文；因此“官方中文优先，否则走现有翻译引擎”不需要解析 Steam 客户端的哈希 DOM。
 */

export type NewsEvent = {
  gid: string;
  appid: number;
  /** 标题（l=schinese 时官方中文标题；否则为原文标题）。 */
  title: string;
  /** Steam BBCode 原文（或官方中文正文）。 */
  body: string;
  /** Steam ELanguage：6 = 简体中文，7 = 繁体中文，0 = 英文。 */
  language: number;
  posttime: number;
  updatetime: number;
};

export type NewsDetail = { event: NewsEvent; official: boolean; lang: 'schinese' | 'english' };

/** 返回已解析 JSON 的获取函数（默认由页面 fetch 实现，测试可注入）。 */
export type JsonFetcher = (url: string) => Promise<unknown>;

type FetchResponse = {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<unknown>;
};
export type FetchLike = (url: string, init?: Record<string, unknown>) => Promise<FetchResponse | unknown>;

const EVENTS_ENDPOINT = 'https://store.steampowered.com/events/ajaxgetpartnereventspageable/';

export function unwrapJson(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

/** 页面内的默认 JSON 获取：走 Steam 官方的同源接口（页面环境跨域已允许）。 */
export function steamJsonFetcher(fetchImpl: FetchLike): JsonFetcher {
  return async (url: string): Promise<unknown> => {
    const response = await fetchImpl(url, { credentials: 'include', headers: { Accept: 'application/json' } }) as FetchResponse;
    if (response && typeof response === 'object' && (response as FetchResponse).ok === false) {
      const status = (response as FetchResponse).status;
      throw new Error(`Steam 公告接口返回${status ? ` ${status}` : '错误'}。`);
    }
    if (response && typeof (response as FetchResponse).json === 'function') return unwrapJson(await (response as FetchResponse).json!());
    if (response && typeof (response as FetchResponse).text === 'function') return unwrapJson(await (response as FetchResponse).text!());
    return unwrapJson(response);
  };
}

export function eventsApiUrl(appid: number, opts: { gid?: string; count?: number; offset?: number; lang?: string } = {}): string {
  const params = [`appid=${encodeURIComponent(String(appid))}`, `count=${opts.count ?? 12}`,
    `l=${encodeURIComponent(opts.lang ?? 'schinese')}`, `offset=${opts.offset ?? 0}`];
  if (opts.gid) params.push(`gid=${encodeURIComponent(opts.gid)}`);
  return `${EVENTS_ENDPOINT}?${params.join('&')}`;
}

const asString = (value: unknown): string => typeof value === 'string' ? value : '';
const asNumber = (value: unknown): number => {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
};
const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** 从接口返回中拆出带正文的公告条目；无正文的事件（纯活动页等）不进入阅读器。 */
export function parseEvents(raw: unknown): NewsEvent[] {
  const obj = asRecord(unwrapJson(raw));
  const list = Array.isArray(obj.events) ? obj.events : [];
  const events: NewsEvent[] = [];
  for (const item of list) {
    const e = asRecord(item);
    const ab = asRecord(e.announcement_body);
    const body = asString(ab.body);
    if (!body.trim()) continue;
    const gid = asString(ab.gid) || asString(e.gid) || asString(e.event_gid);
    if (!/^\d+$/.test(gid)) continue;
    events.push({
      gid,
      appid: asNumber(e.appid),
      title: (asString(ab.headline) || asString(e.event_name)).trim(),
      body,
      language: asNumber(ab.language),
      posttime: asNumber(ab.posttime),
      updatetime: asNumber(ab.updatetime),
    });
  }
  return events;
}

export function looksChinese(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  if (!compact) return false;
  const han = (compact.match(/[\u4e00-\u9fff]/g) || []).length;
  return han >= 2 && han / compact.length >= 0.12;
}

/** 官方简体/繁体中文：接口标记为中文语言且正文确实是中文（防止部分事件回退英文却仍带中文标记）。 */
export function isOfficialChinese(event: NewsEvent): boolean {
  return (event.language === 6 || event.language === 7) && looksChinese(event.title + '\n' + event.body);
}

export async function requestEvents(getJson: JsonFetcher, appid: number,
  opts: { gid?: string; count?: number; offset?: number; lang?: string } = {}): Promise<NewsEvent[]> {
  if (!Number.isFinite(appid) || appid <= 0) throw new Error('游戏 AppID 无效。');
  const data = asRecord(await getJson(eventsApiUrl(appid, opts)));
  if (!(data.success === 1 || data.success === true || data.ok === true)) {
    throw new Error('Steam 公告接口暂时不可用，请稍后重试。');
  }
  return parseEvents(data);
}

/** 读取某款游戏的最新公告列表（l=schinese：有官方中文的条目直接给中文标题）。 */
export async function fetchNewsList(getJson: JsonFetcher, appid: number, count = 12, offset = 0): Promise<NewsEvent[]> {
  const events = await requestEvents(getJson, appid, { count, offset, lang: 'schinese' });
  return events.filter(e => e.appid === 0 || e.appid === appid);
}

/**
 * 读取一篇公告：先请求简体中文，若 Steam 提供官方中文则直接返回（official: true）；
 * 否则再取英文原文（official: false），交给现有翻译引擎。
 * 接口对不存在的 gid 会回退返回最新一条公告，因此必须校验返回的 gid 完全一致。
 */
export async function fetchEventDetail(getJson: JsonFetcher, appid: number, gid: string): Promise<NewsDetail> {
  const wanted = String(gid);
  if (!/^\d+$/.test(wanted)) throw new Error('公告编号无效。');
  let fallback: NewsEvent | undefined;
  const zh = await requestEvents(getJson, appid, { gid: wanted, count: 1, lang: 'schinese' });
  const zhEvent = zh.find(e => e.gid === wanted);
  if (zhEvent) {
    if (isOfficialChinese(zhEvent)) return { event: zhEvent, official: true, lang: 'schinese' };
    fallback = zhEvent;
  }
  const en = await requestEvents(getJson, appid, { gid: wanted, count: 1, lang: 'english' }).catch(error => {
    if (fallback) return [] as NewsEvent[];
    throw error;
  });
  const enEvent = en.find(e => e.gid === wanted);
  if (enEvent) {
    if (isOfficialChinese(enEvent)) return { event: enEvent, official: true, lang: 'english' };
    return { event: enEvent, official: false, lang: 'english' };
  }
  if (fallback) return { event: fallback, official: false, lang: 'schinese' };
  throw new Error('没有找到这篇公告（可能已被删除，或游戏 AppID 与该公告不匹配）。');
}

export type NewsContext = { appid?: number; gid?: string };

const validAppId = (value: string | undefined): number | undefined => {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id < 100000000 ? id : undefined;
};
const validGid = (value: string | undefined): string | undefined =>
  value && /^\d{5,25}$/.test(value) ? value : undefined;

/** 解析 AppID / 公告链接（支持手动输入的链接或公告号）。 */
export function parseNewsInput(raw: string): NewsContext {
  const text = raw.trim();
  if (/^\d+$/.test(text)) {
    if (text.length >= 15) return { gid: text }; // 公告 gid（18 位）而非 AppID
    return { appid: validAppId(text) };
  }
  const unwrapped = text.replace(/^steam:\/\/openurl(?:_external)?\//i, '');
  const event = /\/news\/app\/(\d+)(?:\/view\/(\d+))?/i.exec(unwrapped);
  if (event) return { appid: validAppId(event[1]), gid: validGid(event[2]) };
  const community = /steamcommunity\.com\/app\/(\d+)/i.exec(unwrapped);
  if (community) {
    const gid = /\/(?:announcements|events)\/detail\/(\d+)/i.exec(unwrapped)?.[1];
    return { appid: validAppId(community[1]), gid: validGid(gid) };
  }
  return {};
}

/**
 * 从当前页面（含 steamloopback 游戏库）推断 AppID / 当前打开公告的 GID：
 * 只看地址栏和页面里指向 Steam 新闻的链接，不依赖任何哈希类名。
 */
export function detectNewsContext(doc: Document): NewsContext {
  let appid: number | undefined;
  let gid: string | undefined;
  try {
    const parsed = parseNewsInput(doc.URL || '');
    appid = parsed.appid; gid = parsed.gid;
  } catch { /* about:blank 等 */ }
  const consider = (href: string, preferDetail = false) => {
    const unwrapped = href.replace(/^steam:\/\/openurl(?:_external)?\//i, '');
    const event = /store\.steampowered\.com\/news\/app\/(\d+)(?:\/view\/(\d+))?/i.exec(unwrapped);
    if (event) {
      const id = validAppId(event[1]), g = validGid(event[2]);
      if (id && (!appid || (preferDetail && g))) appid = id;
      if (g && preferDetail && !gid) gid = g;
      return;
    }
    const community = /steamcommunity\.com\/app\/(\d+)(\/[^?#]*)?/i.exec(unwrapped);
    if (community) {
      const id = validAppId(community[1]);
      if (id) {
        if (!appid) appid = id;
        const g = /\/(?:announcements|events)\/detail\/(\d+)/i.exec(community[2] || '')?.[1];
        if (g && preferDetail && !gid) gid = validGid(g);
      }
    }
  };
  let links: Element[] = [];
  try { links = [...doc.querySelectorAll('a[href]')]; } catch { links = []; }
  for (const a of links) consider(a.getAttribute('href') || '', false);
  // 优先采用带 role=button 的公告标题链接（新版库公告弹窗 / 详情卡）来推断正在阅读的 gid。
  for (const a of links) {
    if (a.getAttribute('role') !== 'button') continue;
    consider(a.getAttribute('href') || '', true);
    if (appid && gid) break;
  }
  return { appid, gid };
}
