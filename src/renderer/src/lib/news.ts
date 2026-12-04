// Live anime news feed (Anime Trending WP-JSON with MAL/ANN RSS fallback), safe HTML→block parser,
// unread tracking, and optional on-demand Turkish translation for the in-app article reader.
import { fetch as tauriFetch } from '@tauri-apps/plugin-http'
import { getUiLang } from './i18n'
import { translateManyEnToTr } from './translateText'

const timeoutSignal = (ms = 10_000): AbortSignal => {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), ms)
  return ctl.signal
}

/** Route remote fetches through Tauri's native Rust HTTP plugin (no WebView CORS blocks on desktop/Android). */
const netFetch = (url: string, init?: RequestInit, timeoutMs = 10_000): Promise<Response> => {
  const opts: RequestInit = { ...init, signal: init?.signal ?? timeoutSignal(timeoutMs) }
  return typeof (window as any).__TAURI_INTERNALS__ !== 'undefined'
    ? (tauriFetch(url, opts as any) as unknown as Promise<Response>)
    : fetch(url, opts)
}

export const safeHttpUrl = (raw?: string | null): string | undefined => {
  const u = (raw ?? '').trim()
  return /^https?:\/\//i.test(u) ? u : undefined
}

export type NewsBlock =
  | { type: 'paragraph'; text: string }
  | { type: 'heading'; level: 2 | 3; text: string }
  | { type: 'quote'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'image'; src: string; caption?: string }
  | { type: 'youtube'; videoId: string; title?: string }

export interface NewsItem {
  id: string
  title: string
  excerpt: string
  url: string
  image: string | null
  thumb: string | null
  /** Unix timestamp in seconds */
  date: number
  author: string
  authorAvatar: string | null
  category: string
  source: string
  readMin: number
  blocks: NewsBlock[]
}

const CACHE_KEY = 'anisaki:newsCache:v1'
const FEED_TR_KEY = 'anisaki:tr:news'
const FEED_TR_LIMIT = 200
const FEED_TR_WAIT_MS = 4_000
const FEED_TR_FAIL_TTL_MS = 10 * 60_000
const READ_IDS_KEY = 'anisaki:newsReadIds'
const MARK_ALL_KEY = 'anisaki:newsMarkAllAt'
const CACHE_TTL_MS = 10 * 60_000

let memItems: NewsItem[] | null = null
let memAt = 0
let inflight: Promise<NewsItem[]> | null = null
const trCache = new Map<string, { title: string; excerpt: string; blocks: NewsBlock[] }>()
type FeedTranslation = Pick<NewsItem, 'title' | 'excerpt'>
interface FeedTranslationJob {
  promise: Promise<void>
  notifyOnDone: boolean
}
const originalNews = new WeakMap<NewsItem, NewsItem>()
const feedTranslationJobs = new Map<string, FeedTranslationJob>()
const feedTranslationFailed = new Map<string, number>()
let feedTranslations: Map<string, FeedTranslation> | undefined

export function getOriginalNewsItem(item: NewsItem): NewsItem {
  return originalNews.get(item) ?? item
}

function feedTranslationKey(item: NewsItem): string {
  const source = JSON.stringify([item.title, item.excerpt])
  let hash = 2166136261
  for (let i = 0; i < source.length; i++) {
    hash = Math.imul(hash ^ source.charCodeAt(i), 16777619)
  }
  return JSON.stringify([item.id, item.url, hash >>> 0])
}

function getFeedTranslations(): Map<string, FeedTranslation> {
  if (feedTranslations) return feedTranslations
  feedTranslations = new Map()
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(FEED_TR_KEY) ?? '[]')
    if (Array.isArray(entries)) {
      for (const entry of entries.slice(-FEED_TR_LIMIT)) {
        if (!Array.isArray(entry)) continue
        const [key, value] = entry
        if (typeof key === 'string' && typeof value?.title === 'string' && typeof value?.excerpt === 'string') {
          feedTranslations.set(key, value)
        }
      }
    }
  } catch {}
  return feedTranslations
}

