/**
 * 公告阅读器：不依赖 Steam 弹窗 DOM 的独立侧边栏。
 *
 * 从 Steam 官方 events 接口按当前页面推断出的 AppID / 公告 GID 拉取公告：
 *  - 官方提供简体中文时直接展示官方译文（official: true），不需要再经过机器翻译；
 *  - 否则展示英文原文，并在每段原文下方按需调用现有翻译引擎显示中文译文。
 *
 * 整个阅读器渲染在自有 Shadow DOM 中，样式与主题插件隔离；打开、关闭、切换
 * 公告都不会改动 Steam 自己的 DOM，因此主题插件改了类名或换了主题也不受影响。
 */
import { NewsContext, NewsDetail, fetchEventDetail, fetchNewsList, isOfficialChinese } from './newsData';
import { renderBBCode } from './bbcode';
import { runtimeLog } from './runtimeLog';
import type { RuntimeLog } from './runtimeLog';

export type ReaderTranslate = (text: string) => Promise<unknown>;
export type ReaderTranslateBatch = (texts: string[], provider?: string) => Promise<unknown>;
export type ReaderLog = RuntimeLog;

export type ReaderServices = {
  translate: ReaderTranslate;
  translateBatch?: ReaderTranslateBatch;
  getJson: (url: string) => Promise<unknown>;
  log?: ReaderLog;
};

/** A paragraph unit inside the rendered article that can receive a translation row. */
export type ReaderUnit = { el: HTMLElement; text: string };

export type NewsReaderHandle = {
  close: () => void;
  dispose: () => void;
  isOpen: () => boolean;
  open: (context?: NewsContext) => void;
  refresh: (context?: NewsContext) => void;
};

type Provider = 'auto' | 'offline' | 'google' | 'mymemory' | 'dictionary';
const PROVIDERS: Array<{ id: Provider; label: string }> = [
  { id: 'offline', label: '本地模型（首选推荐）' },
  { id: 'auto', label: '自动切换（本地优先）' },
  { id: 'google', label: 'Google（备用）' },
  { id: 'mymemory', label: 'MyMemory（备用）' },
  { id: 'dictionary', label: '本地词库（应急）' },
];
const PREFS = 'swt.reader.v1';
const OWN = '[data-swt-owned]';
const SEG = '[data-swt-segment]';
const PANEL_Z = 2147483646;

