import { readResume } from '../lib/resume'
import { useEffect, useMemo, useRef, useState } from 'react'
import { animeByIds, browse, getAnime, getMappings, getPortraitArt, streamIds, currentSeason, FORMAT_TR, GENRE_TR, latestEpisodes, SEASON_TR, timeAgo, type AiredEpisode, type Anime } from '../lib/anilist'
import { AnimeCard, Skeletons } from '../components/AnimeCard'
import { AddToList, DragRow, Ic, P, TitleLogo, laterSeason, useCardMenu } from '../components/ui'
import { useStore } from '../store'
import { hideFromContinue, useHidden } from '../lib/hidden'

const MOBILE = !!(window as any).ANISAKI_MOBILE

function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []): [T | null, string | null] {
  const [v, setV] = useState<T | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    fn().then(r => live && setV(r), e => live && setErr(e.message))
    return () => {
      live = false
    }
  }, deps)
  return [v, err]
}

/* ------------------------------------ hero ------------------------------------ */
/** Full-width banner under the (see-through) top bar: title, info pills, Play + list + details. */
function Hero({ items }: { items: Anime[] }) {
  const { go, settings } = useStore()
  const [i, setI] = useState(0)
  // Held still while a button in it has the focus (TV remote): turning to the next show would take the
  // focused button away under the viewer's cursor.
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (items.length < 2 || held) return
    const t = setInterval(() => setI(x => (x + 1) % items.length), 9000)
    return () => clearInterval(t)
  }, [items.length, i, held])
  // Full-HD background art and the show's logo (ani.zip / TheTVDB); AniList's banner is small and blurry
  // when stretched over the whole window. Fetch only for the active and next slides as needed.
  const [art, setArt] = useState<Record<number, { fanart: string | null; logo: string | null }>>({})
  const [portraits, setPortraits] = useState<Record<number, string>>({})
  const fetchedArt = useRef(new Set<number>())
  useEffect(() => {
    if (!items.length) return
    const nextIdx = (i + 1) % items.length
    const targets = [items[i], items[nextIdx]].filter(Boolean)
    for (const x of targets) {
      if (fetchedArt.current.has(x.id)) continue
      fetchedArt.current.add(x.id)
      getMappings(x.id).then(m => setArt(o => ({ ...o, [x.id]: { fanart: m.fanart, logo: m.logo } })), () => {})
      if (MOBILE && !laterSeason(x)) {
        void getPortraitArt(x.id).then(url => { if (url) setPortraits(o => ({ ...o, [x.id]: url })) })
      }
    }
  }, [items, i])
  if (!items.length) return <div className="hero3 skeleton" />
  const a = items[i]
  const nextIdx = (i + 1) % items.length
  const eps = a.episodes ?? (a.nextEpisode ? a.nextEpisode - 1 : null)
  const entry = MOBILE ? settings?.library[a.id] : undefined
  const total = a.episodes ?? entry?.episodes ?? eps
  const resumeEp = entry && (entry.status === 'watching' || entry.status === 'rewatch' || entry.status === 'hold')
    && total != null && entry.progress < total ? entry.progress + 1 : null
  const logo = art[a.id]?.logo
  // Swipe sideways on a touch screen (the phone has no arrows)
  const swipe = { x: 0 }
  return (
    <section
      className="hero3"
      onFocus={() => setHeld(true)}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHeld(false) }}
      onTouchStart={e => (swipe.x = e.touches[0].clientX)}
      onTouchEnd={e => {
        const d = e.changedTouches[0].clientX - swipe.x
        if (Math.abs(d) > 60) setI(x => (x + (d < 0 ? 1 : -1) + items.length) % items.length)
      }}
    >
      {items.map((x, k) => {
        const showBg = k === i || k === nextIdx
        return (
          <div
            key={x.id}
            className={'hero3-bg' + (k === i ? ' on' : '')}
            style={showBg ? { backgroundImage: `url(${laterSeason(x) ? x.banner ?? x.cover : portraits[x.id] ?? art[x.id]?.fanart ?? x.banner ?? x.cover})` } : undefined}
          />
        )
      })}
      <div className="hero3-shade" />
      <div className="hero3-body" key={a.id}>
        <TitleLogo src={laterSeason(a) ? null : logo} title={a.title} className="hero3-logo" />
        <div className="pills">
          {a.score != null && <span className="pill"><Ic d={P.star} size={13} fill /> {a.score.toFixed(1)}</span>}
          {a.year && <span className="pill"><Ic d={P.clock} size={13} /> {a.year}</span>}
          {eps ? <span className="pill">{`${eps} bölüm`}</span> : null}
          {a.format && <button className="pill" onClick={() => go({ name: 'discover', f: { format: a.format! } })}>{FORMAT_TR[a.format] ?? a.format}</button>}
          {a.genres.slice(0, 3).map(g => <button key={g} className="pill" onClick={() => go({ name: 'discover', f: { genres: [g] } })}>{GENRE_TR[g] ?? g}</button>)}
        </div>
        <p>{a.description}</p>
        <div className="hero3-btns">
          <button className="pill-play" onClick={() => go({ name: 'anime', id: a.id, ep: resumeEp ?? 1 })}><Ic d={P.play} size={18} fill /> {resumeEp == null ? 'İzle' : `${resumeEp}. bölümden devam et`}</button>
          <span className="circ-wrap"><AddToList a={a} /></span>
          <button className="circ" data-label="Detaylar" onClick={() => go({ name: 'anime', id: a.id })} aria-label="Detaylar" title="Detaylar"><Ic d={P.info} size={20} /></button>
        </div>
      </div>
      <div className="hero3-nav">
        <button onClick={() => setI(x => (x - 1 + items.length) % items.length)} aria-label="Önceki"><Ic d={P.left} size={20} /></button>
        <button onClick={() => setI(x => (x + 1) % items.length)} aria-label="Sonraki"><Ic d={P.right} size={20} /></button>
      </div>
    </section>
  )
}

