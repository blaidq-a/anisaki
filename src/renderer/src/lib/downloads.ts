import { invoke } from '@tauri-apps/api/core'
import { useSyncExternalStore } from 'react'
import { streamTransport } from '../../../main/addons'
import { isSafeRemoteUrl } from './safeUrl'
import { magnet, pickFile } from '../../../main/debrid'
import { episodeOf } from '../../../shared/episode'
import type { DlState, DownloadQuality, PublicSettings, ResolveRequest } from '../../../shared/types'
import { isOnline, offlineSignal, onOnlineChange } from './net'
import { laterSeason } from '../components/ui'
import { getAnime, getMappings, streamIds, type Anime, type EpisodeInfo } from './anilist'
import { otherAnime, otherSeason, parseStream, rankStreams, sortStreams, streamKey, torrentMode, type ParsedStream, type Ranked } from './streams'

type DownloadAnime = Anime & { relations?: { relation?: string }[] }
type Episode = number | Pick<EpisodeInfo, 'number' | 'title' | 'image'>
type EpisodeSnapshot = { n: number; title: string | null; thumb: string | null }
type Origin = 'smart' | 'user'
type Smart = { smart: boolean; keepAhead: number }
type DownloadMeta = Smart & {
  snapshot: Pick<Anime, 'id' | 'idMal' | 'title' | 'romaji' | 'native' | 'cover' | 'banner' | 'format' | 'year'> & {
    later: boolean
    episodes: EpisodeSnapshot[]
  }
  eps: Record<number, string>
  origin?: Record<number, Origin>
  sources?: Record<number, { key: string; addon: string; label: string; resolution: string | null; size: string | null }>
  debrid?: Record<number, ResolveRequest>
}
type EpisodeOptions = { quality?: DownloadQuality; stream?: ParsedStream }
type SeasonPlan = {
  id: string
  animeId: number
  title: string
  snapshot: DownloadMeta['snapshot']
  episodes: number[]
  done: number
  failed: number[]
  /** episodes that already got their second try */
  retried?: number[]
  quality?: DownloadQuality
}

const META_KEY = 'anisaki:downloads'
const SMART_KEY = META_KEY + ':smart'
const PLANS_KEY = 'anisaki:download-plans'
const DEAD_SOURCES_KEY = 'anisaki:dead-sources'
export const DEAD_SOURCE = 'Kaynakta eş yok: 3 dakikadır veri gelmedi'
/** the torrent never opened (no peers sent its metadata); download.rs NO_PEERS */
const NO_PEERS = 'Eş bulunamadı (seed yok). Başka kaynak dene.'
const DEAD_ERRORS = new Set([DEAD_SOURCE, NO_PEERS])
const NO_SOURCE = 'İndirilebilir kaynak bulunamadı.'
const keyFor = (animeId: number, ep: number) => `${animeId}:${ep}`
const keepAhead = (value: number) => Number.isFinite(value) ? Math.min(5, Math.max(1, Math.round(value))) : 2

function readPlans(): SeasonPlan[] {
  try {
    const saved = JSON.parse(localStorage.getItem(PLANS_KEY) ?? '[]')
    return Array.isArray(saved) ? saved : []
  } catch {
    return []
  }
}

let plans: readonly SeasonPlan[] = readPlans()
const planSubscribers = new Set<() => void>()
const subscribePlans = (cb: () => void) => {
  planSubscribers.add(cb)
  return () => { planSubscribers.delete(cb) }
}
const getPlans = () => plans
export const usePlans = () => useSyncExternalStore(subscribePlans, getPlans)

function savePlans(next: readonly SeasonPlan[]) {
  localStorage.setItem(PLANS_KEY, JSON.stringify(next))
  plans = next
  planSubscribers.forEach(cb => cb())
}

export function cancelPlan(id: string) {
  savePlans(plans.filter(plan => plan.id !== id))
}

/** Tries a finished plan's failed episodes again. */
export function retryPlan(id: string) {
  savePlans(plans.map(plan => plan.id === id && plan.failed.length
    ? { ...plan, episodes: plan.failed, done: 0, failed: [], retried: [] } : plan))
  startPlanWorker()
}

function readRecord<T>(key: string): Record<string, T> {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') ?? {}
  } catch {
    return {}
  }
}

const readDeadSources = () => readRecord<string[]>(DEAD_SOURCES_KEY)
const saveDeadSources = (sources: Record<string, string[]>) =>
  localStorage.setItem(DEAD_SOURCES_KEY, JSON.stringify(sources))