const READER_CSS = `
:host{all:initial;position:fixed;top:0;right:0;bottom:0;width:min(520px,100vw);z-index:${PANEL_Z};display:flex;pointer-events:none}
:host([hidden]){display:none}
.swt-nr{pointer-events:auto;display:flex;flex-direction:column;width:100%;height:100%;background:#1b2838;color:#c7d5e0;border-left:1px solid #2c4157;box-shadow:-8px 0 28px #0008;font:14px/1.65 'Microsoft YaHei','Segoe UI',sans-serif;box-sizing:border-box}
.swt-nr *{box-sizing:border-box}
.swt-nr header{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid #2c4157;flex:0 0 auto}
.swt-nr header strong{flex:1;font-size:15px;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.swt-nr button,.swt-nr select{font:inherit;border:1px solid #3a566f;border-radius:3px;background:#243b50;color:#dce8f2;padding:5px 10px;cursor:pointer}
.swt-nr button:hover:not(:disabled){background:#2d4b66}
.swt-nr button:disabled{opacity:.5;cursor:default}
.swt-nr .swt-nr-primary{background:#156b96;border-color:#156b96;color:#fff}
.swt-nr .swt-nr-body{flex:1;min-height:0;display:flex}
.swt-nr .swt-nr-list{flex:0 0 100%;overflow:auto;padding:10px 14px;display:flex;flex-direction:column;gap:6px}
.swt-nr .swt-nr-list[hidden],.swt-nr .swt-nr-article[hidden]{display:none}
.swt-nr .swt-nr-article{flex:1;min-width:0;overflow:auto;padding:14px 18px 60px;display:none}
.swt-nr .swt-nr-article:not([hidden]){display:block}
.swt-nr .swt-nr-item{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #263c52;border-radius:0;background:transparent;padding:9px 2px;font-size:13px;line-height:1.5;color:#dbe8f2}
.swt-nr .swt-nr-item:hover{background:#1f3249}
.swt-nr .swt-nr-item small{display:block;color:#8aa1b4;font-size:11px;margin-top:3px}
.swt-nr .swt-nr-item .swt-nr-badge{display:inline-block;margin-left:6px;padding:0 5px;border-radius:3px;border:1px solid #3c6f8e;color:#9fd9f4;font-size:11px;line-height:1.5;vertical-align:1px}
.swt-nr .swt-nr-notice{padding:10px 14px;border-bottom:1px solid #2c4157;background:#182636;color:#b7cad8;font-size:12px;flex:0 0 auto}
.swt-nr .swt-nr-notice[hidden]{display:none}
.swt-nr .swt-nr-notice strong{display:block;color:#fff;font-size:13px}
.swt-nr .swt-nr-empty{color:#8aa1b4;font-size:13px;padding:8px 0}
.swt-nr .swt-nr-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 14px;border-bottom:1px solid #2c4157;font-size:12px;color:#9ab0c2;flex:0 0 auto}
.swt-nr .swt-nr-meta select{padding:4px 6px;font-size:12px}
.swt-nr .swt-nr-meta .swt-nr-spacer{flex:1}
.swt-nr h1.swt-nr-title{font-size:18px;line-height:1.45;margin:0 0 4px;color:#fff}
.swt-nr .swt-nr-byline{font-size:12px;color:#8aa1b4;margin-bottom:12px}
.swt-nr .swt-nr-content{font-size:14px;line-height:1.75;color:#dbe8f2;overflow-wrap:anywhere}
.swt-nr .swt-nr-content img{max-width:100%;height:auto;border-radius:4px;margin:6px 0}
.swt-nr .swt-nr-content a{color:#8ec8ee;text-decoration:underline;cursor:pointer}
.swt-nr .swt-nr-content h1,.swt-nr .swt-nr-content h2,.swt-nr .swt-nr-content h3{color:#fff;font-size:15px;margin:16px 0 6px}
.swt-nr .swt-nr-content ul,.swt-nr .swt-nr-content ol{padding-left:22px}
.swt-nr .swt-nb-p{margin:6px 0}
.swt-nr .swt-nb-p.swt-nb-align-center{text-align:center}
.swt-nr .swt-nb-p.swt-nb-align-right{text-align:right}
.swt-nr .swt-nb-p.swt-nb-align-justify{text-align:justify}
.swt-nr blockquote{margin:8px 0;padding:4px 10px;border-left:3px solid #42637e;background:#16283a}
.swt-nr .swt-nr-content table{border-collapse:collapse;margin:8px 0}
.swt-nr .swt-nr-content td,.swt-nr .swt-nr-content th{border:1px solid #36506a;padding:4px 8px}
.swt-nr details{margin:6px 0;padding:4px 8px;border:1px solid #36506a;border-radius:3px}
.swt-nr .swt-nr-translation{margin:0 0 8px;padding:4px 8px;border-left:2px solid #4994b9;background:#14222d80;color:#9fd9f4;font-size:13px;line-height:1.65;white-space:pre-wrap}
.swt-nr .swt-nr-translation[data-swt-label]:before{content:attr(data-swt-label);color:#76abc7;font-size:11px;display:block}
.swt-nr .swt-nr-translation.swt-nr-error{color:#f2bb80;border-left-color:#b98b49}
.swt-nr .swt-nr-status{padding:8px 14px;border-top:1px solid #2c4157;font-size:12px;color:#9ab0c2;min-height:34px;white-space:pre-line;flex:0 0 auto}
.swt-nr .swt-nr-status.swt-nr-error{color:#f2bb80}
.swt-nr .swt-nr-headfields{display:flex;gap:6px;align-items:center;padding:8px 14px;border-bottom:1px solid #2c4157;font-size:12px;color:#9ab0c2;flex:0 0 auto}
.swt-nr .swt-nr-headfields input{flex:1;min-width:0;font:inherit;padding:4px 6px;background:#14222d;color:#dbe8f2;border:1px solid #3a566f;border-radius:3px}
.swt-nr small.swt-nr-hint{display:block;color:#8aa1b4;font-size:11px;padding:2px 14px 8px}
`;