async function translateFeedBatch(missing: Map<string, NewsItem>, cache: Map<string, FeedTranslation>): Promise<number> {
  const entries = [...missing]
  const translated = await translateManyEnToTr(entries.flatMap(([, item]) => [item.title, item.excerpt]))
  let wrote = 0
  const now = Date.now()
  entries.forEach(([key, item], index) => {
    const title = translated[index * 2] ?? ''
    const excerpt = translated[index * 2 + 1] ?? ''
    // The shared translator returns the source text for failed slots.
    if (title.trim() && title !== item.title && (!item.excerpt.trim() || (excerpt.trim() && excerpt !== item.excerpt))) {
      cache.set(key, { title, excerpt })
      feedTranslationFailed.delete(key)
      wrote++
    } else {
      feedTranslationFailed.set(key, now)
    }
  })
  if (wrote > 0) {
    for (const key of [...cache.keys()].slice(0, Math.max(0, cache.size - FEED_TR_LIMIT))) {
      cache.delete(key)
    }
    try {
      localStorage.setItem(FEED_TR_KEY, JSON.stringify([...cache]))
    } catch {}
  }
  return wrote
}

async function translateFeed(items: NewsItem[]): Promise<NewsItem[]> {
  const cache = getFeedTranslations()
  const entries = items.map(item => ({ item, key: feedTranslationKey(item) }))
  const missing = new Map<string, NewsItem>()
  const now = Date.now()
  for (const { key, item } of entries) {
    if (cache.has(key) || feedTranslationJobs.has(key)) continue
    const failedAt = feedTranslationFailed.get(key)
    if (failedAt != null) {
      if (now - failedAt < FEED_TR_FAIL_TTL_MS) continue
      feedTranslationFailed.delete(key)
    }
    missing.set(key, item)
  }
  if (missing.size) {
    let wrote = 0
    const job: FeedTranslationJob = { promise: Promise.resolve(), notifyOnDone: false }
    job.promise = translateFeedBatch(missing, cache)
      .then(count => { wrote = count })
      .catch(() => {
        const failedAt = Date.now()
        for (const key of missing.keys()) feedTranslationFailed.set(key, failedAt)
      })
      .finally(() => {
        for (const key of missing.keys()) feedTranslationJobs.delete(key)
        // Notify only if the 4 s wait elapsed (list already shown in English) and at least one new translation was written.
        if (job.notifyOnDone && wrote > 0) window.dispatchEvent(new Event('anisaki:newstranslated'))
      })
    for (const key of missing.keys()) feedTranslationJobs.set(key, job)
  }

  const pending = new Set(entries.map(({ key }) => feedTranslationJobs.get(key)).filter((j): j is FeedTranslationJob => !!j))
  let timedOut = false
  // Show a warm feed immediately while translating any newly arrived items.
  if (pending.size && !entries.some(({ key }) => cache.has(key))) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all([...pending].map(j => j.promise)),
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            timedOut = true
            resolve()
          }, FEED_TR_WAIT_MS)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  if (timedOut) {
    for (const job of pending) job.notifyOnDone = true
  }
  return entries.map(({ key, item }) => {
    const translated = cache.get(key)
    if (!translated) return item
    const displayItem = { ...item, ...translated }
    originalNews.set(displayItem, item)
    return displayItem
  })
}

const CAT_TR: Record<string, string> = {
  news: 'Haber',
  announcement: 'Duyuru',
  announcements: 'Duyuru',
  trailers: 'Fragman',
  trailer: 'Fragman',
  'daily feature': 'Özel',
  features: 'Özel',
  feature: 'Özel',
  interviews: 'Röportaj',
  interview: 'Röportaj',
  reviews: 'İnceleme',
  review: 'İnceleme',
  charts: 'Sıralama',
  polls: 'Anket',
  anime: 'Anime',
  manga: 'Manga',
  games: 'Oyun',
  music: 'Müzik'
}

const decodeHtml = (raw: string): string => {
  if (!raw) return ''
  try {
    const doc = new DOMParser().parseFromString(raw, 'text/html')
    return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim()
  } catch {
    return raw.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
  }
}

const ytIdFrom = (url: string): string | null => {
  if (!url) return null
  const m =
    url.match(/youtube(?:-nocookie)?\.com\/(?:embed|watch|shorts)\/(?:[^?&/]*\?v=)?([a-zA-Z0-9_-]{11})/) ??
    url.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ??
    url.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/)
  return m?.[1] ?? null
}

