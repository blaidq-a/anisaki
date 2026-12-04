import { useEffect, useRef, useState } from 'react'
import { timeAgo, type AniNotification } from '../lib/anilist'
import { useMalNotifs, visibleNotificationTabs } from '../lib/malNotifs'
import {
  fetchNews,
  getCachedNews,
  isNewsUnread,
  markAllNewsRead,
  markNewsRead,
  unreadNewsCount,
  type NewsItem
} from '../lib/news'
import { Ic, P } from '../components/ui'
import { useStore, type Route } from '../store'

type NotificationTab = NonNullable<Extract<Route, { name: 'notifications' }>['tab']>

/** Bildirimler & Anime Haberleri hub: full page reached via "Sayfaya git" in the Bell popover. */
export function Notifications({ initialTab }: { initialTab?: NotificationTab }) {
  const { settings } = useStore()
  const tabs = visibleNotificationTabs(settings)
  if (!tabs.length) return null
  return <NotificationFeed initialTab={initialTab} tabs={tabs} />
}

function NotificationFeed({ initialTab, tabs }: { initialTab?: NotificationTab; tabs: NotificationTab[] }) {
  const { go } = useStore()
  const mal = useMalNotifs()
  const [selectedTab, setTab] = useState(initialTab ?? tabs[0])
  const tab = tabs.includes(selectedTab) ? selectedTab : tabs[0]
  const newsEnabled = tabs.includes('news')

  // Anime news state
  const [news, setNews] = useState<NewsItem[] | null>(() => {
    const c = getCachedNews()
    return c.length ? c : null
  })
  const [newsErr, setNewsErr] = useState<string | null>(null)
  const [newsTick, setNewsTick] = useState(0)

  // AniList notifications state
  const [items, setItems] = useState<AniNotification[] | null>(null)
  const [none, setNone] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const [hasNext, setHasNext] = useState(false)
  const aniRequest = useRef(0)

  const loadNews = (force = false) => {
    setNewsErr(null)
    fetchNews(force).then(
      list => {
        setNews(list)
        if (!list.length) setNewsErr('Anime haberleri şu an yüklenemedi.')
      },
      e => setNewsErr(String(e?.message ?? e))
    )
  }

  const loadAniList = (p: number) => {
    const request = ++aniRequest.current
    setErr(null)
    return window.api.notifications(p, { quick: true, reset: p === 1, perPage: 30 }).then(
      r => {
        if (request !== aniRequest.current) return
        if (!r) return setNone(true)
        setItems(x => (p === 1 ? r.items : [...(x ?? []), ...r.items]))
        setHasNext(r.hasNext)
        setPage(p)
        if (p === 1) window.dispatchEvent(new Event('anisaki:notifsread'))
      },
      e => {
        if (request === aniRequest.current) setErr(String(e?.message ?? e))
      }
    )
  }

  useEffect(() => {
    if (!newsEnabled) return
    loadNews(false)
    const onRead = () => setNewsTick(t => t + 1)
    const onTranslated = () => loadNews(false)
    window.addEventListener('anisaki:newsread', onRead)
    window.addEventListener('anisaki:newstranslated', onTranslated)
    return () => {
      window.removeEventListener('anisaki:newsread', onRead)
      window.removeEventListener('anisaki:newstranslated', onTranslated)
    }
  }, [newsEnabled])

  useEffect(() => {
    if (tab === 'anilist' && items === null && !none) {
      void loadAniList(1)
    }
    return () => { aniRequest.current++ }
  }, [tab])

  const newsUnread = news ? unreadNewsCount(news) : 0
  void newsTick

  return (
    <div className="page notifs">
      <div className="notifs-head">
        <h1>Bildirimler ve Haberler</h1>
        <div className="notifs-head-actions">
          {tab === 'news' && news && newsUnread > 0 && (
            <button className="btn ghost sm" onClick={() => markAllNewsRead(news)}>
              Tümünü okundu işaretle
            </button>
          )}
          {tab === 'news' && (
            <button className="btn ghost sm" onClick={() => loadNews(true)}>
              Yenile
            </button>
          )}
          {tab === 'mal' && mal.unreadCount > 0 && (
            <button className="btn ghost sm" onClick={mal.markAllRead}>
              Tümünü okundu işaretle
            </button>
          )}
        </div>
      </div>

      <div className="notifs-tabs" role="tablist">
        {newsEnabled && <button role="tab" aria-selected={tab === 'news'} onClick={() => setTab('news')}>
          Anime Haberleri
          {newsUnread > 0 && <span className="notifs-pill">{newsUnread}</span>}
        </button>}
        {tabs.includes('anilist') && <button role="tab" aria-selected={tab === 'anilist'} onClick={() => setTab('anilist')}>
          AniList Bildirimleri
        </button>}
        {mal.linked && (
          <button role="tab" aria-selected={tab === 'mal'} onClick={() => setTab('mal')}>
            MyAnimeList
            {mal.unreadCount > 0 && <span className="notifs-pill">{mal.unreadCount}</span>}
          </button>
        )}
      </div>

      {tab === 'news' && (
        <>
          {!news && !newsErr && (
            <div className="state">
              <div className="spinner sm" />
            </div>
          )}
          {newsErr && !news?.length && (
            <div className="state">
              <p>{newsErr}</p>
              <button className="btn" onClick={() => loadNews(true)}>
                Tekrar dene
              </button>
            </div>
          )}
          {news && news.length > 0 && (
            <div className="news-grid">
              {news.map((item, idx) => {
                const unread = isNewsUnread(item, idx)
                return (
                  <button
                    key={item.id}
                    className={'news-card' + (unread ? ' unread' : '')}
                    onClick={() => {
                      markNewsRead(item.id)
                      go({ name: 'news', id: item.id, article: item })
                    }}
                  >
                    <div className="news-card-img">
                      {item.image || item.thumb ? (
                        <img src={item.thumb ?? item.image!} alt="" loading="lazy" />
                      ) : (
                        <span className="news-card-ph">
                          <Ic d={P.bell} size={24} />
                        </span>
                      )}
                      <span className="news-card-cat">{item.category}</span>
                      {unread && <span className="news-card-dot" title="Yeni" />}
                    </div>
                    <div className="news-card-body">
                      <strong>{item.title}</strong>
                      {item.excerpt && <p>{item.excerpt}</p>}
                      <small>
                        {item.source} · {timeAgo(item.date)} · {item.readMin} dk
                      </small>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </>
      )}

      {tab === 'mal' && (
        <>
          {!mal.items.length && (
            <div className="state">
              {mal.loading ? <div className="spinner sm" /> : mal.failed
                ? 'MyAnimeList bildirimleri yüklenemedi.'
                : 'Hiç MyAnimeList bildirimi yok.'}
            </div>
          )}
          <div className="notif-list">
            {mal.items.map(n => (
              <button
                key={n.id}
                className="notif"
                onClick={() => {
                  mal.markRead(n.id)
                  go({ name: 'anime', id: n.aniId, ep: n.episode })
                }}
              >
                {n.cover ? <img src={n.cover} alt="" /> : <span className="notif-ic"><Ic d={P.bell} /></span>}
                <span className="notif-txt">
                  <strong>{n.title}</strong>
                  <span>{n.episode}. bölüm yayınlandı</span>
                  <small>{timeAgo(n.airingAt)}</small>
                </span>
                {mal.isUnread(n.id) && <span className="notif-dot" aria-label="Okunmadı" />}
                <span className="notif-play"><Ic d={P.play} size={16} fill /> İzle</span>
              </button>
            ))}
          </div>
        </>
      )}

      {tab === 'anilist' && (
        <>
          {none && (
            <div className="state">
              <p>AniList bildirimleri bağlı AniList hesabından gelir. Bu profile bağlı hesap yok.</p>
              <button className="btn" onClick={() => go({ name: 'settings', tab: 'general' })}>
                Hesap bağla
              </button>
            </div>
          )}
          {err && (
            <div className="state">
              <p>{err}</p>
              <button className="btn" onClick={() => { setErr(null); void loadAniList(1) }}>
                Tekrar dene
              </button>
            </div>
          )}
          {!items && !none && !err && (
            <div className="state">
              <div className="spinner sm" />
            </div>
          )}
          {items?.length === 0 && <div className="state">Hiç AniList bildirimi yok.</div>}
          <div className="notif-list">
            {items?.map(n => (
              <button
                key={n.id}
                className="notif"
                onClick={() =>
                  n.anime &&
                  go({ name: 'anime', id: n.anime.id, ...(n.kind === 'AIRING' && n.episode ? { ep: n.episode } : {}) })
                }
                disabled={!n.anime}
              >
                {n.anime ? (
                  <img src={n.anime.cover} alt="" />
                ) : n.user?.avatar ? (
                  <img className="round" src={n.user.avatar} alt="" />
                ) : (
                  <span className="notif-ic">
                    <Ic d={P.bell} />
                  </span>
                )}
                <span className="notif-txt">
                  {n.anime && <strong>{n.anime.title}</strong>}
                  <span>{n.text}</span>
                  <small>{timeAgo(n.at)}</small>
                </span>
                {n.kind === 'AIRING' && (
                  <span className="notif-play">
                    <Ic d={P.play} size={16} fill /> İzle
                  </span>
                )}
              </button>
            ))}
          </div>
          {hasNext && (
            <button className="btn ghost" onClick={() => loadAniList(page + 1)}>
              Daha fazla
            </button>
          )}
        </>
      )}
    </div>
  )
}
