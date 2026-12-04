// AniList (catalog) + ani.zip (episode titles and id mappings to kitsu / imdb).

export interface Anime {
  id: number
  idMal: number | null
  title: string
  romaji: string
  native: string | null
  cover: string
  banner: string | null
  color: string | null
  score: number | null
  format: string | null
  episodes: number | null
  /** Minutes per episode */
  duration: number | null
  nextEpisode: number | null
  /** When the next episode airs (unix seconds) */
  nextAiringAt: number | null
  /** First air date as yyyymmdd (for ordering a franchise) */
  start: number | null
  status: string | null
  season: string | null
  year: number | null
  genres: string[]
  studios: string
  studioList: { id: number; name: string }[]
  description: string
  /** YouTube video id */
  trailer: string | null
}

const FIELDS = `id idMal title { romaji english native } coverImage { extraLarge large color } bannerImage
  averageScore format episodes duration status season seasonYear genres
  nextAiringEpisode { episode airingAt } startDate { year month day } studios(isMain:true) { nodes { id name } } description(asHtml:false) trailer { id site }`

import { aniIsPaused, aniObserve, aniPause, aniSlot, retryAfter } from '../../../shared/anilimit'
import { isNetworkError, isOnline, markNetFail, markNetOk, offlineSignal } from './net'

const cache = new Map<string, unknown>()

// Persistent cache for anonymous AniList catalog queries & ani.zip mappings (stale-while-revalidate).
const ALC_PREFIX = 'anisaki:alc:'
const ALC_FRESH_MS = 10 * 60_000        // 10 min: return directly
const MAPPINGS_FRESH_MS = 6 * 60 * 60_000 // 6 h: return directly; 6–24 h: stale-while-revalidate
const ALC_MAX_AGE_MS = 24 * 60 * 60_000 // 24 h: stale-while-revalidate up to 24 h; beyond that wait for network
const ALC_MAX_BYTES = 2 * 1024 * 1024   // ~2 MB cap across all anisaki:alc:* entries

const MEDIA_CONTAINER_KEYS = ['Media', 'Page', 'Studio', 'media', 'nodes', 'airingSchedules', 'relations', 'edges', 'node'] as const

/** True if any cached Media item's nextAiringEpisode.airingAt (or normalized nextAiringAt) is already in the past. */
function hasExpiredNextAiring(value: unknown, nowSec = Math.floor(Date.now() / 1000), depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 8) return false
  if (Array.isArray(value)) {
    for (const item of value) if (hasExpiredNextAiring(item, nowSec, depth + 1)) return true
    return false
  }
  const obj = value as Record<string, unknown>
  const nextEp = obj.nextAiringEpisode as { airingAt?: unknown } | null | undefined
  if (nextEp && typeof nextEp.airingAt === 'number' && nextEp.airingAt <= nowSec) return true
  if (typeof obj.nextAiringAt === 'number' && obj.nextAiringAt <= nowSec) return true
  for (const k of MEDIA_CONTAINER_KEYS) {
    if (k in obj && hasExpiredNextAiring(obj[k], nowSec, depth + 1)) return true
  }
  return false
}

interface CacheEntry<T = unknown> {
  t: number
  v: T
}

const alcMem = new Map<string, CacheEntry>()
let alcIndex: Map<string, { t: number; bytes: number }> | null = null

function hashKey(str: string): string {
  let h1 = 0xdeadbeef ^ str.length
  let h2 = 0x41c6ce57 ^ str.length
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36)
}

/** Only anonymous catalog queries may be cached: never mutations, user lists, notifications or token calls. */
function isCacheableGql(query: string, token?: string): boolean {
  if (token) return false
  if (/\b(mutation|Viewer|User|MediaListCollection|MediaList|notifications)\b/.test(query)) return false
  return true
}

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function ensureAlcIndex(ls: Storage): Map<string, { t: number; bytes: number }> {
  if (alcIndex) return alcIndex
  alcIndex = new Map()
  const keys: string[] = []
  try {
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i)
      if (k && k.startsWith(ALC_PREFIX)) keys.push(k)
    }
  } catch {
    return alcIndex
  }
  for (const k of keys) {
    try {
      const raw = ls.getItem(k)
      if (!raw) continue
      const m = /^\{"t":(\d+)/.exec(raw)
      const t = m ? Number(m[1]) : Number((JSON.parse(raw) as CacheEntry)?.t)
      if (!Number.isFinite(t)) {
        ls.removeItem(k)
        continue
      }
      alcIndex.set(k, { t, bytes: (k.length + raw.length) * 2 })
    } catch {
      try { ls.removeItem(k) } catch {}
    }
  }
  return alcIndex
}

function alcRemember(skey: string, entry: CacheEntry, bytes: number): void {
  if (bytes > ALC_MAX_BYTES) return
  alcMem.delete(skey)
  alcMem.set(skey, entry)
  if (alcMem.size > 300) {
    const oldest = alcMem.keys().next()
    if (!oldest.done) alcMem.delete(oldest.value)
  }
}

