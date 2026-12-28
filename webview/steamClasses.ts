/**
 * Semantic Steam CSS-module names → hashed class names, read from Millennium's
 * classMapList (`MILLENNIUM_API.classMapList`).
 *
 * Steam's React UI (library "新情报速递", update articles, workshop) uses
 * hashed class names that change between client builds. The same semantic name
 * appears in several CSS modules with different hashes (for example
 * `EventDetailsBody` exists in both the library event page and an unrelated
 * update dialog, and `EventDetailsBody`/`PartnerEvent` differ between the
 * event detail page and the 新情报速递 feed popup), so flattening every map
 * together would select the wrong element. Each group below is only taken from
 * maps that positively contain companion keys of that CSS module.
 *
 * The built-in fallbacks keep the translator working when classMapList is
 * unavailable (web pages, tests, or a Steam build where Millennium cannot
 * read the maps).
 */
export type SteamClassMap = Record<string, string[]>;

type GroupSpec = {
  /** Companion keys that identify the CSS module this group's hashes belong to. */
  identify: string[];
  /**
   * How many companion keys a map must export before it is trusted. A single
   * shared key (for example `EventDetailsBody`, which also exists in the
   * unrelated update dialog module) is not distinctive enough.
   */
  minIdentify?: number;
  /** Maps containing any of these belong to another module and never contribute. */
  exclude?: string[];
  /** Semantic keys resolved from such maps (anything else in the map is ignored). */
  keys: string[];
  /** Hashes observed in current client builds. */
  fallback: Record<string, string>;
};

const hash = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z_][\w-]*$/.test(value);

/** A real CSS module export always has a hash-shaped value ending in "-". */
const isHash = (value: unknown): value is string => hash(value) && /-$/.test(value);

