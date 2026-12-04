import { useCallback, useEffect, useRef, useState } from 'react'
import { timeAgo } from '../lib/anilist'
import { getUiLang } from '../lib/i18n'
import {
  fetchNews,
  formatNewsDate,
  getCachedNews,
  getOriginalNewsItem,
  guessAnimeQuery,
  loadFullArticle,
  markNewsRead,
  safeHttpUrl,
  translateNewsItem,
  type NewsBlock,
  type NewsItem
} from '../lib/news'
import { Ic, P } from '../components/ui'
import { useStore } from '../store'

/** Full in-app anime news reader: editorial layout, 16:9 artwork, YouTube previews, and 1-click Turkish translation. */
export function NewsArticle({ id, initial }: { id: string; initial?: NewsItem }) {
  const { go, back, canBack, modal, settings } = useStore()
  const [cachedArticle, setCachedArticle] = useState<NewsItem | null>(
    () => getCachedNews().find(x => x.id === id) ?? null
  )
  const selectedArticle = initial ?? cachedArticle
  const summary = selectedArticle?.id === id ? getOriginalNewsItem(selectedArticle) : null
  // MyAnimeList items arrive as a summary: the whole article (pictures, videos) is read from their page
  const [full, setFull] = useState<NewsItem | null>(null)
  useEffect(() => {
    if (!summary) return
    let live = true
    void loadFullArticle(summary).then(f => live && f !== summary && setFull(f))
    return () => {
      live = false
    }
  }, [summary])
  const article = full?.id === id ? full : summary
  const autoTranslate = getUiLang() === 'tr' && settings?.autoTranslateNews === true
  const [all, setAll] = useState<NewsItem[]>(() => getCachedNews())
  const [loading, setLoading] = useState(!article)
  const [tr, setTr] = useState<{ title: string; excerpt: string; blocks: NewsBlock[] } | null>(null)
  const [showTr, setShowTr] = useState(false)
  const [trBusy, setTrBusy] = useState(false)
  const [trErr, setTrErr] = useState<string | null>(null)
  const translationRequest = useRef<object | null>(null)

  useEffect(() => {
    let live = true
    if (initial) markNewsRead(initial.id)
    fetchNews()
      .then(list => {
        if (!live) return
        setAll(list)
        if (!initial) {
          const found = list.find(x => x.id === id) ?? null
          setCachedArticle(found)
          if (found) markNewsRead(found.id)
        }
      })
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [id, initial])

  const translate = useCallback(async (item: NewsItem) => {
    if (translationRequest.current) return
    const request = {}
    translationRequest.current = request
    setTrBusy(true)
    setTrErr(null)
    try {
      const res = await translateNewsItem(item)
      if (translationRequest.current !== request) return
      setTr(res)
      setShowTr(true)
    } catch {
      if (translationRequest.current === request) setTrErr('Çeviri şu an yapılamadı.')
    } finally {
      if (translationRequest.current === request) {
        translationRequest.current = null
        setTrBusy(false)
      }
    }
  }, [])

  useEffect(() => {
    setTr(null)
    setShowTr(false)
    setTrErr(null)
    setTrBusy(false)
    return () => { translationRequest.current = null }
  }, [article])

  useEffect(() => {
    if (article && autoTranslate) void translate(article)
  }, [article, autoTranslate, translate])

  const toggleTranslate = () => {
    if (!article || trBusy) return
    if (tr) setShowTr(!showTr)
    else void translate(article)
  }

  const openYoutube = (videoId: string, title?: string) => {
    modal(
      <div className="dialog trailer" onClick={e => e.stopPropagation()}>
        <div className="trailer-head">
          <strong>{title || 'Video'}</strong>
          <button className="xbtn" onClick={() => modal(null)} aria-label="Kapat">
            <Ic d={P.x} size={18} />
          </button>
        </div>
        <div className="trailer-frame">
          <iframe
            src={`https://www.youtube.com/embed/${videoId}?autoplay=1`}
            title={title || 'YouTube'}
            allow="autoplay; encrypted-media; fullscreen"
            allowFullScreen
          />
        </div>
      </div>
    )
  }

  if (loading && !article) {
    return (
      <div className="page article-page">
        <div className="state">
          <div className="spinner sm" />
        </div>
      </div>
    )
  }

  if (!article) {
    return (
      <div className="page article-page">
        <button className="article-back" onClick={() => go({ name: 'notifications', tab: 'news' })}>
          <Ic d={P.left} size={16} /> Haberler
        </button>
        <div className="state">
          <p>Bu haber bulunamadı veya süresi doldu.</p>
          <button className="btn" onClick={() => go({ name: 'notifications', tab: 'news' })}>
            Tüm haberlere dön
          </button>
        </div>
      </div>
    )
  }

  const shownTitle = showTr && tr ? tr.title : article.title
  const shownExcerpt = showTr && tr ? tr.excerpt : article.excerpt
  const shownBlocks = showTr && tr ? tr.blocks : article.blocks
  const related = all.filter(x => x.id !== article.id).slice(0, 4)
  const searchQuery = guessAnimeQuery(article.title)
  const safeUrl = safeHttpUrl(article.url)
  const safeImage = safeHttpUrl(article.image)
  const safeAvatar = safeHttpUrl(article.authorAvatar)

  return (
    <div className="page article-page">
      <div className="article-wrap">
        <div className="article-topbar">
          <button
            className="article-back"
            onClick={() => (canBack ? back() : go({ name: 'notifications', tab: 'news' }))}
          >
            <Ic d={P.left} size={16} /> Haberler
          </button>
          <div className="article-actions">
            <button
              className={'tchip' + (showTr ? ' on' : '')}
              onClick={toggleTranslate}
              disabled={trBusy}
              title="Haberi Türkçeye çevir"
            >
              {trBusy ? 'Çevriliyor…' : showTr ? 'Orijinali göster' : 'Türkçeye çevir'}
            </button>
            {searchQuery.length >= 3 && (
              <button
                className="tchip"
                onClick={() => go({ name: 'discover', f: { search: searchQuery } })}
                title={`Anisaki içinde "${searchQuery}" ara`}
              >
                <Ic d={P.search} size={13} /> Animeyi ara
              </button>
            )}
            <a
              className="tchip"
              href={safeUrl ?? '#'}
              target="_blank"
              rel="noreferrer"
              onClick={e => {
                e.preventDefault()
                if (safeUrl) window.open(safeUrl, '_blank', 'noopener,noreferrer')
              }}
            >
              Kaynak <Ic d={P.open} size={13} />
            </a>
          </div>
        </div>

        <header className="article-head">
          <div className="article-meta">
            <span className="article-cat">{article.category}</span>
            <span>·</span>
            <span>{formatNewsDate(article.date)}</span>
            <span>·</span>
            <span>{article.readMin} dk okuma</span>
            <span>·</span>
            <span>{article.source}</span>
          </div>

          <h1>{shownTitle}</h1>
          {shownExcerpt && <p className="article-lead">{shownExcerpt}</p>}
          {trErr && <small className="article-err">{trErr}</small>}

          <div className="article-author">
            {safeAvatar ? (
              <img src={safeAvatar} alt="" />
            ) : (
              <span className="article-avatar-ph">{(article.author[0] ?? 'A').toUpperCase()}</span>
            )}
            <div>
              <strong>{article.author}</strong>
              <small>
                {article.source} · {timeAgo(article.date)}
              </small>
            </div>
          </div>
        </header>

        {safeImage && (
          <figure className="article-hero">
            <img src={safeImage} alt={shownTitle} />
          </figure>
        )}

        <article className="article-body">
          {shownBlocks.map((b, i) => {
            if (b.type === 'heading') {
              return b.level === 2 ? <h2 key={i}>{b.text}</h2> : <h3 key={i}>{b.text}</h3>
            }
            if (b.type === 'paragraph') {
              return <p key={i}>{b.text}</p>
            }
            if (b.type === 'quote') {
              return <blockquote key={i} className="article-quote">{b.text}</blockquote>
            }
            if (b.type === 'list') {
              return (
                <ul key={i} className="article-list">
                  {b.items.map((li, j) => (
                    <li key={j}>{li}</li>
                  ))}
                </ul>
              )
            }
            if (b.type === 'image') {
              const src = safeHttpUrl(b.src)
              if (!src) return null
              return (
                <figure key={i} className="article-fig">
                  <img src={src} alt={b.caption ?? ''} loading="lazy" />
                  {b.caption && <figcaption>{b.caption}</figcaption>}
                </figure>
              )
            }
            if (b.type === 'youtube') {
              return (
                <button
                  key={i}
                  className="article-yt"
                  onClick={() => openYoutube(b.videoId, b.title || shownTitle)}
                >
                  <img src={`https://i.ytimg.com/vi/${b.videoId}/hqdefault.jpg`} alt="" loading="lazy" />
                  <span className="article-yt-play">
                    <Ic d={P.play} size={24} fill />
                  </span>
                  <span className="article-yt-cap">{b.title || 'Fragmanı / Videoyu izle'}</span>
                </button>
              )
            }
            return null
          })}
        </article>

        <footer className="article-foot">
          <span>Kaynak: {article.source}</span>
          <button
            className="btn ghost sm"
            disabled={!safeUrl}
            onClick={() => safeUrl && window.open(safeUrl, '_blank', 'noopener,noreferrer')}
          >
            Orijinal sayfada aç <Ic d={P.open} size={14} />
          </button>
        </footer>

        {related.length > 0 && (
          <section className="article-more">
            <div className="article-more-head">
              <h2>Diğer anime haberleri</h2>
              <button className="link" onClick={() => go({ name: 'notifications', tab: 'news' })}>
                Tümünü gör →
              </button>
            </div>
            <div className="news-grid compact">
              {related.map(item => {
                const thumb = safeHttpUrl(item.thumb) ?? safeHttpUrl(item.image)
                return (
                <button
                  key={item.id}
                  className="news-card"
                  onClick={() => {
                    markNewsRead(item.id)
                    go({ name: 'news', id: item.id, article: item })
                  }}
                >
                  <div className="news-card-img">
                    {thumb ? (
                      <img src={thumb} alt="" loading="lazy" />
                    ) : (
                      <span className="news-card-ph">
                        <Ic d={P.bell} size={22} />
                      </span>
                    )}
                    <span className="news-card-cat">{item.category}</span>
                  </div>
                  <div className="news-card-body">
                    <strong>{item.title}</strong>
                    <small>
                      {item.source} · {timeAgo(item.date)}
                    </small>
                  </div>
                </button>
                )
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
