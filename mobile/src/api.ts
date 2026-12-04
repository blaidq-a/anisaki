import { localReady } from '../../src/renderer/src/desktop/localmt'
// window.api for the phone / TV app (Tauri on Android). It is the desktop's own api (settings, addons,
// debrid, AniList / MAL, straight torrent streaming through Rust, subtitle files, translation) with the
// player swapped: video plays in ExoPlayer (PlayerActivity, through the "player" Kotlin plugin) or in an
// installed player (mpv, VLC…), which hand back where playback stopped.
import { resumeStart, writeResume } from '../../src/renderer/src/lib/resume'
import { invoke } from '@tauri-apps/api/core'
import { onBackButtonPress } from '@tauri-apps/api/app'
import { askExit, askRewatch, closeLayer } from './tv'
import { api as desktop, bus } from '../../src/renderer/src/desktop/api'
import { prefetchTorrentMetadata } from '../../src/renderer/src/desktop/torrent'
import * as settings from '../../src/main/settings'
import { prepareSubs, subtitleList, type PlayerSub } from './subs'
import { aniSkip } from '../../src/renderer/src/components/playerUi'
import { resolveRequest, resolveStream } from '../../src/renderer/src/components/StreamPicker'
import { parseStream, rankStreams, streamKey, torrentMode, type ParsedStream } from '../../src/renderer/src/lib/streams'
import type { DlState, PlayPayload, PlayerLoading } from '../../src/shared/types'
import { REWATCH_MARKED, rewatchRevision, shouldAskRewatch } from '../../src/renderer/src/lib/rewatch'
import { isOnline } from '../../src/renderer/src/lib/net'

type PlayResult = { position: number; duration: number; player: string; action?: string }
const player = (method: 'play' | 'open', args: Record<string, unknown>) => invoke<PlayResult>('player_call', { method, args })

/** Which player the phone uses: the app's own (default) or an installed one (mpv, VLC…) */
export const phonePlayer = {
  get: (): 'internal' | 'external' => (localStorage.getItem('phonePlayer') === 'external' ? 'external' : 'internal'),
  set: (v: 'internal' | 'external') => localStorage.setItem('phonePlayer', v)
}
/** Android TV (or a big screen with a remote): set by the Kotlin side through the user agent */
export const isTv = /AnisakiTV/.test(navigator.userAgent) || matchMedia('(pointer: none)').matches

const { emit, on, changed } = bus

async function withNetworkTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: number | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Bağlantı sorgusu zaman aşımına uğradı')), 3000)
      })
    ])
  } finally {
    window.clearTimeout(timer)
  }
}

const netState = () => withNetworkTimeout(invoke<{ online: boolean; metered: boolean; wifi: boolean }>(
  'player_call', { method: 'netState', args: {} }
))
let networkSync: Promise<void> | undefined
const syncMetered = () => {
  networkSync ??= (async () => {
    const { metered } = await netState()
    await withNetworkTimeout(invoke('net_set_metered', { metered }))
  })().catch(error => console.warn('İndirme bağlantısı güncellenemedi:', error)).finally(() => {
    networkSync = undefined
  })
  return networkSync
}
// No downloads on the TV (the user's choice): none of the download plumbing runs there.
if (!isTv) {
  void syncMetered()
  window.setInterval(syncMetered, 30_000)
  window.addEventListener('online', syncMetered)
  window.addEventListener('offline', syncMetered)
}

const nativeDownloads = desktop.downloads
const downloads: typeof nativeDownloads = {
  ...nativeDownloads,
  isMetered: async () => (await netState()).metered,
  setConfig: async cfg => {
    await networkSync
    await nativeDownloads.setConfig(cfg)
  }
}

function watchDownloadService() {
  let receivedProgress = false
  let started = false
  let starting = false
  let retryAfter = 0

  async function refresh(jobs: DlState[]) {
    if (!jobs.some(job => job.status === 'downloading' || job.status === 'queued')) {
      started = false
      return
    }
    if (started || starting || performance.now() < retryAfter) return
    starting = true
    started = true
    try {
      await invoke('player_call', { method: 'dlService', args: { action: 'start' } })
    } catch (error) {
      started = false
      retryAfter = performance.now() + 10_000
      console.warn('İndirme bildirimi başlatılamadı:', error)
    } finally {
      starting = false
    }
  }

  const listener = downloads.onProgress(next => {
    receivedProgress = true
    void refresh(next)
  })
  void listener.ready.then(() => downloads.list()).then(initial => {
    if (receivedProgress) return
    void refresh(initial)
  }).catch(error => console.warn('İndirme bildirimi başlatılamadı:', error))
}
if (!isTv) watchDownloadService()