export const getDownloadMetadata = () => readRecord<DownloadMeta>(META_KEY)
export const downloadedSourceFor = (animeId: number, ep: number) =>
  getDownloadMetadata()[animeId]?.sources?.[ep] ?? null

function saveMeta(animeId: number, update: (meta?: DownloadMeta) => DownloadMeta | undefined) {
  const all = getDownloadMetadata()
  const next = update(all[animeId])
  if (next) all[animeId] = next
  else delete all[animeId]
  localStorage.setItem(META_KEY, JSON.stringify(all))
}

const resolutions: Record<DownloadQuality, NonNullable<ParsedStream['resolution']>[]> = {
  high: ['2160p', '1080p', '720p', '480p'],
  normal: ['720p', '480p', '1080p', '2160p'],
  low: ['480p', '720p', '1080p', '2160p']
}

/** Sources to try for a download, best first: the quality's resolutions in order, inside each one the
 *  ranking's order with live (cached / seeded) sources ahead. */
export function sourcesForQuality(ranked: readonly Ranked[], quality: DownloadQuality): ParsedStream[] {
  const streams = ranked.map(({ s }) => s)
  const live = (s: ParsedStream) => !!(s.cached || (s.seeders ?? 0) > 0)
  const out: ParsedStream[] = []
  for (const res of [...resolutions[quality], null]) {
    const same = streams.filter(s => s.resolution === res)
    out.push(...same.filter(live), ...same.filter(s => !live(s)))
  }
  return out
}

export function pickForQuality(ranked: readonly Ranked[], quality: DownloadQuality): ParsedStream | null {
  const streams = ranked.map(({ s }) => s)
  const available = (s: ParsedStream) => Number(s.cached || (s.seeders ?? 0) > 0)
  // Keep the ranking's order (language, subtitles, group, the user's preferences): the smallest file of a
  // resolution was often another language's dub (a Ukrainian release came instead of the English/Turkish one).
  for (const res of [...resolutions[quality], null]) {
    const candidates = streams.filter(s => s.resolution === res)
    if (candidates.length) return candidates.find(s => available(s)) ?? candidates[0]
  }
  return null
}

let states: ReadonlyMap<string, DlState> = new Map()
let nativeStates: readonly DlState[] = []
const replacementErrors = new Map<string, DlState>()
const subscribers = new Set<() => void>()
/** expired job id → when its link was last refreshed (a failed refresh is retried a minute later) */
const attemptedExpiry = new Map<string, number>()
const handledDeadSources = new Set<string>()
const report = (error: unknown) => console.warn('Downloads', error)
function updateStates(next: readonly DlState[]) {
  nativeStates = next
  const merged = new Map(replacementErrors)
  for (const state of next) merged.set(keyFor(state.animeId, state.ep), state)
  states = merged
  subscribers.forEach(cb => cb())
  const expired = next.filter(state => state.status === 'expired')
  const expiredIds = new Set(expired.map(state => state.id))
  for (const id of attemptedExpiry.keys()) if (!expiredIds.has(id)) attemptedExpiry.delete(id)
  for (const state of expired) {
    if (Date.now() - (attemptedExpiry.get(state.id) ?? 0) < 60_000) continue
    attemptedExpiry.set(state.id, Date.now())
    void handleExpired(state).catch(report)
  }
  for (const state of next) {
    if (state.status !== 'error' || !DEAD_ERRORS.has(state.error ?? '') || handledDeadSources.has(state.id)) continue
    handledDeadSources.add(state.id)
    void handleDeadSource(state).catch(report)
  }
}

const subscribe = (cb: () => void) => {
  subscribers.add(cb)
  return () => { subscribers.delete(cb) }
}
const getStates = () => states
export const useDownloads = () => useSyncExternalStore(subscribe, getStates)

let init: Promise<void> | undefined
let configQueue = Promise.resolve()
let appliedConfig = ''
let defaultDir: string | undefined
function pushConfig() {
  const push = configQueue.then(async () => {
    const api = window.api.downloads
    const s = await window.api.getSettings()
    const cfg = {
      dir: s.downloadDir || (defaultDir ??= await api.defaultDir()),
      maxConcurrent: s.downloadMaxConcurrent,
      speedLimitKib: s.downloadSpeedLimitKib,
      allowMetered: s.downloadAllowMetered,
      storageLimitGb: s.downloadStorageLimitGb
    }
    const signature = JSON.stringify([cfg, s.downloadDir, s.downloadQuality, s.smartDownloadDefault, s.smartKeepAhead])
    if (signature !== appliedConfig) {
      await api.setConfig(cfg)
      appliedConfig = signature
    }
  })
  configQueue = push.catch(() => {})
  return push
}

