/**
 * Steam 公告 BBCode → 安全 DOM。
 *
 * 接口返回的正文是 Steam BBCode（[p] [b] [list][*]… [url=…] [img …] [expand] …），
 * 这里用一个小型栈式解析器把它构造成真实 DOM 节点（只用 createElement / createTextNode，
 * 不经过 innerHTML），链接只允许 http/https，图片只允许 https，所有文本都作为文本节点输出。
 */

const CLAN_IMAGE_PREFIX = '{STEAM_CLAN_IMAGE}';
const CLAN_IMAGE_BASE = 'https://clan.cloudflare.steamstatic.com/images';

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', rsquo: '\u2019', lsquo: '\u2018',
  rdquo: '\u201d', ldquo: '\u201c', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', times: '\u00d7',
};

/** 解码 Steam 文本里的基础 HTML 实体（&amp; &#39; &nbsp; 等）。 */
export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      try { return String.fromCodePoint(code); } catch { return whole; }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

/** 只接受 http(s) 链接；Steam 的 steam://openurl 包装会解开后校验。 */
export function safeHttpUrl(raw: string): string | undefined {
  let value = decodeEntities(raw).trim();
  if (!value) return undefined;
  const wrapped = /^steam:\/\/openurl(?:_external)?\/(.+)$/i.exec(value);
  if (wrapped) value = wrapped[1];
  if (/^\/\//.test(value)) value = 'https:' + value;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = 'https://' + value;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch { return undefined; }
}

/** `{STEAM_CLAN_IMAGE}/…` 换成 Steam CDN 地址；仅接受 https 图片。 */
export function safeImageUrl(raw: string): string | undefined {
  let value = decodeEntities(raw).trim();
  if (!value) return undefined;
  if (value.startsWith(CLAN_IMAGE_PREFIX)) value = CLAN_IMAGE_BASE + value.slice(CLAN_IMAGE_PREFIX.length);
  else if (value.startsWith('steamcommunity.com/')) value = 'https://' + value;
  try {
    const url = new URL(value, 'https://steamcommunity.com/');
    return url.protocol === 'https:' ? url.href : undefined;
  } catch { return undefined; }
}

type Attrs = { flags: Record<string, string | true>; default?: string };

/** 解析标签名后的属性区：`="v"`（默认值）、`key="v"`、`key=v`、`key`。 */
function parseAttrs(raw: string): Attrs {
  const flags: Record<string, string | true> = {};
  let defaultValue: string | undefined;
  let i = 0;
  const n = raw.length;
  const skip = () => { while (i < n && /\s/.test(raw[i])) i++; };
  const readValue = (): string => {
    skip();
    if (i >= n) return '';
    const quote = raw[i];
    if (quote === '"' || quote === "'") {
      i++;
      const end = raw.indexOf(quote, i);
      const v = end < 0 ? raw.slice(i) : raw.slice(i, end);
      i = end < 0 ? n : end + 1;
      return v;
    }
    const start = i;
    while (i < n && !/\s/.test(raw[i])) i++;
    return raw.slice(start, i);
  };
  while (i < n) {
    skip();
    if (i >= n) break;
    if (raw[i] === '=') {
      i++;
      defaultValue = readValue();
      continue;
    }
    const keyStart = i;
    while (i < n && /[A-Za-z0-9_-]/.test(raw[i])) i++;
    if (i === keyStart) { i++; continue; }
    const key = raw.slice(keyStart, i).toLowerCase();
    skip();
    if (raw[i] === '=') { i++; flags[key] = readValue(); }
    else flags[key] = true;
  }
  return { flags, default: defaultValue };
}

type Token = { type: 'text'; text: string; raw?: boolean } | { type: 'open'; name: string; attrs: Attrs } | { type: 'close'; name: string };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = source.length;
  let textStart = 0;
  const pushText = (end: number) => { if (end > textStart) tokens.push({ type: 'text', text: source.slice(textStart, end) }); };
  while (i < n) {
    const open = source.indexOf('[', i);
    if (open < 0) break;
    // 寻找与 '[' 配对的 ']'，跳过引号内的 ']'。
    let j = open + 1;
    let quote = '';
    while (j < n) {
      const ch = source[j];
      if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ']') break;
      j++;
    }
    if (j >= n) break;
    const inside = source.slice(open + 1, j);
    const m = /^(\/?)([A-Za-z*][A-Za-z0-9*_]*)([\s\S]*)$/.exec(inside);
    if (!m) { i = open + 1; continue; }
    pushText(open);
    const name = m[2].toLowerCase();
    const closing = m[1] === '/';
    const rest = m[3];
    if (!closing) {
      // 原样区块：内容不解析标签。
      if (name === 'noparse' || name === 'plain' || name === 'code' || name === 'pre') {
        const endTag = new RegExp(`\\[\\/${name}\\]`, 'i');
        const restText = source.slice(j + 1);
        const endMatch = endTag.exec(restText);
        const content = endMatch ? restText.slice(0, endMatch.index) : restText;
        if (name === 'noparse' || name === 'plain') tokens.push({ type: 'text', text: content, raw: true });
        else tokens.push({ type: 'open', name: 'pre', attrs: { flags: {} } }, { type: 'text', text: content, raw: true }, { type: 'close', name: 'pre' });
        i = j + 1 + (endMatch ? endMatch.index + endMatch[0].length : restText.length);
        textStart = i;
        continue;
      }
      // [img]…[/img] 与 [img src="…"] 两种写法都在这里直接消化。
      if (name === 'img') {
        const attrs = parseAttrs(rest);
        let src = typeof attrs.flags.src === 'string' ? attrs.flags.src : '';
        if (!src) {
          const endMatch = /\[\/img\]/i.exec(source.slice(j + 1));
          if (endMatch) {
            src = source.slice(j + 1, j + 1 + endMatch.index).replace(/\[[^\]]*\]/g, '').trim();
            i = j + 1 + endMatch.index + endMatch[0].length;
          } else i = j + 1;
        } else i = j + 1;
        tokens.push({ type: 'open', name: 'img', attrs: { flags: { src } } });
        textStart = i;
        continue;
      }
    }
    if (closing) tokens.push({ type: 'close', name });
    else tokens.push({ type: 'open', name, attrs: parseAttrs(rest) });
    i = j + 1;
    textStart = i;
  }
  pushText(n);
  return tokens;
}