/* ------------------------------ opening screen ------------------------------ */
// A plain overlay while the source is found (the desktop shows this inside its player window).
let overlay: HTMLDivElement | null = null
function showLoading(l: PlayerLoading) {
  hideLoading()
  overlay = document.createElement('div')
  overlay.className = 'm-opening'
  if (l.backdrop) overlay.style.backgroundImage = `url("${l.backdrop}")`
  overlay.innerHTML = `<div class="m-opening-shade"></div><button class="m-opening-x" aria-label="Kapat">✕</button>
    <div class="m-opening-mid"><h1></h1><p></p><div class="m-opening-st"><div class="spinner sm"></div><span>Yükleniyor…</span></div></div>`
  overlay.querySelector('h1')!.textContent = l.title
  overlay.querySelector('p')!.textContent = l.subtitle ?? ''
  overlay.querySelector('button')!.onclick = () => {
    hideLoading()
    emit('player:closed')
  }
  document.body.appendChild(overlay)
}
function hideLoading() {
  overlay?.remove()
  overlay = null
}


/* ---------------------------------- player ---------------------------------- */
// One player session for many episodes: the next / previous episode, an episode from the list and another
// source all load into the player that is already open (it shows its own waiting screen meanwhile), so
// the phone never drops back to the app between episodes.
let session = false
let sessionId = 0
let sessionResult: Promise<PlayResult | null> | null = null
let closingSessionId: number | null = null
let loading = false
let loadedRequest = 0
type Playback = PlayPayload
let current: Playback | null = null
let playbackRequest = 0
let loadingSince = performance.now()
const timing = (step: string, since = loadingSince) => {
  const msg = step + ' +' + Math.round(performance.now() - since) + 'ms'
  console.info('[AnisakiTiming] ' + msg)
  void invoke('player_call', { method: 'log', args: { msg } }).catch(() => {})
}
let sourceRequest = 0
let lastPos = 0
let lastProgress: { position: number; duration: number } | null = null
let offered: ParsedStream[] = []
const failedSourceKeys = new Set<string>()
/**
 * The playback an automatic source switch is running for. Swapping a torrent makes the old one's connection
 * fail, so the stall watchdog and that error both ask for a switch: the second ask is dropped, and one dead
 * source costs one switch (before, the second ask skipped the new source unplayed and opened a third).
 */
let switchingFrom: PlayPayload | null = null
let autoSwitches = 0
const MAX_AUTO_SWITCHES = 3
/** When the current source was sent to the player (the stall check gives a torrent that is downloading more time). */
let loadSentAt = 0
/** Bytes the player had at the last stall check, per playback. */
const stallBytes = new WeakMap<PlayPayload, number>()
const keyOf = (p: PlayPayload) => p.source?.key ?? (p.resolve?.infoHash ? `${p.resolve.infoHash.toLowerCase()}:${p.resolve.fileIdx ?? ''}` : null)
const ls =(k: string) => localStorage.getItem('player.' + k)

/** Longest wait before a video loads for its subtitles and OP/ED times; what is still coming joins later. */
const SUBS_WAIT_MS = 5000
const SKIP_WAIT_MS = 3000
/** The job's result, or the fallback once ms have passed (the job itself keeps running). */
const within = <T,>(job: Promise<T>, ms: number, fallback: T) => new Promise<T>(res => {
  const t = setTimeout(() => res(fallback), ms)
  job.then(v => (clearTimeout(t), res(v)), () => (clearTimeout(t), res(fallback)))
})

/**
 * What the player gets for one episode / source. The video does not wait for the subtitles: what is ready
 * after SUBS_WAIT_MS loads with it, the rest (downloads, the translation) comes with one reload later
 * (`late`, see playerOpen).
 */