function pruneOrphanMetadata(jobs: readonly DlState[]) {
  const ids = new Set(jobs.map(job => job.id))
  const metadata = getDownloadMetadata()
  let changed = false
  for (const meta of Object.values(metadata)) {
    for (const [episode, id] of Object.entries(meta.eps ?? {})) {
      if (ids.has(id)) continue
      const ep = Number(episode)
      delete meta.eps[ep]
      changed = true
      if (meta.smart) continue
      if (meta.origin) delete meta.origin[ep]
      if (meta.sources) delete meta.sources[ep]
      if (meta.debrid) delete meta.debrid[ep]
    }
  }
  if (changed) localStorage.setItem(META_KEY, JSON.stringify(metadata))
}

/** Downloads require a native API (PC, Android phone and TV). */
export const canDownload = () => !!window.api?.downloads

export function initDownloads(): Promise<void> {
  if (init) return init
  if (!canDownload()) return Promise.resolve()
  const api = window.api.downloads
  let revision = 0
  let ready = false
  let latest: DlState[] | undefined
  const offProgress = api.onProgress(next => {
    revision++
    latest = next
    if (ready) updateStates(next)
  })
  const offSettings = window.api.onSettingsChanged(() => { void pushConfig().catch(report) })
  init = (async () => {
    await offProgress.ready
    await pushConfig()
    const beforeList = revision
    const initial = await api.list()
    const jobs = revision !== beforeList && latest ? latest : initial
    pruneOrphanMetadata(jobs)
    ready = true
    updateStates(jobs)
    onOnlineChange(online => { if (online) startPlanWorker() })
    startPlanWorker()
  })().catch(error => {
    offProgress()
    offSettings()
    init = undefined
    throw error
  })
  return init
}

function episodeSnapshot(ep: Episode): EpisodeSnapshot {
  return typeof ep === 'number'
    ? { n: ep, title: null, thumb: null }
    : { n: ep.number, title: ep.title, thumb: ep.image }
}

function seasonSnapshot(anime: DownloadAnime, episodes: readonly Episode[], mapped: readonly EpisodeInfo[] = [], includeUpcoming = true): DownloadMeta['snapshot'] {
  const { id, idMal, title, romaji, native, cover, banner, format, year } = anime
  const list = new Map<number, EpisodeSnapshot>()
  const upcoming = includeUpcoming && anime.nextEpisode != null && (anime.episodes == null || anime.nextEpisode <= anime.episodes)
    ? anime.nextEpisode : null
  const count = format === 'MOVIE' ? 1 : upcoming ?? (anime.nextEpisode ? anime.nextEpisode - 1 : anime.episodes ?? mapped.length)
  for (let n = 1; n <= count; n++) list.set(n, episodeSnapshot(n))
  for (const info of mapped) if (list.has(info.number)) list.set(info.number, episodeSnapshot(info))
  for (const entry of episodes) {
    const item = episodeSnapshot(entry)
    const prev = list.get(item.n)
    list.set(item.n, { ...item, title: item.title ?? prev?.title ?? null, thumb: item.thumb ?? prev?.thumb ?? null })
  }
  return { id, idMal, title, romaji, native, cover, banner, format, year, later: laterSeason(anime, anime.relations), episodes: [...list.values()].sort((a, b) => a.n - b.n) }
}

async function rankedSources(snapshot: DownloadMeta['snapshot'], ep: number, settings: PublicSettings) {
  const mapping = await getMappings(snapshot.id)
  // streamIds reads only format, id and idMal.
  const { type, ids } = streamIds(snapshot as unknown as Anime, mapping, ep)
  const episode = type === 'movie' ? null : ep
  const titles = [snapshot.romaji, snapshot.title, snapshot.native ?? ''].filter(Boolean)
  const groups = await window.api.getStreams(type, ids, { titles, episode })
  let streams = groups.flatMap(group => group.streams.map(stream => parseStream(stream, group.addon)))
    .filter(s => (s.raw.url != null
      ? isSafeRemoteUrl(s.raw.url, { allowHostOf: streamTransport(s.raw) })
      : !!s.raw.infoHash) &&
      !otherAnime(s, titles) && !otherSeason(s, titles, snapshot.year))
  const hashes = [...new Set(streams.flatMap(s => s.raw.infoHash && !s.direct ? [s.raw.infoHash.toLowerCase()] : []))]
  if (hashes.length) {
    const cached = new Set(await window.api.checkCached(hashes).catch(() => []))
    streams = streams.map(s => s.raw.infoHash && cached.has(s.raw.infoHash.toLowerCase()) ? { ...s, cached: true } : s)
  }
  return rankStreams(sortStreams(streams), episode, settings.preferredQuality, undefined, snapshot.year,
    snapshot.episodes.length, torrentMode(settings), titles, settings.subLangs?.[0], snapshot.later)
}

