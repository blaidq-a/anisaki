import { useEffect, useState } from 'react'
import type { PublicSettings } from '../../../shared/types'
import { useStore, type Route } from '../store'
import { airingForLibrary } from './anilist'

interface MalNotification {
  id: string
  aniId: number
  title: string
  cover: string
  episode: number
  airingAt: number
}

interface Cache {
  items: MalNotification[]
  read: string[]
  checkedAt: number
  pending?: boolean
  failed?: boolean
}

type NotificationTab = NonNullable<Extract<Route, { name: 'notifications' }>['tab']>

export function visibleNotificationTabs(settings: PublicSettings | null): NotificationTab[] {
  if (!settings?.notifsEnabled) return []
  const profile = settings.profiles.find(p => p.id === settings.activeProfile)
  const tabs: NotificationTab[] = []
  if (settings.notifsNews) tabs.push('news')
  if (settings.notifsAniList && profile?.anilist) tabs.push('anilist')
  if (settings.notifsMal && profile?.mal) tabs.push('mal')
  return tabs
}

const refreshMs = 10 * 60_000
const hourSec = 60 * 60
const weekSec = 7 * 24 * 60 * 60
const eventName = 'anisaki:notifsread'
const caches = new Map<string, Cache>()

function getCache(key: string, legacyKey?: string | null) {
  const existing = caches.get(key)
  if (existing) return existing
  const cache: Cache = { items: [], read: [], checkedAt: 0 }
  let migrated = false
  try {
    const raw = localStorage.getItem(key)
    const saved = JSON.parse(raw ?? 'null')
    if (saved) Object.assign(cache, saved)
    if (legacyKey && legacyKey !== key) {
      const legacyRaw = localStorage.getItem(legacyKey)
      if (legacyRaw) {
        const legacy = JSON.parse(legacyRaw)
        if (legacy) {
          if (Array.isArray(legacy.read) && legacy.read.length) {
            cache.read = [...new Set([...cache.read, ...legacy.read])].slice(-500)
            migrated = true
          }
          if (!raw && Array.isArray(legacy.items) && legacy.items.length) {
            cache.items = legacy.items
            if (typeof legacy.checkedAt === 'number') cache.checkedAt = legacy.checkedAt
            migrated = true
          }
        }
        localStorage.removeItem(legacyKey)
      }
    }
  } catch {}
  caches.set(key, cache)
  if (migrated) save(key, cache)
  return cache
}

function save(key: string, { items, read, checkedAt }: Cache) {
  try { localStorage.setItem(key, JSON.stringify({ items, read, checkedAt })) } catch {}
}

function notify(key: string) {
  window.dispatchEvent(new CustomEvent(eventName, { detail: key }))
}

async function refresh(key: string, ids: number[], legacyKey?: string | null) {
  const cache = getCache(key, legacyKey)
  const now = Date.now()
  if (cache.pending || now - cache.checkedAt < refreshMs) return
  cache.pending = true
  cache.checkedAt = now
  save(key, cache)
  notify(key)
  try {
    const nowSec = Math.floor(now / 1000)
    // Round the query window to the hour so 10-min checks reuse one AniList cache key per hour.
    const to = (Math.floor(nowSec / hourSec) + 1) * hourSec
    const schedules = await airingForLibrary(ids, to - weekSec, to)
    const items = schedules.map(({ anime, episode, airingAt }) => ({
      id: anime.id + ':' + episode, aniId: anime.id, title: anime.title, cover: anime.cover, episode, airingAt
    }))
    cache.items = [...new Map(items.map(item => [item.id, item])).values()]
    cache.failed = false
  } catch {
    cache.failed = true
  } finally {
    cache.pending = false
    save(key, cache)
    notify(key)
  }
}

export function useMalNotifs() {
  const { settings } = useStore()
  const profile = settings?.profiles.find(p => p.id === settings.activeProfile)
  const key = settings?.notifsEnabled && settings.notifsMal && profile?.mal
    ? 'anisaki:malNotifs:' + JSON.stringify([profile.id, profile.mal.userId])
    : null
  const legacyKey = settings?.notifsEnabled && settings.notifsMal && profile?.mal?.name
    ? 'anisaki:malNotifs:' + JSON.stringify([profile.id, profile.mal.name])
    : null
  const ids = Object.values((key && settings?.library) || {})
    .filter(entry => entry.status === 'watching' || entry.status === 'rewatch' || entry.status === 'plan')
    .map(entry => entry.id)
  const idsKey = ids.join(',')
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!key || !idsKey) return
    const onChange = (event: Event) => {
      if ((event as CustomEvent).detail === key) setTick(t => t + 1)
    }
    const eligible = idsKey.split(',').map(Number)
    const check = () => void refresh(key, eligible, legacyKey)
    window.addEventListener(eventName, onChange)
    check()
    const timer = window.setInterval(check, refreshMs)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener(eventName, onChange)
    }
  }, [key, legacyKey, idsKey])

  const cache = key ? getCache(key, legacyKey) : null
  const nowSec = Math.floor(Date.now() / 1000)
  const cutoff = nowSec - weekSec
  const eligible = new Set(ids)
  const items = cache?.items.filter(item => item.airingAt > cutoff && item.airingAt <= nowSec && eligible.has(item.aniId)) ?? []
  const read = new Set(cache?.read)
  const markRead = (ids: string[]) => {
    if (!key || !cache || !ids.length) return
    cache.read = [...new Set([...cache.read, ...ids])].slice(-500)
    save(key, cache)
    notify(key)
  }

  return {
    linked: !!key,
    items,
    loading: !!(ids.length && cache && (cache.pending || !cache.checkedAt)),
    failed: !!(ids.length && cache?.failed),
    unreadCount: items.filter(item => !read.has(item.id)).length,
    isUnread: (id: string) => !read.has(id),
    markRead: (id: string) => markRead([id]),
    markAllRead: () => markRead(items.map(item => item.id))
  }
}