/* ------------------------------ continue watching ------------------------------ */
/** "Tümü" of İzlemeye devam et: Listem on its "İzliyorum" (watching) filter. Library keeps its filter in its own
 *  state, so the chip is pressed once the page is drawn. */
function openWatching(go: (r: { name: 'library' }) => void) {
  go({ name: 'library' })
  setTimeout(() => {
    const chip = document.querySelector<HTMLButtonElement>('.chips [data-status="watching"]')
    chip?.click()
  }, 0)
}

function ContinueWatching() {
  const { settings, go } = useStore()
  const cardMenu = useCardMenu()
  const hidden = useHidden()
  const entries = useMemo(() => (settings ? Object.values(settings.library).filter(e => (e.status === 'watching' || e.status === 'rewatch') && !hidden.includes(e.id)) : []), [settings?.library, hidden])
  const sorted = entries
    .map(e => ({ e, r: settings ? readResume(settings.activeProfile, e.id, settings.profiles[0]?.id) : null }))
    .sort((a, b) => (b.r?.at ?? b.e.updated) - (a.r?.at ?? a.e.updated))
    .slice(0, 40)
  const [info] = useLoad(() => animeByIds(sorted.map(x => x.e.id)), [sorted.map(x => x.e.id).join(',')])
  // Nothing to continue: the show is over and watched to the end, or the newest aired episode is watched.
  // It comes back by itself when a new episode airs.
  const midway = (x: (typeof sorted)[number]) => !!(x.r && x.r.d && x.r.t / x.r.d < (settings?.watchedAt ?? 0.8) && x.r.ep > x.e.progress)
  const aired = (x: (typeof sorted)[number]) => {
    const a = info?.[x.e.id]
    if (a?.nextEpisode) return a.nextEpisode - 1
    return a?.episodes ?? x.e.episodes ?? null
  }
  const rows = sorted.filter(x => midway(x) || aired(x) == null || x.e.progress < aired(x)!).slice(0, 8)
  // Thumbnail of the episode to continue (ani.zip), falling back to the anime's banner.
  const epOf = (x: (typeof rows)[number]) => midway(x) ? x.r!.ep : x.e.progress + 1
  const [thumbs] = useLoad(
    async () => Object.fromEntries(await Promise.all(rows.map(async x => [x.e.id, (await getMappings(x.e.id).catch(() => null))?.episodes.find(p => p.number === epOf(x))?.image ?? null] as const))),
    [rows.map(x => x.e.id + ':' + epOf(x)).join(',')]
  )
  // Phone / TV: the anime page of a continue card waits for AniList's details before the episode starts
  // (measured 12 s on the TV for one not seen yet); fetch them now, a few at a time, so a click starts at once.
  // The first two also get their source list asked for (8 s on the TV; the phone keeps it 10 minutes), with
  // the same ids and name query the source picker uses, so it comes from the cache.
  const rowIds = rows.map(x => x.e.id + ':' + epOf(x)).join(',')
  useEffect(() => {
    if (!(window as any).ANISAKI_MOBILE || !rowIds) return
    const timers = rowIds.split(',').slice(0, 6).map((key, i) => setTimeout(async () => {
      const [id, ep] = key.split(':').map(Number)
      try {
        const a = await getAnime(id)
        if (i > 1 || !a) return
        const m = await getMappings(id)
        const titles = [a.romaji, a.title, a.native ?? ''].filter(Boolean)
        const { type, ids } = streamIds(a, m, a.format === 'MOVIE' ? 1 : ep)
        await window.api.getStreams(type, ids, titles.length ? { titles, episode: a.format === 'MOVIE' ? null : ep } : undefined, { prefetch: true })
      } catch {}
    }, 1500 + i * 800))
    return () => timers.forEach(clearTimeout)
  }, [rowIds])
  if (!rows.length) return null
  return (
    <section className="block">
      <div className="block-head"><h2>İzlemeye devam et</h2><button className="link" onClick={() => openWatching(go)}>Tümü →</button></div>
      <DragRow className="cw">
        {rows.map(x => {
          const { e, r } = x
          const a = info?.[e.id]
          const resumeHere = midway(x)
          const ep = epOf(x)
          return (
            <button key={e.id} className="cw-card" onClick={() => go({ name: 'anime', id: e.id, ep: e.episodes && ep > e.episodes ? undefined : ep })} onContextMenu={ev => cardMenu(ev, { id: e.id, title: e.title, cover: e.cover, episodes: e.episodes }, ep, [{ label: 'Gizle', icon: <Ic d={P.eye} size={15} />, onClick: () => hideFromContinue(e.id) }])}>
              <div className="cw-img" style={{ backgroundImage: `url(${thumbs?.[e.id] ?? a?.banner ?? a?.cover ?? e.cover})` }}>
                <div className="cw-txt">
                  <strong>{e.title}</strong>
                  <span className="cw-sub">
                    <small>{`${ep}. bölüm`}</small>
                    {resumeHere ? <small>{`${Math.max(1, Math.round((r!.d - r!.t) / 60))} dk kaldı`}</small> : <small>{`${e.progress}/${e.episodes ?? '?'} izlendi`}</small>}
                  </span>
                </div>
                {resumeHere && <div className="cw-bar"><i style={{ width: (r!.t / r!.d) * 100 + '%' }} /></div>}
              </div>
            </button>
          )
        })}
      </DragRow>
    </section>
  )
}