function alcRead<T>(skey: string): CacheEntry<T> | null {
  const mem = alcMem.get(skey)
  if (mem) return mem as CacheEntry<T>
  const ls = getStorage()
  if (!ls) return null
  try {
    const raw = ls.getItem(skey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as CacheEntry<T>
    if (!parsed || typeof parsed.t !== 'number' || !('v' in parsed)) {
      ls.removeItem(skey)
      return null
    }
    alcRemember(skey, parsed, (skey.length + raw.length) * 2)
    return parsed
  } catch {
    try { ls.removeItem(skey) } catch {}
    return null
  }
}

function alcWrite(skey: string, value: unknown): void {
  const entry: CacheEntry = { t: Date.now(), v: value }
  let raw: string
  try {
    raw = JSON.stringify(entry)
  } catch {
    return
  }
  const bytes = (skey.length + raw.length) * 2
  if (bytes > ALC_MAX_BYTES) return
  alcRemember(skey, entry, bytes)
  const ls = getStorage()
  if (!ls) return

  const idx = ensureAlcIndex(ls)
  let total = bytes
  for (const [k, meta] of idx) {
    if (k !== skey) total += meta.bytes
  }
  if (total > ALC_MAX_BYTES) {
    const oldest = [...idx.entries()].filter(([k]) => k !== skey).sort((a, b) => a[1].t - b[1].t)
    for (const [k, meta] of oldest) {
      if (total <= ALC_MAX_BYTES) break
      try { ls.removeItem(k) } catch {}
      idx.delete(k)
      alcMem.delete(k)
      total -= meta.bytes
    }
  }
  try {
    ls.setItem(skey, raw)
    idx.set(skey, { t: entry.t, bytes })
  } catch {
    // QuotaExceededError (or restricted storage): evict oldest half and retry once.
    try {
      const oldest = [...idx.entries()].filter(([k]) => k !== skey).sort((a, b) => a[1].t - b[1].t)
      const drop = Math.max(1, Math.ceil(oldest.length / 2))
      for (let i = 0; i < drop && i < oldest.length; i++) {
        const [k] = oldest[i]
        try { ls.removeItem(k) } catch {}
        idx.delete(k)
        alcMem.delete(k)
      }
      ls.setItem(skey, raw)
      idx.set(skey, { t: entry.t, bytes })
    } catch {
      /* ignore if storage still full; in-memory cache holds the entry */
    }
  }
}

// Every request goes through the app-wide AniList gate (src/shared/anilimit.ts): paced under AniList's
// limit, one shared pause with a countdown after a 429. The same request asked twice at once is sent once.
const inflight = new Map<string, Promise<unknown>>()
const bgRefresh = new Set<string>()

async function waitForAniSlot(signal: AbortSignal) {
  let stopWaiting!: () => void
  const offline = new Promise<void>(resolve => { stopWaiting = resolve })
  signal.addEventListener('abort', stopWaiting, { once: true })
  try {
    await Promise.race([aniSlot(), offline])
  } finally {
    signal.removeEventListener('abort', stopWaiting)
  }
}

async function fetchGql<T>(query: string, variables: Record<string, unknown>, token?: string, skey?: string, mode: 'retry' | 'background' | 'once' = 'retry'): Promise<T> {
  const offlineValue = (): T => {
    const hit = skey ? alcRead<T>(skey) : null
    if (hit) return hit.v
    throw new Error('offline')
  }
  const connection = offlineSignal()
  const retry = mode === 'retry'
  const maxAttempts = 6
  // While online, requests share a pause for rate limits and transient failures before retrying.
  for (let attempt = 0; ; attempt++) {
    if (connection.aborted) return offlineValue()
    if (mode === 'background' && aniIsPaused()) return undefined as T
    await waitForAniSlot(connection)
    if (connection.aborted) return offlineValue()
    let res: Response | null = null
    const signal = AbortSignal.any([connection, AbortSignal.timeout(30000)])
    try {
      res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify({ query, variables }),
        signal
      })
    } catch (e) {
      if (connection.aborted) return offlineValue()
      if (isNetworkError(e, signal)) markNetFail()
    }
    if (connection.aborted) return offlineValue()
    if (res && !res.ok) markNetOk()
    if (!res || res.status === 429 || res.status >= 500) {
      if (res?.status === 429) {
        aniPause(retryAfter(res), 'limit')
        if (retry && attempt + 1 >= maxAttempts) throw new Error('AniList: HTTP 429')
      }
      else if (retry) {
        if (attempt + 1 >= maxAttempts) throw new Error(res ? 'AniList yanıt vermedi (' + res.status + ')' : 'AniList bağlantısı kurulamadı')
        aniPause(Math.min(60, 5 * 2 ** Math.min(attempt, 4)), 'down')
      }
      if (!retry) return undefined as T
      continue
    }
    aniObserve(res)
    if (!res.ok) {
      if (!retry) return undefined as T
      throw new Error('AniList yanıt vermedi (' + res.status + ')')
    }
    // A body cut off mid-way (connection drop, timeout while reading) throws a bare "Failed to fetch" here:
    // treat it like no connection and retry instead of showing it as the page.
    let json: any
    try {
      json = await res.json()
    } catch (e) {
      if (connection.aborted) return offlineValue()
      if (isNetworkError(e, signal)) markNetFail()
      else markNetOk()
      if (connection.aborted) return offlineValue()
      if (!retry || attempt + 1 >= maxAttempts) throw e
      aniPause(Math.min(60, 5 * 2 ** Math.min(attempt, 4)), 'down')
      continue
    }
    if (connection.aborted) return offlineValue()
    markNetOk()
    if (skey && !json?.errors && json?.data != null) alcWrite(skey, json.data)
    return json.data as T
  }
}

export async function gql<T>(query: string, variables: Record<string, unknown>, token?: string): Promise<T> {
  const cacheable = isCacheableGql(query, token)
  const skey = cacheable ? ALC_PREFIX + hashKey(query + JSON.stringify(variables)) : ''
  const hit = cacheable ? alcRead<T>(skey) : null
  if (!isOnline()) {
    if (hit) return hit.v
    throw new Error('offline')
  }
  if (cacheable) {
    if (hit && !hasExpiredNextAiring(hit.v)) {
      const age = Date.now() - hit.t
      if (age < ALC_FRESH_MS) return hit.v
      if (age < ALC_MAX_AGE_MS) {
        if (!bgRefresh.has(skey) && !inflight.has(skey)) {
          bgRefresh.add(skey)
          fetchGql<T>(query, variables, undefined, skey, 'background')
            .finally(() => bgRefresh.delete(skey))
            .catch(() => {})
        }
        return hit.v
      }
    }
    if (inflight.has(skey)) return inflight.get(skey) as Promise<T>
  }
  const job = fetchGql<T>(query, variables, token, cacheable ? skey : undefined)
  if (cacheable) {
    inflight.set(skey, job)
    job.finally(() => inflight.delete(skey)).catch(() => {})
  }
  return job
}