const GROUPS: Record<string, GroupSpec> = {
  // Library event detail page and its preloaded previous/next cards (module events).
  events: {
    identify: ['EventDetailsBody', 'LibraryEventTitleContainer', 'EventDetailsPageContainer', 'EventDetailTitleContainer',
      'EventCoverImageCtn', 'EventDescriptionRichField', 'EventHeadline', 'PartnerEventFeatured'],
    exclude: ['AppPartnerEventsContainer', 'AppPartnerEventsPage'],
    keys: ['EventDetailsBody', 'LibraryEventTitleContainer', 'EventDetailTitle', 'EventDetailTitleContainer', 'EventDetailTimeInfo',
      'LibraryEventBodyContainer', 'EventDetailsType', 'EventDetailsGame', 'EventDetailsSubTitle', 'EventDescriptionRichField',
      'EventHeadline', 'EventCoverImageCtn', 'EventCoverImage', 'EventBody', 'EventBodyCtn', 'PartnerEvent', 'PartnerEventUpdate',
      'PartnerEventFeatured', 'PartnerEventFeaturedHeader', 'PartnerEventLargeImage_Container', 'PartnerEventLargeImage_Contents',
      'PartnerEventLargeImage_Title', 'PartnerEventLargeImage_Summary', 'PartnerEventMediumImage', 'PartnerEventMediumImage_Title',
      'PartnerEventMediumImage_Summary', 'PartnerEventMediumImage_Contents', 'PartnerEventMediumImage_Image', 'PartnerEventMediumImage_TextColumn',
      'PartnerEventTextOnly', 'PartnerEventSmallImage_Image'],
    fallback: {
      EventDetailsBody: 'aFhUTUuEGZ4-', LibraryEventTitleContainer: 'DCoTBaIhgjA-', EventDetailTitle: '_3wNjVve5vqc-',
      EventDetailTitleContainer: 'bD0kY0dKy3k-', EventDetailTimeInfo: 'qpxV4nQHXMc-', LibraryEventBodyContainer: 'Dw62Gq5AJZE-',
      EventDetailsType: '_5q65CKymFcE-', EventDetailsGame: '_6cXe2VAiU0M-', EventDetailsSubTitle: 'ay-K0NBOIuc-',
      EventDescriptionRichField: 'ddSX1kzyZtQ-', EventHeadline: 'D9hIaX3EcCo-', PartnerEvent: 'mODD0iSWLEQ-',
      PartnerEventUpdate: '-X80M1bVcvQ-', PartnerEventLargeImage_Title: 't7Sb6OVp1wY-', PartnerEventLargeImage_Summary: 'xDqJaa6stbU-',
      PartnerEventMediumImage_Title: '_6-wHo76az40-', PartnerEventMediumImage_Summary: 'wbXOK7LMIF8-',
      PartnerEventMediumImage: 'iu02kPaiRx4-', PartnerEventTextOnly: 'LnDxTD6L7vw-', PartnerEventFeatured: 'G-ZtQEPcmLk-',
    },
  },
  // Library 新情报速递: feed cards (EventRow module) and the detail popup opened
  // from them, including its BBCode-rendered paragraphs (AppPartnerEvents module).
  feed: {
    identify: ['AppPartnerEventsPage', 'AppPartnerEventsContainer', 'AppPartnerEventsBody', 'NewsHubSubTitle',
      'EventSummaryText', 'EventSummaryType', 'EventSummaryContainer', 'PartnerEventRowCapsule', 'PartnerEventRowCapsule_Container',
      'EventRowCarousel'],
    keys: ['AppPartnerEventsPage', 'AppPartnerEventsBody', 'AppPartnerEventsContainer', 'PartnerEvent', 'EventDetailsBody',
      'EventTypeAndTimeRow', 'EventType', 'NoEvents', 'NewsHubSubTitle', 'LibraryViewSubtitle', 'EventSummaryContainer',
      'EventSummaryText', 'EventSummaryType', 'PartnerEventRowCapsule_TextTitle', 'Event_Title', 'PartnerEventRowCapsule_TextCtn',
      'PartnerEventRowCapsule_Container', 'PartnerEventRowCapsule_MainImageContainer', 'PartnerEventRowCapsule_MainImage', 'EventTime', 'EventTimeSpan'],
    fallback: {
      AppPartnerEventsPage: 'CmGdbGDNSV4-', AppPartnerEventsBody: 'LwJMhK0HNVM-', AppPartnerEventsContainer: 'oN6p82rKRck-',
      PartnerEvent: 'vO1QeI3w9Dk-', EventDetailsBody: '_3aW3Mxt8m1Q-', EventTypeAndTimeRow: 'W178nE7W-R0-',
      EventType: 'KwOhtU9RR3w-', NoEvents: 'M7DOVjQK--s-', NewsHubSubTitle: 'gg4cpQLGyDc-', LibraryViewSubtitle: 'ID9Ds4YdxDc-',
      EventSummaryContainer: '_3tZX7A6YJ4s-', EventSummaryText: 'xIprSwMzyC0-', EventSummaryType: '_3WDDgKauxfw-',
      PartnerEventRowCapsule_TextTitle: 'g94c1CBeTlQ-', Event_Title: 'uSTq2c5RP68-', PartnerEventRowCapsule_TextCtn: 'Ib1aAtF3hU0-',
      PartnerEventRowCapsule_Container: 'mWdALOLaxxc-', EventTime: 'mddqIlScOcI-', EventTimeSpan: 'gqnK7zNeRhA-',
    },
  },
  // BBCode rendering module shared by announcements and update body paragraphs.
  bbcode: {
    identify: ['Paragraph', 'ListItem', 'ExpandSectionHeader', 'TemplateMediaTitle'],
    exclude: ['AppPartnerEventsContainer', 'AppPartnerEventsPage'],
    keys: ['Paragraph', 'TemplateMediaTitle', 'Header1', 'Header2', 'Header3', 'Header4', 'Header5', 'List', 'OrderedList', 'ListItem',
      'Bold', 'Italic', 'Underline', 'Strike', 'Blockquote', 'Code', 'CenterSpan', 'SmallText', 'ExpandSectionHeader',
      'ExpandSectionBody', 'ExpandSection_WithTitle', 'CalendarEventContainer', 'CalendarEventLink'],
    fallback: {
      Paragraph: 'JHqvAwJwrJY-', Header1: 'BfhKYW6TTzA-', Header2: 'cy-zo5afOio-', Header3: 'SOW8GvMXTHk-',
      Header4: 'x9MpgTrN4Ww-', Header5: 'i1AHn-0vXik-', List: 'oJ15Z0k4q2M-', OrderedList: 'sOsaxzBzN2Q-',
      ListItem: 'nqnnf2IPKes-', Bold: 'DGBHQeifcPs-', Italic: 'dYxCj-H04rc-', ExpandSectionHeader: 'wf2m1NyifjE-',
      ExpandSectionBody: 'Lwo0pX9leRw-', ExpandSection_WithTitle: 'lnrpYhOnF4E-', TemplateMediaTitle: 'B6fjudO6zcI-',
    },
  },
};

