import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { StoreProvider, useStore, type Route } from './store'
import { Home } from './pages/Home'
import { AnimeDetail } from './pages/AnimeDetail'
import { OfflineLibrary, useOfflineLibrary } from './pages/OfflineLibrary'
import { Player } from './components/Player'
import { OverlayRoot } from './components/MpvPlayer'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Ic, P, WindowControls } from './components/ui'
import { onTv } from './components/tv/onTv'
import { TvRail } from './components/tv/TvRail'
import { aniCancelWaiting } from '../../shared/anilimit'
import { hasCachedAnime, refreshCalendar, timeAgo, type AniNotification } from './lib/anilist'
import { useMalNotifs, visibleNotificationTabs } from './lib/malNotifs'
import { fetchNews, getCachedNews, isNewsUnread, markAllNewsRead, markNewsRead, unreadNewsCount, type NewsItem } from './lib/news'
import type { PlayerLoading, ProfileInfo, ToastInput, ToastKind, ToastPayload } from '../../shared/types'
import { checkUpdate, installUpdate, updatesOn, type Release } from './lib/update'
import { canDownload, getDownloadMetadata, initDownloads } from './lib/downloads'
import { initNet, isOnline, onOnlineChange, OfflineBanner, useOnline } from './lib/net'
import { onLoginQr } from './desktop/login'
import { listen } from '@tauri-apps/api/event'
import qrcode from 'qrcode-generator'

const Discover = lazy(() => import('./pages/Discover').then(m => ({ default: m.Discover })))
const Library = lazy(() => import('./pages/Library').then(m => ({ default: m.Library })))
const Settings = lazy(() => import('./pages/Settings').then(m => ({ default: m.Settings })))
const Calendar = lazy(() => import('./pages/Calendar').then(m => ({ default: m.Calendar })))
const Notifications = lazy(() => import('./pages/Notifications').then(m => ({ default: m.Notifications })))
const NewsArticle = lazy(() => import('./pages/NewsArticle').then(m => ({ default: m.NewsArticle })))
const Downloads = lazy(() => import('./pages/Downloads').then(m => ({ default: m.Downloads })))

const DL_ICON = 'M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2'

const NAV: { route: Route; label: string; icon: string }[] = [
  { route: { name: 'home' }, label: 'Ana sayfa', icon: P.home },
  { route: { name: 'discover' }, label: 'Keşfet', icon: P.compass },
  { route: { name: 'calendar' }, label: 'Takvim', icon: P.calendar },
  { route: { name: 'library' }, label: 'Listem', icon: P.bookmark },
  { route: { name: 'downloads' }, label: 'İndirilenler', icon: DL_ICON }
]

const DOWNLOADS_ROUTE = { name: 'downloads' } as const
const OFFLINE_LIBRARY_ROUTE = { name: 'downloads', view: 'offline-library' } as const
const OFFLINE_NAV = [{ route: OFFLINE_LIBRARY_ROUTE, label: 'Animeler', icon: P.tv }, NAV[4], NAV[2], NAV[3]]
const isOfflineLibrary = (route: Route) =>
  route.name === 'downloads' && 'view' in route && route.view === OFFLINE_LIBRARY_ROUTE.view

function canOpenOffline(route: Route) {
  return route.name === 'anime' ? hasCachedAnime(route.id) || !!getDownloadMetadata()[route.id]?.snapshot
    : route.name === 'downloads' || route.name === 'calendar' || route.name === 'library' || route.name === 'settings'
}

/** A profile's picture: its own, else the linked AniList / MyAnimeList account's profile picture. */
const pic = (p: ProfileInfo) => p.avatar ?? p.anilist?.avatar ?? p.mal?.avatar ?? null

function ProfileMenu() {
  const { settings, setSettings, go } = useStore()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const h = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    window.addEventListener('mousedown', h)
    return () => window.removeEventListener('mousedown', h)
  }, [])
  if (!settings) return null
  const active = settings.profiles.find(p => p.id === settings.activeProfile) ?? settings.profiles[0]
  const avatar = (p: typeof active) => (pic(p) ? <img src={pic(p)!} alt="" /> : <span>{p.name[0]?.toUpperCase()}</span>)
  return (
    <div className="pmenu" ref={ref}>
      <button className="pmenu-btn" onClick={() => setOpen(o => !o)} aria-expanded={open} aria-label="Profil">
        <div className="pavatar sm">{avatar(active)}</div>
      </button>
      {open && (
        <div className="pmenu-pop">
          <div className="pmenu-head">
            <strong>{active.name}</strong>
            <small>{active.anilist ? `AniList: ${active.anilist.name}` : 'AniList bağlı değil'}</small>
          </div>
          {settings.profiles
            .filter(p => p.id !== active.id)
            .map(p => (
              <button key={p.id} className="pmenu-item" onClick={async () => { setSettings(await window.api.switchProfile(p.id)); setOpen(false) }}>
                <div className="pavatar xs">{avatar(p)}</div>
                {p.name}
              </button>
            ))}
          <button className="pmenu-item" onClick={() => { go({ name: 'settings' }); setOpen(false) }}>Profiller ve ayarlar</button>
        </div>
      )}
    </div>
  )
}

function readCachedAniNotifs(accountKey: string): AniNotification[] | null {
  try {
    const raw = localStorage.getItem('anisaki:aniNotifs:' + accountKey)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed?.items)) return parsed.items
  } catch {}
  return null
}

/** A route's identity without the payload it carries (an article object, an episode list…). */
const routeKey = (r: Route) => JSON.stringify(Object.entries(r).filter(([, v]) => v == null || typeof v !== 'object'))

/** Bell icon + interactive dropdown popover for anime news and account notifications. */
function Bell({ accountKey }: { accountKey: string }) {
  const { settings } = useStore()
  const tabs = visibleNotificationTabs(settings)
  if (!tabs.length) {
    // The TV rail supplies its own label alongside the bell slot.
    return onTv() ? <style>{'.tvrail-bell { display: none; }'}</style> : null
  }
  return <BellMenu accountKey={accountKey} tabs={tabs} />
}