function cleanDescription(text: string): string {
  const lines = text.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .split(/\r?\n/)
    // "…text. (Source: Crunchyroll)" on the same line as the text
    .map(line => line.replace(/\s*[([](?:Source|Kaynak|Written by)\b[^)\]]*[)\]]\s*$/i, '').trim())
    .filter(line => line && !/^(?:\((?:Source|Kaynak)\s*:.*\)|\[Written by\s+.*\]|Source\s*:.*)$/i.test(line))
  while (lines.length && /^Note\s*:/i.test(lines[lines.length - 1])) lines.pop()
  return lines.join('\n')
}

export function norm(a: any): Anime {
  return {
    id: a.id,
    idMal: a.idMal,
    title: a.title.english || a.title.romaji,
    romaji: a.title.romaji,
    native: a.title.native,
    cover: a.coverImage?.extraLarge || a.coverImage?.large,
    banner: a.bannerImage,
    color: a.coverImage?.color,
    score: a.averageScore ? a.averageScore / 10 : null,
    format: a.format,
    episodes: a.episodes,
    duration: a.duration ?? null,
    nextEpisode: a.nextAiringEpisode?.episode ?? null,
    nextAiringAt: a.nextAiringEpisode?.airingAt ?? null,
    start: a.startDate?.year ? a.startDate.year * 10000 + (a.startDate.month ?? 12) * 100 + (a.startDate.day ?? 28) : null,
    status: a.status,
    season: a.season,
    year: a.seasonYear,
    genres: a.genres ?? [],
    studios: (a.studios?.nodes ?? []).map((s: any) => s.name).join(', '),
    studioList: (a.studios?.nodes ?? []).map((s: any) => ({ id: s.id, name: s.name })),
    description: cleanDescription(a.description ?? ''),
    trailer: a.trailer?.site === 'youtube' ? a.trailer.id : null
  }
}

export function currentSeason(): { season: string; year: number } {
  const d = new Date()
  const m = d.getMonth() + 1
  if (m === 12) return { season: 'WINTER', year: d.getFullYear() + 1 }
  return { season: m <= 2 ? 'WINTER' : m <= 5 ? 'SPRING' : m <= 8 ? 'SUMMER' : 'FALL', year: d.getFullYear() }
}

export async function browse(vars: { sort: string[]; season?: string; year?: number; status?: string; search?: string; page?: number; perPage?: number }): Promise<{ items: Anime[]; hasNext: boolean }> {
  const q = `query ($page:Int, $perPage:Int, $sort:[MediaSort], $season:MediaSeason, $year:Int, $status:MediaStatus, $search:String) {
    Page(page:$page, perPage:$perPage) { pageInfo { hasNextPage }
      media(type:ANIME, isAdult:false, sort:$sort, season:$season, seasonYear:$year, status:$status, search:$search) { ${FIELDS} } } }`
  const data = await gql<any>(q, { page: 1, perPage: 24, ...vars })
  return { items: data.Page.media.map(norm), hasNext: data.Page.pageInfo.hasNextPage }
}

// Fetch 2 hops of relations in one request so the İlişkili tab has the full count immediately.
const ANIME_DETAIL_QUERY = `query ($id:Int) { Media(id:$id, type:ANIME) { ${FIELDS}
    relations { edges { relationType node { ${FIELDS} type isAdult
      relations { edges { relationType node { ${FIELDS} type isAdult } } }
    } } } } }`

export function hasCachedAnime(id: number): boolean {
  const key = ALC_PREFIX + hashKey(ANIME_DETAIL_QUERY + JSON.stringify({ id }))
  return Boolean(alcRead<{ Media: unknown }>(key)?.v?.Media)
}

export async function getAnime(id: number): Promise<Anime & { relations: Related[] }> {
  const data = await gql<any>(ANIME_DETAIL_QUERY, { id })
  const seen = new Map<number, Related>()
  const rel = new Map<number, string>()
  for (const e of data.Media.relations?.edges ?? []) {
    const n = e?.node
    if (!n || n.type !== 'ANIME' || n.isAdult || n.id === id || !FRANCHISE_REL.includes(e.relationType)) continue
    if (!seen.has(n.id)) seen.set(n.id, norm(n))
    rel.set(n.id, e.relationType)
    if (FOLLOW.includes(e.relationType)) {
      for (const e2 of n.relations?.edges ?? []) {
        const n2 = e2?.node
        if (!n2 || n2.type !== 'ANIME' || n2.isAdult || n2.id === id || !FRANCHISE_REL.includes(e2.relationType)) continue
        if (!seen.has(n2.id)) seen.set(n2.id, norm(n2))
        if (!rel.has(n2.id)) rel.set(n2.id, 'FRANCHISE')
      }
    }
  }
  const relations = [...seen.values()].map(a => ({ ...a, relation: rel.get(a.id) })).sort((a, b) => (a.start ?? 99999999) - (b.start ?? 99999999))
  return { ...norm(data.Media), relations }
}

export interface EpisodeInfo {
  number: number
  title: string | null
  image: string | null
  airDate: string | null
  overview: string | null
  tvdbSeason: number | null
  tvdbEpisode: number | null
}