const PROVIDER_LABEL: Record<string, string> = {
  offline: '本地模型', auto: '自动切换', google: 'Google', mymemory: 'MyMemory', dictionary: '本地词库',
};

type StoredPrefs = { provider?: Provider };

function asObject(value: unknown): Record<string, unknown> | undefined {
  let v = value;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return undefined; }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

/** Render one article (title + rendered BBCode body) into `host` and return translatable units. */
export function renderNewsArticle(doc: Document, host: HTMLElement, detail: NewsDetail): { units: ReaderUnit[]; body: HTMLElement } {
  const event = detail.event;
  host.textContent = '';
  const title = doc.createElement('h1');
  title.className = 'swt-nr-title';
  title.textContent = event.title || '未命名公告';
  host.append(title);
  const byline = doc.createElement('div');
  byline.className = 'swt-nr-byline';
  const date = formatDate(event.posttime);
  byline.textContent = (detail.official ? '官方简体中文' : '原文') + (date ? ` · ${date}` : '');
  host.append(byline);
  const body = doc.createElement('div');
  body.className = 'swt-nr-content';
  body.append(renderBBCode(doc, event.body || ''));
  host.append(body);
  const units: ReaderUnit[] = [];
  body.querySelectorAll<HTMLElement>('.swt-nb-p, li, td, th, blockquote, h1, h2, h3, h4, h5, h6').forEach(el => {
    if (el.closest(OWN) || el.closest(SEG)) return;
    // Skip containers that only wrap block children (li with nested list, etc.).
    if (el.querySelector('p, div, li, ul, ol, table, h1, h2, h3, h4, h5, h6') && el.tagName !== 'LI') return;
    const text = ownText(el);
    if (!text) return;
    if (el.closest('summary')) return; // details summary stays in original language
    units.push({ el, text });
  });
  return { units, body };
}

function ownText(el: Element): string {
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll(`${OWN},${SEG},div,ul,ol,table,h1,h2,h3,h4,h5,h6,blockquote,details`).forEach(n => n.remove());
  return (clone.textContent || '').replace(/\s+/g, ' ').trim();
}