type Frame = { kind: string; el: Element };

const INLINE_KINDS = new Set(['b', 'i', 'u', 's', 'sub', 'sup', 'small', 'span', 'a', 'color', 'unknown-inline']);
const LEAF_BLOCKS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const CLOSABLE: Record<string, string> = {
  b: 'b', strong: 'b', i: 'i', em: 'i', u: 'u', s: 's', strike: 's', sub: 'sub', sup: 'sup', small: 'small',
  color: 'color', highlight: 'color', url: 'a', dynamiclink: 'a', p: 'p', h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h4', h5: 'h5', h6: 'h6',
  list: 'ul', olist: 'ol', quote: 'blockquote', blockquote: 'blockquote', expand: 'expand', spoiler: 'spoiler',
  table: 'table', tr: 'tr', td: 'td', th: 'th', pre: 'pre',
};

/** 解析 Steam BBCode 为 DocumentFragment（所有内容安全地由 DOM API 创建）。 */
export function renderBBCode(doc: Document, bbcode: string): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  const stack: Frame[] = [{ kind: '#root', el: fragment as unknown as Element }];
  let pendingBreaks = 0;
  const top = (): Frame => stack[stack.length - 1];
  const append = (node: Node): void => { top().el.appendChild(node); };
  const topIsBlock = (): boolean => {
    const kind = top().kind;
    return kind === '#root' || kind === 'p' || LEAF_BLOCKS.has(kind) || kind === 'li' || kind === 'td' || kind === 'th' || kind === 'blockquote'
      || kind === 'ul' || kind === 'ol' || kind === 'expand' || kind === 'spoiler' || kind === 'table' || kind === 'tr' || kind === 'pre';
  };
  const flushBreaks = () => {
    if (pendingBreaks <= 0) return;
    const count = Math.min(2, pendingBreaks);
    pendingBreaks = 0;
    if (topIsBlock()) return;
    for (let i = 0; i < count; i++) append(doc.createElement('br'));
  };
  const popWhile = (predicate: (kind: string) => boolean) => {
    while (stack.length > 1 && predicate(top().kind)) stack.pop();
  };
  /** 关闭到最近一层容器：弹出未闭合的行内元素和未结束的段落/标题。 */
  const closeToContainer = () => {
    popWhile(kind => INLINE_KINDS.has(kind) || LEAF_BLOCKS.has(kind));
  };
  const popTo = (kind: string): Frame | undefined => {
    for (let idx = stack.length - 1; idx > 0; idx--) {
      if (stack[idx].kind === kind) {
        const frame = stack[idx];
        stack.length = idx;
        return frame;
      }
    }
    return undefined;
  };
  const frameKindFor = (name: string): string => {
    switch (name) {
      case 'strong': return 'b';
      case 'em': return 'i';
      case 'strike': return 's';
      case 'highlight': return 'color';
      case 'url': case 'dynamiclink': return 'a';
      default: return name;
    }
  };

  const open = (token: Extract<Token, { type: 'open' }>) => {
    const { name, attrs } = token;
    const defaultAttr = typeof attrs.default === 'string' ? decodeEntities(attrs.default) : '';
    if (name === '*') {
      // [*] 列表项：关闭上一个未结束的列表项，再在最近的列表里开新 li。
      popWhile(kind => INLINE_KINDS.has(kind) || LEAF_BLOCKS.has(kind) || kind === 'li');
      pendingBreaks = 0;
      let listIndex = -1;
      for (let idx = stack.length - 1; idx > 0; idx--) {
        const k = stack[idx].kind;
        if (k === 'ul' || k === 'ol') { listIndex = idx; break; }
        if (!LEAF_BLOCKS.has(k) && k !== 'li' && !INLINE_KINDS.has(k)) break;
      }
      if (listIndex < 0) return;
      stack.length = listIndex + 1;
      const li = doc.createElement('li');
      append(li);
      stack.push({ kind: 'li', el: li });
      return;
    }
    if (name === 'hr') { pendingBreaks = 0; append(doc.createElement('hr')); return; }
    if (name === 'img') {
      const src = typeof attrs.flags.src === 'string' ? safeImageUrl(attrs.flags.src) : undefined;
      if (!src) return;
      flushBreaks();
      const img = doc.createElement('img');
      img.src = src; img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer'; img.className = 'swt-nb-img';
      append(img);
      return;
    }
    if (name === 'br') { pendingBreaks++; return; }
    if (name === 'color' || name === 'highlight') {
      flushBreaks();
      const el = doc.createElement('span');
      el.className = 'swt-nb-color';
      const color = (attrs.default || '').trim();
      if (/^#[0-9a-fA-F]{3,8}$/.test(color) || /^[a-zA-Z]{3,20}$/.test(color)) el.style.color = color;
      append(el); stack.push({ kind: 'color', el }); return;
    }
    if (name === 'url' || name === 'dynamiclink') {
      const rawHref = typeof attrs.flags.href === 'string' ? attrs.flags.href : defaultAttr;
      const href = safeHttpUrl(rawHref);
      flushBreaks();
      const el = doc.createElement(href ? 'a' : 'span');
      if (href && el.tagName === 'A') {
        const a = el as HTMLAnchorElement;
        a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; a.referrerPolicy = 'no-referrer';
        a.className = 'swt-nb-link'; a.dataset.swtHref = href;
      }
      append(el); stack.push({ kind: 'a', el }); return;
    }
    if (name === 'previewyoutube') {
      const raw = (typeof attrs.default === 'string' ? attrs.default
        : typeof attrs.flags.id === 'string' ? attrs.flags.id : '').split(';')[0].trim();
      if (/^[A-Za-z0-9_-]{6,20}$/.test(raw)) {
        flushBreaks();
        const a = doc.createElement('a');
        a.href = `https://www.youtube.com/watch?v=${encodeURIComponent(raw)}`;
        a.target = '_blank'; a.rel = 'noopener noreferrer nofollow'; a.className = 'swt-nb-link swt-nb-video';
        a.textContent = '▶ 在 YouTube 观看视频';
        a.dataset.swtOwned = '';
        append(a);
      }
      return;
    }
    if (name === 'pre') {
      closeToContainer(); pendingBreaks = 0;
      const pre = doc.createElement('pre'); pre.className = 'swt-nb-pre';
      append(pre); stack.push({ kind: 'pre', el: pre }); return;
    }
    if (LEAF_BLOCKS.has(name)) {
      // [p] / [h1..h6]：结束未闭合的行内标签与段落，开新的块。
      popWhile(kind => INLINE_KINDS.has(kind) || (LEAF_BLOCKS.has(kind) && kind !== 'li'));
      // 段落里不应残留 li/td/th 的嵌套：li 里的 [p] 保留在 li 内部。
      pendingBreaks = 0;
      const el = doc.createElement(name === 'p' ? 'div' : name);
      if (name === 'p') {
        el.className = 'swt-nb-p';
        const align = typeof attrs.flags.align === 'string' ? attrs.flags.align.toLowerCase() : '';
        if (align === 'center' || align === 'right' || align === 'justify') el.classList.add('swt-nb-align-' + align);
      }
      append(el); stack.push({ kind: name, el }); return;
    }
    if (name === 'list' || name === 'olist') {
      closeToContainer(); pendingBreaks = 0;
      const el = doc.createElement(name === 'list' ? 'ul' : 'ol');
      el.className = 'swt-nb-list';
      append(el); stack.push({ kind: name === 'list' ? 'ul' : 'ol', el }); return;
    }
    if (name === 'expand' || name === 'spoiler') {
      closeToContainer(); pendingBreaks = 0;
      const details = doc.createElement('details');
      details.className = 'swt-nb-expand';
      details.open = typeof attrs.flags.expanded === 'string' && attrs.flags.expanded.toLowerCase() === 'true';
      const summary = doc.createElement('summary');
      summary.textContent = name === 'spoiler' ? '剧透内容（点击展开）'
        : attrs.flags.type === 'showmore' ? '显示更多' : '展开查看';
      details.append(summary);
      append(details); stack.push({ kind: name === 'spoiler' ? 'spoiler' : 'expand', el: details }); return;
    }
    if (name === 'quote' || name === 'blockquote') {
      closeToContainer(); pendingBreaks = 0;
      const el = doc.createElement('blockquote'); el.className = 'swt-nb-quote';
      const who = typeof attrs.default === 'string' ? attrs.default.trim()
        : typeof attrs.flags.who === 'string' ? attrs.flags.who.trim() : '';
      if (who) { const cite = doc.createElement('cite'); cite.textContent = decodeEntities(who); el.append(cite); }
      append(el); stack.push({ kind: 'blockquote', el }); return;
    }
    if (name === 'table') {
      closeToContainer(); pendingBreaks = 0;
      const el = doc.createElement('table'); el.className = 'swt-nb-table';
      append(el); stack.push({ kind: 'table', el }); return;
    }
    if (name === 'tr') {
      popWhile(kind => INLINE_KINDS.has(kind) || kind === 'td' || kind === 'th' || kind === 'p');
      pendingBreaks = 0;
      if (!stack.some(f => f.kind === 'table')) return;
      const tr = doc.createElement('tr'); append(tr); stack.push({ kind: 'tr', el: tr }); return;
    }
    if (name === 'td' || name === 'th') {
      popWhile(kind => INLINE_KINDS.has(kind) || kind === 'td' || kind === 'th' || kind === 'p');
      pendingBreaks = 0;
      if (!stack.some(f => f.kind === 'tr')) return;
      const cell = doc.createElement(name); append(cell); stack.push({ kind: name, el: cell }); return;
    }
    if (INLINE_KINDS.has(frameKindFor(name)) || ['b', 'i', 'u', 's', 'sub', 'sup', 'small', 'strong', 'em', 'strike'].includes(name)) {
      flushBreaks();
      const el = doc.createElement(name === 'strong' ? 'strong' : name === 'em' ? 'em' : name === 'strike' ? 's' : name);
      append(el); stack.push({ kind: frameKindFor(name), el }); return;
    }
    // 未知标签：忽略标签本身，内部文字仍按当前容器输出。
  };

  const close = (name: string) => {
    if (name === '*') { popTo('li'); return; }
    const kind = CLOSABLE[name];
    if (!kind) return;
    const frame = popTo(kind);
    if (frame && kind === 'a') {
      const a = frame.el;
      if (!(a.textContent || '').trim() && a.getAttribute('href')) a.textContent = a.getAttribute('href')!;
    }
  };

  for (const token of tokenize(bbcode)) {
    if (token.type === 'text') {
      if (top().kind === 'pre' || token.raw) {
        append(doc.createTextNode(token.raw ? token.text : decodeEntities(token.text)));
        continue;
      }
      const text = decodeEntities(token.text).replace(/\r\n?/g, '\n').replace(/[\u00a0\t]/g, ' ');
      const lines = text.split('\n');
      for (let li = 0; li < lines.length; li++) {
        if (li > 0) pendingBreaks++;
        const line = lines[li].replace(/ {2,}/g, ' ');
        if (!line.trim()) continue;
        flushBreaks();
        append(doc.createTextNode(line));
      }
    } else if (token.type === 'open') open(token);
    else close(token.name);
  }
  return fragment;
}