async function playArgs(p: PlayPayload, position: number, request: number, sid: number) {
  const s = settings.publicSettings()
  const isCurrent = () => session && sid === sessionId && request === playbackRequest
  const found: PlayerSub[] = []
  const quick = p.src.startsWith('/') || p.src.startsWith('file://') || !navigator.onLine
  const targetLang = s.subLangs[0] || 'tr'
  const localTranslation = localReady(targetLang)
  const subsJob = prepareSubs(p, s, () => {}, isCurrent, found)
  const skipJob = p.malId && p.episode ? aniSkip(p.malId, p.episode, p.expectedDuration ?? 1440).catch(() => []) : Promise.resolve([])
  const torrent = /^http:\/\/127\.0\.0\.1:\d+\/t\//.test(p.src)
  const immediate = torrent && !isTv
  const wait = quick ? 800 : torrent ? 2000 : SUBS_WAIT_MS
  const deadline = performance.now() + wait
  const segmentsJob = !immediate && (quick || torrent) ? within(skipJob, wait, []) : null
  if (!immediate) await within(subsJob, wait, [])
  const subtitles = [...found]
  const segments = immediate ? [] : await (segmentsJob ?? within(skipJob, Math.max(SKIP_WAIT_MS - SUBS_WAIT_MS, deadline - performance.now()), []))
  const skipMarkers = (items: typeof segments) => items.filter(x => x.kind !== 'normal').map(x => ({ start: x.start, end: x.end, kind: x.kind }))
  const autoTranslate = s.autoTranslate && await localTranslation
  const build = (subs: PlayerSub[]): Record<string, unknown> => ({
    url: p.src, request, title: p.title, subtitle: p.subtitle, position, audioLang: s.audioLangs[0], subLang: targetLang, subLangs: s.subLangs.join(','), autoSync: s.autoSubs !== false, subtitles: subs,
    // OP and ED have their own switches (like the desktop player); the old single switch seeds both
    autoSkipOp: (ls('autoSkipOp') ?? ls('autoSkip')) === 'on',
    autoSkipEd: (ls('autoSkipEd') ?? ls('autoSkip')) === 'on',
    autoNext: ls('autoNext') !== 'off',
    hasNext: !!p.hasNext,
    hasPrev: !!p.hasPrev,
    episode: p.episode ?? 0,
    episodeList: (p.episodeList ?? []).map(e => ({ number: e.number, title: e.title, image: e.image, filler: !!e.filler })),
    // Nothing in Turkish (the file's English subtitles can't be read ahead on a phone): the player
    // translates the English with Töz (the whole file in the background when it is a downloaded one).
    // autoTranslate stays true even when online Turkish subs exist so the player can fall back to Töz
    // if none of the online Turkish subtitles match the audio (same as PC).
    tozAuto: autoTranslate && !subs.some(x => x.lang === 'tr'),
    autoTranslate
  })
  const late = subsJob.then(() => (found.length > subtitles.length ? [...found] : null)).catch(() => null)
  return { args: { ...build(subtitles), segments: skipMarkers(segments) }, late, build,
    lateSegments: immediate ? skipJob.then(skipMarkers) : null }
}

/**
 * The in-app player opens at once, on its own (landscape) waiting screen, while the source is found; the
 * video then loads into it. Before, a waiting screen inside the app came first: it stood upright, had a
 * close button a TV doesn't need, and the anime page flashed between it and the player.
 */
function startSession(l: { title: string; subtitle?: string | null }) {
  const sid = ++sessionId
  session = true
  const result = player('play', { title: l.title, subtitle: l.subtitle ?? null, message: 'Yükleniyor…' })
    .catch(e => {
      if (sid === sessionId) emit('toast', 'Oynatıcı açılamadı: ' + (e?.message ?? e))
      return null
    })
  sessionResult = result
  void result.then(r => {
      if (sid !== sessionId) return
      session = false
      sessionResult = null
      loading = false
      loadedRequest = 0
      playbackRequest++
      sourceRequest++
      if (r && current) afterPlay(current, r.position / 1000, r.duration / 1000)
      current = null
      lastPos = 0
      lastProgress = null
      offered = []
      failedSourceKeys.clear()
      switchingFrom = null
      autoSwitches = 0
      emit('player:closed')
    })
  return sid
}

let streamListRequest = 0

function cancelTorrentPrefetch() {
  streamListRequest++
  prefetchTorrentMetadata()
}

