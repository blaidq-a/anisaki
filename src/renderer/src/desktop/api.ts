// window.api for the desktop app (Tauri). The UI was written against Electron's preload; the same calls
// now run here: settings / addons / debrid / AniList code from src/main runs in the WebView (as on the
// phone), window controls go to Tauri, and native work (mpv, files, torrents, translation) to Rust
// commands as they are ported. Calls not ported yet answer harmlessly so the UI keeps working.
import { clearResume, legacyResumeOwner, resumeStart } from '../lib/resume'
import { Window, getCurrentWindow } from '@tauri-apps/api/window'
import { invoke } from '@tauri-apps/api/core'
import { emitTo, listen } from '@tauri-apps/api/event'
import { fetch as tauriFetch } from '@tauri-apps/plugin-http'
import * as settings from '../../../main/settings'
import * as addons from '../../../main/addons'
import * as debrid from '../../../main/debrid'
import * as anilist from '../../../main/anilist-api'
import { fillers } from '../../../main/fillers'
import { subtitleFile, subtitleText, readSub } from './subs'
import { translateToFile, setTranslateFocus, type TranslateSource } from './translate'
import { localReady, translateLocal, warmLocal } from './localmt'
import { parseCues } from '../../../shared/cues'
import { streamTorrent, stopTorrents, torrentStats, warmTorrent } from './torrent'
import { open as pickFolder } from '@tauri-apps/plugin-dialog'
import { notifications as aniNotifications, unreadNotificationCountQuick } from '../lib/anilist'
import { isNetworkError, isOnline, markNetFail, markNetOk } from '../lib/net'
import { signIn } from './login'
import { freshToken, isMalUnmapped, malClientId, malDelete, malFinish, malLogin, malPending, malPullEntry, malPullList, malPush, resolveMalIds, surelyGoneFromMal } from './mal'
import { advanceRewatch, rewatchRevision } from '../lib/rewatch'
import { openUrl } from '@tauri-apps/plugin-opener'

// Links leave the app only as web pages, in the default browser (Electron's setWindowOpenHandler).
window.open = ((url?: string | URL) => {
  const u = String(url ?? '')
  if (/^https?:\/\//i.test(u)) openUrl(u).catch(() => {})
  return null
}) as typeof window.open
document.addEventListener('click', e => {
  const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
  if (a && /^https?:\/\//i.test(a.href) && !a.href.startsWith(location.origin)) {
    e.preventDefault()
    openUrl(a.href).catch(() => {})
  }
})

/** "[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD].mkv" → title + episode */
function parseName(file: string): { title: string; episode: number | null } {
  let s = file.replace(/\.[^.]+$/, '')
  s = s.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/[._]/g, ' ')
  const m = s.match(/(?:^|\s)(?:-\s*|E|EP|Episode\s*)(\d{1,4})(?:v\d)?(?=\s|$)/i) || s.match(/\s(\d{1,4})(?:v\d)?\s*$/)
  const episode = m ? parseInt(m[1], 10) : null
  const title = (m ? s.slice(0, m.index) : s).replace(/\s+-\s*$/, '').replace(/\s+/g, ' ').trim()
  return { title, episode }
}

/** AniList list ⇄ the profile's list (both ways), like the old main process did. */
/** Entries that came out different from the local list. */
const changes = (before: Record<string, LibraryEntry>, after: Record<string, LibraryEntry>) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(id => {
    const a = before[id]
    const b = after[id]
    return !a || !b || JSON.stringify(syncValues(a)) !== JSON.stringify(syncValues(b))
  }).length

/**
 * Syncs run here, not in the settings page: leaving the page doesn't stop them, the result comes as a toast
 * wherever the user is, and the page asks which ones are still running when it opens again.
 */
const syncing = new Set<string>()
const stops = new Map<string, AbortController>()
const syncQueue = new Map<string, Promise<void>>()
const lastAutoSync = new Map<string, number>()
const stopped = () => new Error('iptal')
const syncState = () => (emit('sync:state', [...syncing]), share('sync:state', [...syncing]))
async function tracked(service: 'anilist' | 'mal', profileId: string, job: (signal: AbortSignal) => Promise<{ total: number; pushed: number; pulled: number; failed: number }>, silent = false) {
  const key = service + ':' + profileId
  const label = service === 'mal' ? 'MyAnimeList' : 'AniList'
  if (syncing.has(key)) throw new Error(label + ' zaten eşitleniyor.')
  syncing.add(key)
  const ctl = new AbortController()
  stops.set(key, ctl)
  const run = (syncQueue.get(profileId) ?? Promise.resolve()).then(() => {
    if (ctl.signal.aborted) throw stopped()
    return lockPush(`sync:${profileId}`, async () => {
      if (ctl.signal.aborted) throw stopped()
      const replay = await replayPending(service, profileId, ctl.signal)
      ctl.signal.throwIfAborted()
      try {
        const result = await job(ctl.signal)
        const pending = pendingItems(service, profileId).length
        return { ...result, pushed: result.pushed + replay.pushed, failed: result.failed + pending,
          detail: pending ? pending + ' değişiklik bekliyor. ' + (replay.detail ?? 'Eşitlemeyi yeniden deneyin.') : undefined }
      } catch (error) {
        if (ctl.signal.aborted) throw error
        const pending = pendingItems(service, profileId).length
        throw new Error([syncError(error), pending ? pending + ' bekleyen değişiklik gönderilemedi.' : ''].filter(Boolean).join(' '))
      }
    }, ctl.signal)
  })
  // Keep the queue behind the actual job until any in-flight request has settled.
  const tail = run.then(() => {}, () => {}).finally(() => {
    if (syncQueue.get(profileId) === tail) syncQueue.delete(profileId)
  })
  syncQueue.set(profileId, tail)
  try {
    // İptal answers at once, even while a request is still waiting; the job itself stops at its next step
    const result = Promise.race([run, new Promise<never>((_, no) => ctl.signal.addEventListener('abort', () => no(stopped()), { once: true }))])
    syncState()
    const r = await result
    if (r.failed) {
      emit('toast', { kind: 'error', title: `${label} kısmen eşitlendi`, detail: `${r.failed} değişiklik gönderilemedi. ${r.detail ?? 'Eşitlemeyi yeniden deneyin.'}` })
    } else if (!silent || r.pulled > 0 || r.pushed > 0) {
      emit(
        'toast',
        !r.pulled && !r.pushed
          ? { kind: 'info', title: `${label} zaten eşitli`, detail: `${r.total} anime` }
          : { kind: 'success', title: `${label} eşitlendi`, detail: `${r.pulled} değişiklik alındı · ${r.pushed} gönderildi` }
      )
    }
    return r
  } catch (e: any) {
    if (!silent || (!ctl.signal.aborted && /yeniden giriş/i.test(syncError(e)))) {
      emit(
        'toast',
        ctl.signal.aborted
          ? { kind: 'info', title: `${label} eşitlemesi iptal edildi`, detail: 'O ana kadar gönderilenler kaldı' }
          : { kind: 'error', title: `${label} eşitlenemedi`, detail: syncError(e) }
      )
    }
    throw e
  } finally {
    stops.delete(key)
    syncing.delete(key)
    syncState()
  }
}


function syncError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return /HTTP 401|invalid_grant|invalid token|unauthenticated|yeniden giriş/i.test(message)
    ? 'Oturumun süresi doldu. Yeniden giriş yapın.' : message
}

const lifecycleKey = (profileId: string, id: string | number) =>
  'anisaki:list-lifecycle:' + encodeURIComponent(profileId) + ':' + id

function readLifecycle(profileId: string, id: string | number): anilist.ListLifecycle {
  try {
    return JSON.parse(localStorage.getItem(lifecycleKey(profileId, id)) ?? '{}') ?? {}
  } catch {
    return {}
  }
}

function recordLifecycle(profileId: string, id: number, present: boolean) {
  const event = readLifecycle(profileId, id)
  const at = Math.max(Date.now(), (event.removedAt ?? 0) + 1, (event.createdAt ?? 0) + 1)
  localStorage.setItem(lifecycleKey(profileId, id), JSON.stringify({ ...event, ...(present ? { createdAt: at } : { removedAt: at }) }))
}