export type TextUnit = { el: HTMLElement; text: string; kind: 'heading' | 'paragraph' | 'list' | 'quote' | 'cell' };

/** 收集可逐段翻译的块（标题、段落、列表项、引用、表格单元格内直接文字）。 */
export function collectBlockUnits(root: ParentNode, skip?: (text: string) => boolean): TextUnit[] {
  const units: TextUnit[] = [];
  const visit = (parent: Element) => {
    for (const child of [...parent.children]) {
      const el = child as HTMLElement;
      if (el.hasAttribute('data-swt-owned')) continue;
      if (el.matches('script,style,summary,pre')) continue;
      if (el.matches('ul,ol')) {
        for (const item of [...el.children]) if (item.matches('li')) visit(item);
        continue;
      }
      if (el.matches('td,th,blockquote,li')) {
        const unit = ownUnit(el as HTMLElement, skip);
        if (unit) units.push(unit);
        visit(el);
        continue;
      }
      if (el.matches('h1,h2,h3,h4,h5,h6,div.swt-nb-p')) {
        const unit = ownUnit(el as HTMLElement, skip);
        if (unit) units.push(unit);
        // 标题/段落内部不应再有块，但容错处理嵌套。
        if (el.querySelector('div.swt-nb-p,ul,ol,table')) visit(el);
        continue;
      }
      if (el.matches('.swt-nb-img,img,a.swt-nb-video,br,hr')) continue;
      visit(el);
    }
  };
  visit(root as Element);
  return units;
}