async function playerOpen(p: Playback) {
  const profileId = p.profileId ?? settings.activeProfile().id
  p = { ...p, profileId }
  cancelTorrentPrefetch()
  const request = ++playbackRequest
  const since = loadingSince
  const sourceType = /^(?:magnet:|http:\/\/127\.0\.0\.1:\d+\/t\/)/i.test(p.src) ? 'torrent' : p.resolve ? 'debrid' : 'http'
  timing('source chosen type=' + sourceType, since)
  sourceRequest++
  offered = []
  if (current?.animeId !== p.animeId || current?.episode !== p.episode) {
    failedSourceKeys.clear()
    autoSwitches = 0
  }
  if (!session && p.animeId && p.profileId && (p.episode ?? 0) >= 1) {
    const animeId = p.animeId
    const before = settings.publicSettings()
    let entry = before.library[animeId]
    while (before.activeProfile === p.profileId && entry?.status === 'done' && shouldAskRewatch(p.profileId, entry)) {
      hideLoading()
      const accepted = await askRewatch()
      if (request !== playbackRequest) return
      const after = settings.publicSettings()
      if (accepted && after.activeProfile === before.activeProfile && after.library[animeId]?.status === 'done') {
        try {
          const library = await desktop.startRewatch(animeId, p.profileId, rewatchRevision(entry))
          if (library[animeId]?.status === 'rewatch') emit('toast', REWATCH_MARKED)
          else if (library[animeId]?.status === 'done' && rewatchRevision(library[animeId]) !== rewatchRevision(entry)) {
            entry = library[animeId]
            continue
          }
        } catch (error) {
          console.warn('Tekrar izleme kaydedilemedi:', error)
        }
      }
      break
    }
  }
  const start = p.start ?? resumeStart(profileId, settings.load().profiles[0]?.id, p.animeId, p.episode)
  const position = (start ?? 0) * 1000
  if (phonePlayer.get() === 'external') {
    let r: PlayResult | null = null
    current = p
    try {
      hideLoading()
      r = await player('open', { url: p.src, title: p.subtitle ? `${p.title} — ${p.subtitle}` : p.title, position })
    } catch (e: any) {
      emit('toast', 'Oynatıcı açılamadı: ' + (e?.message ?? e))
    } finally {
      if (request === playbackRequest) {
        if (r) afterPlay(p, r.position / 1000, r.duration / 1000)
        current = null
        emit('player:closed')
      }
    }
    return
  }
  // the first episode (the player may already show its waiting screen) or the next one / another source
  hideLoading()
  const sid = session ? sessionId : startSession({ title: p.title, subtitle: p.subtitle })
  try {
    const { args, late, build, lateSegments } = await playArgs(p, position, request, sid)
    if (!session || sid !== sessionId || request !== playbackRequest) return
    timing('playArgs ready', since)
    loading = true
    try {
      const load = invoke('player_call', { method: 'load', args })
      loadSentAt = performance.now()
      timing('player_call load sent', since)
      await load
    } finally {
      if (request === playbackRequest) loading = false
    }
    if (!session || sid !== sessionId || request !== playbackRequest) return
    current = p
    lastPos = position
    lastProgress = null
    loadedRequest = request
    const live = () => session && sid === sessionId && request === playbackRequest && current === p
    const update = (metadata: Record<string, unknown>) =>
      invoke('player_call', { method: 'load', args: { ...metadata, request, metadataOnly: true } }).catch(() => {})
    void late.then(subs => { if (subs && live()) return update(build(subs)) })
    void lateSegments?.then(segments => { if (segments.length && live()) return update({ segments }) })
  } catch (e: any) {
    if (session && sid === sessionId && request === playbackRequest) void status({ message: 'Açılamadı: ' + (e?.message ?? e) })
  }
}

/** The source search gave up, or the viewer picks the source by hand: the waiting player closes. */
const closeWaiting = () => (session ? invoke('player_call', { method: 'close', args: {} }).then(() => true, () => false) : undefined)

const status = (o: { title?: string; subtitle?: string; message?: string; startupOnly?: boolean }) => invoke('player_call', { method: 'status', args: o }).catch(() => {})
/** Automatic switching gave up: the loading screen hides the controls, so the source list opens by itself. */
const giveUp = (message: string) => status({ message }).then(() => emit('player:sourceList'))