function listLifecycle(profileId: string, ids: string[]) {
  return Object.fromEntries(ids.map(id => [id, readLifecycle(profileId, id)]))
}

function pendingIds(service: PendingPush['service'], profileId: string) {
  return new Set(pendingItems(service, profileId).map(item => item.id))
}

function saveSync(service: PendingPush['service'], profileId: string, account: number, snapshot: Record<string, LibraryEntry>, merged: Record<string, LibraryEntry>, pushed: number, pending: Set<number>, signal?: AbortSignal) {
  return lockPush('library', () => {
    signal?.throwIfAborted()
    if (settings.load().profiles.find(p => p.id === profileId)?.[service]?.userId !== account) throw stopped()
    // An undelivered local edit (including a removal) takes precedence over a pull.
    for (const id of new Set([...pending, ...pendingIds(service, profileId)])) {
      if (snapshot[id]) merged[id] = snapshot[id]
      else delete merged[id]
    }
    const before = settings.load().profiles.find(p => p.id === profileId)?.library
    if (!before) return { total: 0, pushed, pulled: 0 }
    let next = before
    for (const id of new Set([...Object.keys(merged), ...Object.keys(snapshot)])) {
      const original = JSON.stringify(before[id])
      if (original !== JSON.stringify(snapshot[id]) || original === JSON.stringify(merged[id])) continue
      if (next === before) next = { ...before }
      if (merged[id]) next[id] = merged[id]
      else {
        delete next[id]
        if (before[id]) recordLifecycle(profileId, Number(id), false)
      }
    }
    const saved = settings.setLibraryFor(profileId, next)
    if (!saved) return { total: 0, pushed, pulled: 0 }
    changed()
    return { total: Object.keys(saved.after).length, pushed, pulled: changes(saved.before, saved.after) }
  }, signal)
}

/**
 * What both sides held after the last sync of one account (see `merge`): lets a sync tell "removed on the
 * other side" from "new on this side". Kept per service, profile and account; a different account starts over.
 */
type Known = { account: number; ids: string[]; at: number; version?: 2; checkedAt?: number }
const knownKey = (service: 'anilist' | 'mal', profileId: string) => `anisaki:synced:${service}:${profileId}`
function loadKnown(service: 'anilist' | 'mal', profileId: string, account: number) {
  try {
    const k = JSON.parse(localStorage.getItem(knownKey(service, profileId)) ?? 'null') as Known | null
    return k && k.account === account && Array.isArray(k.ids) ? { ids: new Set(k.ids), at: k.version === 2 ? k.at : k.at - 10_000, checkedAt: k.checkedAt } : undefined
  } catch {
    return undefined
  }
}
function saveKnown(service: 'anilist' | 'mal', profileId: string, account: number, merged: Record<string, LibraryEntry>, failedPush: Set<number>, failedDelete: Set<number>, at: number, checkedAt: number) {
  const ids = Object.keys(merged).filter(id => !failedPush.has(Number(id)) && (service !== 'mal' || !merged[id].anilistPrivate))
  for (const id of failedDelete) ids.push(String(id))
  const k: Known = { account, ids, at, checkedAt, version: 2 }
  try {
    localStorage.setItem(knownKey(service, profileId), JSON.stringify(k))
  } catch {}
}

const syncWatermark = (startedAt: number, remote: Record<string, LibraryEntry>) =>
  Object.values(remote).reduce((at, entry) => Math.max(at, entry.updated), startedAt)

const basePrefix = (service: PendingPush['service'], profileId: string, account: number) =>
  `anisaki:base:${service}:${encodeURIComponent(profileId)}:${account}:`

function loadBase(prefix: string) {
  const values: Record<string, anilist.SyncValues> = {}
  const stored: Record<string, string> = {}
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue
    const raw = localStorage.getItem(key)
    if (raw === null) continue
    const id = key.slice(prefix.length)
    try {
      const row = JSON.parse(raw)
      values[id] = row.values
      stored[id] = raw
    } catch {}
  }
  return { values, stored }
}

function saveBase(prefix: string, id: number, entry?: LibraryEntry, updated: number | null | undefined = entry?.updated) {
  const key = prefix + id
  try {
    if (!entry) localStorage.removeItem(key)
    else {
      localStorage.setItem(key, JSON.stringify({ values: { ...syncValues(entry), observedAt: Date.now() },
        updated: updated ?? undefined, revision: crypto.randomUUID() }))
    }
  } catch {}
}

const { syncValues, withSyncValues, syncFields, fieldValue, sameField, copyField } = anilist

function changedFields(entry: LibraryEntry, remote: LibraryEntry | undefined, mal: boolean) {
  const values = syncValues(entry)
  const base = remote && syncValues(remote)
  return syncFields(mal).filter(field => fieldValue(values, field, mal) !== undefined &&
    (!base || !sameField(base, values, field, mal)))
}

async function savePulledBase(service: PendingPush['service'], prefix: string, profileId: string, base: ReturnType<typeof loadBase>,
  remote: Record<string, LibraryEntry>, merged: Record<string, LibraryEntry>, pending: Set<number>,
  toPush: LibraryEntry[], toDelete: number[]) {
  await lockPush('library', () => {
    const skip = new Set([...pending, ...pendingIds(service, profileId), ...toPush.map(e => e.id), ...toDelete])
    for (const id of new Set([...Object.keys(base.stored), ...Object.keys(remote)])) {
      if (skip.has(Number(id)) || localStorage.getItem(prefix + id) !== (base.stored[id] ?? null)) continue
      const entry = remote[id]
      if (entry) {
        const { observedAt: _observedAt, ...values } = base.values[id] ?? {}
        if (JSON.stringify(syncValues(entry)) === JSON.stringify(values) &&
          JSON.parse(base.stored[id] ?? '{}').updated === entry.updated) continue
      }
      if (entry || !merged[id]) saveBase(prefix, Number(id), entry)
    }
  })
}

async function sendWithBase(prefix: string, id: number, entry: LibraryEntry | undefined, send: () => Promise<unknown>) {
  const result = await send()
  if (result === false) return false
  await lockPush('library', () => saveBase(prefix, id, entry, typeof result === 'number' && result > 0 ? result : null))
  return true
}

function completedProgress(e: LibraryEntry) {
  return anilist.normalizeProgress(e)
}

/**
 * A sync's push for one entry, in line with that entry's live pushes (pushLive): one never overtakes the other.
 * When the entry changed here after the sync read the list, the sync's copy is stale: the live push sends the
 * newer state, so the sync leaves that entry to the live queue.
 */
function syncPush(service: 'anilist' | 'mal', profileId: string, account: number, id: number, before: LibraryEntry | undefined, send: () => Promise<unknown>, signal?: AbortSignal): Promise<boolean> {
  const key = pushKey({ service, profileId, id })
  return lockPush(key, async () => {
    if (pendingIds(service, profileId).has(id)) return false
    const profile = settings.load().profiles.find(x => x.id === profileId)
    if (profile?.[service]?.userId !== account) return false
    if (JSON.stringify(profile.library[id]) !== JSON.stringify(before)) return false
    return (await send()) !== false
  }, signal).catch(error => {
    signal?.throwIfAborted()
    if (/yeniden giriş/i.test(syncError(error))) throw error
    return false
  })
}