/** Parse WordPress / article HTML safely into structured React blocks (never rendered as raw HTML). */
function parseHtmlBlocks(html: string, heroImage: string | null): NewsBlock[] {
  if (!html) return []
  const blocks: NewsBlock[] = []
  const seenImgs = new Set<string>()
  if (heroImage) seenImgs.add(heroImage.split('?')[0])
  const seenYt = new Set<string>()

  let doc: Document
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch {
    const plain = decodeHtml(html)
    return plain ? [{ type: 'paragraph', text: plain }] : []
  }

  // Strip share bars, scripts, related-post cards, and subscribe widgets
  doc.querySelectorAll('script, style, noscript, form, .sharedaddy, .jp-relatedposts, .yarpp-related, .wp-block-buttons, .addtoany_share_save_container, .code-block').forEach(el => el.remove())

  const pushImg = (img: HTMLImageElement, caption?: string) => {
    const src = img.getAttribute('data-lazy-src') || img.getAttribute('data-src') || img.getAttribute('src') || ''
    if (!src || !/^https?:\/\//i.test(src)) return
    if (/emoji|gravatar|avatar|smilies|pixel|1x1|logo-small/i.test(src)) return
    const key = src.split('?')[0]
    if (seenImgs.has(key)) return
    seenImgs.add(key)
    blocks.push({ type: 'image', src, caption: caption?.trim() || undefined })
  }

  const pushYt = (id: string | null, title?: string) => {
    if (!id || seenYt.has(id)) return
    seenYt.add(id)
    blocks.push({ type: 'youtube', videoId: id, title: title?.trim() || undefined })
  }

  const walk = (root: Element) => {
    for (const child of Array.from(root.children)) {
      const tag = child.tagName.toLowerCase()
      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
        const text = (child.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (text && !/^(source|sources|related|more news|tags):?$/i.test(text)) {
          blocks.push({ type: 'heading', level: tag === 'h2' || tag === 'h1' ? 2 : 3, text })
        }
        continue
      }
      if (tag === 'blockquote') {
        const text = (child.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (text.length > 8) blocks.push({ type: 'quote', text })
        continue
      }
      if (tag === 'ul' || tag === 'ol') {
        const items = Array.from(child.querySelectorAll(':scope > li'))
          .map(li => (li.textContent ?? '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
        if (items.length) blocks.push({ type: 'list', items })
        continue
      }
      if (tag === 'figure') {
        const iframe = child.querySelector('iframe')
        if (iframe) {
          pushYt(ytIdFrom(iframe.getAttribute('src') ?? ''), iframe.getAttribute('title') ?? undefined)
          continue
        }
        const img = child.querySelector('img')
        const cap = child.querySelector('figcaption')?.textContent ?? undefined
        if (img) pushImg(img, cap)
        continue
      }
      if (tag === 'iframe') {
        pushYt(ytIdFrom(child.getAttribute('src') ?? ''), child.getAttribute('title') ?? undefined)
        continue
      }
      if (tag === 'img') {
        pushImg(child as HTMLImageElement)
        continue
      }
      if (tag === 'p') {
        const iframe = child.querySelector('iframe')
        if (iframe) pushYt(ytIdFrom(iframe.getAttribute('src') ?? ''), iframe.getAttribute('title') ?? undefined)
        child.querySelectorAll('img').forEach(img => pushImg(img))
        // Standalone YouTube link in a paragraph
        const links = Array.from(child.querySelectorAll('a'))
        for (const a of links) {
          const id = ytIdFrom(a.getAttribute('href') ?? '')
          if (id) pushYt(id, a.textContent ?? undefined)
        }
        const text = (child.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (text && !/^https?:\/\/\S+$/.test(text) && !/^source:\s*$/i.test(text)) {
          blocks.push({ type: 'paragraph', text })
        }
        continue
      }
      if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main') {
        walk(child)
      }
    }
  }

  walk(doc.body)
  return blocks
}

const estimateReadMin = (blocks: NewsBlock[], fallbackText = ''): number => {
  const words = blocks
    .map(b => (b.type === 'paragraph' || b.type === 'quote' || b.type === 'heading' ? b.text : b.type === 'list' ? b.items.join(' ') : ''))
    .join(' ')
    .concat(' ', fallbackText)
    .trim()
    .split(/\s+/)
    .filter(Boolean).length
  return Math.max(1, Math.round(words / 190))
}

const mapCategory = (raw?: string): string => {
  if (!raw) return 'Haber'
  const k = raw.trim().toLowerCase()
  return CAT_TR[k] ?? raw.trim()
}

/** Primary feed: Anime Trending WP-JSON (rich 16:9 visuals + full article content + author metadata). */
async function fetchAniTrendz(): Promise<NewsItem[]> {
  const res = await netFetch('https://anitrendz.net/news/wp-json/wp/v2/posts?per_page=20&_embed', {
    headers: { Accept: 'application/json' }
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const posts = (await res.json()) as any[]
  if (!Array.isArray(posts) || !posts.length) throw new Error('empty feed')

  return posts.map((p): NewsItem => {
    const media = p._embedded?.['wp:featuredmedia']?.[0]
    const hero: string | null = safeHttpUrl(media?.source_url) ?? null
    const thumb: string | null =
      safeHttpUrl(media?.media_details?.sizes?.medium?.source_url) ??
      safeHttpUrl(media?.media_details?.sizes?.thumbnail?.source_url) ??
      hero
    const authorObj = p._embedded?.author?.[0]
    const terms: any[] = p._embedded?.['wp:term']?.[0] ?? []
    const catRaw = terms.find((t: any) => t?.name && !/^uncategorized$/i.test(t.name))?.name
    const title = decodeHtml(p.title?.rendered ?? '')
    const excerpt = decodeHtml(p.excerpt?.rendered ?? '').replace(/\[…\]|\[\.\.\.\]$/, '…')
    const blocks = parseHtmlBlocks(p.content?.rendered ?? '', hero)
    const dateMs = Date.parse(p.date_gmt ? (p.date_gmt.endsWith('Z') ? p.date_gmt : p.date_gmt + 'Z') : p.date ?? '')
    const date = Number.isFinite(dateMs) ? Math.floor(dateMs / 1000) : Math.floor(Date.now() / 1000)
    return {
      id: `at-${p.id}`,
      title,
      excerpt,
      url: safeHttpUrl(p.link) ?? '',
      image: hero,
      thumb,
      date,
      author: authorObj?.name ?? 'Anime Trending',
      authorAvatar: safeHttpUrl(authorObj?.avatar_urls?.['48'] ?? authorObj?.avatar_urls?.['96']) ?? null,
      category: mapCategory(catRaw),
      source: 'Anime Trending',
      readMin: estimateReadMin(blocks, excerpt),
      blocks: blocks.length ? blocks : excerpt ? [{ type: 'paragraph', text: excerpt }] : []
    }
  }).filter(x => x.title && x.url)
}

/** Fallback feed: MyAnimeList News RSS (clean XML, fast, reliable). */
async function fetchMalRss(): Promise<NewsItem[]> {
  const res = await netFetch('https://myanimelist.net/rss/news.xml')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const xml = await res.text()
  const doc = new DOMParser().parseFromString(xml, 'text/xml')
  const rows = Array.from(doc.querySelectorAll('item')).slice(0, 20)
  return rows.map((el, i): NewsItem => {
    const title = (el.querySelector('title')?.textContent ?? '').trim()
    const url = safeHttpUrl(el.querySelector('link')?.textContent) ?? ''
    const guid = (el.querySelector('guid')?.textContent ?? url ?? String(i)).trim()
    const descRaw = el.querySelector('description')?.textContent ?? ''
    const excerpt = decodeHtml(descRaw)
    const pub = Date.parse(el.querySelector('pubDate')?.textContent ?? '')
    const date = Number.isFinite(pub) ? Math.floor(pub / 1000) : Math.floor(Date.now() / 1000)
    const thumb =
      safeHttpUrl(el.getElementsByTagNameNS('*', 'thumbnail')[0]?.textContent) ??
      safeHttpUrl(el.getElementsByTagName('media:thumbnail')[0]?.textContent) ??
      null
    return {
      id: `mal-${guid.replace(/[^a-zA-Z0-9]/g, '').slice(-16) || i}`,
      title,
      excerpt,
      url,
      image: thumb,
      thumb,
      date,
      author: 'MyAnimeList',
      authorAvatar: null,
      category: 'Haber',
      source: 'MyAnimeList',
      readMin: 1,
      blocks: excerpt ? [{ type: 'paragraph', text: excerpt }] : []
    }
  }).filter(x => x.title && x.url)
}

/**
 * MyAnimeList's RSS (the fallback feed) carries only a summary: no full text, pictures or videos. When such a
 * news item is opened, its page on myanimelist.net is read for the whole article. Anything that fails keeps
 * the summary.
 */
const malFull = new Map<string, NewsItem>()
export async function loadFullArticle(item: NewsItem): Promise<NewsItem> {
  if (item.source !== 'MyAnimeList' || !/^https:\/\/myanimelist\.net\/news\/\d+/.test(item.url)) return item
  const hit = malFull.get(item.id)
  if (hit) return hit
  try {
    const res = await netFetch(item.url)
    if (!res.ok) return item
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html')
    const content = doc.querySelector('.news-container .content') ?? doc.querySelector('div.content.clearfix')
    if (!content) return item
    // MAL writes its paragraphs as text split by <br><br>: turn those into <p>s for parseHtmlBlocks
    const html = '<p>' + content.innerHTML.replace(/(?:<br\s*\/?>\s*){2,}/gi, '</p><p>') + '</p>'
    const blocks = parseHtmlBlocks(html, item.image)
    if (!blocks.some(b => b.type === 'paragraph')) return item
    const full: NewsItem = { ...item, blocks, readMin: estimateReadMin(blocks) }
    malFull.set(item.id, full)
    return full
  } catch {
    return item
  }
}

function readDiskCache(): { at: number; items: NewsItem[] } | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed?.items) && parsed.items.length) return parsed
  } catch {}
  return null
}

function writeDiskCache(items: NewsItem[]) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), items }))
  } catch {}
}