// Messages from the open player (PlayerActivity.toApp → Rust → here)
on('player:progress', (pr: { position: number; duration: number }) => {
  if (!current || loading || loadedRequest !== playbackRequest) return
  lastPos = pr.position
  lastProgress = pr
  afterPlay(current, pr.position / 1000, pr.duration / 1000)
})
// "Kaynaklar" in the player: this episode's sources, best first, listed in the player itself
on('player:sourceList', async () => {
  const p = current
  const request = playbackRequest
  offered = []
  if (!p?.subIds) return void invoke('player_call', { method: 'sources', args: { list: [] } }).catch(() => {})
  try {
    const s = settings.publicSettings()
    const groups = await api.getStreams(p.subIds.type, p.subIds.ids, p.searchTitles?.length ? { titles: p.searchTitles, episode: p.episode ?? null } : undefined)
    const list = groups.flatMap(g => g.streams.map(x => parseStream(x, g.addon)))
    const hashes = [...new Set(list.filter(x => x.raw.infoHash && !x.direct).map(x => x.raw.infoHash!.toLowerCase()))]
    const cached = new Set(hashes.length ? await desktop.checkCached(hashes).catch(() => [] as string[]) : [])
    if (!session || request !== playbackRequest) return
    const marked = list.map(x => (x.raw.infoHash && cached.has(x.raw.infoHash.toLowerCase()) ? { ...x, cached: true } : x))
    const ranked = rankStreams(marked, p.episode ?? null, s.preferredQuality ?? '1080p', new Set(), p.year, p.total, torrentMode(s), p.searchTitles, s.subLangs?.[0], p.later)
    offered = ranked.slice(0, 30).map(r => r.s)
    // the one playing now ("Oynatılıyor" in the panel): by its key, or by name for a source without one
    const key = keyOf(p)
    let playing = key ? offered.findIndex(x => streamKey(x) === key) : -1
    if (playing < 0 && p.source?.label) playing = offered.findIndex(x => x.label === p.source!.label && (!p.source!.addon || x.addon === p.source!.addon))
    await invoke('player_call', {
      method: 'sources',
      args: { current: playing, list: offered.map(x => ({ label: [x.resolution, x.cached ? '⚡' : null, x.label].filter(Boolean).join(' '), hint: [x.addon, x.size, x.seeders != null ? x.seeders + ' seed' : null].filter(Boolean).join(' · ') })) }
    })
  } catch {
    if (session && request === playbackRequest) void invoke('player_call', { method: 'sources', args: { list: [] } }).catch(() => {})
  }
})
/**
 * The player saw no picture for a while (PlayerActivity's startup watchdog). A torrent that is still
 * downloading well gets more time (a phone's swarm is slow to fill: metadata, the file's start and, for MKV,
 * its index at the end); one that is not, or anything after 75 s, moves on to the next source.
 */