const operations = new Map<string, Promise<unknown>>()
function runForEpisode<T>(animeId: number, ep: number, run: () => Promise<T>): Promise<T> {
  const key = keyFor(animeId, ep)
  const job = (operations.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
  operations.set(key, job)
  return job.finally(() => {
    if (operations.get(key) === job) operations.delete(key)
  })
}

const existingId = (animeId: number, ep: number) =>
  states.get(keyFor(animeId, ep))?.id ?? getDownloadMetadata()[animeId]?.eps[ep]

function filenameFor(title: string, ep: number, stream: ParsedStream) {
  const cleaned = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 160) || 'Anime'
  const safeTitle = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\s*\./i.test(cleaned) ? '_' + cleaned : cleaned
  const ext = /\.([a-z\d]{1,8})$/i.exec(stream.raw.behaviorHints?.filename ?? '')?.[1] ?? 'mkv'
  return `${safeTitle} - ${String(ep).padStart(2, '0')} [${stream.resolution ?? 'unknown'}].${ext}`
}

function claimEpisodes(animeId: number, episodes: readonly number[]) {
  const origin = getDownloadMetadata()[animeId]?.origin
  const smart = episodes.filter(ep => origin?.[ep] === 'smart')
  if (!smart.length) return
  saveMeta(animeId, current => {
    if (!current?.origin) return current
    const next = { ...current.origin }
    for (const ep of smart) next[ep] = 'user'
    return { ...current, origin: next }
  })
}

function queueEpisodeSerialized(snapshot: DownloadMeta['snapshot'], ep: number, s: PublicSettings, opts?: EpisodeOptions, active?: () => boolean, origin?: Origin) {
  return runForEpisode(snapshot.id, ep, () => queueEpisode(snapshot, ep, s, opts, active, origin))
}