export interface Mappings {
  tmdb: number | null
  tmdbType: 'tv' | 'movie'
  kitsu: number | null
  imdb: string | null
  episodes: EpisodeInfo[]
  /** Full-HD background art and transparent title logo (TheTVDB via ani.zip), when there are any */
  fanart: string | null
  logo: string | null
}

/** Episode list and external ids. Stremio anime addons mostly use kitsu ids. */
export async function getMappings(anilistId: number): Promise<Mappings> {
  const skey = ALC_PREFIX + 'anizip2:' + anilistId
  const fetchAndCache = async (): Promise<Mappings> => {
    let json: any = {}
    let ok = false
    try {
      const res = await fetch('https://api.ani.zip/mappings?anilist_id=' + anilistId, { signal: AbortSignal.timeout(8000) })
      if (res.ok) {
        json = await res.json()
        ok = true
      }
    } catch {
      /* fall back to AniList episode count */
    }
    const episodes: EpisodeInfo[] = Object.entries(json.episodes ?? {})
      .filter(([k]) => /^\d+$/.test(k))
      .map(([k, e]: [string, any]) => ({
        number: Number(k),
        title: e.title?.en || e.title?.['x-jat'] || null,
        image: e.image ?? null,
        airDate: e.airDate ?? e.airdate ?? null,
        overview: cleanDescription(e.overview ?? e.summary ?? '') || null,
        tvdbSeason: e.seasonNumber ?? null,
        tvdbEpisode: e.episodeNumber ?? null
      }))
      .sort((a, b) => a.number - b.number)
    const img = (t: string) => (json.images ?? []).find((i: any) => i.coverType === t)?.url ?? null
    const tmdb = Number(json.mappings?.themoviedb_id) || null
    const m: Mappings = {
      kitsu: json.mappings?.kitsu_id ?? null,
      imdb: json.mappings?.imdb_id ?? null,
      tmdb,
      tmdbType: json.mappings?.type === 'MOVIE' ? 'movie' : 'tv',
      episodes,
      fanart: img('Fanart'),
      logo: img('Clearlogo')
    }
    if (ok) alcWrite(skey, m)
    return m
  }
  const hit = alcRead<Mappings>(skey)
  if (hit) {
    const age = Date.now() - hit.t
    if (age < MAPPINGS_FRESH_MS) return hit.v
    if (age < ALC_MAX_AGE_MS) {
      if (!bgRefresh.has(skey) && !inflight.has(skey)) {
        bgRefresh.add(skey)
        fetchAndCache()
          .finally(() => bgRefresh.delete(skey))
          .catch(() => {})
      }
      return hit.v
    }
  }
  if (inflight.has(skey)) return inflight.get(skey) as Promise<Mappings>
  const job = fetchAndCache()
  inflight.set(skey, job)
  job.finally(() => inflight.delete(skey)).catch(() => {})
  return job
}

export async function getPortraitArt(anilistId: number): Promise<string | null> {
  const key = import.meta.env.VITE_TMDB_KEY
  if (!key) return null
  const skey = ALC_PREFIX + 'tmdbposter:' + anilistId
  const hit = alcRead<string | null>(skey)
  if (hit && Date.now() - hit.t < ALC_MAX_AGE_MS) return hit.v
  let portrait: string | null = null
  try {
    const { tmdb, tmdbType } = await getMappings(anilistId)
    if (tmdb) {
      const query = new URLSearchParams({ include_image_language: 'null', api_key: key })
      const res = await fetch(`https://api.themoviedb.org/3/${tmdbType}/${tmdb}/images?${query}`, {
        signal: AbortSignal.timeout(8000)
      })
      if (res.ok) {
        const { posters }: { posters?: { iso_639_1: string | null; vote_average: number; width: number; file_path: string }[] } = await res.json()
        const poster = posters?.filter(p => p.iso_639_1 === null && p.file_path?.startsWith('/'))
          .sort((a, b) => b.vote_average - a.vote_average || b.width - a.width)[0]
        if (poster) portrait = 'https://image.tmdb.org/t/p/w780' + poster.file_path
      }
    }
  } catch {
    // Keep the existing hero art when TMDB is unavailable.
  }
  alcWrite(skey, portrait)
  return portrait
}

/**
 * Episode thumbnails and titles from Kitsu for the episodes ani.zip has no picture for (often the newest
 * ones, or later seasons of old shows). Kitsu's id comes from ani.zip or from Kitsu's own MyAnimeList
 * mapping. Only used when Kitsu counts the episodes the same way (same total), so numbers line up.
 */
export async function kitsuEpisodeArt(anime: Pick<Anime, 'id' | 'idMal' | 'episodes' | 'nextEpisode'>, m: Mappings): Promise<Map<number, { image: string | null; title: string | null }>> {
  const out = new Map<number, { image: string | null; title: string | null }>()
  const key = 'kitsuart' + anime.id
  if (cache.has(key)) return cache.get(key) as typeof out
  const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(10000) }).then(r => (r.ok ? r.json() : null)).catch(() => null)
  try {
    let kitsu = m.kitsu
    if (!kitsu && anime.idMal) {
      const j = await get(`https://kitsu.io/api/edge/mappings?filter[externalSite]=myanimelist/anime&filter[externalId]=${anime.idMal}&include=item`)
      kitsu = j?.included?.[0]?.id ? Number(j.included[0].id) : null
    }
    if (!kitsu) return out
    const info = await get(`https://kitsu.io/api/edge/anime/${kitsu}`)
    const kCount = info?.data?.attributes?.episodeCount ?? null
    const total = anime.episodes ?? null
    if (kCount != null && total != null && kCount !== total) return out
    const aired = anime.nextEpisode ? anime.nextEpisode - 1 : total ?? kCount ?? 0
    for (let off = 0; off < Math.min(aired, 400); off += 20) {
      const page = await get(`https://kitsu.io/api/edge/anime/${kitsu}/episodes?page[limit]=20&page[offset]=${off}&sort=number`)
      const rows = page?.data ?? []
      for (const e of rows) {
        const a = e.attributes ?? {}
        if (a.number) out.set(a.number, { image: a.thumbnail?.original ?? null, title: a.canonicalTitle || a.titles?.en_us || a.titles?.en || null })
      }
      if (rows.length < 20) break
    }
  } finally {
    cache.set(key, out)
  }
  return out
}