on('player:stall', async (delivered?: number) => {
  const p = current
  if (!p || !session || switchingFrom === p) return
  // Wait longer only while the source really feeds the player (a torrent can download other pieces fast and
  // still send nothing: measured 84 s at 0 bytes on a phone), and never past 75 s.
  const bytes = typeof delivered === 'number' ? delivered : 0
  const grew = bytes - (stallBytes.get(p) ?? 0)
  stallBytes.set(p, bytes)
  const age = performance.now() - loadSentAt
  if (grew >= 256 * 1024 && age < 75_000) {
    timing('stall: source still delivering ' + Math.round(grew / 1024) + ' KB since last check, waiting', loadSentAt)
    return void invoke('player_call', { method: 'watch', args: { ms: 10_000 } }).catch(() => {})
  }
  // nothing reached the player yet: a torrent that already has peers gets until 30 s (metadata, first pieces)
  const hash = p.resolve?.infoHash?.toLowerCase()
  if (bytes < 256 * 1024 && hash && age < 30_000) {
    const st = await invoke<{ peers: number; down: number } | null>('torrent_stats', { hash }).catch(() => null)
    if (current !== p || !session) return
    if (st && st.peers >= 3) {
      timing('stall: no data yet but ' + st.peers + ' peers, waiting', loadSentAt)
      return void invoke('player_call', { method: 'watch', args: { ms: Math.max(3_000, 30_000 - age) } }).catch(() => {})
    }
  }
  emit('player:nextSource', { auto: true })
})
on('player:nextSource', async (event?: { position?: number; auto?: boolean } | number) => {
  const p = current
  if (!p || switchingFrom === p) return
  if (!p.subIds) return void status({ message: 'Bu kaynak açılamadı · Kaynaklar’dan başka birini seçebilirsin' })
  if (autoSwitches >= MAX_AUTO_SWITCHES) return void giveUp('Kaynaklar yanıt vermiyor · birini sen seç')
  autoSwitches++
  switchingFrom = p
  const eventPosition = typeof event === 'object' ? event?.position : undefined
  const request = ++sourceRequest
  // Every automatic switch is a startup one: when the picture comes up meanwhile (a slow torrent that made it,
  // measured on the TV: 7 s after the switch began), the switch is dropped and the source kept.
  const isCurrent = () => session && current === p && request === sourceRequest && !lastProgress
  const key = keyOf(p)
  if (key) failedSourceKeys.add(key)
  else if (p.source?.label) failedSourceKeys.add(p.source.label)
  try {
    const s = settings.publicSettings()
    const groups = await api.getStreams(p.subIds.type, p.subIds.ids, p.searchTitles?.length ? { titles: p.searchTitles, episode: p.episode ?? null } : undefined)
    const list = groups.flatMap(g => g.streams.map(x => parseStream(x, g.addon)))
    const hashes = [...new Set(list.filter(x => x.raw.infoHash && !x.direct).map(x => x.raw.infoHash!.toLowerCase()))]
    const cached = new Set(hashes.length ? await desktop.checkCached(hashes).catch(() => [] as string[]) : [])
    if (!isCurrent()) return
    const marked = list.map(x => (x.raw.infoHash && cached.has(x.raw.infoHash.toLowerCase()) ? { ...x, cached: true } : x))
    const ranked = rankStreams(marked, p.episode ?? null, s.preferredQuality ?? '1080p', failedSourceKeys, p.year, p.total, torrentMode(s), p.searchTitles, s.subLangs?.[0], p.later)
    // only sources that can be the right episode (the score drops far below zero for the wrong ones)
    const candidates = ranked.filter(r => r.score > -100 && !failedSourceKeys.has(streamKey(r.s)) && !failedSourceKeys.has(r.s.label)).map(r => r.s)
    // a candidate that can't even be resolved (dead debrid link, no torrent metadata) is skipped for the next
    // one right here: the player's watchdog is already spent, nothing else would move on
    let next: ParsedStream | null = null
    let url = ''
    let lastError: unknown = null
    for (const c of candidates.slice(0, 3)) {
      if (!isCurrent()) return
      failedSourceKeys.add(streamKey(c))
      status({ message: 'Sıradaki kaynak deneniyor: ' + c.label, startupOnly: true })
      try {
        url = await resolveStream(c, p.episode ?? null)
        next = c
        break
      } catch (e) {
        lastError = e
        if (!isCurrent()) return
      }
    }
    if (!isCurrent()) return
    if (!next) {
      const why = lastError ? 'Alternatif kaynak açılamadı: ' + ((lastError as any)?.message ?? lastError) : 'Uygun başka kaynak bulunamadı'
      return void giveUp(why + ' · birini sen seç')
    }
    const nextKey = streamKey(next)
    const position = eventPosition ?? lastProgress?.position
    const { start: _start, ...payload } = p
    await playerOpen({
      ...payload,
      src: url,
      source: { addon: next.addon, label: next.label, size: next.size, key: nextKey },
      ...(position != null ? { start: position / 1000 } : {}),
      resolve: resolveRequest(next, p.episode ?? null)
    })
  } catch (e: any) {
    if (isCurrent()) void giveUp('Alternatif kaynak açılamadı: ' + (e?.message ?? e))
  } finally {
    if (switchingFrom === p) switchingFrom = null
  }
})
on('player:pickSource', async (i: number) => {
  const p = current
  const x = offered[i]
  if (!p) return
  if (!x) return void status({ message: 'Kaynak listesi yenilendi · Kaynaklar’ı yeniden aç' })
  // the viewer chose: automatic switching starts over for this source
  autoSwitches = 0
  const request = ++sourceRequest
  const isCurrent = () => session && current === p && request === sourceRequest
  try {
    const url = await resolveStream(x, p.episode ?? null)
    if (!isCurrent()) return
    await playerOpen({ ...p, src: url, source: { addon: x.addon, label: x.label, size: x.size, key: streamKey(x) }, start: Math.max(0, lastPos / 1000 - 2), resolve: resolveRequest(x, p.episode ?? null) })
  } catch (e: any) {
    if (isCurrent()) void status({ message: 'Bu kaynak açılamadı: ' + (e?.message ?? e) + ' · Kaynaklar’dan başka birini seç' })
  }
})
// Near the end of an episode: look for the next one's sources now (the list is kept for a few minutes),
// so the switch at the end goes straight to the source
on('player:prefetch', async () => {
  const p = current
  if (!p?.subIds || !p.episode) return
  const next = p.episode + 1
  const ids = p.subIds.ids.map(id => id.replace(/:(\d+)$/, (_, n) => ':' + (Number(n) + 1)))
  void desktop.getStreams(p.subIds.type, ids, p.searchTitles?.length ? { titles: p.searchTitles, episode: next } : undefined,
    { prefetch: true, timeoutMs: 20_000 }).catch(() => {})
})