function formatDate(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  try {
    const d = new Date(seconds * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  } catch { return ''; }
}

export function mountNewsReader(doc: Document, services: ReaderServices): NewsReaderHandle {
  const win = doc.defaultView!;
  const log = services.log ?? runtimeLog(win);
  const host = doc.createElement('aside');
  host.id = 'swt-news-reader';
  host.dataset.swtOwned = '';
  host.setAttribute('aria-label', '海京公告阅读器');
  const shadow = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'open' }) : undefined;
  const root: ParentNode = shadow ?? host;
  const style = doc.createElement('style'); style.dataset.swtOwned = ''; style.textContent = READER_CSS; root.append(style);
  const panel = doc.createElement('section'); panel.className = 'swt-nr'; root.append(panel);

  // Header
  const header = doc.createElement('header');
  const back = doc.createElement('button'); back.className = 'swt-nr-back'; back.textContent = '← 列表'; back.hidden = true;
  const titleEl = doc.createElement('strong'); titleEl.textContent = '海京公告阅读器';
  const refresh = doc.createElement('button'); refresh.textContent = '刷新'; refresh.title = '重新从 Steam 拉取公告';
  const close = doc.createElement('button'); close.textContent = '×'; close.title = '关闭阅读器';
  header.append(back, titleEl, refresh, close); panel.append(header);

  // Context fields (manual fallback when the page has no recognisable game link)
  const fields = doc.createElement('div'); fields.className = 'swt-nr-headfields';
  const appInput = doc.createElement('input'); appInput.placeholder = '游戏 AppID，如 593110'; appInput.inputMode = 'numeric';
  appInput.setAttribute('aria-label', '游戏 AppID');
  const goButton = doc.createElement('button'); goButton.className = 'swt-nr-primary'; goButton.textContent = '读取';
  fields.append(appInput, goButton); panel.append(fields);

  const notice = doc.createElement('div'); notice.className = 'swt-nr-notice'; notice.hidden = true; panel.append(notice);

  // Toolbar for the article view: translation source + language mode.
  const meta = doc.createElement('div'); meta.className = 'swt-nr-meta'; meta.hidden = true;
  const providerLabel = doc.createElement('label'); providerLabel.textContent = '翻译源 ';
  const providerSelect = doc.createElement('select'); providerSelect.setAttribute('aria-label', '翻译源');
  for (const p of PROVIDERS) { const o = doc.createElement('option'); o.value = p.id; o.textContent = p.label; providerSelect.append(o); }
  providerLabel.append(providerSelect);
  const translateAll = doc.createElement('button'); translateAll.className = 'swt-nr-primary'; translateAll.textContent = '翻译本页';
  const restore = doc.createElement('button'); restore.textContent = '还原'; restore.title = '移除机器译文';
  meta.append(providerLabel, translateAll, restore); panel.append(meta);

  const bodyWrap = doc.createElement('div'); bodyWrap.className = 'swt-nr-body'; panel.append(bodyWrap);
  const listView = doc.createElement('div'); listView.className = 'swt-nr-list'; bodyWrap.append(listView);
  const articleView = doc.createElement('div'); articleView.className = 'swt-nr-article'; articleView.hidden = true; bodyWrap.append(articleView);

  const statusEl = doc.createElement('div'); statusEl.className = 'swt-nr-status'; statusEl.setAttribute('role', 'status'); statusEl.setAttribute('aria-live', 'polite');
  statusEl.textContent = '从 Steam 官方接口读取公告；官方有中文时直接显示官方译文。'; panel.append(statusEl);

  // State
  let prefs: StoredPrefs = {};
  try { const raw = JSON.parse(win.localStorage.getItem(PREFS) || '{}'); if (raw && typeof raw === 'object') prefs = raw; } catch { /* ignore */ }
  if (!prefs.provider || !PROVIDERS.some(p => p.id === prefs.provider)) prefs.provider = 'auto';
  providerSelect.value = prefs.provider;
  const save = () => { try { win.localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch { /* ignore */ } };

  let context: NewsContext = {};
  let currentDetail: NewsDetail | undefined;
  let units: ReaderUnit[] = [];
  let translations = new Map<HTMLElement, HTMLElement>();
  let epoch = 0;
  let busy = false;
  let disposed = false;
  let opened = false;
  let view: 'list' | 'article' = 'list';
  const sessionCache = new Map<string, string>();

  const setStatus = (text: string, isError = false) => { statusEl.textContent = text; statusEl.classList.toggle('swt-nr-error', isError); };
  const setNotice = (text?: string) => {
    if (!text) { notice.hidden = true; notice.textContent = ''; return; }
    notice.hidden = false; notice.textContent = text;
  };

  const closeReader = () => {
    if (!opened) return;
    opened = false; epoch++;
    removeTranslations(); currentDetail = undefined;
    host.hidden = true;
    // Clear article so stale results do not survive until next open.
    articleView.textContent = ''; listView.textContent = ''; translations.clear(); units = []; currentDetail = undefined;
    setNotice();
    setStatus('');
    log.info('reader.close', '');
  };

  const removeTranslations = () => {
    for (const node of translations.values()) { try { node.remove(); } catch { /* ignore */ } }
    translations = new Map();
    for (const u of units) u.el.removeAttribute('data-swt-host');
  };

  const openArticle = async (gid: string) => {
    if (!context.appid) { setStatus('缺少游戏 AppID，请在页面打开游戏库或在上方输入 AppID。', true); return; }
    const appid = context.appid;
    const myEpoch = ++epoch;
    view = 'article'; listView.hidden = true; articleView.hidden = false; back.hidden = false;
    meta.hidden = false; titleEl.textContent = '正在读取公告…';
    setStatus('正在从 Steam 官方接口读取公告…');
    try {
      const detail = await fetchEventDetail(url => services.getJson(url), appid, gid);
      if (myEpoch !== epoch || disposed) return;
      currentDetail = detail; removeTranslations(); units = [];
      articleView.textContent = '';
      const rendered = renderNewsArticle(doc, articleView, detail);
      units = rendered.units;
      titleEl.textContent = detail.event.title || '公告';
      const official = detail.official || isOfficialChinese(detail.event);
      translateAll.hidden = official; restore.hidden = official;
      if (official) {
        setStatus('已显示 Steam 官方简体中文，无需机器翻译。');
      } else {
        setStatus(`原文为英文（${units.length} 段）。点击「翻译本页」按段显示中文译文，也可先切换翻译源。`);
      }
      log.info('reader.article', `appid=${appid} gid=${gid} official=${official} units=${units.length}`);
    } catch (error) {
      if (myEpoch !== epoch || disposed) return;
      titleEl.textContent = '公告读取失败';
      setStatus(errorMessage(error), true);
      log.warn('reader.article_failed', `gid=${gid} reason=${String((error as Error)?.message || error)}`);
    }
    refreshToolbarVisibility();
  };

  const refreshToolbarVisibility = () => {
    const official = !!currentDetail && (currentDetail.official || isOfficialChinese(currentDetail.event));
    meta.hidden = view !== 'article' || !currentDetail;
    translateAll.hidden = official; restore.hidden = official || translations.size === 0;
  };

  const loadList = async () => {
    if (!context.appid) {
      view = 'list'; listView.hidden = false; articleView.hidden = true; meta.hidden = true; back.hidden = true;
      titleEl.textContent = '海京公告阅读器';
      listView.textContent = '';
      const empty = doc.createElement('div'); empty.className = 'swt-nr-empty';
      empty.textContent = '未检测到游戏 AppID。请打开某个游戏的「新情报速递」或更新公告页，或在下方输入游戏 AppID 后点击「读取」。';
      listView.append(empty);
      setStatus('');
      return;
    }
    const appid = context.appid;
    const myEpoch = ++epoch;
    view = 'list'; listView.hidden = false; articleView.hidden = true; meta.hidden = true; back.hidden = true;
    titleEl.textContent = `公告 · App ${appid}`;
    setStatus('正在读取公告列表…');
    try {
      const events = await fetchNewsList(url => services.getJson(url), appid, 12, 0);
      if (myEpoch !== epoch || disposed) return;
      listView.textContent = '';
      if (!events.length) {
        const empty = doc.createElement('div'); empty.className = 'swt-nr-empty';
        empty.textContent = '这款游戏暂无可读公告（接口没有返回带正文的条目）。';
        listView.append(empty); setStatus(''); return;
      }
      for (const ev of events) {
        const item = doc.createElement('button'); item.className = 'swt-nr-item'; item.type = 'button';
        const label = doc.createElement('span'); label.textContent = ev.title || '（无标题）';
        item.append(label);
        const official = isOfficialChinese(ev);
        if (official) { const badge = doc.createElement('span'); badge.className = 'swt-nr-badge'; badge.textContent = '官方中文'; item.append(badge); }
        const date = formatDate(ev.posttime);
        if (date) { const small = doc.createElement('small'); small.textContent = date; item.append(small); }
        item.onclick = () => { void openArticle(ev.gid); };
        listView.append(item);
      }
      setStatus(`共 ${events.length} 条公告，点击标题阅读；官方有简中时直接显示官方译文。`);
      log.info('reader.list', `appid=${appid} count=${events.length}`);
    } catch (error) {
      if (myEpoch !== epoch || disposed) return;
      listView.textContent = '';
      const empty = doc.createElement('div'); empty.className = 'swt-nr-empty';
      empty.textContent = '公告列表读取失败。可检查网络后重试，或直接打开某条公告的标题读取正文。';
      listView.append(empty);
      setStatus(errorMessage(error), true);
      log.warn('reader.list_failed', `appid=${appid} reason=${String((error as Error)?.message || error)}`);
    }
  };

  /** Translate one unit and append a translation row under it. */
  const appendTranslation = (unit: ReaderUnit, translated: string, label: string, isError = false) => {
    if (translations.has(unit.el)) return;
    const node = doc.createElement('div'); node.className = 'swt-nr-translation' + (isError ? ' swt-nr-error' : '');
    node.dataset.swtOwned = '';
    if (label) node.dataset.swtLabel = label;
    node.textContent = translated;
    unit.el.setAttribute('data-swt-host', '');
    if (unit.el.parentElement) unit.el.after(node); else unit.el.append(node);
    translations.set(unit.el, node);
  };

  const translateOne = async (unit: ReaderUnit): Promise<void> => {
    const source = unit.text;
    if (sessionCache.has(source)) { appendTranslation(unit, sessionCache.get(source)!, '译文：'); refreshToolbarVisibility(); return; }
    const response = asObject(await callTranslate(source));
    if (!response || response.ok !== true || typeof response.text !== 'string' || !response.text.trim()) {
      throw new Error(typeof response?.error === 'string' ? response.error : '翻译服务未返回文字。');
    }
    const provider = typeof response.provider === 'string' ? response.provider : prefs.provider!;
    sessionCache.set(source, response.text);
    const label = `${response.kind === 'dictionary' ? '词库匹配' : '译文'} · ${PROVIDER_LABEL[provider] || provider}：`;
    appendTranslation(unit, response.text, label);
    refreshToolbarVisibility();
  };

  const callTranslate = (text: string): Promise<unknown> => {
    const batch = services.translateBatch;
    if (batch) return batch([text], prefs.provider).then(unwrapItemsFirst);
    return services.translate(text).then(unwrapItemsFirst);
  };
  const unwrapItemsFirst = (value: unknown): unknown => {
    const obj = asObject(value);
    if (obj && Array.isArray(obj.items) && obj.items.length) return obj.items[0];
    return value;
  };

  const translatePage = async () => {
    if (busy || !units.length) return;
    busy = true; translateAll.disabled = true;
    const myEpoch = epoch;
    let done = 0; let failed = 0;
    try {
      setStatus(`正在翻译 0 / ${units.length} 段…`);
      for (const unit of units) {
        if (myEpoch !== epoch || !opened || !host.isConnected) return;
        try {
          await translateOne(unit);
          if (myEpoch !== epoch || !opened || !host.isConnected) return;
          done++;
          setStatus(`正在翻译 ${done + failed} / ${units.length} 段…`);
        } catch (error) {
          if (myEpoch !== epoch || !opened || !host.isConnected) return;
          failed++;
          const message = errorMessage(error);
          appendTranslation(unit, `本段未完成：${message}`, '', true);
          log.warn('reader.translate_unit_failed', `reason=${message}`);
        }
      }
      if (myEpoch !== epoch || !opened || !host.isConnected) return;
      setStatus(failed ? `已翻译 ${done} 段，${failed} 段未完成，可稍后点「翻译本页」重试。` : `已完成，本页显示 ${done} 段译文。`, failed > 0);
      log.info('reader.translate_finish', `provider=${prefs.provider} done=${done} failed=${failed}`);
    } finally {
      busy = false; translateAll.disabled = false; refreshToolbarVisibility();
    }
  };

  const errorMessage = (error: unknown): string => {
    const raw = typeof error === 'string' ? error : (error as { message?: string })?.message || '';
    if (/timeout|timed?\s*out|超时/i.test(raw)) return '翻译等待超时，请稍后重试或改用本地模型。';
    if (/429|rate.?limit|限流/i.test(raw) && !/[\u4e00-\u9fff]/.test(raw)) return '翻译服务暂时限流，请稍后重试。';
    if (/fetch|network|connection|SSL|certificate/i.test(raw) && !/[\u4e00-\u9fff]/.test(raw)) return '网络请求失败，请检查连接后重试。';
    return /[\u4e00-\u9fff]/.test(raw) ? raw : '读取失败，请稍后重试。';
  };

  // Events
  back.onclick = () => { epoch++; view = 'list'; articleView.hidden = true; listView.hidden = false; meta.hidden = true; back.hidden = true; setStatus(''); };
  refresh.onclick = () => { void reloadFromContext(); };
  close.onclick = () => closeReader();
  goButton.onclick = () => triggerGo();
  const triggerGo = () => {
    const id = Number(appInput.value.trim());
    if (!Number.isInteger(id) || id <= 0 || id >= 100000000) { setStatus('请输入有效的数字 AppID（例如 593110）。', true); return; }
    context = { ...context, appid: id }; void loadList();
  };
  appInput.addEventListener('keydown', (ev: KeyboardEvent) => { if (ev.key === 'Enter') { ev.preventDefault(); triggerGo(); } });
  translateAll.onclick = () => { void translatePage(); };
  restore.onclick = () => {
    epoch++; // cancel any in-flight translation loop
    removeTranslations(); sessionCache.clear(); refreshToolbarVisibility();
    if (currentDetail) setStatus('已移除机器译文，原文保持不变。');
  };
  providerSelect.onchange = () => {
    prefs.provider = providerSelect.value as Provider; save(); sessionCache.clear(); removeTranslations(); refreshToolbarVisibility();
    if (view === 'article') setStatus(`已切换到${PROVIDER_LABEL[prefs.provider] || prefs.provider}，点击「翻译本页」重新翻译。`);
  };

  const reloadFromContext = async () => {
    if (!opened) return;
    // Keep context in sync with the page (a game page may have changed since first open).
    const detected = detectContextFromDom(doc);
    context = { ...detected, ...(context.appid && !detected.appid ? {} : {}) };
    if (!context.appid) context = detected;
    appInput.value = context.appid ? String(context.appid) : '';
    await loadList();
  };

  const open = (ctx?: NewsContext) => {
    if (disposed && !host.isConnected) {
      // Re-mount after a previous close removed nothing (we keep the node attached and hidden).
    }
    opened = true; disposed = false;
    host.hidden = false;
    if (!host.isConnected) doc.body.append(host);
    if (ctx) context = { ...context, ...ctx };
    if (!context.appid && !ctx) context = detectContextFromDom(doc);
    appInput.value = context.appid ? String(context.appid) : '';
    log.info('reader.open', `appid=${context.appid ?? ''} gid=${context.gid ?? ''}`);
    if (context.gid && context.appid) { void openArticle(context.gid); }
    else { void loadList(); }
  };

  host.hidden = true;
  // Escape closes the reader (listener is document-level because focus may stay in the page).
  const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape' && opened) closeReader(); };
  win.addEventListener('keydown', onKey);
  doc.body.append(host);

  const dispose = () => {
    if (disposed && !host.isConnected) return;
    closeReader();
    disposed = true; opened = false;
    win.removeEventListener('keydown', onKey);
    try { host.remove(); } catch { /* ignore */ }
  };
  const handle: NewsReaderHandle = {
    open: (ctx?: NewsContext) => open(ctx),
    close: () => closeReader(),
    dispose,
    isOpen: () => opened,
    refresh: (ctx?: NewsContext) => { if (opened) { if (ctx) context = { ...context, ...ctx }; void reloadFromContext(); } },
  };
  return handle;
}