/** Return cached news synchronously if available (for instant popover rendering). */
export function getCachedNews(): NewsItem[] {
  if (memItems?.length) return memItems
  const disk = readDiskCache()
  if (disk) {
    memItems = disk.items
    memAt = disk.at
    return disk.items
  }
  return []
}

/** Fetch latest anime news with 10-minute cache and automatic MAL RSS fallback. */
async function fetchSourceNews(force: boolean): Promise<NewsItem[]> {
  if (!force && memItems?.length && Date.now() - memAt < CACHE_TTL_MS) return memItems
  if (!force) {
    const disk = readDiskCache()
    if (disk && Date.now() - disk.at < CACHE_TTL_MS) {
      memItems = disk.items
      memAt = disk.at
      return disk.items
    }
  }
  if (inflight && !force) return inflight

  inflight = (async () => {
    try {
      const items = await fetchAniTrendz().catch(() => fetchMalRss())
      if (items.length) {
        memItems = items
        memAt = Date.now()
        writeDiskCache(items)
        return items
      }
      return getCachedNews()
    } catch {
      return getCachedNews()
    } finally {
      inflight = null
    }
  })()
  return inflight
}

export async function fetchNews(force = false): Promise<NewsItem[]> {
  const items = await fetchSourceNews(force)
  if (!items.length || getUiLang() !== 'tr') return items
  try {
    if ((await window.api.getSettings()).autoTranslateNews === false) return items
    return await translateFeed(items)
  } catch {
    return items
  }
}