// Progress and close events can both report the same watched playback.
const watchedPlaybacks = new WeakSet<PlayPayload>()

/** Remember the spot and mark the episode watched past the threshold. */
function afterPlay(p: Playback, pos: number, dur: number) {
  const { animeId, episode, profileId } = p
  if (!animeId || !episode || !profileId || !dur || !pos) return
  writeResume(profileId, animeId, episode, pos, dur)
  const s = settings.publicSettings()
  if (s.activeProfile !== profileId) return
  if (pos / dur < (s.watchedAt ?? 0.8) || watchedPlaybacks.has(p)) return
  watchedPlaybacks.add(p)
  const anime = { id: animeId, title: p.title, cover: p.cover ?? '', episodes: p.episodes ?? null }
  const cur = s.library[animeId]
  if (cur?.status === 'done') {
    const confirm = async () => {
      let entry = cur
      while (entry?.status === 'done' && shouldAskRewatch(profileId, entry)) {
        if (!await askRewatch() || settings.activeProfile().id !== profileId) return
        const next = await desktop.recordWatched(profileId, anime, episode, rewatchRevision(entry))
        if (next) {
          emit('toast', next.status === 'done' ? 'Tekrar izleme tamamlandı' : REWATCH_MARKED)
          return
        }
        entry = settings.activeProfile().library[animeId]
      }
    }
    void confirm().catch(error => console.warn('Tekrar izleme kaydedilemedi:', error))
    return
  }
  void desktop.recordWatched(profileId, anime, episode)
    .catch(error => console.warn('Bölüm ilerlemesi kaydedilemedi:', error))
}

const noop = async () => undefined
const off = () => () => {}
// No Anime4K or mpv on the phone: those settings read as off here. Töz runs on the device (localmt.rs).
const pub = async () => ({ ...(await desktop.getSettings()), engine: 'mpv' as const, anime4k: 'off' as const })

// What video the device decodes (lib/streams.ts ranks the rest down): remembered so it is there from the start
try {
  const saved = localStorage.getItem('anisaki:codecs')
  if (saved) (globalThis as any).ANISAKI_CODECS = JSON.parse(saved)
} catch {}
void invoke<{ ok: boolean; hevc: boolean; hevc10: boolean; av1: boolean }>('player_call', { method: 'codecs', args: {} })
  .then(c => {
    if (!c?.ok) return
    const v = { hevc: !!c.hevc, hevc10: !!c.hevc10, av1: !!c.av1 }
    ;(globalThis as any).ANISAKI_CODECS = v
    localStorage.setItem('anisaki:codecs', JSON.stringify(v))
    timing('codecs ' + JSON.stringify(v), 0)
  })
  .catch(() => {})