async function syncAniList(profileId: string, signal?: AbortSignal) {
  const p = settings.load().profiles.find(x => x.id === profileId)
  const token = settings.aniListToken(profileId)
  if (!p?.anilist || !token) throw new Error('Bu profile bağlı AniList hesabı yok.')
  const userId = p.anilist.userId
  const snapshot = p.library
  const pending = pendingIds('anilist', profileId)
  const prefix = basePrefix('anilist', profileId, userId)
  const base = loadBase(prefix)
  const startedAt = Date.now()
  const remote = await anilist.pullList(token, userId, signal)
  const { merged, toPush, toDelete } = anilist.merge(snapshot, remote, false, loadKnown('anilist', profileId, userId), base.values,
    listLifecycle(profileId, [...new Set([...Object.keys(snapshot), ...Object.keys(remote)])]))
  let pushed = 0
  const failedPush = new Set<number>()
  const failedDelete = new Set<number>()
  for (const e of toPush) {
    if (signal?.aborted) throw stopped()
    const entry = merged[e.id] = completedProgress(e)
    if (!pending.has(e.id) && await syncPush('anilist', profileId, userId, e.id, snapshot[e.id],
      () => sendWithBase(prefix, e.id, entry, () => anilist.pushEntry(token, entry, signal, changedFields(entry, remote[e.id], false))), signal)) pushed++
    else failedPush.add(e.id)
  }
  for (const id of toDelete) {
    if (signal?.aborted) throw stopped()
    if (!pending.has(id) && await syncPush('anilist', profileId, userId, id, snapshot[id],
      () => sendWithBase(prefix, id, undefined, () => anilist.deleteEntry(token, userId, id, signal)), signal)) pushed++
    else failedDelete.add(id)
  }
  if (signal?.aborted) throw stopped()
  const r = await saveSync('anilist', profileId, userId, snapshot, merged, pushed, pending, signal)
  saveKnown('anilist', profileId, userId, merged, failedPush, failedDelete, syncWatermark(startedAt, remote), startedAt)
  await savePulledBase('anilist', prefix, profileId, base, remote, merged, pending, toPush, toDelete)
  const remaining = pendingIds('anilist', profileId)
  return { ...r, failed: [...failedPush, ...failedDelete].filter(id => !pending.has(id) && !remaining.has(id)).length }
}
/** A working MAL access token for a profile (refreshed and saved when it is about to run out). */
async function malAccess(profileId: string, rejectedAccess?: string, signal?: AbortSignal): Promise<string | null> {
  return lockPush(`mal-token:${profileId}`, async () => {
    const t = settings.malToken(profileId)
    const account = settings.load().profiles.find(x => x.id === profileId)?.mal?.userId
    if (!t || account == null) return null
    const currentAccount = () => settings.load().profiles.find(x => x.id === profileId)?.mal?.userId
    let accepted = t.access
    const access = await freshToken(t, n => {
      if (currentAccount() === account && settings.malToken(profileId)?.access === t.access) {
        settings.saveMalToken(profileId, n)
        accepted = n.access
      }
    }, rejectedAccess === t.access, signal)
    return currentAccount() === account && settings.malToken(profileId)?.access === accepted ? access : null
  }, signal)
}

async function withMalAccess<T>(profileId: string, account: number, access: string, request: (access: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await request(access)
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'MyAnimeList: HTTP 401' ||
      settings.load().profiles.find(p => p.id === profileId)?.mal?.userId !== account) throw error
    const refreshed = await malAccess(profileId, access, signal)
    if (!refreshed || settings.load().profiles.find(p => p.id === profileId)?.mal?.userId !== account) throw error
    return request(refreshed)
  }
}

/** Sync MyAnimeList against the profile and its last synced values. */
async function syncMal(profileId: string, signal?: AbortSignal) {
  const account = settings.load().profiles.find(x => x.id === profileId)?.mal?.userId
  const access = await malAccess(profileId, undefined, signal)
  const p = settings.load().profiles.find(x => x.id === profileId)
  if (!access || !p?.mal || p.mal.userId !== account) throw new Error('Bu profile bağlı MyAnimeList hesabı yok.')
  if (signal?.aborted) throw stopped()
  const malUser = p.mal.userId
  const snapshot = p.library
  const pending = pendingIds('mal', profileId)
  const prefix = basePrefix('mal', profileId, malUser)
  const base = loadBase(prefix)
  const startedAt = Date.now()
  const { entries: remote, listedMal } = await withMalAccess(profileId, malUser, access, token => malPullList(token, signal), signal)
  if (signal?.aborted) throw stopped()
  const known = loadKnown('mal', profileId, malUser)
  // A row that failed to map is still present on MAL.
  const previouslyListed = new Set([...(known?.ids ?? []), ...Object.keys(base.values)])
  await resolveMalIds([...previouslyListed].filter(id => !remote[id] && snapshot[id]).map(Number), signal)
  for (const id of previouslyListed) {
    if (!remote[id] && !surelyGoneFromMal(Number(id), listedMal)) {
      known?.ids.delete(id)
      delete base.values[id]
    }
  }
  const privateIds = Object.keys(snapshot).filter(id => snapshot[id].anilistPrivate)
  const visible = { ...snapshot }
  for (const id of privateIds) {
    delete visible[id]
    delete remote[id]
    delete base.values[id]
    known?.ids.delete(id)
  }
  const { merged, toPush: candidates, toDelete } = anilist.merge(visible, remote, true, known, base.values,
    listLifecycle(profileId, [...new Set([...Object.keys(visible), ...Object.keys(remote)])]))
  for (const id of privateIds) merged[id] = snapshot[id]
  await resolveMalIds(candidates.map(e => e.id), signal)
  const toPush = candidates.filter(e => !isMalUnmapped(e.id))
  let pushed = 0
  const failedPush = new Set<number>()
  const failedDelete = new Set<number>()
  // entries MAL has no id for can't be sent: they stay "new" until they can
  for (const e of candidates) if (isMalUnmapped(e.id)) failedPush.add(e.id)
  for (const e of toPush) {
    if (signal?.aborted) throw stopped()
    const entry = merged[e.id] = completedProgress(e)
    if (!pending.has(e.id) && await syncPush('mal', profileId, malUser, e.id, snapshot[e.id],
      () => sendWithBase(prefix, e.id, entry, () => withMalAccess(profileId, malUser, access, token => malPush(token, entry, signal, changedFields(entry, remote[e.id], true)), signal)), signal)) pushed++
    else failedPush.add(e.id)
  }
  for (const id of toDelete) {
    if (signal?.aborted) throw stopped()
    if (!pending.has(id) && await syncPush('mal', profileId, malUser, id, snapshot[id],
      () => sendWithBase(prefix, id, undefined, () => withMalAccess(profileId, malUser, access, token => malDelete(token, id, signal), signal)), signal)) pushed++
    else failedDelete.add(id)
  }
  if (signal?.aborted) throw stopped()
  const r = await saveSync('mal', profileId, malUser, snapshot, merged, pushed, pending, signal)
  saveKnown('mal', profileId, malUser, merged, failedPush, failedDelete, syncWatermark(startedAt, remote), startedAt)
  await savePulledBase('mal', prefix, profileId, base, remote, merged, pending, candidates, toDelete)
  const remaining = pendingIds('mal', profileId)
  return { ...r, failed: [...failedPush, ...failedDelete].filter(id => !pending.has(id) && !remaining.has(id)).length }
}

/** AniList client registered with the redirect https://blaidq-a.github.io/anisaki/giris.html (pages/, see login.ts) */
const ANILIST_CLIENT_ID = '57512'
const clientId = () => (settings.load().anilistClientId || ANILIST_CLIENT_ID).trim()
import type { Anime4KMode, DebridProvider, DlConfig, DlJob, DlState, LibraryEntry, PlayerLoading, PlayPayload, ResolveProgress, ResolveRequest, ToastInput } from '../../../shared/types'

// Requests to other sites go through Rust (no CORS limits, like Electron's main process had).
const pageFetch = window.fetch.bind(window)
window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  // Tauri's own IPC travels as fetch to http://ipc.localhost too: local hosts stay on the page's fetch
  const remote = /^https?:\/\//i.test(url) && !/^https?:\/\/([^/]*\.)?localhost(:\d+)?(\/|$)/i.test(url) && !/^https?:\/\/127\./.test(url)
  const nativeInit = init?.redirect === 'manual' || init?.redirect === 'error'
    ? { ...init, maxRedirections: 0 } : init
  return remote ? tauriFetch(input as any, nativeInit) : pageFetch(input as any, init)
}) as typeof fetch