function ownUnit(el: HTMLElement, skip?: (text: string) => boolean): TextUnit | undefined {
  const tag = el.tagName;
  let text: string;
  if (tag === 'LI' || tag === 'TD' || tag === 'TH' || tag === 'BLOCKQUOTE') {
    // 只取本元素直属文字（不含嵌套列表/嵌套段落，那些在下面单独成为单元）。
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('ul,ol,div,table,h1,h2,h3,h4,h5,h6,blockquote,details').forEach(n => n.remove());
    text = (clone.textContent || '').trim();
  } else text = (el.textContent || '').trim();
  if (!text || (skip && skip(text))) return undefined;
  const kind: TextUnit['kind'] = /^H[1-6]$/.test(tag) ? 'heading'
    : tag === 'LI' ? 'list' : tag === 'BLOCKQUOTE' ? 'quote'
    : tag === 'TD' || tag === 'TH' ? 'cell' : 'paragraph';
  return { el, text, kind };
}

/** 不需要翻译的短标签（界面式文字，如 "Windows"、版本号）。可按需扩展。 */
export function isWorthTranslating(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 3) return false;
  if (!/[A-Za-z\u00c0-\u024f]/.test(trimmed)) return false;
  // 纯 URL / 邮箱 / 版本号不翻译
  if (/^(https?:\/\/|www\.)\S+$/i.test(trimmed)) return false;
  if (/^[\d\s.\-+_/()[\]]+$/.test(trimmed)) return false;
  return true;
}