/** Candidate Stremio ids for one episode, best first. */
export function streamIds(anime: Anime, m: Mappings, ep: number): { type: string; ids: string[] } {
  const isMovie = anime.format === 'MOVIE'
  const ids: string[] = []
  const info = m.episodes.find(e => e.number === ep)
  if (m.kitsu) ids.push(isMovie ? `kitsu:${m.kitsu}` : `kitsu:${m.kitsu}:${ep}`)
  if (m.imdb) {
    if (isMovie) ids.push(m.imdb)
    else ids.push(`${m.imdb}:${info?.tvdbSeason ?? 1}:${info?.tvdbEpisode ?? ep}`)
  }
  ids.push(isMovie ? `anilist:${anime.id}` : `anilist:${anime.id}:${ep}`)
  if (anime.idMal) ids.push(isMovie ? `mal:${anime.idMal}` : `mal:${anime.idMal}:${ep}`)
  return { type: isMovie ? 'movie' : 'series', ids }
}

export const SEASON_TR: Record<string, string> = { WINTER: 'Kış', SPRING: 'İlkbahar', SUMMER: 'Yaz', FALL: 'Sonbahar' }
export const STATUS_TR: Record<string, string> = { RELEASING: 'Yayında', FINISHED: 'Tamamlandı', NOT_YET_RELEASED: 'Yakında', CANCELLED: 'İptal', HIATUS: 'Ara verdi' }
export const FORMAT_TR: Record<string, string> = { TV: 'TV', TV_SHORT: 'Kısa TV', MOVIE: 'Film', OVA: 'OVA', ONA: 'ONA', SPECIAL: 'Özel', MUSIC: 'Müzik' }

export interface AiredEpisode {
  episode: number
  airingAt: number
  anime: Anime
}

/** Episodes that aired most recently (AniList airing schedule). */
export async function latestEpisodes(perPage = 18): Promise<AiredEpisode[]> {
  const q = `query ($now:Int, $perPage:Int) { Page(page:1, perPage:$perPage) {
    airingSchedules(airingAt_lesser:$now, sort:TIME_DESC) { episode airingAt media { ${FIELDS} isAdult countryOfOrigin } } } }`
  const now = Math.floor(Date.now() / 1000 / 600) * 600 // round to 10 min so the request is cacheable
  const data = await gql<any>(q, { now, perPage: perPage * 2 })
  return data.Page.airingSchedules
    .filter((s: any) => s.media && !s.media.isAdult && s.media.countryOfOrigin === 'JP')
    .slice(0, perPage)
    .map((s: any) => ({ episode: s.episode, airingAt: s.airingAt, anime: norm(s.media) }))
}

/** Banner/cover info for a set of ids (used for "continue watching" cards). */
export async function animeByIds(ids: number[]): Promise<Record<number, Anime>> {
  if (!ids.length) return {}
  const q = `query ($ids:[Int]) { Page(page:1, perPage:50) { media(id_in:$ids, type:ANIME) { ${FIELDS} } } }`
  const data = await gql<any>(q, { ids })
  return Object.fromEntries(data.Page.media.map((m: any) => [m.id, norm(m)]))
}