/* ---------------------------------- events ---------------------------------- */
const listeners = new Map<string, Set<(...a: any[]) => void>>()
// Messages that arrive before anyone listens (the player page mounting) wait here for the first listener.
const early = new Map<string, any[][]>()
function on<T extends any[]>(ch: string, cb: (...a: T) => void) {
  if (!listeners.has(ch)) listeners.set(ch, new Set())
  listeners.get(ch)!.add(cb as any)
  const queued = early.get(ch)
  if (queued) {
    early.delete(ch)
    queueMicrotask(() => queued.forEach(a => (cb as any)(...a)))
  }
  return () => void listeners.get(ch)!.delete(cb as any)
}
const emit = (ch: string, ...a: any[]) => {
  const ls = listeners.get(ch)
  if (ls?.size) ls.forEach(f => f(...a))
  else if (/^(player:|mpv:event)/.test(ch)) early.set(ch, [...(early.get(ch) ?? []), a].slice(-50))
}
// Messages from Rust and from the other window (main ⇄ player overlay) arrive as one event
const listening = listen<{ ch: string; args: any[] }>('anisaki', e => emit(e.payload.ch, ...e.payload.args))
const self = getCurrentWindow().label
const other = self === 'main' ? 'overlay' : 'main'
/** Tell the other window too (Electron's main process relayed these between windows). */
const share = (ch: string, ...args: any[]) => emitTo(other, 'anisaki', { ch, args }).catch(() => {})
const changed = () => (emit('settings:changed'), share('settings:changed'))

let loadingInfo: PlayerLoading | null = null
const loadingListeners = new Set<(l: PlayerLoading | null) => void>()
const setLoadingInfo = (l: PlayerLoading | null) => ((loadingInfo = l), loadingListeners.forEach(f => f(l)))

const SETTABLE = ['anime4k', 'anime4kQuality', 'engine', 'builtinSubs', 'autoTranslate', 'mpvArgs', 'debridProvider', 'audioLangs', 'subLangs', 'autoSubs', 'watchedAt', 'anilistClientId', 'autoSource', 'preferredQuality', 'preferEmbedded', 'streamMode', 'torrentUploadLimit', 'torrentKeep', 'theme', 'anime4kOff4k', 'anime4kHqForced', 'skipFillers', 'hideSpoilers', 'notifsEnabled', 'notifsNews', 'autoTranslateNews', 'autoTranslateDescriptions', 'notifsAniList', 'notifsMal', 'noAccountWarn', 'startProfile', 'downloadQuality', 'downloadDir', 'downloadMaxConcurrent', 'downloadSpeedLimitKib', 'downloadAllowMetered', 'downloadStorageLimitGb', 'smartDownloadDefault', 'smartKeepAhead'] as const
// Everything plays in the embedded mpv now (the old browser player needed Electron's ffmpeg server).
const pub = () => ({ ...settings.publicSettings(), engine: 'mpv' as const })


const fallbackLocks = new Map<string, Promise<void>>()
const PENDING_PUSH_KEY = 'anisaki:pendingPush'
type PendingPush = { service: 'anilist' | 'mal'; profileId: string; id: number }
type PendingIntent = {
  before?: LibraryEntry
  target?: LibraryEntry
  fields: Partial<Record<anilist.SyncField, { base?: anilist.SyncValues }>>
  deletion?: { values: anilist.SyncValues; updated?: number; observedAt: number }
  create?: boolean
}
type PendingRevision = { revision: string; at: number; account?: number; intent?: PendingIntent }
const pushKey = ({ service, profileId, id }: PendingPush) => service + ':' + encodeURIComponent(profileId) + ':' + id
const pendingKey = (item: PendingPush) => PENDING_PUSH_KEY + ':' + pushKey(item)