/* -------------------------------- latest episodes -------------------------------- */
function LatestEpisodes() {
  const [items, err] = useLoad<AiredEpisode[]>(() => latestEpisodes(18))
  return (
    <section className="block">
      <div className="block-head"><h2>Son yayınlanan bölümler</h2></div>
      {err && <div className="state">{err}</div>}
      <div className="grid2">
        {items
          ? items.map(x => <AnimeCard key={x.anime.id + '-' + x.episode} a={x.anime} ep={x.episode} sub={`${x.episode}. bölüm · ${timeAgo(x.airingAt)}`} />)
          : <Skeletons n={12} />}
      </div>
    </section>
  )
}

/* ---------------------------------- trending ---------------------------------- */

/** "Trend ▾" row with chips (now / this season / all time), ranked posters. */
function Trending({ initialNow }: { initialNow: { items: Anime[] } | null }) {
  const cs = currentSeason()
  const [tab, setTab] = useState<'now' | 'season' | 'all'>('now')
  const [other] = useLoad(
    async () => (tab === 'now' ? null : browse(tab === 'season' ? { ...cs, sort: ['POPULARITY_DESC'], perPage: 16 } : { sort: ['POPULARITY_DESC'], perPage: 16 })),
    [tab]
  )
  const items = tab === 'now' ? initialNow : other
  return (
    <section className="block">
      <div className="block-head">
        <h2><span className="h-dim">Trend</span> Animeler</h2>
        <div className="chips">
          {([['now', 'Şimdi'], ['season', 'Bu sezon'], ['all', 'Tüm zamanlar']] as const).map(([k, l]) => (
            <button key={k} aria-pressed={tab === k} onClick={() => setTab(k)}>{l}</button>
          ))}
        </div>
      </div>
      <DragRow className="strip">
        {items ? items.items.map((a, i) => <AnimeCard key={a.id} a={a} rank={i + 1} />) : <Skeletons n={8} />}
      </DragRow>
    </section>
  )
}