export const api = {
  ...desktop,
  // undefined on the TV: canDownload() is false, so the menus, the rail item and the settings are hidden
  downloads: isTv ? undefined : downloads,
  getSettings: pub,
  getStreams: async (...[type, ids, byName, options]: Parameters<typeof desktop.getStreams>) => {
    const request = options?.prefetch ? null : ++streamListRequest
    void subtitleList(type, ids).catch(() => {}) // same episode ids: the subtitles come alongside
    const groups = await desktop.getStreams(type, ids, byName, { ...options, timeoutMs: 20_000 })
    timing('streams/source list ready')
    if (!isTv && request === streamListRequest) {
      const s = settings.publicSettings()
      const episode = byName?.episode ?? null
      const list = groups.flatMap(g => g.streams.map(raw => parseStream(raw, g.addon)))
      const top = rankStreams(list, episode, s.preferredQuality ?? '1080p', new Set(),
        null, null, torrentMode(s), byName?.titles, s.subLangs?.[0])[0]?.s
      const candidate = top && top.raw.url == null ? resolveRequest(top, episode) : undefined
      prefetchTorrentMetadata(candidate && !desktop.downloads.usesDebrid(candidate) ? candidate : undefined)
    }
    return groups
  },
  resolve: (req: Parameters<typeof desktop.resolve>[0]) => {
    streamListRequest++
    if (desktop.downloads.usesDebrid(req)) prefetchTorrentMetadata()
    timing('source resolve started')
    return desktop.resolve(req)
  },
  setSettings: async (patch: Record<string, unknown>) => (await desktop.setSettings(patch), pub()),

  // player
  mpvAvailable: async () => true,
  playerOpen,
  playerLoading: async (l: PlayerLoading & { animeId?: number; episode?: number }) => {
    loadingSince = performance.now()
    timing('playerLoading start')
    playbackRequest++
    sourceRequest++
    offered = []
    // Töz in use: load the model while the source is found, so the translation starts sooner. Not on a TV: the
    // 2 GB box is busy with the source resolve and the first frame then; the native player starts Töz after the first frame.
    const st = settings.load()
    if (!isTv && st.autoTranslate && st.subLangs[0] === 'tr') void invoke('mt_warm').catch(() => {})
    // the player is open (next episode, an episode from its list): its own waiting screen shows this
    if (session) return void status({ title: l.title, subtitle: l.subtitle, message: 'Yükleniyor…' })
    const rewatch = l.animeId && (l.episode ?? 0) >= 1 && settings.publicSettings().library[l.animeId]?.status === 'done'
    if (phonePlayer.get() === 'external' || rewatch) return showLoading(l)
    startSession({ title: l.title, subtitle: l.subtitle })
  },
  playerClose: async () => {
    cancelTorrentPrefetch()
    if (closingSessionId === sessionId) return
    const p = session ? current : null
    const result = sessionResult
    const progress = lastProgress
    const closing = closeWaiting()
    const closedId = ++sessionId
    closingSessionId = closedId
    session = false
    sessionResult = null
    loading = false
    loadedRequest = 0
    playbackRequest++
    sourceRequest++
    current = null
    lastPos = 0
    lastProgress = null
    offered = []
    failedSourceKeys.clear()
    hideLoading()
    const closed = await closing
    if (p && result) {
      const final = closed ? await result : null
      const spot = final && final.position > 0 && final.duration > 0 ? final : progress
      if (sessionId === closedId && spot) afterPlay(p, spot.position / 1000, spot.duration / 1000)
    }
    if (closingSessionId === closedId) closingSessionId = null
    if (sessionId === closedId) emit('player:closed')
  },
  playerManual: async () => api.playerClose(),
  playerNext: noop,
  playerEpisode: noop,
  playerRetry: noop,
  playerMini: noop,
  playerFullscreen: async () => false,
  onPlayerMode: off,
  onPlayerCover: off,
  onPlayerDragging: off,

  // desktop-only things the UI may call
  winMinimize: noop,
  winMaximize: noop,
  winClose: noop,
  winDragStart: noop,
  winDragEnd: noop,
  winState: async () => ({ maximized: false, fullscreen: false }),
  onWinState: off,
  addFolder: async () => pub(),
  removeFolder: async () => pub(),
  scanLocal: async () => [],
  localUrl: async (f: string) => f
}

// Android back button / gesture (and the TV remote's back key): close the opening screen, go back in the
// app, leave it from the first page.
/**
 * Back (phone and TV): closes what is open (a picker, menu or dialog) first; from a page opened from another
 * one (an anime, settings) it goes back; from the other tabs it goes to the home page; on the home page it
 * asks "Uygulamadan çıkılsın mı?" and "Çık" closes the app for good.
 */
onBackButtonPress(() => {
  if (overlay) return void api.playerClose()
  if (closeLayer()) return
  const route = document.body.dataset.route ?? 'home'
  if (route === 'home' || (route === 'downloads' && !isOnline())) {
    return askExit(() => void invoke('player_call', { method: 'exit', args: {} }).catch(() => {}))
  }
  if (['discover', 'calendar', 'library'].includes(route)) return void emit('nav', 'home')
  if (document.querySelector('.navarrows .iconbtn:not(:disabled)')) emit('nav', 'back')
  else emit('nav', 'home')
}).catch(() => {})
void changed
void on