const RESOLVED = new WeakMap<object, Map<string, Record<string, string>>>();

function resolveGroup(list: unknown, group: string): Record<string, string> {
  const spec = GROUPS[group];
  const out: Record<string, string> = { ...(spec?.fallback || {}) };
  if (!spec || !Array.isArray(list)) return out;
  let cache = RESOLVED.get(list);
  if (!cache) { cache = new Map(); RESOLVED.set(list, cache); }
  const cached = cache.get(group);
  if (cached) return cached;
  const exclude = spec.exclude || [];
  const maps: Record<string, unknown>[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const map = item as Record<string, unknown>;
    if (exclude.some(key => isHash(map[key]))) continue;
    const matched = spec.identify.filter(key => isHash(map[key])).length;
    if (matched < (spec.minIdentify ?? 2)) continue;
    maps.push(map);
  }
  // First positively identified map that exports the key wins.
  for (const key of spec.keys) {
    for (const map of maps) {
      if (isHash(map[key])) { out[key] = map[key] as string; break; }
    }
  }
  cache.set(group, out);
  return out;
}

/**
 * Flat compatibility export: every semantic key → all hash-shaped values seen in
 * any map. Kept for callers that only want a quick lookup; the translator uses
 * `collectSteamClasses` so same-named keys from unrelated modules never collide.
 */
export function buildSteamClassMap(list: unknown): SteamClassMap {
  const table: SteamClassMap = {};
  if (!Array.isArray(list)) return table;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
      if (!hash(value)) continue;
      const bucket = table[key] || (table[key] = []);
      if (!bucket.includes(value)) bucket.push(value);
    }
  }
  return table;
}

const sanitize = (hashValue: string): string => hashValue.replace(/[^A-Za-z0-9_-]/g, '\\$&');

/**
 * Resolve module-scoped class hashes for one semantic group from Millennium's
 * classMapList, falling back to the built-in hashes of the current client.
 */
export function collectSteamClasses(list: unknown, group: string): Record<string, string> {
  if (!GROUPS[group]) return {};
  return { ...resolveGroup(list, group) };
}

/**
 * Flat list of selectors for a group, e.g. ['.aFhUTUuEGZ4-', '._3aW3Mxt8m1Q-'].
 * Includes fallback hashes plus any current-build hashes; callers join them
 * with their own base or combine groups.
 */
export function steamClassSelectors(list: unknown, ...groups: string[]): string[] {
  const selectors: string[] = [];
  for (const group of groups) {
    for (const hashValue of Object.values(collectSteamClasses(list, group))) {
      const selector = '.' + sanitize(hashValue);
      if (!selectors.includes(selector)) selectors.push(selector);
    }
  }
  return selectors;
}

/** Raw group hashes (no leading dot) for building attributes/keys. */
export function steamClassSet(list: unknown, group: string): Set<string> {
  return new Set(Object.values(collectSteamClasses(list, group)));
}

/** Read `MILLENNIUM_API.classMapList` from the document's window, if present. */
export function classMapListOf(doc: Document): unknown {
  const win = doc.defaultView as (Window & { MILLENNIUM_API?: { classMapList?: unknown } }) | null;
  return win?.MILLENNIUM_API?.classMapList;
}