function Row({ title, sub, load, more }: { title: string; sub?: string; load: () => Promise<{ items: Anime[] }>; more?: () => void }) {
  const ref = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  const [r, setR] = useState<{ items: Anime[] } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const loadRef = useRef(load)
  loadRef.current = load

  useEffect(() => {
    if (visible) return
    const el = ref.current
    if (!el) return
    let root: Element | null = null
    let p = el.parentElement
    while (p) {
      const ov = getComputedStyle(p).overflowY
      if (ov === 'auto' || ov === 'scroll') { root = p; break }
      p = p.parentElement
    }
    const obs = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) {
          setVisible(true)
          obs.disconnect()
        }
      },
      { root, rootMargin: '400px' }
    )
    obs.observe(el)
    return () => obs.disconnect()
  }, [visible])

  useEffect(() => {
    if (!visible) return
    let live = true
    loadRef.current().then(res => live && setR(res), e => live && setErr(e.message))
    return () => {
      live = false
    }
  }, [visible])

  return (
    <section ref={ref} className="block">
      <div className="block-head"><h2>{title}</h2>{sub && <p>{sub}</p>}{more && <button className="link" onClick={more}>Tümü →</button>}</div>
      {err ? <div className="state">{err}</div> : <DragRow className="strip">{r ? r.items.map(a => <AnimeCard key={a.id} a={a} />) : <Skeletons n={8} />}</DragRow>}
    </section>
  )
}

export function Home() {
  const { settings, go } = useStore()
  const cs = currentSeason()
  const [trending] = useLoad(() => browse({ sort: ['TRENDING_DESC'], perPage: 16 }))
  const heroItems = useMemo(() => (trending?.items ?? []).filter(a => a.banner).slice(0, 8), [trending])
  const noAddons = settings && settings.addons.length === 0

  return (
    <div className="home">
      <Hero items={heroItems} />
      <div className="home-body">
        <div className="home-main">
          {noAddons && (
            <div className="banner-note">
              <strong>Henüz eklenti yok.</strong> Bölümleri izlemek için bir Stremio eklentisi ekle. Debrid kullanıyorsan anahtarını Ayarlar'dan girebilirsin.
              <div className="row-btns">
                <button className="btn" onClick={() => go({ name: 'settings', tab: 'addons' })}>Eklenti ekle</button>
              </div>
            </div>
          )}
          <ContinueWatching />
          <Trending initialNow={trending} />
          <LatestEpisodes />
          <Row title="Bu sezon" sub={`${SEASON_TR[cs.season]} ${cs.year} · popülerliğe göre`} load={() => browse({ ...cs, sort: ['POPULARITY_DESC'] })} more={() => go({ name: 'discover', f: { season: cs.season, year: cs.year } })} />
          <Row title="Yakında" sub="En çok beklenenler" load={() => browse({ status: 'NOT_YET_RELEASED', sort: ['POPULARITY_DESC'] })} more={() => go({ name: 'discover', f: { status: 'NOT_YET_RELEASED' } })} />
          <Row title="Tüm zamanların en iyileri" load={() => browse({ sort: ['SCORE_DESC'] })} more={() => go({ name: 'discover', f: { sort: 'SCORE_DESC' } })} />
        </div>
      </div>
    </div>
  )
}