/* ----------------------------- unread tracking ----------------------------- */

let readIdsCache: Set<string> | null = null
let markAllCache: number | null = null

function readIds(): Set<string> {
  if (readIdsCache) return readIdsCache
  try {
    const arr = JSON.parse(localStorage.getItem(READ_IDS_KEY) ?? '[]')
    readIdsCache = new Set(Array.isArray(arr) ? arr : [])
  } catch {
    readIdsCache = new Set()
  }
  return readIdsCache
}

function saveReadIds(s: Set<string>) {
  readIdsCache = s
  try {
    localStorage.setItem(READ_IDS_KEY, JSON.stringify([...s].slice(-120)))
  } catch {}
}

function getMarkAllAt(): number {
  if (markAllCache != null) return markAllCache
  try {
    markAllCache = Number(localStorage.getItem(MARK_ALL_KEY) ?? 0) || 0
  } catch {
    markAllCache = 0
  }
  return markAllCache
}

export function isNewsUnread(item: NewsItem, index = 0): boolean {
  const ids = readIds()
  if (ids.has(item.id)) return false
  const markAll = getMarkAllAt()
  if (markAll > 0) return item.date > markAll
  // First launch: treat only the newest 4 items (within 7 days) as unread so the badge feels clean
  const weekAgo = Math.floor(Date.now() / 1000) - 7 * 86400
  return index < 4 && item.date >= weekAgo
}