/** Detect AppID / GID from the live library page without relying on hashed class names. */
export function detectContextFromDom(doc: Document): NewsContext {
  try {
    const result: NewsContext = {};
    const unwrap = (href: string) => href.replace(/^steam:\/\/openurl(?:_external)?\//i, '');
    const links = [...doc.querySelectorAll('a[href]')];
    // 1. Library detail card / any news link with a full store URL.
    for (const a of links) {
      const href = unwrap(a.getAttribute('href') || '');
      const m = /store\.steampowered\.com\/news\/app\/(\d+)(?:\/view\/(\d+))?/i.exec(href);
      if (m) {
        result.appid = Number(m[1]);
        if (m[2] && /^\d{5,25}$/.test(m[2])) result.gid = m[2];
        if (a.getAttribute('role') === 'button' && result.gid) break;
      }
    }
    if (!result.appid) {
      const m = /store\.steampowered\.com\/(?:app|news\/app)\/(\d+)/i.exec(unwrap(doc.URL || ''));
      if (m) result.appid = Number(m[1]);
    }
    // 2. External store page URL itself may carry the gid.
    const urlGid = /\/(?:view|detail)\/(\d{5,25})/.exec(unwrap(doc.URL || ''));
    if (!result.gid && urlGid) result.gid = urlGid[1];
    // 3. Fallback: game link in the library page (appid).
    if (!result.appid) {
      for (const a of links) {
        const href = unwrap(a.getAttribute('href') || '');
        const m = /steamcommunity\.com\/app\/(\d+)/i.exec(href);
        if (m) { result.appid = Number(m[1]); break; }
      }
    }
    return result;
  } catch { return {}; }
}

// Re-export a helper for tests to format a local date without relying on locale.
export { formatDate };