function BellMenu({ accountKey, tabs }: { accountKey: string; tabs: ReturnType<typeof visibleNotificationTabs> }) {
  const { go, route, canForward } = useStore()
  const [open, setOpen] = useState(false)
  const mal = useMalNotifs()
  const [selectedTab, setTab] = useState(tabs[0])
  const tab = tabs.includes(selectedTab) ? selectedTab : tabs[0]
  const newsEnabled = tabs.includes('news')
  const linked = tabs.includes('anilist')
  const [aniUnread, setAniUnread] = useState(0)
  const [aniItems, setAniItems] = useState<AniNotification[] | null>(() => readCachedAniNotifs(accountKey))
  const [aniLoading, setAniLoading] = useState(false)
  const [aniErr, setAniErr] = useState<string | null>(null)
  const [news, setNews] = useState<NewsItem[]>(() => getCachedNews())
  const [newsLoading, setNewsLoading] = useState(false)
  const [tick, setTick] = useState(0)
  const [pos, setPos] = useState<{ top: number; right: number }>({ top: 64, right: 16 })
  const ref = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  // the article opened from this popup, and the row to focus when the popup comes back after Back
  const fromBell = useRef<string | null>(null)
  const focusNews = useRef<string | null>(null)
  const prevRoute = useRef(route)
  const openedFrom = useRef<string | null>(null)
  const aniFetchedAt = useRef(0)
  const aniRequest = useRef(0)

  const computePos = () => {
    const r = ref.current?.getBoundingClientRect()
    if (!r) return
    setPos({
      top: Math.round(r.bottom + 10),
      right: Math.max(12, Math.round(window.innerWidth - r.right))
    })
  }

  const toggleOpen = () => {
    if (!open) computePos()
    setOpen(o => !o)
  }

  // Back from an article opened from this popup (Back is the only move that leaves a forward entry): the popup
  // opens again on the news tab, with the row of that article in focus. Other moves just forget it.
  useEffect(() => {
    const was = prevRoute.current
    prevRoute.current = route
    if (route.name === 'news' || was.name !== 'news' || was.id !== fromBell.current) return
    // Back lands on the page the article was opened from (canForward alone missed it on PC and TV)
    const cameBack = canForward || routeKey(route) === openedFrom.current
    fromBell.current = null
    openedFrom.current = null
    if (!cameBack || !newsEnabled) return
    computePos()
    focusNews.current = was.id
    setTab('news')
    setOpen(true)
  }, [route])

  useEffect(() => {
    if (!open || !focusNews.current) return
    const id = focusNews.current
    focusNews.current = null
    popRef.current?.querySelector<HTMLElement>(`[data-news-id="${CSS.escape(id)}"]`)?.focus()
  }, [open, tab])

  useEffect(() => {
    document.documentElement.classList.toggle('notif-open', open)
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', computePos)
    return () => {
      document.documentElement.classList.remove('notif-open')
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', computePos)
    }
  }, [open])

  // Any page change closes the popup, except the Back from its article handled above (that one reopens it;
  // focusNews is set there, so this close would otherwise win in the same commit)
  useEffect(() => {
    if (!focusNews.current) setOpen(false)
  }, [route])

  // Background check for anime news + AniList unread notifications
  useEffect(() => {
    if (!newsEnabled) return
    let live = true
    const loadNews = () => {
      fetchNews().then(list => live && list.length && setNews(list), () => {})
    }
    loadNews()
    const t = setInterval(loadNews, 15 * 60_000)
    const onNewsRead = () => setTick(x => x + 1)
    window.addEventListener('anisaki:newsread', onNewsRead)
    window.addEventListener('anisaki:newstranslated', loadNews)
    return () => {
      live = false
      clearInterval(t)
      window.removeEventListener('anisaki:newsread', onNewsRead)
      window.removeEventListener('anisaki:newstranslated', loadNews)
    }
  }, [newsEnabled])

  useEffect(() => {
    if (!linked) {
      setAniUnread(0)
      setAniLoading(false)
      return
    }
    let live = true
    const check = () => {
      const request = aniRequest.current
      return window.api.unreadNotifications().then(count => {
        if (live && request === aniRequest.current) setAniUnread(count)
      }, () => {})
    }
    check()
    const t = setInterval(check, 5 * 60_000)
    const read = (event: Event) => {
      if ((event as CustomEvent).detail) return
      aniRequest.current++
      setAniUnread(0)
      setAniLoading(false)
    }
    window.addEventListener('anisaki:notifsread', read)
    return () => {
      live = false
      aniRequest.current++
      clearInterval(t)
      window.removeEventListener('anisaki:notifsread', read)
    }
  }, [linked])

  const loadAniListQuick = (force = false) => {
    if (!linked || aniLoading) return
    if (!force && aniFetchedAt.current > 0 && Date.now() - aniFetchedAt.current < 2 * 60_000) return
    setAniLoading(true)
    setAniErr(null)
    const request = ++aniRequest.current
    const req = window.api.notifications(1, { quick: true, reset: false, perPage: 15 })
    req
      .then(r => {
        if (request !== aniRequest.current) return
        if (r) {
          setAniItems(r.items)
          setAniUnread(r.unread)
          aniFetchedAt.current = Date.now()
        } else {
          setAniItems([])
        }
      })
      .catch(e => {
        if (request === aniRequest.current) setAniErr(String(e?.message ?? 'AniList bildirimleri yüklenemedi.'))
      })
      .finally(() => {
        if (request === aniRequest.current) setAniLoading(false)
      })
  }

  // Refresh active tab content whenever the dropdown opens
  useEffect(() => {
    if (!open) return
    if (tab === 'news' && !news.length) {
      let live = true
      setNewsLoading(true)
      fetchNews(true)
        .then(list => { if (live) setNews(list) }, () => {})
        .finally(() => { if (live) setNewsLoading(false) })
      return () => {
        live = false
        setNewsLoading(false)
      }
    }
    if (tab === 'anilist' && linked) {
      loadAniListQuick(false)
    }
  }, [open, tab, linked])

  void tick
  const newsUnread = newsEnabled ? unreadNewsCount(news) : 0
  const total = (linked ? aniUnread : 0) + newsUnread + mal.unreadCount

  const markAll = () => {
    if (newsEnabled && news.length) markAllNewsRead(news)
    if (mal.unreadCount > 0) mal.markAllRead()
    if (linked && aniUnread > 0) {
      const request = ++aniRequest.current
      setAniLoading(true)
      setAniErr(null)
      window.api.notifications(1, { quick: true, reset: true, perPage: 15 })
        .then(r => {
          if (request !== aniRequest.current) return
          if (r) {
            setAniItems(r.items)
            aniFetchedAt.current = Date.now()
            window.dispatchEvent(new Event('anisaki:notifsread'))
          }
        })
        .catch(e => {
          if (request === aniRequest.current) setAniErr(String(e?.message ?? 'AniList bildirimleri güncellenemedi.'))
        })
        .finally(() => {
          if (request === aniRequest.current) setAniLoading(false)
        })
    }
  }

  return (
    <div className="notif-wrap" ref={ref}>
      <button
        className={'iconbtn bell' + (open || route.name === 'notifications' || route.name === 'news' ? ' on' : '')}
        onClick={toggleOpen}
        aria-expanded={open}
        aria-label="Bildirimler"
        title="Bildirimler ve haberler"
      >
        <Ic d={P.bell} />
        {total > 0 && <span className="badge">{total > 99 ? '99+' : total}</span>}
      </button>

      {open &&
        createPortal(
          <>
            <div
              className="notif-backdrop"
              onMouseDown={() => setOpen(false)}
              onWheel={e => e.stopPropagation()}
            />
            <div
              ref={popRef}
              className="notif-pop"
              style={{ top: pos.top, right: pos.right }}
              role="dialog"
              aria-label="Bildirimler ve anime haberleri"
              onMouseDown={e => e.stopPropagation()}
            >
          <div className="notif-tabs" role="tablist">
            {newsEnabled && <button role="tab" aria-selected={tab === 'news'} onClick={() => setTab('news')}>
              Haberler
              {newsUnread > 0 && <span className="notif-tab-badge">{newsUnread}</span>}
            </button>}
            {linked && <button role="tab" aria-selected={tab === 'anilist'} onClick={() => setTab('anilist')}>
              AniList
              {aniUnread > 0 && <span className="notif-tab-badge">{aniUnread}</span>}
            </button>}
            {mal.linked && (
              <button role="tab" aria-selected={tab === 'mal'} onClick={() => setTab('mal')}>
                MyAnimeList
                {mal.unreadCount > 0 && <span className="notif-tab-badge">{mal.unreadCount > 99 ? '99+' : mal.unreadCount}</span>}
              </button>
            )}
          </div>

          <div className="notif-bar">
            <button
              className="notif-bar-btn"
              onClick={markAll}
              disabled={total === 0}
            >
              TÜMÜNÜ OKUNDU İŞARETLE
            </button>
            <button
              className="notif-bar-go"
              onClick={() => {
                setOpen(false)
                go({ name: 'notifications', tab })
              }}
            >
              Sayfaya git <Ic d={P.right} size={14} />
            </button>
          </div>

          <div className="notif-scroll">
            {tab === 'news' && (
              <>
                {newsLoading && !news.length && (
                  <div className="notif-empty"><div className="spinner sm" /></div>
                )}
                {!newsLoading && !news.length && (
                  <div className="notif-empty">
                    <p>Haberler yüklenemedi.</p>
                    <button
                      className="btn sm ghost"
                      onClick={() => {
                        setNewsLoading(true)
                        fetchNews(true).then(setNews).finally(() => setNewsLoading(false))
                      }}
                    >
                      Tekrar dene
                    </button>
                  </div>
                )}
                {news.slice(0, 15).map((item, idx) => {
                  const unread = isNewsUnread(item, idx)
                  return (
                    <button
                      key={item.id}
                      className={'notif-row' + (unread ? ' unread' : '')}
                      data-news-id={item.id}
                      onClick={() => {
                        markNewsRead(item.id)
                        setOpen(false)
                        fromBell.current = item.id
                        openedFrom.current = routeKey(route)
                        go({ name: 'news', id: item.id, article: item })
                      }}
                    >
                      <span className="notif-row-img">
                        {item.thumb || item.image ? (
                          <img src={item.thumb ?? item.image!} alt="" width={54} height={54} />
                        ) : (
                          <Ic d={P.bell} size={18} />
                        )}
                      </span>
                      <span className="notif-row-txt">
                        <strong>{item.title}</strong>
                        <small>
                          <span className="notif-row-cat">{item.category}</span>
                          {' · '}
                          {timeAgo(item.date)}
                        </small>
                      </span>
                      {unread && <span className="notif-dot" aria-label="Okunmadı" />}
                    </button>
                  )
                })}
              </>
            )}

            {tab === 'mal' && (
              <>
                {!mal.items.length && (
                  <div className="notif-empty">
                    {mal.loading ? <div className="spinner sm" /> : mal.failed
                      ? 'MyAnimeList bildirimleri yüklenemedi.'
                      : 'Hiç MyAnimeList bildirimi yok.'}
                  </div>
                )}
                {mal.items.slice(0, 15).map(n => (
                  <button
                    key={n.id}
                    className={'notif-row' + (mal.isUnread(n.id) ? ' unread' : '')}
                    onClick={() => {
                      mal.markRead(n.id)
                      setOpen(false)
                      go({ name: 'anime', id: n.aniId, ep: n.episode })
                    }}
                  >
                    <span className="notif-row-img">
                      {n.cover ? <img src={n.cover} alt="" width={54} height={54} /> : <Ic d={P.bell} size={18} />}
                    </span>
                    <span className="notif-row-txt">
                      <strong>{n.title}</strong>
                      <small>{n.episode}. bölüm yayınlandı · {timeAgo(n.airingAt)}</small>
                    </span>
                    {mal.isUnread(n.id) && <span className="notif-dot" aria-label="Okunmadı" />}
                  </button>
                ))}
              </>
            )}

            {tab === 'anilist' && (
              <>
                {!linked && (
                  <div className="notif-empty">
                    <p>AniList bildirimleri için hesabını bağla.</p>
                    <button
                      className="btn sm"
                      onClick={() => {
                        setOpen(false)
                        go({ name: 'settings', tab: 'general' })
                      }}
                    >
                      Hesap bağla
                    </button>
                  </div>
                )}
                {linked && aniLoading && !aniItems?.length && (
                  <div className="notif-empty"><div className="spinner sm" /></div>
                )}
                {linked && aniErr && !aniItems?.length && (
                  <div className="notif-empty">
                    <p>{aniErr === 'offline' ? 'Çevrimdışı' : aniErr}</p>
                    <button className="btn sm ghost" onClick={() => loadAniListQuick(true)}>
                      Tekrar dene
                    </button>
                  </div>
                )}
                {linked && !aniLoading && !aniErr && aniItems && aniItems.length === 0 && (
                  <div className="notif-empty">Hiç AniList bildirimi yok.</div>
                )}
                {linked && aniItems?.slice(0, 15).map(n => (
                  <button
                    key={n.id}
                    className="notif-row"
                    disabled={!n.anime}
                    onClick={() => {
                      if (!n.anime) return
                      setOpen(false)
                      go({ name: 'anime', id: n.anime.id, ...(n.kind === 'AIRING' && n.episode ? { ep: n.episode } : {}) })
                    }}
                  >
                    <span className={'notif-row-img' + (!n.anime && n.user?.avatar ? ' round' : '')}>
                      {n.anime ? (
                        <img src={n.anime.cover} alt="" width={54} height={54} />
                      ) : n.user?.avatar ? (
                        <img src={n.user.avatar} alt="" width={54} height={54} />
                      ) : (
                        <Ic d={P.bell} size={18} />
                      )}
                    </span>
                    <span className="notif-row-txt">
                      <strong>{n.anime ? n.anime.title : n.text}</strong>
                      <small>{n.anime ? `${n.text} · ${timeAgo(n.at)}` : timeAgo(n.at)}</small>
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>
            </div>
          </>,
          document.body
        )}
    </div>
  )
}

/** A profile with no AniList account keeps its list only on this computer: say so once (can be silenced). */
function AccountWarning() {
  const { settings, setSettings, go } = useStore()
  const [hidden, setHidden] = useState(false)
  if (!settings || hidden || settings.noAccountWarn) return null
  const p = settings.profiles.find(x => x.id === settings.activeProfile)
  if (!p || p.anilist || p.mal) return null
  return (
    <div className="acct-warn" role="status">
      <Ic d={P.info} size={18} />
      <span>Bu profile AniList ya da MyAnimeList hesabı bağlı değil. İzleme ilerlemen yalnızca bu cihazda tutuluyor, uygulama silinirse kaybolabilir.</span>
      <button className="btn sm" onClick={() => go({ name: 'settings', tab: 'general' })}>Hesap bağla</button>
      <button className="btn ghost sm" onClick={() => setHidden(true)}>Kapat</button>
      <button className="btn ghost sm" onClick={async () => setSettings(await window.api.setSettings({ noAccountWarn: true }))}>Bir daha uyarma</button>
    </div>
  )
}

// Search history: kept by the app (the browser's own autofill list is off), newest first
const HKEY = 'anisaki:searchHistory'
const readHistory = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(HKEY) ?? '[]')
  } catch {
    return []
  }
}
const writeHistory = (h: string[]) => {
  try {
    localStorage.setItem(HKEY, JSON.stringify(h.slice(0, 8)))
  } catch {}
}

function Shell() {
  const { route: requestedRoute, go: navigate, back, forward, canBack, canForward, play, settings } = useStore()
  const online = useOnline()
  const downloadedAnime = useOfflineLibrary(!online || isOfflineLibrary(requestedRoute))
  const [downloadsReady, setDownloadsReady] = useState(false)
  const offlineDefault = downloadedAnime.length ? OFFLINE_LIBRARY_ROUTE : DOWNLOADS_ROUTE
  const route = online || !canDownload() || canOpenOffline(requestedRoute) ? requestedRoute : offlineDefault
  const go = (next: Route) => {
    if (isOnline() || !canDownload() || canOpenOffline(next)) navigate(next)
    else if (downloadsReady && routeKey(route) !== routeKey(offlineDefault)) navigate(offlineDefault)
  }
  useEffect(() => {
    if (downloadsReady && route !== requestedRoute) navigate(route)
  }, [downloadsReady, route, requestedRoute, navigate])
  const profile = settings?.profiles.find(p => p.id === settings.activeProfile)
  const aniAccountKey = `${profile?.id ?? ''}:${profile?.anilist?.userId ?? ''}`
  const [q, setQ] = useState('')
  const [history, setHistory] = useState<string[]>(readHistory)
  const [histOpen, setHistOpen] = useState(false)
  const remember = (v: string) => {
    const t = v.trim()
    if (t.length < 2) return
    const h = [t, ...history.filter(x => x.toLowerCase() !== t.toLowerCase())].slice(0, 8)
    setHistory(h)
    writeHistory(h)
  }
  const forget = (v: string | null) => {
    const h = v == null ? [] : history.filter(x => x !== v)
    setHistory(h)
    writeHistory(h)
  }
  // The top bar is see-through over the home banner and turns solid once the page scrolls.
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => setScrolled(false), [route])
  const timer = useRef<number>(0)
  useEffect(() => {
    if (online) return
    clearTimeout(timer.current)
    setHistOpen(false)
  }, [online])

  // Typing here drives Keşfet's search: the first pause opens Keşfet, after that the open page just
  // follows the text (it used to reopen Keşfet and take the cursor away mid-word).
  const search = (v: string, now = false) => {
    setQ(v)
    clearTimeout(timer.current)
    if (route.name === 'discover') return void window.dispatchEvent(new CustomEvent('anisaki:search', { detail: v.trim() }))
    const run = () => {
      if (v.trim().length >= 2) go({ name: 'discover', f: { search: v.trim() } })
    }
    if (now) run()
    else timer.current = window.setTimeout(run, 500)
  }

  // Ctrl+K (or /) jumps to the search box from anywhere.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!isOnline()) return
      const typing = (e.target as HTMLElement)?.closest?.('input, textarea, select')
      if ((e.ctrlKey && e.key.toLowerCase() === 'k') || (e.key === '/' && !typing)) {
        e.preventDefault()
        document.getElementById('search')?.focus()
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  // Keşfet's own search box writes back here, so both boxes always show the same text.
  useEffect(() => {
    const h = (e: Event) => setQ((e as CustomEvent<string>).detail)
    window.addEventListener('anisaki:dsearch', h)
    return () => window.removeEventListener('anisaki:dsearch', h)
  }, [])

  // Torrent engine warm-up a few seconds after start (DHT ready before the first click); torrentWarm skips it
  // when episodes can't play over torrent (debrid only), so those users never join the swarm.
  useEffect(() => {
    const t = setTimeout(() => { if (isOnline()) void window.api.torrentWarm?.() }, 5000)
    return () => clearTimeout(t)
  }, [])

  // Offline downloads queue and progress listener
  useEffect(() => {
    void initDownloads().catch(e => console.warn('Downloads init:', e)).finally(() => setDownloadsReady(true))
  }, [])

  // Back online, send the queued progress and run a full sync.
  useEffect(() => {
    initNet()
    const sync = async () => {
      await window.api.flushPending?.().catch(() => {})
      void window.api.autoSync?.(true)
    }
    const connected = () => {
      void sync()
      void refreshCalendar().catch(() => {})
    }
    if (isOnline()) connected()
    return onOnlineChange(on => { if (on) connected() })
  }, [])

  // Automatic silent AniList / MAL sync on startup, profile switch, and returning to the app
  useEffect(() => {
    if (!settings) return
    void window.api.autoSync?.()
    const onShow = () => {
      if (document.visibilityState === 'visible') void window.api.autoSync?.()
    }
    const onFocus = () => {
      void window.api.flushPending?.().catch(() => {})
      void window.api.autoSync?.()
    }
    document.addEventListener('visibilitychange', onShow)
    window.addEventListener('focus', onFocus)
    return () => {
      document.removeEventListener('visibilitychange', onShow)
      window.removeEventListener('focus', onFocus)
    }
  }, [settings?.activeProfile])

  // Clear the box; leave the search results page if that's where we are.
  const clearSearch = () => {
    clearTimeout(timer.current)
    setQ('')
    if (route.name === 'discover') window.dispatchEvent(new CustomEvent('anisaki:search', { detail: '' }))
  }

  let page
  switch (route.name) {
    case 'home': page = <Home />; break
    case 'discover': page = <Discover key={JSON.stringify(route.f ?? {})} initial={route.f ?? {}} />; break
    case 'anime': page = <AnimeDetail key={route.id + ':' + (route.ep ?? '')} id={route.id} autoEp={route.ep} rnd={route.rnd} />; break
    case 'calendar': page = <Calendar />; break
    case 'notifications': page = <Notifications key={aniAccountKey + ':' + (route.tab ?? '')} initialTab={route.tab} />; break
    case 'news': page = <NewsArticle key={route.id} id={route.id} initial={route.article} />; break
    case 'library': page = <Library />; break
    case 'downloads': page = isOfflineLibrary(route) ? <OfflineLibrary anime={downloadedAnime} /> : <Downloads />; break
    case 'settings': page = <Settings key={route.tab ?? ''} tab={route.tab} />; break
  }
  const libCount = settings ? Object.keys(settings.library).length : 0
  // Android TV: a left icon rail instead of the top bar (components/tv/TvRail.tsx); desktop and phone keep the bar
  const tv = onTv()
  // the page shown, for the phone / TV Back key (mobile/src/api.ts) and the remote's starting point
  useEffect(() => void (document.body.dataset.route = route.name), [route.name])

  return (
    <div className={'shell' + (route.name === 'home' ? ' over' : '') + (scrolled ? ' scrolled' : '')}>
      <OfflineBanner />
      {tv ? (
        <TvRail bell={online && <Bell key={aniAccountKey} accountKey={aniAccountKey} />} profile={<ProfileMenu />} />
      ) : (
      <header className="topbar" data-tauri-drag-region>
        <div className="navarrows">
          <button className="iconbtn" onClick={back} disabled={!canBack} aria-label="Geri" title="Geri (fare geri tuşu)"><Ic d={P.left} /></button>
          <button className="iconbtn" onClick={forward} disabled={!canForward} aria-label="İleri" title="İleri"><Ic d={P.right} /></button>
        </div>
        <button className="logo" onClick={() => go(online ? { name: 'home' } : offlineDefault)}>
          <span className="seal" lang="ja" aria-hidden="true">咲</span>
          <span>Anisaki</span>
        </button>
        <nav className="topnav">
          {(online ? NAV.filter(n => n.route.name !== 'downloads' || canDownload()) : OFFLINE_NAV).map(n => (
            <button key={n.label} aria-label={n.label} title={n.label} aria-current={route.name === n.route.name && isOfflineLibrary(route) === isOfflineLibrary(n.route)} onClick={() => go(n.route)}>
              <Ic d={n.icon} size={16} />
              <span className="topnav-label">{n.label}</span>
              {n.route.name === 'library' && libCount > 0 && <span className="count">{libCount}</span>}
            </button>
          ))}
        </nav>
        <div className="drag-space" data-tauri-drag-region />
        {online && <div className="searchbox">
          <Ic d={P.search} size={16} />
          <input
            id="search"
            autoComplete="off"
            spellCheck={false}
            value={q}
            onChange={e => search(e.target.value)}
            onFocus={() => setHistOpen(true)}
            // a search is remembered when it is finished: Enter, or leaving the box (not every pause while typing)
            onBlur={() => (remember(q), setTimeout(() => setHistOpen(false), 150))}
            onKeyDown={e => (e.key === 'Enter' ? (search(q, true), remember(q), setHistOpen(false), e.currentTarget.blur()) : e.key === 'Escape' && (q ? (e.preventDefault(), clearSearch()) : setHistOpen(false)))}
            placeholder="Anime ara…"
          />
          {histOpen && !q && history.length > 0 && (
            <div className="shist" onMouseDown={e => e.preventDefault()}>
              <div className="shist-head">
                <span>Son aramalar</span>
                <button onClick={() => forget(null)}>Tümünü temizle</button>
              </div>
              {history.map(h => (
                <div key={h} className="shist-row">
                  <button className="shist-item" onClick={() => { search(h, true); remember(h); setHistOpen(false) }}>
                    <Ic d={P.clock} size={14} /> <span>{h}</span>
                  </button>
                  <button className="shist-x" onClick={() => forget(h)} aria-label={h + ' aramasını sil'} title="Sil"><Ic d={P.x} size={13} /></button>
                </div>
              ))}
            </div>
          )}
          {!q && <kbd className="kbd">Ctrl K</kbd>}
          {q && (
            <button className="search-clear" onClick={clearSearch} aria-label="Aramayı temizle" title="Temizle (Esc)">
              <Ic d={P.x} size={14} sw={2.4} />
            </button>
          )}
        </div>}
        <button className={'iconbtn' + (route.name === 'settings' ? ' on' : '')} onClick={() => go({ name: 'settings' })} aria-label="Ayarlar" title="Ayarlar">
          <Ic d={P.gear} />
        </button>
        {online && <Bell key={aniAccountKey} accountKey={aniAccountKey} />}
        <ProfileMenu />
        <WindowControls />
      </header>
      )}
      <main className="content" onScroll={e => setScrolled(e.currentTarget.scrollTop > 40)}>
        {route.name === 'home' && <AccountWarning />}
        <ErrorBoundary key={route.name === 'discover' ? 'discover:' + JSON.stringify(route.f ?? {}) : routeKey(route)} scope="page" onHome={() => go({ name: 'home' })}>
          <Suspense fallback={null}>{page}</Suspense>
        </ErrorBoundary>
      </main>
      {play && <Player req={play} />}
    </div>
  )
}

export function App() {
  // The transparent overlay window (controls over embedded mpv) loads this same bundle with #overlay.
  if (location.hash === '#overlay') return <ErrorBoundary scope="overlay"><OverlayRoot /></ErrorBoundary>
  return <MainApp />
}

/** AniList asked to slow down (or is unreachable): a countdown, then everything that waited carries on by itself. */
function AniListWait() {
  const online = useOnline()
  const [w, setW] = useState<{ until: number; why: string } | null>(null)
  const [, tick] = useState(0)
  useEffect(() => {
    if (!online) setW(null)
  }, [online])
  useEffect(() => {
    const h = (e: Event) => setW((e as CustomEvent<{ until: number; why: string }>).detail)
    window.addEventListener('anisaki:ratelimit', h)
    return () => window.removeEventListener('anisaki:ratelimit', h)
  }, [])
  useEffect(() => {
    if (!w) return
    const t = setInterval(() => (Date.now() >= w.until ? setW(null) : tick(x => x + 1)), 250)
    return () => clearInterval(t)
  }, [w])
  if (!online || !w) return null
  const s = Math.max(0, Math.ceil((w.until - Date.now()) / 1000))
  return (
    <div className="alwait" role="status">
      <div className="spinner sm" />
      <span>{w.why === 'limit' ? 'AniList çok sık istek aldı, kısa bir ara istiyor.' : 'AniList’e şu an ulaşılamıyor.'} <b>{s} sn</b> sonra kendiliğinden tekrar denenecek.</span>
      <button className="btn ghost sm" onClick={() => (aniCancelWaiting(), setW(null))} title="Bekleyen yüklemeleri bırak">İptal</button>
    </div>
  )
}

/** "Yeni sürüm var": install now (PC: the installer runs and the app closes; Android: its installer opens) or later */
function UpdatePrompt({ rel, onClose }: { rel: Release; onClose: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose()
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [busy])
  const go = async () => {
    setBusy('Yeni sürüm indiriliyor…')
    let unlisten: (() => void) | undefined
    try {
      unlisten = await listen<number>('update:progress', e => {
        if (typeof e.payload === 'number') setBusy(`Yeni sürüm indiriliyor… %${e.payload}`)
      }).catch(() => undefined)
      await installUpdate(rel)
      setBusy('Kurulum başladı.')
    } catch (e: any) {
      setBusy(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
      setTimeout(() => setBusy(null), 4000)
    } finally {
      unlisten?.()
    }
  }
  return (
    <div className="modal-back updateask" onClick={() => !busy && onClose()}>
      <div className="dialog" onClick={e => e.stopPropagation()}>
        <h2>Yeni sürüm var: Anisaki {rel.version}</h2>
        {rel.notes && <p className="muted">{rel.notes}</p>}
        {busy ? <p>{busy}</p> : (
          <div className="row">
            <button className="btn primary" data-tv-start onClick={go}>Şimdi güncelle</button>
            <button className="btn ghost" onClick={onClose}>Sonra</button>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * TV sign-in: a QR code for the phone (the TV has no browser to sign in with). The phone opens AniList's /
 * MyAnimeList's page and the sign-in comes back to this TV over the home network. Back / Vazgeç cancels.
 */
function LoginQr() {
  const [q, setQ] = useState<{ url: string; service: string } | null>(null)
  useEffect(() => onLoginQr(setQ), [])
  // Back on the remote (sent as Escape) cancels the sign-in
  useEffect(() => {
    if (!q) return
    const k = (e: KeyboardEvent) => e.key === 'Escape' && void window.api.aniListCancel()
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [q])
  const cells = useMemo(() => {
    if (!q) return null
    const c = qrcode(0, 'M')
    c.addData(q.url)
    c.make()
    const n = c.getModuleCount()
    let d = ''
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (c.isDark(y, x)) d += `M${x},${y}h1v1h-1z`
    return { n, d }
  }, [q])
  if (!q || !cells) return null
  return (
    <div className="modal-back loginqr" onClick={() => void window.api.aniListCancel()}>
      <div className="dialog" onClick={e => e.stopPropagation()}>
        <h2>{q.service} ile bağla</h2>
        <svg viewBox={`-2 -2 ${cells.n + 4} ${cells.n + 4}`} width="300" height="300" shapeRendering="crispEdges" role="img" aria-label="Giriş QR kodu">
          <rect x="-2" y="-2" width={cells.n + 4} height={cells.n + 4} fill="#fff" />
          <path d={cells.d} fill="#000" />
        </svg>
        <p>Telefonunun kamerasıyla okut, {q.service} hesabınla giriş yap. Giriş bitince bu TV kendiliğinden bağlanır.</p>
        <p className="muted">Telefon bu TV ile aynı Wi-Fi ağında olmalı.</p>
        <button className="btn" data-tv-start onClick={() => void window.api.aniListCancel()}>Vazgeç</button>
      </div>
    </div>
  )
}

/** Black under the full-size player (the controls are their own window and can trail a fast drag). */
function PlayerCover() {
  const [on, setOn] = useState(false)
  const [l, setL] = useState<PlayerLoading | null>(null)
  useEffect(() => window.api.onPlayerCover(setOn), [])
  useEffect(() => window.api.onLoadingInfo?.(setL) ?? undefined, [])
  // While the source is found the cover shows the opening screen too: the player's controls window (which
  // draws it) is hidden while the app is dragged, and the window showed plain black meanwhile.
  return on ? (
    <div className="pcover">
      {l && (
        <>
          {l.backdrop && <div className="opening-bg" style={{ backgroundImage: `url(${l.backdrop})` }} />}
          <div className="opening-shade" />
          <div className="opening-mid">
            <h1>{l.title}</h1>
            {l.subtitle && <p>{l.subtitle}</p>}
            <div className="opening-status"><div className="spinner sm" /></div>
          </div>
        </>
      )}
    </div>
  ) : null
}

/**
 * "Kim izliyor?": with more than one profile the app opens on a profile picker (like a streaming app),
 * unless Ayarlar → Profiller names a profile to open with. Once per start of the app.
 */
let profileAsked = false
function ProfileGate() {
  const { settings, setSettings } = useStore()
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  // the tile the remote is on (ring: a class, so it shows even before the window has the focus)
  const [ring, setRing] = useState<string | null>(null)
  // the remote (and the keyboard) start on the profile used last
  useEffect(() => {
    if (!open) return
    // tried a few times: right after the app starts the page itself may not have the focus yet (TV)
    const ts = [50, 400, 1200, 2500].map(ms => setTimeout(() => {
      if (box.current?.contains(document.activeElement)) return
      ;(box.current?.querySelector<HTMLElement>('[data-last]') ?? box.current?.querySelector<HTMLElement>('button'))?.focus()
    }, ms))
    return () => ts.forEach(clearTimeout)
  }, [open])
  useEffect(() => {
    if (!settings || profileAsked) return
    profileAsked = true
    if (settings.profiles.length < 2) return
    const start = settings.profiles.find(p => p.id === settings.startProfile)
    if (!start) return setOpen(true)
    if (start.id !== settings.activeProfile) window.api.switchProfile(start.id).then(setSettings)
  }, [settings])
  if (!open || !settings) return null
  const pick = async (id: string) => {
    if (id !== settings.activeProfile) setSettings(await window.api.switchProfile(id))
    setOpen(false)
  }
  return (
    <div className="whopick" role="dialog" aria-label="Profil seç" ref={box}>
      <h1>Kim izliyor?</h1>
      <div className="whopick-row">
        {settings.profiles.map(p => (
          <button
            key={p.id}
            className={'whopick-p' + ((ring ?? settings.activeProfile) === p.id ? ' tv-focus' : '')}
            onFocus={() => setRing(p.id)}
            onClick={() => pick(p.id)}
            data-last={p.id === settings.activeProfile || undefined}
          >
            <div className="pavatar">{pic(p) ? <img src={pic(p)!} alt="" /> : <span>{p.name[0]?.toUpperCase()}</span>}</div>
            <span>{p.name}</span>
          </button>
        ))}
      </div>
      <small>Her açılışta sormasın istersen: Ayarlar → Profiller ve hesaplar → “Uygulama açılınca”</small>
    </div>
  )
}

interface ToastItem extends ToastPayload {
  id: number
  kind: ToastKind
  closing?: boolean
}

function inferToastKind(text: string): ToastKind {
  const low = text.toLowerCase()
  const trLow = text.toLocaleLowerCase('tr')
  return /kaydedilemedi|hata|başarısız|failed|error/.test(low) || /kaydedilemedi|hata|başarısız/.test(trLow) ? 'error' : 'info'
}

function ToastIcon({ kind }: { kind: ToastKind }) {
  return (
    <span className={`toast-ico ${kind}`} aria-hidden="true">
      {kind === 'success' ? (
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.5 8.4 6.5 11.4 12.5 4.8" />
        </svg>
      ) : kind === 'error' ? (
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 4.2v4.4" />
          <circle cx="8" cy="11.6" r="1.05" fill="currentColor" stroke="none" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="4.5" r="1.05" fill="currentColor" stroke="none" />
          <path d="M8 7.3v4.5" />
        </svg>
      )}
    </span>
  )
}

function MainApp() {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const toastId = useRef(0)
  const toastTimers = useRef<Map<number, { timer: number | null; remaining: number; startedAt: number }>>(null!)
  const exitTimers = useRef<Map<number, number>>(null!)
  if (!toastTimers.current) toastTimers.current = new Map()
  if (!exitTimers.current) exitTimers.current = new Map()

  const clearToastTimers = (id: number) => {
    const entry = toastTimers.current.get(id)
    if (entry) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      toastTimers.current.delete(id)
    }
    const exit = exitTimers.current.get(id)
    if (exit !== undefined) {
      clearTimeout(exit)
      exitTimers.current.delete(id)
    }
  }
  const dismissToast = (id: number) => {
    const entry = toastTimers.current.get(id)
    if (entry) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      toastTimers.current.delete(id)
    }
    if (exitTimers.current.has(id)) return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setToasts(prev => prev.filter(x => x.id !== id))
      return
    }
    setToasts(prev => prev.map(x => (x.id === id ? { ...x, closing: true } : x)))
    exitTimers.current.set(
      id,
      window.setTimeout(() => {
        exitTimers.current.delete(id)
        setToasts(prev => prev.filter(x => x.id !== id))
      }, 180)
    )
  }
  const pauseToast = (id: number) => {
    const entry = toastTimers.current.get(id)
    if (!entry || entry.timer === null) return
    clearTimeout(entry.timer)
    entry.timer = null
    entry.remaining = Math.max(300, entry.remaining - (Date.now() - entry.startedAt))
  }
  const resumeToast = (id: number) => {
    const entry = toastTimers.current.get(id)
    if (!entry || entry.timer !== null) return
    entry.startedAt = Date.now()
    entry.timer = window.setTimeout(() => dismissToast(id), entry.remaining)
  }

  const showRef = useRef<((input: ToastInput, kind?: ToastKind) => void) | null>(null)
  if (!showRef.current) {
    showRef.current = (input: ToastInput, kind?: ToastKind) => {
      const title = typeof input === 'string' ? input : input.title
      const detail = typeof input === 'string' ? undefined : input.detail
      const action = typeof input === 'string' ? undefined : input.action
      if (!title && !detail) return
      const resolvedKind: ToastKind =
        typeof input === 'string'
          ? (kind ?? inferToastKind(input))
          : (input.kind ?? kind ?? inferToastKind(detail ? `${title} ${detail}` : title))
      const id = ++toastId.current
      const duration = resolvedKind === 'error' ? 6000 : 3500
      toastTimers.current.set(id, {
        remaining: duration,
        startedAt: Date.now(),
        timer: window.setTimeout(() => dismissToast(id), duration)
      })
      setToasts(prev => {
        const next: ToastItem[] = [...prev, { id, kind: resolvedKind, title, detail, action }]
        if (next.length > 3) {
          for (const dropped of next.slice(0, next.length - 3)) clearToastTimers(dropped.id)
          return next.slice(-3)
        }
        return next
      })
    }
  }
  const show = showRef.current

  useEffect(() => window.api.onToast(show), [])
  useEffect(
    () => () => {
      for (const entry of toastTimers.current.values()) if (entry.timer !== null) clearTimeout(entry.timer)
      for (const t of exitTimers.current.values()) clearTimeout(t)
      toastTimers.current.clear()
      exitTimers.current.clear()
    },
    []
  )
  // a new version: asked once at start, in a window with "Şimdi güncelle" (also in Ayarlar → Sürüm ve güncellemeler)
  const [release, setRelease] = useState<Release | null>(null)
  useEffect(() => {
    if (!updatesOn()) return
    const t = setTimeout(() => checkUpdate().then(r => r && setRelease(r), () => {}), 8000)
    return () => clearTimeout(t)
  }, [])
  // AniList rate limit: requests wait instead of failing; say why things pause
  return (
    <StoreProvider onToast={show}>
      <Shell />
      <ProfileGate />
      <AniListWait />
      <PlayerCover />
      <LoginQr />
      {release && <UpdatePrompt rel={release} onClose={() => setRelease(null)} />}
      {toasts.length > 0 && (
        <div className="toast-stack" aria-live="polite">
          {toasts.map(item => (
            <div
              key={item.id}
              role={item.kind === 'error' ? 'alert' : 'status'}
              className={`toast toast-${item.kind}${item.detail ? ' has-detail' : ''}${item.closing ? ' out' : ''}`}
              onMouseEnter={() => pauseToast(item.id)}
              onMouseLeave={() => resumeToast(item.id)}
            >
              <ToastIcon kind={item.kind} />
              <div className="toast-body">
                <div className="toast-title">{item.title}</div>
                {item.detail && <div className="toast-detail">{item.detail}</div>}
                {item.action && (
                  <button
                    type="button"
                    className="toast-action"
                    onFocus={() => pauseToast(item.id)}
                    onBlur={() => resumeToast(item.id)}
                    disabled={item.closing}
                    onClick={() => {
                      try {
                        item.action?.onClick()
                      } finally {
                        dismissToast(item.id)
                      }
                    }}
                  >
                    {item.action.label}
                  </button>
                )}
              </div>
              <button type="button" className="toast-close" aria-label="Kapat" onClick={() => dismissToast(item.id)}>
                <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      )}
    </StoreProvider>
  )
}