async function queueEpisode(snapshot: DownloadMeta['snapshot'], ep: number, s: PublicSettings, opts?: EpisodeOptions, active?: () => boolean, origin: Origin = 'user') {
  const existing = existingId(snapshot.id, ep)
  if (active?.() === false) return
  if (existing) {
    if (origin === 'user') claimEpisodes(snapshot.id, [ep])
    return existing
  }
  // A source can still fail here (debrid refuses it, the torrent has no peers for its file list):
  // then the next one in line is tried instead of dropping the episode.
  const excluded = opts?.stream ? [] : readDeadSources()[keyFor(snapshot.id, ep)] ?? []
  const list = opts?.stream ? [opts.stream] : sourcesForQuality(await rankedSources(snapshot, ep, s), opts?.quality ?? s.downloadQuality)
    .filter(stream => !excluded.includes(streamKey(stream))).slice(0, 6)
  if (!list.length) throw new Error(NO_SOURCE)
  let lastError: unknown
  for (const stream of list) {
    if (active?.() === false) return
    try {
      return await addSource(snapshot, ep, s, stream, origin, active)
    } catch (e) {
      lastError = e
      // never pick this source again for the episode (the next try, a retry of the plan)
      // (not when the connection dropped: that says nothing about the source)
      if (!opts?.stream && active?.() !== false && isOnline()) {
        const key = keyFor(snapshot.id, ep)
        const sources = readDeadSources()
        sources[key] = [...new Set([...(sources[key] ?? []), streamKey(stream)])]
        saveDeadSources(sources)
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(NO_SOURCE)
}

async function addSource(snapshot: DownloadMeta['snapshot'], ep: number, s: PublicSettings, stream: ParsedStream, origin: Origin, active?: () => boolean) {
  {
    const api = window.api.downloads
    const { url, infoHash, fileIdx, sources, behaviorHints } = stream.raw
    const req: ResolveRequest | undefined = infoHash ? {
      infoHash, fileIdx, sources, filename: behaviorHints?.filename,
      episode: snapshot.format === 'MOVIE' ? undefined : ep, cached: stream.cached
    } : undefined
    const job = {
      id: crypto.randomUUID(), animeId: snapshot.id, ep, filename: filenameFor(snapshot.title, ep, stream),
      quality: stream.resolution ?? 'unknown', sizeHint: stream.sizeBytes > 0 ? stream.sizeBytes : undefined
    }
    let id: string
    let debrid: ResolveRequest | undefined
    if (url != null) {
      if (!isSafeRemoteUrl(url, { allowHostOf: streamTransport(stream.raw) })) throw new Error(NO_SOURCE)
      id = await api.add({ ...job, kind: 'http', url })
    } else if (req && api.usesDebrid(req)) {
      const link = await window.api.resolve(req)
      if (active?.() === false) return
      if (!/^https:\/\//i.test(link)) throw new Error(NO_SOURCE)
      id = await api.add({ ...job, kind: 'http', url: link })
      debrid = req
    } else if (req) {
      const link = magnet(req)
      let index = req.fileIdx
      if (index == null) {
        const files = await invoke<{ path: string; length: number }[]>('torrent_files', { magnet: link, uploadKib: Math.max(0, s.torrentUploadLimit) })
        index = files.indexOf(pickFile(files, f => f.path, f => f.length, f => files.indexOf(f), req))
      }
      if (active?.() === false) return
      id = await api.add({ ...job, kind: 'torrent', magnet: link, hash: req.infoHash, fileIdx: index, sourceName: behaviorHints?.filename })
    } else {
      throw new Error(NO_SOURCE)
    }
    const preferences = readRecord<Smart>(SMART_KEY)[snapshot.id]
    saveMeta(snapshot.id, current => {
      const previous = new Map(current?.snapshot.episodes.map(item => [item.n, item]))
      for (const item of snapshot.episodes) {
        const old = previous.get(item.n)
        previous.set(item.n, { ...item, title: item.title ?? old?.title ?? null, thumb: item.thumb ?? old?.thumb ?? null })
      }
      return {
        smart: current?.smart ?? preferences?.smart ?? s.smartDownloadDefault,
        keepAhead: current?.keepAhead ?? preferences?.keepAhead ?? keepAhead(s.smartKeepAhead),
        snapshot: { ...snapshot, episodes: [...previous.values()].sort((a, b) => a.n - b.n) },
        eps: { ...current?.eps, [ep]: id },
        origin: { ...current?.origin, [ep]: origin === 'user' || plans.some(plan =>
          plan.animeId === snapshot.id && plan.episodes.slice(plan.done).includes(ep)) ? 'user' : 'smart' },
        sources: {
          ...current?.sources,
          [ep]: { key: streamKey(stream), addon: stream.addon, label: stream.label, resolution: stream.resolution, size: stream.size }
        },
        debrid: debrid ? { ...current?.debrid, [ep]: debrid } : current?.debrid
      }
    })
    return id
  }
}

export async function downloadEpisode(anime: DownloadAnime, ep: Episode, opts?: EpisodeOptions): Promise<string> {
  await initDownloads()
  claimEpisodes(anime.id, [episodeSnapshot(ep).n])
  const s = await window.api.getSettings()
  const snapshot = seasonSnapshot(anime, [ep], (await getMappings(anime.id)).episodes)
  return (await queueEpisodeSerialized(snapshot, episodeSnapshot(ep).n, s, opts))!
}

function rangeNumbers(episodes: readonly Episode[], from: number, to: number) {
  return [...new Set(episodes.map(e => episodeSnapshot(e).n))]
    .filter(ep => ep >= from && ep <= to).sort((a, b) => a - b)
}

function missingEpisodes(animeId: number, numbers: number[]) {
  const meta = getDownloadMetadata()[animeId]
  const pending = new Set(plans.filter(plan => plan.animeId === animeId).flatMap(plan => plan.episodes.slice(plan.done)))
  return numbers.filter(ep => !states.has(keyFor(animeId, ep)) && !meta?.eps[ep] && !pending.has(ep))
}

function episodeSize(stream: ParsedStream, episode: number) {
  const fileSize = stream.raw.behaviorHints?.videoSize ?? 0
  if (Number.isFinite(fileSize) && fileSize > 0) return fileSize
  if (!Number.isFinite(stream.sizeBytes) || stream.sizeBytes <= 0) return 0
  // A source that points at one file of a pack gives that file's size (Torrentio: "[001-080]" pack,
  // 💾 730 MB for 001.mkv): dividing it by the pack's episode count showed ~9 MB per episode.
  if (stream.raw.fileIdx != null && stream.sizeBytes < 8 * 1024 ** 3) return stream.sizeBytes

  const title = (stream.raw.title ?? '').split('\n')[0]
  const range = /\bS\d{1,2}E(\d{1,4})\s*[-~–]\s*E?(\d{1,4})\b/i.exec(title)
    ?? /(?:^|[\s[(_-])(?:(?:e|ep|episodes?)\s*)?(\d{1,4})\s*(?:[-~–]|\bto\b)\s*(?:(?:e|ep)\s*)?(\d{1,4})(?=[\s\])_.]|$)/i.exec(title)
  if (range) {
    const first = Number(range[1])
    const last = Number(range[2])
    if (first < last && last < 1900 && first <= episode && episode <= last) {
      return stream.sizeBytes / (last - first + 1)
    }
  }
  const release = [title, stream.raw.name, stream.raw.description].join(' ')
  const pack = stream.tags.includes('Paket') || (stream.raw.infoHash && (
    /\b(?:batch|complete)\b/i.test(release) ||
    (/\b(?:season\s*|s)\d{1,2}\b/i.test(title) && episodeOf(title) == null) || range
  ))
  return pack ? 0 : stream.sizeBytes
}

export async function estimateRange(anime: DownloadAnime, episodes: readonly Episode[], from: number, to: number, quality?: DownloadQuality) {
  await initDownloads()
  const s = await window.api.getSettings()
  const numbers = missingEpisodes(anime.id, rangeNumbers(episodes, from, to))
  const snapshot = seasonSnapshot(anime, episodes)
  const count = numbers.length
  const sizes: number[] = []
  const usedResolutions = new Set<ParsedStream['resolution']>()
  if (count) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const samples = [...new Set([numbers[0], numbers[Math.floor(count / 2)]])]
    try {
      await Promise.race([
        Promise.all(samples.map(ep => rankedSources(snapshot, ep, s).then(ranked => {
          const preferred = quality ?? s.downloadQuality
          let stream = pickForQuality(ranked, preferred)
          let size = stream ? episodeSize(stream, ep) : 0
          if (!size) {
            stream = pickForQuality(ranked.filter(({ s }) => episodeSize(s, ep) > 0), preferred)
            size = stream ? episodeSize(stream, ep) : 0
          }
          if (stream && size > 0) {
            sizes.push(size)
            usedResolutions.add(stream.resolution)
          }
        }).catch(report))),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 3000) })
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  const resolutionLabel = [...usedResolutions].sort().map(resolution => resolution ?? 'Çözünürlük bilinmiyor').join(' / ')
  return { count, estBytes: sizes.length ? sizes.reduce((sum, size) => sum + size, 0) / sizes.length * count : 0, resolutionLabel, approx: true as const, episodes: numbers }
}

export async function downloadRange(anime: DownloadAnime, episodes: readonly Episode[], from: number, to: number): Promise<string | null> {
  await initDownloads()
  const targets = rangeNumbers(episodes, from, to)
  claimEpisodes(anime.id, targets)
  const numbers = missingEpisodes(anime.id, targets)
  // The native progress feed can show a job before its metadata is saved.
  const planned = new Set(numbers)
  const claims = targets.filter(ep => !planned.has(ep) && operations.has(keyFor(anime.id, ep)))
  const claimJobs = claims.map(ep => runForEpisode(anime.id, ep, async () => claimEpisodes(anime.id, [ep])))
  if (!numbers.length) {
    await Promise.all(claimJobs)
    return null
  }
  const plan: SeasonPlan = {
    id: crypto.randomUUID(), animeId: anime.id, title: anime.title, snapshot: seasonSnapshot(anime, episodes),
    episodes: numbers, done: 0, failed: []
  }
  savePlans([...plans, plan])
  startPlanWorker()
  await Promise.all(claimJobs)
  return plan.id
}

let planWorker: Promise<void> | undefined
function startPlanWorker() {
  if (planWorker || !isOnline() || !plans.some(plan => plan.done < plan.episodes.length)) return
  planWorker = workPlans().then(() => {
    planWorker = undefined
    startPlanWorker()
  }, error => {
    planWorker = undefined
    report(error)
  })
}

async function workPlans() {
  const s = await window.api.getSettings()
  let plan: SeasonPlan | undefined
  while (isOnline() && (plan = plans.find(item => item.done < item.episodes.length))) {
    const current = plan
    const active = () => plans.some(item => item.id === current.id)
    const connection = offlineSignal()
    const ep = current.episodes[current.done]
    let failed = current.failed
    try {
      const id = await queueEpisodeSerialized(current.snapshot, ep, s, { quality: current.quality }, () => active() && !connection.aborted)
      if (!id && connection.aborted) return
    } catch (error) {
      if (connection.aborted) return
      if (!active()) continue
      report(error)
      // a first failure (search timed out, every source in line refused) gets one more try at the end
      const retried = current.retried ?? []
      if (!retried.includes(ep)) {
        savePlans(plans.map(item => item.id === current.id
          ? { ...item, episodes: [...item.episodes, ep], done: item.done + 1, retried: [...retried, ep] } : item))
        continue
      }
      failed = [...failed, ep]
    }
    if (!active()) continue
    const done = current.done + 1
    if (done === current.episodes.length && !failed.length) cancelPlan(current.id)
    else savePlans(plans.map(item => item.id === current.id ? { ...item, done, failed } : item))
  }
}

export function removeEpisode(animeId: number, ep: number): Promise<void> {
  return removeEpisodeIf(animeId, ep, undefined, true)
}

async function removeEpisodeIf(animeId: number, ep: number, allowed?: () => boolean, clearDeadSources = false): Promise<void> {
  await initDownloads()
  return runForEpisode(animeId, ep, async () => {
    if (allowed?.() === false) return
    const id = existingId(animeId, ep)
    if (id) await removeEpisodeJob(animeId, ep, id)
    if (clearDeadSources) {
      const key = keyFor(animeId, ep)
      const sources = readDeadSources()
      if (sources[key]) {
        delete sources[key]
        saveDeadSources(sources)
      }
    }
  })
}

async function removeEpisodeJob(animeId: number, ep: number, id: string, keepSnapshot = false) {
  await window.api.downloads.remove(id, true)
  saveMeta(animeId, current => {
    if (!current) return
    delete current.eps[ep]
    if (current.origin) delete current.origin[ep]
    if (current.sources) delete current.sources[ep]
    if (current.debrid) delete current.debrid[ep]
    if (keepSnapshot || current.smart || Object.keys(current.eps).length) return current
  })
  replacementErrors.delete(keyFor(animeId, ep))
  updateStates(nativeStates.filter(state => state.id !== id))
}

/** "Tekrar dene" on a failed episode. When every source had failed, the error row is the renderer's own
 * (the native job was removed), so resuming it did nothing: search the sources again from scratch. */
export async function retryEpisode(state: DlState): Promise<void> {
  const key = keyFor(state.animeId, state.ep)
  if (replacementErrors.get(key)?.id !== state.id) return window.api.downloads.resume(state.id)
  const meta = getDownloadMetadata()[state.animeId]
  if (!meta?.snapshot) throw new Error(NO_SOURCE)
  const sources = readDeadSources()
  if (sources[key]) {
    delete sources[key]
    saveDeadSources(sources)
  }
  replacementErrors.delete(key)
  updateStates(nativeStates)
  try {
    await queueEpisodeSerialized(meta.snapshot, state.ep, await window.api.getSettings(), undefined, undefined, meta.origin?.[state.ep] ?? 'user')
  } catch (error) {
    replacementErrors.set(key, { ...state, error: error instanceof Error ? error.message : NO_SOURCE })
    updateStates(nativeStates)
    throw error
  }
}

export function localFileFor(animeId: number, ep: number): string | null {
  const state = states.get(keyFor(animeId, ep))
  return state?.status === 'done' ? state.path ?? null : null
}

function smartPrefs(animeId: number, meta = getDownloadMetadata()[animeId]): Smart {
  const prefs = readRecord<Smart>(SMART_KEY)[animeId]
  return { smart: meta?.smart ?? prefs?.smart ?? false, keepAhead: keepAhead(meta?.keepAhead ?? prefs?.keepAhead ?? 2) }
}

export async function setSmart(anime: DownloadAnime | number, on: boolean, ahead?: number): Promise<void> {
  const animeId = typeof anime === 'number' ? anime : anime.id
  const s = await window.api.getSettings()
  const prefs = readRecord<Smart>(SMART_KEY)
  const meta = getDownloadMetadata()[animeId]
  const preference = { smart: on, keepAhead: keepAhead(ahead ?? meta?.keepAhead ?? prefs[animeId]?.keepAhead ?? s.smartKeepAhead) }
  const seed = on && typeof anime !== 'number'
  const snapshot = seed ? seasonSnapshot(anime, []) : undefined
  localStorage.setItem(SMART_KEY, JSON.stringify({ ...prefs, [animeId]: preference }))
  saveMeta(animeId, current => {
    if (snapshot) {
      const episodes = new Map(snapshot.episodes.map(item => [item.n, item]))
      for (const item of current?.snapshot.episodes ?? []) episodes.set(item.n, item)
      return { ...current, ...preference, eps: current?.eps ?? {},
        snapshot: { ...snapshot, episodes: [...episodes.values()].sort((a, b) => a.n - b.n) } }
    }
    if (current && (on || Object.keys(current.eps).length)) return { ...current, ...preference }
  })
  if (!seed) return
  void ensureSmartEpisodes(animeId, snap => {
    let resume: number | undefined
    try {
      resume = JSON.parse(localStorage.getItem('resume:' + animeId) ?? 'null')?.ep
    } catch {}
    if (typeof resume === 'number' && Number.isInteger(resume) && resume > 0) return resume
    const next = (s.library[animeId]?.progress ?? 0) + 1
    return snap.episodes.some(({ n }) => n === next) ? next : 1
  }, anime).catch(report)
}

async function ensureSmartEpisodes(animeId: number, startAt: (snapshot: DownloadMeta['snapshot']) => number, anime?: DownloadAnime) {
  await initDownloads()
  let meta = getDownloadMetadata()[animeId]
  if (!smartPrefs(animeId, meta).smart) return
  let snapshot = meta?.snapshot
  anime ??= await getAnime(animeId).catch(error => {
    if (!snapshot?.episodes.length) throw error
    return undefined
  })
  const aired = anime?.nextEpisode != null ? anime.nextEpisode - 1 : anime?.episodes ?? 0
  if (anime && (!snapshot?.episodes.length || aired > snapshot.episodes.length)) {
    const mapped = (await getMappings(animeId)).episodes
    meta = getDownloadMetadata()[animeId]
    const preference = smartPrefs(animeId, meta)
    if (!preference.smart) return
    snapshot = seasonSnapshot(anime, meta?.snapshot.episodes.map(({ n, title, thumb }) => ({
      number: n, title, image: thumb
    })) ?? [], mapped, false)
    const refreshed = snapshot
    saveMeta(animeId, current => ({ ...current, ...preference, snapshot: refreshed, eps: current?.eps ?? {} }))
  }
  if (!snapshot) return
  const s = await window.api.getSettings()
  const start = startAt(snapshot)
  const active = () => smartPrefs(animeId).smart
  for (const { n } of snapshot.episodes) {
    if (n < start) continue
    const { smart, keepAhead } = smartPrefs(animeId)
    if (!smart || n >= start + keepAhead) break
    if (existingId(animeId, n)) continue
    await queueEpisodeSerialized(snapshot, n, s, undefined, active, 'smart').catch(report)
  }
}

export function onEpisodeStarted(animeId: number, ep: number): Promise<void> {
  if (!canDownload()) return Promise.resolve()
  return ensureSmartEpisodes(animeId, () => ep + 1)
}

export async function onEpisodeWatched(animeId: number, ep: number): Promise<void> {
  if (!canDownload() || !smartPrefs(animeId).smart) return
  await removeEpisodeIf(animeId, ep, () => {
    const meta = getDownloadMetadata()[animeId]
    return smartPrefs(animeId, meta).smart && meta?.origin?.[ep] === 'smart' && !!localFileFor(animeId, ep)
  }).catch(report)
  await onEpisodeStarted(animeId, ep)
}

export function handleExpired(state: DlState): Promise<void> {
  return runForEpisode(state.animeId, state.ep, async () => {
    if (state.status !== 'expired') return
    const meta = getDownloadMetadata()[state.animeId]
    const req = meta?.debrid?.[state.ep]
    if (!req || meta.eps[state.ep] !== state.id) return
    const url = await window.api.downloads.refreshDebrid(req)
    if (!/^https:\/\//i.test(url)) throw new Error(NO_SOURCE)
    await window.api.downloads.resume(state.id, url)
  })
}

async function handleDeadSource(state: DlState): Promise<void> {
  const { animeId, ep, id } = state
  const key = keyFor(animeId, ep)
  // Remove under the episode's lock, then queue outside it: queueEpisode takes the same lock and
  // would wait forever for this operation to finish.
  const removed = await runForEpisode(animeId, ep, async () => {
    const meta = getDownloadMetadata()[animeId]
    if (meta?.eps[ep] !== id) return null
    const source = meta.sources?.[ep]?.key
    if (source) {
      const sources = readDeadSources()
      sources[key] = [...new Set([...(sources[key] ?? []), source])]
      saveDeadSources(sources)
    }
    await removeEpisodeJob(animeId, ep, id, true)
    // the native list still shows the removed job until its next update: it must not count as existing
    if (states.get(key)?.id === id) {
      const next = new Map(states)
      next.delete(key)
      states = next
    }
    return { snapshot: meta.snapshot, origin: meta.origin?.[ep] }
  })
  if (!removed) return
  const settings = await window.api.getSettings()
  try {
    await queueEpisode(removed.snapshot, ep, settings, undefined, undefined, removed.origin)
  } catch (error) {
    replacementErrors.set(key, {
      ...state, bytes: 0, speed: 0, path: undefined, error: error instanceof Error ? error.message : NO_SOURCE
    })
    updateStates(nativeStates)
    throw error
  }
}
