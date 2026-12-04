import { createElement, useSyncExternalStore } from 'react'

const PROBE_MS = 20_000
let online = typeof navigator === 'undefined' || navigator.onLine
let failures = 0
let initialized = false
let probing = false
let reprobe = false
let offlineController = new AbortController()
if (!online) offlineController.abort()
const listeners = new Set<(online: boolean) => void>()

export const isOnline = () => online
export const offlineSignal = () => offlineController.signal

export function onOnlineChange(cb: (online: boolean) => void) {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export function useOnline() {
  return useSyncExternalStore(onOnlineChange, isOnline, isOnline)
}

function setOnline(value: boolean) {
  if (online === value) return
  online = value
  failures = 0
  if (value) offlineController = new AbortController()
  else offlineController.abort()
  listeners.forEach(cb => cb(value))
}

export function markNetFail() {
  if (!online) return
  if (++failures >= 2) setOnline(false)
  else void probe()
}

export function markNetOk() {
  failures = 0
  setOnline(true)
}

export function isNetworkError(error: unknown, signal?: AbortSignal) {
  return error instanceof TypeError
    || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    || signal?.aborted === true
    // Tauri's HTTP plugin can reject with a string from reqwest.
    || (typeof error === 'string' && /error sending request|error (?:reading|decoding) response body|operation timed out/i.test(error))
}

async function probe(force = false) {
  if (!navigator.onLine) return
  if (probing) {
    if (force) reprobe = true
    return
  }
  if (!force && online && !failures) return
  probing = true
  const signal = AbortSignal.timeout(5000)
  try {
    const response = await fetch('https://graphql.anilist.co', { method: 'HEAD', cache: 'no-store', signal })
    void response.body?.cancel().catch(() => {})
    // Any HTTP response establishes reachability, including a rejection of HEAD.
    if (signal.aborted) throw signal.reason
    if (navigator.onLine) markNetOk()
  } catch {
    if (online && failures) setOnline(false)
  } finally {
    probing = false
    if (reprobe) {
      reprobe = false
      void probe(true)
    }
  }
}

export function initNet() {
  if (initialized) return
  initialized = true
  window.addEventListener('offline', () => setOnline(false))
  window.addEventListener('online', () => void probe(true))
  if (!navigator.onLine) setOnline(false)
  window.setInterval(() => { if (!online) void probe() }, PROBE_MS)
  void probe()
}

export function OfflineBanner() {
  const MOBILE = !!(window as any).ANISAKI_MOBILE
  return useOnline() ? null : createElement('div', {
    role: 'status',
    className: MOBILE ? 'offline-banner' : undefined,
    style: {
      ...(!MOBILE && { position: 'fixed' as const, top: 'var(--top)', insetInline: 0, zIndex: 21 }),
      padding: '4px 12px', fontSize: 12, textAlign: 'center',
      background: 'var(--surface)', color: 'var(--ink)', borderBottom: '1px solid var(--warn)',
      pointerEvents: 'none'
    }
  }, 'Çevrimdışı — indirilen bölümler izlenebilir, ilerleme bağlanınca eşitlenecek')
}