export function unreadNewsCount(items: NewsItem[]): number {
  let n = 0
  items.forEach((it, idx) => {
    if (isNewsUnread(it, idx)) n++
  })
  return n
}

export function markNewsRead(id: string) {
  const s = readIds()
  if (!s.has(id)) {
    s.add(id)
    saveReadIds(s)
  }
  window.dispatchEvent(new Event('anisaki:newsread'))
}

export function markAllNewsRead(items: NewsItem[]) {
  const s = readIds()
  let newest = Math.floor(Date.now() / 1000)
  for (const it of items) {
    s.add(it.id)
    if (it.date > newest) newest = it.date
  }
  saveReadIds(s)
  markAllCache = newest
  try {
    localStorage.setItem(MARK_ALL_KEY, String(newest))
  } catch {}
  window.dispatchEvent(new Event('anisaki:newsread'))
}

/* ------------------------- date & search helpers ------------------------- */

export function formatNewsDate(epochSec: number): string {
  try {
    return new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(epochSec * 1000))
  } catch {
    return ''
  }
}

/** Extract a clean anime title query from a news headline for "Animeyi ara". */
export function guessAnimeQuery(title: string): string {
  const cleaned = title
    .replace(/['"“”‘’]/g, '')
    .replace(/\b(Season\s+\d+|Part\s+\d+|Cour\s+\d+|Episode\s+\d+|Anime|Movie|Film|OVA|Official|Officially|Announced|Reveals?|Releases?|Drops?|Premieres?|Gets?|Sets?|Unveils?|Shares?|Debuts?|Teaser|Trailer|Visual|Key Visual|PV|New|First|Second|Third|Final|Adapt(?:ation|ed)?|Production|Confirmed|Scheduled|Delayed|Returns?)\b.*/i, '')
    .replace(/[:\-–—|]+\s*$/, '')
    .trim()
  return cleaned.length >= 3 ? cleaned : title.split(/[:\-–—]/)[0].trim().slice(0, 48)
}

/* ------------------------- 1-click Turkish translation ------------------------- */

/** Translate headline, excerpt, and article text blocks into Turkish (batched & cached per article). */
export async function translateNewsItem(item: NewsItem): Promise<{ title: string; excerpt: string; blocks: NewsBlock[] }> {
  const hit = trCache.get(item.id)
  if (hit) return hit

  // Keep each translated block in its original position.
  const slots: string[] = [item.title, item.excerpt]
  const map: { blockIdx: number; itemIdx?: number; slotIdx: number }[] = []

  item.blocks.forEach((b, bi) => {
    if (b.type === 'paragraph' || b.type === 'heading' || b.type === 'quote') {
      map.push({ blockIdx: bi, slotIdx: slots.length })
      slots.push(b.text)
    } else if (b.type === 'list') {
      b.items.forEach((li, ii) => {
        map.push({ blockIdx: bi, itemIdx: ii, slotIdx: slots.length })
        slots.push(li)
      })
    }
  })

  const out = await translateManyEnToTr(slots)
  if (out.every((text, index) => text === slots[index])) throw new Error('translation failed')

  const blocks: NewsBlock[] = item.blocks.map(b => (b.type === 'list' ? { ...b, items: [...b.items] } : { ...b }))
  for (const m of map) {
    const b = blocks[m.blockIdx]
    if (b.type === 'paragraph' || b.type === 'heading' || b.type === 'quote') {
      b.text = out[m.slotIdx]
    } else if (b.type === 'list' && m.itemIdx != null) {
      b.items[m.itemIdx] = out[m.slotIdx]
    }
  }

  const result = { title: out[0], excerpt: out[1], blocks }
  trCache.set(item.id, result)
  return result
}