export function timeAgo(unix: number): string {
  const s = Math.max(0, Date.now() / 1000 - unix)
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} dk önce`
  if (s < 86400) return `${Math.round(s / 3600)} sa önce`
  return `${Math.round(s / 86400)} gün önce`
}


/* ---------------------------------- discover ---------------------------------- */
export const GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Ecchi', 'Fantasy', 'Horror', 'Mahou Shoujo', 'Mecha', 'Music', 'Mystery', 'Psychological', 'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Supernatural', 'Thriller']
export const GENRE_TR: Record<string, string> = {
  Action: 'Aksiyon', Adventure: 'Macera', Comedy: 'Komedi', Drama: 'Dram', Ecchi: 'Ecchi', Fantasy: 'Fantastik', Horror: 'Korku',
  'Mahou Shoujo': 'Büyücü kız', Mecha: 'Mecha', Music: 'Müzik', Mystery: 'Gizem', Psychological: 'Psikolojik', Romance: 'Romantik',
  'Sci-Fi': 'Bilim kurgu', 'Slice of Life': 'Gündelik yaşam', Sports: 'Spor', Supernatural: 'Doğaüstü', Thriller: 'Gerilim'
}
export const SORT_TR: Record<string, string> = {
  TRENDING_DESC: 'Trend', POPULARITY_DESC: 'Popülerlik', SCORE_DESC: 'En yüksek puan', START_DATE_DESC: 'En yeni', FAVOURITES_DESC: 'En çok favori', SCORE: 'En düşük puan', POPULARITY: 'En az bilinen', TITLE_ROMAJI: 'Ada göre (A-Z)'
}

export interface DiscoverFilters {
  search?: string
  sort?: string
  genres?: string[]
  format?: string
  season?: string
  year?: number
  status?: string
  minScore?: number
  studio?: { id: number; name: string }
}

/** AniList search with the filters of the Keşfet page; a studio switches to that studio's works. */
export async function discover(f: DiscoverFilters, page = 1): Promise<{ items: Anime[]; hasNext: boolean; last?: number }> {
  const sort = [f.search && !f.sort ? 'SEARCH_MATCH' : f.sort ?? 'POPULARITY_DESC']
  if (f.studio) {
    const q = `query ($id:Int, $page:Int, $sort:[MediaSort]) { Studio(id:$id) { media(page:$page, perPage:30, sort:$sort, isMain:true) {
      pageInfo { hasNextPage lastPage } nodes { ${FIELDS} type isAdult } } } }`
    const data = await gql<any>(q, { id: f.studio.id, page, sort: sort[0] === 'SEARCH_MATCH' ? ['POPULARITY_DESC'] : sort })
    const m = data.Studio?.media
    const items = (m?.nodes ?? []).filter((x: any) => x.type === 'ANIME' && !x.isAdult).map(norm)
    return { items: filterLocal(items, f), hasNext: !!m?.pageInfo?.hasNextPage, last: m?.pageInfo?.lastPage }
  }
  const q = `query ($page:Int, $sort:[MediaSort], $search:String, $genres:[String], $format:MediaFormat, $season:MediaSeason, $year:Int, $status:MediaStatus, $score:Int, $pop:Int) {
    Page(page:$page, perPage:30) { pageInfo { hasNextPage lastPage }
      media(type:ANIME, isAdult:false, sort:$sort, search:$search, genre_in:$genres, format:$format, season:$season, seasonYear:$year, status:$status, averageScore_greater:$score, popularity_greater:$pop) { ${FIELDS} } } }`
  const vars: Record<string, unknown> = { page, sort }
  if (f.search) vars.search = f.search
  if (f.genres?.length) vars.genres = f.genres
  if (f.format) vars.format = f.format
  if (f.season) vars.season = f.season
  if (f.year) vars.year = f.year
  if (f.status) vars.status = f.status
  if (f.minScore) vars.score = f.minScore * 10 - 1
  // "Worst rated" / "least known": only shows enough people rated, else it is a list of unknown shorts
  if (f.sort === 'SCORE') (vars.score ??= 1), (vars.pop = 2000)
  if (f.sort === 'POPULARITY') vars.pop = 300
  const data = await gql<any>(q, vars)
  return { items: data.Page.media.map(norm), hasNext: data.Page.pageInfo.hasNextPage, last: data.Page.pageInfo.lastPage }
}

/** Studio listings can't be filtered by AniList; apply the other filters here. */
function filterLocal(items: Anime[], f: DiscoverFilters) {
  return items.filter(
    a =>
      (!f.genres?.length || f.genres.every(g => a.genres.includes(g))) &&
      (!f.format || a.format === f.format) &&
      (!f.season || a.season === f.season) &&
      (!f.year || a.year === f.year) &&
      (!f.status || a.status === f.status) &&
      (!f.minScore || (a.score ?? 0) >= f.minScore) &&
      (!f.search || (a.title + ' ' + a.romaji).toLowerCase().includes(f.search.toLowerCase()))
  )
}

/** Character names, kept as is by the subtitle translation. */
export async function characterNames(id: number): Promise<string[]> {
  const q = `query ($id:Int) { Media(id:$id) { characters(perPage:40, sort:[ROLE, RELEVANCE]) { nodes { name { full first last alternative } } } } }`
  try {
    const data = await gql<any>(q, { id })
    // Aliases only as single words ("Okarun", "Ichi-nii"): longer ones are epithets ("Corrupt Priest",
    // "Substitute Soul Reaper") that should be translated, not kept in English.
    return (data.Media?.characters?.nodes ?? [])
      .flatMap((c: any) => [c.name.full, c.name.first, c.name.last, ...(c.name.alternative ?? []).filter((a: unknown) => typeof a === 'string' && !/\s/.test(a.trim()))])
      .filter((n: any) => typeof n === 'string' && n.length > 1)
  } catch {
    return []
  }
}

/* ---------------------------------- franchise ---------------------------------- */
export type Related = Anime & { relation?: string }
const FRANCHISE_REL = ['SEQUEL', 'PREQUEL', 'SIDE_STORY', 'PARENT', 'ALTERNATIVE', 'SPIN_OFF', 'SUMMARY', 'OTHER']
// Story parts walked through to find the whole franchise; spin-offs / alternatives are listed but not followed.
const FOLLOW = ['SEQUEL', 'PREQUEL', 'SIDE_STORY', 'PARENT']

/**
 * Every anime of the franchise (all seasons, films, OVAs…), not only the direct neighbours AniList
 * lists on a page: the relation graph is walked level by level (one request per level).
 */
export async function franchise(id: number): Promise<Related[]> {
  const key = 'franchise' + id
  if (cache.has(key)) return cache.get(key) as Related[]
  const seen = new Map<number, Related>()
  const rel = new Map<number, string>()
  let level = [id]
  const done = new Set<number>()
  for (let depth = 0; level.length && depth < 4 && seen.size < 60; depth++) {
    level.forEach(x => done.add(x))
    // Walk 2 hops per request so most franchises finish in a single AniList API call.
    const q = `query ($ids:[Int]) { Page(page:1, perPage:50) { media(id_in:$ids, type:ANIME) { id
      relations { edges { relationType node { ${FIELDS} type isAdult
        relations { edges { relationType node { ${FIELDS} type isAdult } } }
      } } } } } }`
    const data = await gql<any>(q, { ids: level })
    const next = new Set<number>()
    for (const m of data.Page.media ?? []) {
      if (!m) continue
      for (const e of m.relations?.edges ?? []) {
        const n = e?.node
        if (!n || n.type !== 'ANIME' || n.isAdult || n.id === id || !FRANCHISE_REL.includes(e.relationType)) continue
        if (!seen.has(n.id)) seen.set(n.id, norm(n))
        // the relation shown is the one to the opened anime when it has one
        if (m.id === id || !rel.has(n.id)) rel.set(n.id, m.id === id ? e.relationType : rel.get(n.id) ?? 'FRANCHISE')
        if (FOLLOW.includes(e.relationType)) {
          done.add(n.id)
          for (const e2 of n.relations?.edges ?? []) {
            const n2 = e2?.node
            if (!n2 || n2.type !== 'ANIME' || n2.isAdult || n2.id === id || !FRANCHISE_REL.includes(e2.relationType)) continue
            if (!seen.has(n2.id)) seen.set(n2.id, norm(n2))
            if (!rel.has(n2.id)) rel.set(n2.id, 'FRANCHISE')
            if (FOLLOW.includes(e2.relationType) && !done.has(n2.id)) next.add(n2.id)
          }
        }
      }
    }
    level = [...next].slice(0, 50)
  }
  const out = [...seen.values()].map(a => ({ ...a, relation: rel.get(a.id) })).sort((a, b) => (a.start ?? 99999999) - (b.start ?? 99999999))
  cache.set(key, out)
  return out
}

/**
 * Watch order: the main story (TV / ONA seasons, films, OVAs, specials that are part of it) by air date,
 * recaps and music videos left out. Chronological release order is what most guides recommend.
 */
export async function watchOrder(a: Anime): Promise<(Anime & { relation?: string; main: boolean })[]> {
  const related = await franchise(a.id).catch(error => {
    if (error instanceof Error && error.message === 'offline') throw new Error('Çevrimdışı')
    throw error
  })
  const all = [...related, { ...a, relation: 'SELF' }]
  return all
    .filter(x => x.format !== 'MUSIC' && x.relation !== 'SUMMARY')
    .map(x => ({ ...x, main: ['TV', 'ONA', 'MOVIE'].includes(x.format ?? '') && x.relation !== 'SPIN_OFF' && x.relation !== 'ALTERNATIVE' }))
    .sort((x, y) => (x.start ?? 99999999) - (y.start ?? 99999999))
}

/* ---------------------------------- calendar ---------------------------------- */
export interface Airing { episode: number; airingAt: number; anime: Anime }
/** Episodes airing between two times (unix seconds), Japanese TV only, oldest first. */
async function airingBetween(from: number, to: number, connection: AbortSignal): Promise<Airing[]> {
  const out: Airing[] = []
  for (let page = 1; ; page++) {
    const q = `query ($page:Int, $from:Int, $to:Int) { Page(page:$page, perPage:50) { pageInfo { hasNextPage }
      airingSchedules(airingAt_greater:$from, airingAt_lesser:$to, sort:TIME) { episode airingAt media { ${FIELDS} isAdult countryOfOrigin } } } }`
    if (connection.aborted) throw connection.reason
    const data = await fetchGql<any>(q, { page, from, to }, undefined, undefined, 'once')
    if (!data?.Page) throw new Error('Takvim yüklenemedi.')
    for (const s of data.Page.airingSchedules)
      if (s.media && !s.media.isAdult && s.media.countryOfOrigin === 'JP') out.push({ episode: s.episode, airingAt: s.airingAt, anime: norm(s.media) })
    if (!data.Page.pageInfo.hasNextPage) break
  }
  return out
}

const CALENDAR_CACHE = 'anisaki:calendar-cache'
interface CalendarWeek { start: number; fetchedAt: number; items: Airing[] }
let calendarCache: CalendarWeek | null = null
let calendarRequest: { start: number; connection: AbortSignal; job: Promise<CalendarWeek> } | undefined

export function calendarDay(start = Date.now() / 1000, offset = 0) {
  const date = new Date(start * 1000)
  date.setHours(0, 0, 0, 0)
  date.setDate(date.getDate() + offset)
  return date.getTime() / 1000
}

export function readCalendarCache(): CalendarWeek | null {
  if (calendarCache) return calendarCache
  try {
    const saved = JSON.parse(localStorage.getItem(CALENDAR_CACHE) ?? 'null')
    if (Number.isFinite(saved?.start) && Number.isFinite(saved?.fetchedAt) && Array.isArray(saved?.items)) {
      calendarCache = saved
    }
  } catch {}
  return calendarCache
}

export function refreshCalendar(): Promise<CalendarWeek> {
  const start = calendarDay()
  const connection = offlineSignal()
  if (calendarRequest?.start === start && calendarRequest.connection === connection) return calendarRequest.job
  const job = airingBetween(start - 1, calendarDay(start, 7), connection).then(items => {
    if (connection.aborted) throw connection.reason
    const week = { start, fetchedAt: Date.now(), items }
    if (calendarRequest?.job === job) {
      calendarCache = week
      try { localStorage.setItem(CALENDAR_CACHE, JSON.stringify(week)) } catch {}
    }
    return week
  }).finally(() => {
    if (calendarRequest?.job === job) calendarRequest = undefined
  })
  calendarRequest = { start, connection, job }
  return job
}

type LibraryAiring = { episode: number; airingAt: number; anime: Pick<Anime, 'id' | 'title' | 'cover'> }

/** Episodes from the library airing between two times (unix seconds), newest first. */
export async function airingForLibrary(ids: number[], fromSec: number, toSec: number): Promise<LibraryAiring[]> {
  type Schedule = {
    episode: number
    airingAt: number
    media: { id: number; title: { english: string | null; romaji: string }; coverImage: { large: string } | null } | null
  }
  const q = `query ($page:Int, $ids:[Int], $from:Int, $to:Int) { Page(page:$page, perPage:50) { pageInfo { hasNextPage }
    airingSchedules(mediaId_in:$ids, airingAt_greater:$from, airingAt_lesser:$to, sort:TIME_DESC) {
      episode airingAt media { id title { english romaji } coverImage { large } }
    } } }`
  const out: LibraryAiring[] = []
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50)
    for (let page = 1; ; page++) {
      const data = await gql<{ Page: { pageInfo: { hasNextPage: boolean }; airingSchedules: Schedule[] } }>(
        q, { page, ids: batch, from: fromSec, to: toSec }
      )
      for (const { episode, airingAt, media } of data.Page.airingSchedules) {
        if (!media) continue
        out.push({ episode, airingAt, anime: { id: media.id, title: media.title.english || media.title.romaji, cover: media.coverImage?.large ?? '' } })
      }
      if (!data.Page.pageInfo.hasNextPage) break
    }
  }
  return out.sort((a, b) => b.airingAt - a.airingAt)
}

/* ---------------------------------- random ---------------------------------- */
/** A random anime matching Keşfet's filters (among the reasonably known ones). */
export async function randomAnime(f: DiscoverFilters, excludeId?: number): Promise<Anime | null> {
  const base = { ...f, sort: 'POPULARITY_DESC', search: undefined }
  // AniList says how many pages there are (one request); the shows past ~100 pages are too obscure to suggest
  const first = await discover(base, 1)
  if (!first.items.length) return null
  const pages = Math.max(1, Math.min(first.last ?? 1, 100))
  const page = 1 + Math.floor(Math.random() * pages)
  const r = page === 1 ? first : await discover(base, page)
  const eligible = r.items.filter(a => a.id !== excludeId)
  const list = eligible.length ? eligible : first.items.filter(a => a.id !== excludeId)
  return list[Math.floor(Math.random() * list.length)] ?? null
}

/* ---------------------------------- notifications ---------------------------------- */
export interface AniNotification { id: number; kind: string; text: string; at: number; anime?: { id: number; title: string; cover: string } ; episode?: number; user?: { name: string; avatar: string | null } }

/** Fast, non-blocking AniList GraphQL call (never queues behind background sync or stalls the UI). */
async function gqlQuick<T>(query: string, variables: Record<string, unknown>, token: string, timeoutMs = 10000): Promise<T> {
  if (aniIsPaused()) throw new Error('AniList şu an yoğun; birazdan tekrar dene.')
  await aniSlot()
  const res = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (res.status === 429) {
    aniPause(retryAfter(res))
    throw new Error('AniList şu an istek sınırında; birazdan tekrar dene.')
  }
  aniObserve(res)
  if (!res.ok) throw new Error('AniList yanıt vermedi (' + res.status + ')')
  const json = await res.json()
  if (json.errors?.length && !json.data) throw new Error(json.errors[0]?.message || 'AniList hatası')
  return json.data as T
}

/** The signed-in user's AniList notifications (new episodes, follows, likes, replies…). */
export async function notifications(
  token: string,
  page = 1,
  opts?: { reset?: boolean; perPage?: number; quick?: boolean }
): Promise<{ items: AniNotification[]; unread: number; hasNext: boolean }> {
  const reset = opts?.reset ?? true
  const perPage = opts?.perPage ?? 30
  const media = `media { id title { romaji english } coverImage { large } }`
  const user = `user { name avatar { medium } }`
  const q = `query ($page:Int, $perPage:Int, $reset:Boolean) { Viewer { unreadNotificationCount } Page(page:$page, perPage:$perPage) { pageInfo { hasNextPage }
    notifications(resetNotificationCount:$reset) {
      ... on AiringNotification { id type createdAt episode contexts ${media} }
      ... on RelatedMediaAdditionNotification { id type createdAt context ${media} }
      ... on MediaDataChangeNotification { id type createdAt context reason ${media} }
      ... on FollowingNotification { id type createdAt context ${user} }
      ... on ActivityLikeNotification { id type createdAt context ${user} }
      ... on ActivityReplyNotification { id type createdAt context ${user} }
      ... on ActivityMentionNotification { id type createdAt context ${user} }
      ... on ActivityMessageNotification { id type createdAt context ${user} }
      ... on ThreadCommentReplyNotification { id type createdAt context ${user} }
    } } }`
  const data = opts?.quick
    ? await gqlQuick<any>(q, { page, perPage, reset }, token, 10000)
    : await gql<any>(q, { page, perPage, reset }, token)
  const items: AniNotification[] = (data.Page?.notifications ?? []).filter((n: any) => n?.id).map((n: any) => {
    const m = n.media ? { id: n.media.id, title: n.media.title.english || n.media.title.romaji, cover: n.media.coverImage?.large } : undefined
    const u = n.user ? { name: n.user.name, avatar: n.user.avatar?.medium ?? null } : undefined
    let text: string
    if (n.type === 'AIRING') text = `${n.episode}. bölüm yayınlandı`
    else if (n.type === 'RELATED_MEDIA_ADDITION') text = 'AniList’e eklendi (izlediğin bir seriyle ilişkili)'
    else if (n.type === 'MEDIA_DATA_CHANGE') text = 'Bilgileri güncellendi' + (n.reason ? ': ' + n.reason : '')
    else text = (u?.name ?? '') + (n.context ?? '')
    return { id: n.id, kind: n.type, text, at: n.createdAt, anime: m, episode: n.episode, user: u }
  })
  return { items, unread: data.Viewer?.unreadNotificationCount ?? 0, hasNext: !!data.Page?.pageInfo?.hasNextPage }
}

/** Lightweight unread notification count check (never blocks the global AniList queue). */
export async function unreadNotificationCountQuick(token: string): Promise<number> {
  const d = await gqlQuick<any>('query { Viewer { unreadNotificationCount } }', {}, token, 8000)
  return d?.Viewer?.unreadNotificationCount ?? 0
}