async function lockPush<T>(key: string, job: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()

  const run = () => {
    signal?.throwIfAborted()
    return job()
  }
  if (navigator.locks) return navigator.locks.request('anisaki:push:' + key, { signal }, run)
  const result = (fallbackLocks.get(key) ?? Promise.resolve()).then(run)
  const tail = result.then(() => {}, () => {}).finally(() => {
    if (fallbackLocks.get(key) === tail) fallbackLocks.delete(key)
  })
  fallbackLocks.set(key, tail)
  if (!signal) return result
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([result, cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function migratePendingPushes() {
  const raw = localStorage.getItem(PENDING_PUSH_KEY)
  if (raw === null) return
  let items: unknown
  try { items = JSON.parse(raw) } catch {}
  if (Array.isArray(items)) {
    for (const item of items) {
      if ((item?.service !== 'anilist' && item?.service !== 'mal') ||
        typeof item.profileId !== 'string' || !Number.isInteger(item.id) ||
        localStorage.getItem(pendingKey(item)) !== null) continue
      // Preserve recorded ownership. Legacy rows lack the field intent needed for safe delivery.
      localStorage.setItem(pendingKey(item), JSON.stringify({
        revision: crypto.randomUUID(), at: item.at ?? Date.now(),
        account: Number.isInteger(item.account) ? item.account : undefined
      }))
    }
  }
  localStorage.removeItem(PENDING_PUSH_KEY)
}

function readPendingPushes(): PendingPush[] {
  const items: PendingPush[] = []
  const prefix = PENDING_PUSH_KEY + ':'
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue
    const match = /^(anilist|mal):([^:]+):([0-9]+)$/.exec(key.slice(prefix.length))
    if (!match) continue
    try {
      items.push({ service: match[1] === 'anilist' ? 'anilist' : 'mal', profileId: decodeURIComponent(match[2]), id: Number(match[3]) })
    } catch {}
  }
  return items
}

function readPendingRevision(item: PendingPush): PendingRevision | undefined {
  try {
    return (JSON.parse(localStorage.getItem(pendingKey(item)) ?? 'null') as PendingRevision | null) ?? undefined
  } catch {
    return undefined
  }
}

function pendingItems(service: PendingPush['service'], profileId: string) {
  return readPendingPushes().filter(item => item.service === service && item.profileId === profileId)
}

function queueEdit(item: PendingPush, account: number, before: LibraryEntry | undefined, target: LibraryEntry | undefined) {
  if (!before && !target) return false
  const queued = readPendingRevision(item)
  const previous = queued?.account === account ? queued.intent : undefined
  const raw = localStorage.getItem(basePrefix(item.service, item.profileId, account) + item.id)
  const base = raw ? JSON.parse(raw) as { values: anilist.SyncValues; updated?: number } : undefined
  const original = previous ? previous.before : before
  const fields: PendingIntent['fields'] = { ...previous?.fields }
  const mal = item.service === 'mal'
  const values = target && syncValues(target)
  for (const field of syncFields(mal)) {
    if (!target || !values || fieldValue(values, field, mal) === undefined) {
      delete fields[field]
    } else if (!before || !sameField(syncValues(before), values, field, mal)) {
      fields[field] ??= { base: previous?.deletion?.values ?? base?.values ?? (before && syncValues(before)) }
    }
  }
  if (target && !Object.keys(fields).length) return false
  if (queued && !previous) {
    console.warn('Eşitleme kaydı karantinaya alındı')
    localStorage.setItem('anisaki:quarantinedPush:' + pushKey(item) + ':' + queued.revision, JSON.stringify(queued))
  }
  const deletion = !target && original ? { values: base?.values ?? syncValues(original), updated: base?.updated, observedAt: original.updated } : undefined
  const wasSynced = base || loadKnown(item.service, item.profileId, account)?.ids.has(String(item.id))
  const value: PendingRevision = { revision: crypto.randomUUID(), at: Date.now(), account,
    intent: { before: original, target, fields, deletion, create: !!target && (!before || previous?.create || !wasSynced) } }
  localStorage.setItem(pendingKey(item), JSON.stringify(value))
  return true
}

const loggedQuarantine = new Set<string>()

async function deliverPending(item: PendingPush, signal?: AbortSignal): Promise<boolean> {
  const { service, profileId, id } = item
  const pending = readPendingRevision(item)
  if (!pending) return false
  const { account, intent, revision } = pending
  const currentProfile = () => settings.load().profiles.find(p => p.id === profileId)
  if (account == null || account !== currentProfile()?.[service]?.userId || !intent) {
    if (!loggedQuarantine.has(revision)) {
      loggedQuarantine.add(revision)
      console.warn('Eşitleme kaydı karantinaya alındı', item)
    }
    throw new Error('Eski bekleyen kaydın hesabı veya değişiklikleri doğrulanamadı.')
  }
  const mal = service === 'mal'
  const privateOnMal = () => mal && currentProfile()?.library[id]?.anilistPrivate === true
  if (privateOnMal()) {
    localStorage.removeItem(pendingKey(item))
    return false
  }
  const prefix = basePrefix(service, profileId, account)
  const send = async (token: string) => {
    const reference = intent.target ?? intent.before
    const aniRemote = mal ? undefined : await anilist.pullEntry(token, account, id, signal)
    const remote = mal ? reference && await malPullEntry(token, reference, signal) : aniRemote
    signal?.throwIfAborted()
    if (currentProfile()?.[service]?.userId !== account || readPendingRevision(item)?.revision !== revision || privateOnMal()) return false
    let final = remote
    let pushed = false
    let serverUpdated: number | undefined = remote?.updated
    let deliveredFields: anilist.SyncField[] = []
    if (intent.target) {
      const target = syncValues(intent.target)
      const rv = remote && syncValues(remote)
      const fields = rv ? syncFields(mal).filter(field => {
        const base = intent.fields[field]?.base
        return base && sameField(rv, base, field, mal) && !sameField(rv, target, field, mal)
      }) : intent.create ? changedFields(intent.target, undefined, mal) : []
      if (fields.length) {
        const values = { ...(rv ?? target) }
        for (const field of fields) copyField(values, target, field)
        final = withSyncValues(remote ?? intent.target, values)
        const result = await (mal ? malPush(token, final, signal, fields) : anilist.pushEntry(token, final, signal, fields, aniRemote?.listId))
        if (result === false) {
          throw new Error('Liste değişikliği gönderilemedi. Eşitlemeyi yeniden deneyin.')
        }
        pushed = true
        deliveredFields = fields
        serverUpdated = result || undefined
      }
    } else if (remote && intent.deletion) {
      const rv = syncValues(remote)
      const { values, updated, observedAt } = intent.deletion
      const sameRevision = remote.updated > 0 && (updated === undefined
        ? remote.updated <= Math.floor(observedAt / 1000) * 1000 && remote.updated < Math.floor(pending.at / 1000) * 1000
        : remote.updated === updated)
      if (sameRevision && syncFields(mal).every(field =>
        fieldValue(values, field, mal) === undefined || sameField(rv, values, field, mal))) {
        await (aniRemote ? anilist.deleteListEntry(token, aniRemote.listId, signal) : malDelete(token, id, signal))
        final = undefined
        pushed = true
      }
    }
    signal?.throwIfAborted()
    await lockPush('library', () => {
      const profile = currentProfile()
      if (profile?.[service]?.userId !== account) return
      const latest = readPendingRevision(item)
      if (latest?.revision !== revision) {
        if (pushed && final && latest?.account === account && latest.intent) {
          const values = syncValues(final)
          for (const field of deliveredFields) {
            if (latest.intent.fields[field]) latest.intent.fields[field] = { base: values }
          }
          if (latest.intent.deletion) latest.intent.deletion = { values, updated: serverUpdated, observedAt: pending.at }
          localStorage.setItem(pendingKey(item), JSON.stringify(latest))
          saveBase(prefix, id, final, serverUpdated ?? null)
        }
        return
      }
      const current = profile.library[id]
      if (JSON.stringify(current) === JSON.stringify(intent.target)) {
        const library = { ...profile.library }
        if (final) {
          const values = current ? syncValues(current) : syncValues(final)
          const remoteValues = syncValues(final)
          for (const field of syncFields(mal)) {
            if (mal && (field === 'startedAt' || field === 'completedAt') && values[field] &&
              fieldValue(values, field, mal) === undefined && remoteValues[field] === null) continue
            if (fieldValue(remoteValues, field, mal) !== undefined && !sameField(values, remoteValues, field, mal)) {
              copyField(values, remoteValues, field)
            }
          }
          const updated = Math.max(current?.updated ?? 0, serverUpdated ?? final.updated)
          library[id] = withSyncValues({ ...(current ?? final), updated }, values)
        } else delete library[id]
        if (JSON.stringify(library[id]) !== JSON.stringify(current)) {
          if (current && !final) recordLifecycle(profileId, id, false)
          settings.setLibraryFor(profileId, library)
          changed()
        }
      }
      saveBase(prefix, id, final, serverUpdated ?? null)
      localStorage.removeItem(pendingKey(item))
    }, signal)
    return pushed
  }
  if (mal) {
    const access = await malAccess(profileId, undefined, signal)
    if (!access || currentProfile()?.mal?.userId !== account) throw new Error('MyAnimeList: Yeniden giriş yapın.')
    return withMalAccess(profileId, account, access, send, signal)
  }
  const token = settings.aniListToken(profileId)
  if (!token) throw new Error('AniList: Yeniden giriş yapın.')
  return send(token)
}

function pushLive(item: PendingPush, signal?: AbortSignal): Promise<boolean> {
  const key = pushKey(item)
  // The Web Lock also orders requests from the overlay. A cancelled waiter leaves its intent queued.
  return lockPush(key, async () => {
    if (!isOnline()) throw new Error('İnternet bağlantınızı kontrol edip eşitlemeyi yeniden deneyin.')
    try {
      const sent = await deliverPending(item, signal)
      if (sent) markNetOk()
      return sent
    } catch (error) {
      if (!signal?.aborted && isNetworkError(error)) markNetFail()
      throw error
    }
  }, signal)
}


const LIVE_RETRY_MS = [1500, 5000, 15000]
async function deliverLiveEdit(item: PendingPush) {
  let attempt = 0
  for (;;) {
    try {
      return await pushLive(item)
    } catch (error) {
      const delay = LIVE_RETRY_MS[attempt++]
      if (delay === undefined || !isOnline() || (!isNetworkError(error) && !/HTTP 5[0-9]{2}/.test(syncError(error)))) throw error
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

let pendingFlush: Promise<void> | undefined
async function replayPending(service?: PendingPush['service'], profileId?: string, signal?: AbortSignal) {
  await lockPush('library', migratePendingPushes, signal)
  const items = readPendingPushes().filter(item => !service || (item.service === service && item.profileId === profileId))
  let pushed = 0
  let detail: string | undefined
  for (const item of items.sort((a, b) => (readPendingRevision(a)?.at ?? 0) - (readPendingRevision(b)?.at ?? 0))) {
    signal?.throwIfAborted()
    try {
      if (await pushLive(item, signal)) pushed++
    } catch (error) {
      signal?.throwIfAborted()
      const message = syncError(error)
      if (!detail || /yeniden giriş/i.test(message)) detail = message
    }
  }
  return { pushed, detail }
}

export function flushPendingPushes(): Promise<void> {
  if (!isOnline()) return Promise.resolve()
  return pendingFlush ??= replayPending().then(() => {}).finally(() => { pendingFlush = undefined })
}

function setLibrary(entry: LibraryEntry | { id: number; remove: true }, profileId = settings.activeProfile().id) {
  const p = settings.load().profiles.find(profile => profile.id === profileId)
  if (!p) return settings.activeProfile().library
  const lib = { ...p.library }
  const previous = lib[entry.id]
  if ('remove' in entry) delete lib[entry.id]
  else {
    const now = new Date()
    const today = { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() }
    const normalized = completedProgress(entry)
    const repeat = entry.repeat ?? previous?.repeat ?? (!previous && !p.anilist && !p.mal ? 0 : undefined)
    const finishedRewatch = previous?.status === 'rewatch' && entry.status === 'done'
    lib[entry.id] = {
      ...normalized,
      repeat: finishedRewatch && repeat !== undefined && repeat === previous?.repeat ? repeat + 1 : repeat,
      startedAt: entry.startedAt ?? (entry.syncClearedDates?.includes('startedAt') ? undefined : previous?.startedAt ?? (normalized.progress > (previous?.progress ?? 0) ? today : undefined)),
      completedAt: entry.completedAt ?? (entry.syncClearedDates?.includes('completedAt') ? undefined : previous?.completedAt ?? (entry.status === 'done' && previous?.status !== 'done' ? today : undefined)),
      anilistPrivate: entry.anilistPrivate ?? previous?.anilistPrivate,
      updated: Math.max(now.getTime(), (previous?.updated ?? 0) + 1)
    }
  }

  const target = lib[entry.id]
  if (!!previous !== !!target) recordLifecycle(profileId, entry.id, !!target)
  settings.setLibraryFor(profileId, lib)
  migratePendingPushes()
  for (const service of ['anilist', 'mal'] as const) {
    const account = p[service]?.userId
    if (account == null || (service === 'mal' && (previous?.anilistPrivate || target?.anilistPrivate))) continue
    const item = { service, profileId, id: entry.id }
    if (queueEdit(item, account, previous, target) && isOnline()) {
      void deliverLiveEdit(item).catch(error => {
        if (!isOnline()) return
        const title = service === 'mal' ? 'MyAnimeList’e kaydedilemedi' : 'AniList’e kaydedilemedi'
        const message: ToastInput = { kind: 'error', title, detail: syncError(error) }
        emit('toast', message)
        share('toast', message)
      })
    }
  }
  changed()
  return lib
}

async function recordWatched(profileId: string, anime: Pick<LibraryEntry, 'id' | 'title' | 'cover' | 'episodes'>, episode: number, rewatchFrom?: string) {
  return lockPush('library', () => {
    const stored = settings.load()
    if (stored.activeProfile !== profileId) return
    const p = stored.profiles.find(profile => profile.id === profileId)
    if (!p) return
    const cur = p.library[anime.id] as LibraryEntry | undefined
    if (!Number.isInteger(episode) || episode < 1) return
    const episodes = (anime.episodes || cur?.episodes) || null
    if (episodes) episode = Math.min(episode, episodes)
    let next: LibraryEntry
    if (rewatchFrom !== undefined && !cur) return
    if (rewatchFrom !== undefined && cur?.status === 'done') {
      if (rewatchRevision(cur) !== rewatchFrom) return
      next = advanceRewatch({ ...cur, episodes, status: 'rewatch', progress: 0 }, episode)
    } else if (cur?.status === 'rewatch') {
      if (cur.progress >= episode) return
      next = advanceRewatch({ ...cur, episodes }, episode)
    } else {
      if (cur?.status === 'done' || ((cur?.progress ?? 0) >= episode && (!episodes || episode < episodes) && cur?.status !== 'hold' && cur?.status !== 'drop' && cur?.status !== 'plan')) return
      next = { ...anime, ...cur, episodes, progress: Math.max(cur?.progress ?? 0, episode), status: episodes != null && Math.max(cur?.progress ?? 0, episode) >= episodes ? 'done' : 'watching',
        score: cur?.score ?? null, updated: Date.now() }
    }
    return setLibrary(next, profileId)[anime.id]
  })
}

export async function startRewatch(animeId: number, profileId = settings.activeProfile().id, expectedRevision?: string) {
  return lockPush('library', () => {
    const stored = settings.load()
    const library = stored.profiles.find(p => p.id === profileId)?.library ?? {}
    const entry = library[animeId]
    if (entry?.status !== 'done') return library
    if (expectedRevision !== undefined && (stored.activeProfile !== profileId || expectedRevision !== rewatchRevision(entry))) return library
    clearResume(profileId, animeId, stored.profiles[0]?.id)
    return setLibrary({ ...entry, status: 'rewatch', progress: 0 }, profileId)
  })
}

/* ---------------------------------- window ---------------------------------- */
// Window buttons act on the main window, also from the player overlay that covers it.
const win = self === 'main' ? getCurrentWindow() : ((await Window.getByLabel('main')) ?? getCurrentWindow())
const winState = async () => ({ maximized: await win.isMaximized(), fullscreen: await win.isFullscreen() })
let resizeTimer: ReturnType<typeof setTimeout> | null = null
win.onResized(() => {
  if (resizeTimer) clearTimeout(resizeTimer)
  resizeTimer = setTimeout(async () => {
    resizeTimer = null
    emit('win:state', await winState())
  }, 60)
})

/** The old browser player's ffmpeg pipeline: the desktop app plays everything in mpv now. */
const notYet = (what: string) => async (..._args: any[]): Promise<any> => {
  throw new Error(`${what}: bu oynatıcı artık kullanılmıyor`)
}
const noop = async () => undefined
const translations = new Map<string, AbortController>()
type MtStatus = { state: 'missing' | 'ready' }
const off = () => () => {}

/** For the phone build (mobile/src/api.ts), which adds its own player on top of this object. */
export const bus = { on, emit, changed }

export const api = {
  downloads: {
    add: (job: DlJob) => invoke<string>('dl_add', { job }),
    list: () => invoke<DlState[]>('dl_list'),
    pause: (id: string) => invoke<void>('dl_pause', { id }),
    resume: (id: string, url?: string | null) => invoke<void>('dl_resume', { id, url: url ?? null }),
    remove: (id: string, deleteFile: boolean) => invoke<void>('dl_remove', { id, deleteFile }),
    setConfig: (cfg: DlConfig) => invoke<void>('dl_set_config', { cfg }),
    diskInfo: (dir: string) => invoke<{ free: number; used: number }>('dl_disk_info', { dir }),
    isMetered: () => invoke<boolean>('net_is_metered'),
    defaultDir: () => invoke<string>('dl_default_dir'),
    usesDebrid: (req: ResolveRequest) => {
      const s = settings.load()
      const hasDebrid = s.debridProvider !== 'none' && !!settings.getDebridKey(s.debridProvider)
      return hasDebrid && s.streamMode !== 'torrent' && (s.streamMode !== 'auto' || !!req.cached)
    },
    refreshDebrid: (req: ResolveRequest) => debrid.resolve(req, () => {}),
    onProgress: (cb: (states: DlState[]) => void) => {
      let active = true
      const registration = listen<DlState[]>('dl:progress', ({ payload }) => {
        if (active) cb(payload)
      })
      const ready = registration.then(() => undefined)
      void ready.catch(() => console.error('dl:progress subscription failed'))
      return Object.assign(() => {
        active = false
        void registration.then(unlisten => unlisten(), () => {})
      }, { ready })
    }
  },
  getSettings: async () => pub(),
  setSettings: async (patch: Record<string, unknown>) => {
    settings.save(Object.fromEntries(SETTABLE.filter(k => patch?.[k] !== undefined).map(k => [k, patch[k]])) as any)
    changed()
    return pub()
  },
  onSettingsChanged: (cb: () => void) => on('settings:changed', cb),
  onToast: (cb: (m: ToastInput) => void) => on('toast', cb),

  addProfile: async (name: string) => (settings.addProfile(name), changed(), pub()),
  removeProfile: async (id: string) => {
    legacyResumeOwner(settings.load().profiles[0]?.id)
    settings.removeProfile(id)
    changed()
    return pub()
  },
  // picking a profile ("Kim izliyor?") pulls its accounts' lists at once
  switchProfile: async (id: string) => (settings.switchProfile(id), changed(), void api.autoSync(), pub()),
  renameProfile: async (id: string, name: string) => (settings.renameProfile(id, name), changed(), pub()),
  aniListLogin: async (profileId: string) => {
    const id = clientId()
    if (!/^\d+$/.test(id)) throw new Error('AniList Client ID tanımlı değil.')
    const token = await signIn('AniList', `https://anilist.co/api/v2/oauth/authorize?client_id=${id}&response_type=token`, lan => invoke<string>('anilist_wait_token', { lan }))
    const acc = await anilist.viewer(token)
    settings.setAniList(profileId, { ...acc, token } as any)
    // the list syncs in the background (its progress shows on the buttons, the result as a toast)
    tracked('anilist', profileId, sig => syncAniList(profileId, sig)).catch(() => {})
    const r = { total: 0, pushed: 0 }
    await win.setFocus().catch(() => {})
    return { name: acc.name, ...r }
  },
  aniListLogout: async (id: string) => (settings.setAniList(id, null), changed(), pub()),
  aniListCancel: () => invoke<void>('anilist_cancel'),
  aniListReady: async () => /^\d+$/.test(clientId()),
  aniListSync: (profileId: string) => tracked('anilist', profileId, sig => syncAniList(profileId, sig)),
  syncState: async () => [...syncing],
  cancelSync: async (key: string) => stops.get(key)?.abort(),
  onSyncState: (cb: (keys: string[]) => void) => on('sync:state', cb),
  malReady: async () => !!malClientId(),
  malPending: () => malPending(),
  /** Finish the sign-in from the browser's address (when the app missed the redirect) */
  malPaste: async (profileId: string, address: string) => {
    const { account, token } = await malFinish(address.trim())
    invoke('anilist_cancel').catch(() => {})
    settings.setMal(profileId, { ...account, token })
    tracked('mal', profileId, sig => syncMal(profileId, sig)).catch(() => {})
    return { name: account.name, total: 0, pushed: 0 }
  },
  malLogin: async (profileId: string) => {
    const { account, token } = await malLogin()
    settings.setMal(profileId, { ...account, token })
    await win.setFocus().catch(() => {})
    tracked('mal', profileId, sig => syncMal(profileId, sig)).catch(() => {})
    const r = { total: 0, pushed: 0 }
    return { name: account.name, ...r }
  },
  malLogout: async (id: string) => (settings.setMal(id, null), changed(), pub()),
  malSync: (profileId: string) => tracked('mal', profileId, sig => syncMal(profileId, sig)),
  flushPending: flushPendingPushes,
  /** Silent background sync of linked AniList/MAL accounts for the active profile (throttled to once a minute). */
  autoSync: async (force = false) => {
    if (!isOnline()) return
    const p = settings.activeProfile()
    const now = Date.now()
    // the first call (app start) always runs; focus/visibility re-syncs at most once a minute
    if (!force && now - (lastAutoSync.get(p.id) ?? 0) < 60_000) return
    lastAutoSync.set(p.id, now)
    if (p.anilist && settings.aniListToken(p.id) && !syncing.has('anilist:' + p.id)) {
      tracked('anilist', p.id, sig => syncAniList(p.id, sig), true).catch(() => {})
    }
    if (p.mal && settings.malToken(p.id) && !syncing.has('mal:' + p.id)) {
      void tracked('mal', p.id, sig => syncMal(p.id, sig), true).then(result => {
        // AniList ran first. Give it the changes pulled from MAL in this cycle.
        if (result.pulled && p.anilist && settings.aniListToken(p.id) && !syncing.has('anilist:' + p.id)) {
          return tracked('anilist', p.id, sig => syncAniList(p.id, sig), true)
        }
      }).catch(() => {})
    }
  },
  /** AniList notifications of the active profile's account (null: no account linked) */
  notifications: async (page = 1, opts?: { reset?: boolean; perPage?: number; quick?: boolean }) => {
    const token = settings.aniListToken()
    const prof = settings.activeProfile()
    if (!token || !prof.anilist) return null
    const res = await aniNotifications(token, page, opts)
    if (page === 1 && res.items) {
      try {
        localStorage.setItem('anisaki:aniNotifs:' + prof.id + ':' + prof.anilist.userId, JSON.stringify({ at: Date.now(), items: res.items.slice(0, 20) }))
      } catch {}
    }
    return res
  },
  unreadNotifications: async (): Promise<number> => {
    const token = settings.aniListToken()
    if (!token || !settings.activeProfile().anilist) return 0
    return unreadNotificationCountQuick(token)
  },
  setDebridKey: async (p: Exclude<DebridProvider, 'none'>, key: string) => {
    const account = key ? await debrid.testKey(p, key) : ''
    settings.setDebridKey(p, key)
    return account
  },
  testDebrid: async (p: Exclude<DebridProvider, 'none'>) => {
    const key = settings.getDebridKey(p)
    if (!key) throw new Error('Kayıtlı anahtar yok.')
    if (settings.usingBuiltinKey(p)) return debrid.testKey(p, key).then(() => 'Uygulamaya gömülü TorBox hesabı çalışıyor')
    return debrid.testKey(p, key)
  },
  setLibrary: async (e: LibraryEntry | { id: number; remove: true }, profileId = settings.activeProfile().id, patch?: Partial<LibraryEntry>) => lockPush('library', () => {
    if ('remove' in e || !patch) return setLibrary(e, profileId)
    const current = settings.load().profiles.find(p => p.id === profileId)?.library[e.id]
    return setLibrary({ ...e, ...current, episodes: e.episodes ?? current?.episodes ?? null, ...patch }, profileId)
  }),
  recordWatched,
  getLibraryEntry: async (profileId: string, id: number): Promise<LibraryEntry | undefined> => settings.load().profiles.find(p => p.id === profileId)?.library[id],
  startRewatch,

  installAddon: async (url: string) => {
    return addons.installAddon(url)
  },
  removeAddon: async (id: string) => addons.removeAddon(id),
  toggleAddon: async (id: string, onOff: boolean) => addons.toggleAddon(id, onOff),
  addonPrefixes: async () => addons.streamIdPrefixes(),
  getStreams: (() => {
    const cache = new Map<string, { at: number; ready: boolean; job: ReturnType<typeof addons.getStreams> }>()
    return (type: string, ids: string[], byName?: addons.NameQuery, options?: { prefetch?: boolean; timeoutMs?: number }) => {
      const key = JSON.stringify([type, ids, byName ?? null])
      const hit = cache.get(key)
      const age = hit ? Date.now() - hit.at : Infinity
      if (hit && age < 5 * 60_000 && (hit.ready || options?.prefetch || age < 5000)) return hit.job
      const attempt = () => addons.getStreams(type, ids, byName, options?.timeoutMs)
      const job = attempt().then(groups => {
        const allCanceled = groups.length > 0 && groups.every(g =>
          !g.streams.length && g.error && /cancel|abort|timed?\s*out|timeout|time limit|zaman aşımı/i.test(g.error))
        return allCanceled ? attempt() : groups
      })
      const entry = { at: Date.now(), ready: false, job }
      cache.set(key, entry)
      const discard = () => {
        if (cache.get(key)?.job === job) cache.delete(key)
      }
      void job.then(groups => {
        if (groups.some(g => g.streams.length)) {
          entry.ready = true
          entry.at = Date.now()
        } else discard()
      }, discard)
      return job
    }
  })(),
  getSubtitles: (type: string, ids: string[]) => addons.getSubtitles(type, ids),

  checkCached: (hashes: string[]) => debrid.checkCached(hashes),
  resolve: (req: ResolveRequest) => {
    const progress = (p: ResolveProgress) => (emit('debrid:progress', p), share('debrid:progress', p))
    // Debrid when a service is set up (and, in "auto", has the file cached); otherwise straight torrent.
    const s = settings.load()
    const hasDebrid = s.debridProvider !== 'none' && !!settings.getDebridKey(s.debridProvider)
    const useTorrent = s.streamMode === 'torrent' || !hasDebrid || (s.streamMode === 'auto' && !req.cached)
    return useTorrent ? streamTorrent(req, progress) : debrid.resolve(req, progress)
  },
  torrentStats: (hash: string) => torrentStats(hash).catch(() => null),
  /** An anime page opened: start the torrent engine now if episodes may play over torrent. */
  torrentWarm: () => {
    const s = settings.load()
    const hasDebrid = s.debridProvider !== 'none' && !!settings.getDebridKey(s.debridProvider)
    if (s.streamMode !== 'debrid' && (s.streamMode === 'torrent' || s.streamMode === 'auto' || !hasDebrid)) void warmTorrent()
  },
  onResolveProgress: (cb: (p: ResolveProgress) => void) => on('debrid:progress', cb),
  fillers: (titles: string[]) => fillers(titles),

  addFolder: async () => {
    const dir = await pickFolder({ directory: true, multiple: false })
    if (typeof dir === 'string' && dir) (settings.save({ localFolders: [...new Set([...settings.load().localFolders, dir])] } as any), changed())
    return pub()
  },
  removeFolder: async (f: string) => (settings.save({ localFolders: settings.load().localFolders.filter((x: string) => x !== f) } as any), changed(), pub()),
  scanLocal: async () => {
    const files = await invoke<{ path: string; name: string; size: number }[]>('local_scan', { folders: settings.load().localFolders })
    return files.map(f => ({ ...f, ...parseName(f.name) })).sort((a, b) => a.title.localeCompare(b.title) || (a.episode ?? 0) - (b.episode ?? 0))
  },
  // mpv plays files straight from disk
  localUrl: async (f: string) => f,

  // embedded mpv (Rust: src-tauri/src/player.rs)
  mpvAvailable: () => invoke<boolean>('mpv_available'),
  playerOpen: (p: PlayPayload) => {
    // Keep PlayerCover backdrop while the overlay's OpeningScreen is still up (so dragging never shows plain black);
    // cleared only when the overlay signals `player:ready` (OpeningScreen fading out).
    const st = settings.load()
    const profileId = p.profileId ?? st.activeProfile
    const start = p.start ?? resumeStart(profileId, st.profiles[0]?.id, p.animeId, p.episode)
    return invoke<void>('player_open', { p: { ...p, profileId, start }, anime4k: st.anime4k, quality: st.anime4kQuality, extraArgs: st.mpvArgs ?? '' })
  },
  /** Overlay's OpeningScreen is fading out: clear main-window PlayerCover text/spinner so it never overlaps MpvPlayer. */
  playerReady: () => share('player:ready'),
  playerLoading: (l: PlayerLoading) => {
    // the same opening screen on the main window's cover: the player's own (a separate window) is hidden
    // while the window is dragged, and the cover showed plain black then
    loadingInfo = l
    loadingListeners.forEach(f => f(l))
    // On-device translation in use (main subtitle language isn't English): load the model meanwhile.
    const st = settings.load()
    if (st.autoTranslate && st.subLangs[0] === 'tr') warmLocal()
    return invoke<void>('player_loading', { l })
  },
  onPlayerLoading: (cb: (l: PlayerLoading) => void) => on('player:loading', cb),
  playerClose: () => (setLoadingInfo(null), invoke<void>('player_close')),
  /** What the opening screen shows (title, episode, picture) while the source is found; null once it plays. */
  onLoadingInfo: (cb: (l: PlayerLoading | null) => void) => (cb(loadingInfo), loadingListeners.add(cb), () => void loadingListeners.delete(cb)),
  playerNext: () => invoke<void>('player_to_main', { ch: 'player:next', args: [], closeFirst: true }),
  playerRetry: () => invoke<void>('player_to_main', { ch: 'player:retry', args: [], closeFirst: true }),
  playerEpisode: (delta: number) => invoke<void>('player_to_main', { ch: 'player:episode', args: [delta], closeFirst: false }),
  /** Jump to episode n from the player's episode list */
  playerGoto: (n: number) => invoke<void>('player_to_main', { ch: 'player:goto', args: [n], closeFirst: false }),
  onPlayerGoto: (cb: (n: number) => void) => on('player:goto', cb),
  playerManual: () => invoke<void>('player_close'),
  playerMini: (mini: boolean) => invoke<void>('player_mini', { mini }),
  playerMiniDragStart: () => invoke<void>('player_mini_drag_start'),
  playerMiniDragEnd: () => invoke<boolean>('player_mini_drag_end'),
  playerFullscreen: () => invoke<boolean>('player_fullscreen'),
  onPlayerMode: (cb: (m: { mini: boolean; square: boolean }) => void) => on('player:mode', cb),
  onPlayerCover: (cb: (on: boolean) => void) => on('player:cover', cb),
  onPlayerReset: (cb: () => void) => on('player:reset', cb),
  onPlayerDragging: (cb: (on: boolean) => void) => on('player:dragging', cb),
  onPlayerEpisode: (cb: (d: number) => void) => on('player:episode', cb),
  onPlayerSources: (cb: () => void) => on('player:sources', cb),
  onPlayerLoad: (cb: (p: PlayPayload) => void) => on('player:load', cb),
  onPlayerClosed: (cb: () => void) => on('player:closed', cb),
  onPlayerNext: (cb: () => void) => on('player:next', cb),
  onPlayerRetry: (cb: () => void) => on('player:retry', cb),
  mpvCommand: (cmd: unknown[]) => invoke<unknown>('mpv_command', { cmd }),
  mpvSet: (name: string, value: unknown) => invoke<unknown>('mpv_set', { name, value }),
  mpvAnime4K: (mode: Anime4KMode, quality: 'hq' | 'fast') => {
    settings.save({ anime4k: mode, anime4kQuality: quality } as any)
    share('settings:changed')
    return invoke<void>('mpv_anime4k', { mode, quality })
  },
  /** Shaders for this video only (the saved Anime4K setting stays as it is) */
  mpvShaders: (mode: Anime4KMode, quality: 'hq' | 'fast') => invoke<void>('mpv_anime4k', { mode, quality }),
  onMpv: (cb: (ev: any) => void) => on('mpv:event', cb),

  winMinimize: async () => win.minimize(),
  winMaximize: async () => invoke<void>('win_toggle_maximize').catch(() => win.toggleMaximize()),
  winClose: async () => win.close(),
  winDragStart: (mode: string) => invoke<void>('win_drag_start', { mode }),
  winDragEnd: noop,
  winState,
  onWinState: (cb: (s: { maximized: boolean; fullscreen: boolean }) => void) => on('win:state', cb),
  onNav: (cb: (d: 'back' | 'forward' | 'home') => void) => on('nav', cb),

  // seek-bar previews, subtitle files, subtitle sync (Rust: src-tauri/src/media.rs)
  thumbStart: (src: string, duration: number, background: boolean) => invoke<void>('thumb_start', { src, duration, background }),
  thumbAt: (src: string, t: number) => invoke<void>('thumb_at', { src, t }),
  onThumb: (cb: (src: string, t: number, img: string) => void) => on('media:thumb', cb),
  subtitleFile: (url: string, lang?: string) => subtitleFile(url, lang),
  subtitleCues: async (file: string) => parseCues(await readSub(file)),
  audioPcm: async (src: string, from: number, dur: number) => new Float32Array(await invoke<ArrayBuffer>('audio_pcm', { src, from, dur })),
  // On-device translation: Töz ships with the app (nothing to download)
  mtStatus: async (lang = 'tr'): Promise<MtStatus> => ({ state: (await localReady(lang)) ? 'ready' : 'missing' }),
  /** One line through Töz (Ayarlar → "Töz'ü dene") */
  mtTry: async (text: string) => (await translateLocal([text], 'en', 'tr'))[0],
  translateSubtitle: (jobId: string, source: TranslateSource, names?: string[], to?: string) => {
    const ctl = new AbortController()
    translations.set(jobId, ctl)
    return translateToFile(source, names ?? [], p => emit('subs:translateProgress', jobId, p), to ?? settings.load().subLangs?.[0] ?? 'tr', ctl.signal).finally(() => translations.delete(jobId))
  },
  /** Where the viewer is: translation works on the lines around it first */
  translateFocus: (t: number) => setTranslateFocus(t),
  cancelTranslate: async (jobId: string) => translations.get(jobId)?.abort(),
  onTranslateProgress: (cb: (jobId: string, p: any) => void) => on('subs:translateProgress', cb),
  mediaOpen: notYet('Video açma'),
  mediaClose: async (_sid: string) => undefined,
  mediaStreamUrl: notYet('Video akışı'),
  mediaKeyframe: async (_sid: string, t: number) => t,
  mediaSubsUrl: notYet('Gömülü altyazı'),
  mediaFonts: async (_sid: string): Promise<string[]> => [],
  externalSubtitle: (url: string, lang?: string) => subtitleText(url, lang)
}

// A fresh install gets the usual addons
if (self === 'main') {
  addons.ensureDefaultAddons().then(changed)
  // the player closed: stop downloading / uploading torrents (and delete the parts unless kept)
  // closed from the overlay (Esc on the opening screen) too: the next start must not show this anime's cover
  on('player:closed', () => (setLoadingInfo(null), void stopTorrents()))
  on('player:ready', () => setLoadingInfo(null))
}
else listening.then(() => invoke('overlay_ready'))
