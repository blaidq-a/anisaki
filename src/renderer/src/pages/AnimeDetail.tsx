import { readResume } from '../lib/resume'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { characterNames, FORMAT_TR, franchise, GENRE_TR, getAnime, getMappings, kitsuEpisodeArt, randomAnime, SEASON_TR, STATUS_TR, streamIds, watchOrder, type Anime, type DiscoverFilters, type EpisodeInfo, type Mappings, type Related } from '../lib/anilist'
import { AnimeCard } from '../components/AnimeCard'
import { resolveRequest, StreamPicker } from '../components/StreamPicker'
import type { DownloadQuality, ResolveRequest } from '../../../shared/types'
import { Ic, ListEditor, P, STATUS, TitleLogo, TrailerDialog, laterSeason } from '../components/ui'
import { useStore, type EpisodeNav, type MenuItem } from '../store'
import { getUiLang } from '../lib/i18n'
import { translateEnToTr, translateManyEnToTr } from '../lib/translateText'
import { canDownload, downloadedSourceFor, downloadEpisode, downloadRange, estimateRange, getDownloadMetadata, localFileFor, removeEpisode, setSmart, useDownloads, usePlans } from '../lib/downloads'
import type { ParsedStream } from '../lib/streams'
import { isOnline, useOnline } from '../lib/net'

const MOBILE = !!(window as any).ANISAKI_MOBILE
const OFFLINE_EPISODE = 'Çevrimdışı — bu bölüm indirilmemiş'

const DL_ICON = 'M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2'
const DL_QUALITIES: Record<DownloadQuality, string> = {
  high: 'Yüksek (4K/1080p)',
  normal: 'Normal (720p)',
  low: 'Düşük (480p)'
}

function fmtEstGb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 GB'
  const gb = bytes / 1_073_741_824
  return `${gb < 0.1 ? gb.toFixed(2) : gb.toFixed(1)} GB`
}

function readSmart(animeId: number): boolean {
  const meta = getDownloadMetadata()[animeId]
  if (meta) return !!meta.smart
  try {
    const prefs = JSON.parse(localStorage.getItem('anisaki:downloads:smart') ?? '{}')
    return !!prefs?.[animeId]?.smart
  } catch {
    return false
  }
}

type Full = Anime & { relations: (Anime & { relation?: string })[] }
type DlRange = { from: number; to: number }
type DlEstimate = Awaited<ReturnType<typeof estimateRange>>
const dlRangeKey = ({ from, to }: DlRange) => from + ':' + to
const dlActive = (status: string) => ['queued', 'downloading', 'waiting_net'].includes(status)

type DlWarning = { text: string; shorter?: DlRange }

async function availableDownloadBytes() {
  const api = window.api.downloads
  const settings = await window.api.getSettings()
  const disk = await api.diskInfo(settings.downloadDir || await api.defaultDir())
  const limit = settings.downloadStorageLimitGb
  return Math.max(0, Math.min(disk.free, limit > 0 ? limit * 1_073_741_824 - disk.used : Infinity))
}

function dlSpaceWarning(required: number, free: number) {
  return `Yeterli alan yok: ~${fmtEstGb(required)} gerekiyor, ${fmtEstGb(free)} boş`
}

function DlSize({ estimate }: { estimate: DlEstimate | null | undefined }) {
  if (estimate === undefined) return <span className="spinner sm" role="status" aria-label="Boyut hesaplanıyor…" />
  return <span className="dl-pop-size">{estimate?.count === 0 ? '~0.0 GB' : estimate?.estBytes
    ? `~${fmtEstGb(estimate.estBytes)} · ${estimate.resolutionLabel}` : 'Boyut bilinmiyor'}</span>
}

function DownloadMenu({ anime, episodes, status, watched, smartOn, toggleSmart, close, pickSource, initialWarning }: {
  anime: Full
  episodes: readonly EpisodeInfo[]
  status?: string
  watched: number
  smartOn: boolean
  toggleSmart: () => void
  close: () => void
  pickSource: (ep: number) => void
  initialWarning: DlWarning | null
}) {
  const { settings, go, toast } = useStore()
  const downloads = useDownloads()
  const plans = usePlans()
  const [custom, setCustom] = useState<{ from: string; to: string } | null>(null)
  const [estimates, setEstimates] = useState<Record<string, DlEstimate | null>>({})
  const [starting, setStarting] = useState(false)
  const [warning, setWarning] = useState<DlWarning | null>(initialWarning)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const total = episodes.length
  const next = status === 'watching' || status === 'rewatch' ? watched + 1 : 1
  const continuing = status === 'watching' || status === 'rewatch' || status === 'hold'
  const long = total > 50
  const jobs = [...downloads.values()].filter(d => d.animeId === anime.id && d.ep <= total)
  const ready = new Set(jobs.filter(d => d.status === 'done').map(d => d.ep))
  const active = new Set(jobs.filter(d => dlActive(d.status)).map(d => d.ep))
  for (const plan of plans) {
    if (plan.animeId !== anime.id) continue
    for (const ep of plan.episodes.slice(plan.done)) if (ep <= total && !ready.has(ep)) active.add(ep)
  }
  const covered = new Set([...jobs.map(d => d.ep), ...active])
  const hasDownloads = covered.size > 0
  const allIn = (range: DlRange, set: Set<number>) => {
    for (let ep = range.from; ep <= range.to; ep++) if (!set.has(ep)) return false
    return true
  }

  const first = { from: 1, to: 1, title: 'İlk bölümü indir', description: 'İlk bölüm cihazına kaydedilir' }
  const upcoming = { from: next, to: next, title: 'Sıradaki bölümü indir', description: 'Kaldığın yerden sonraki bölüm' }
  const remaining = { from: next, to: total, title: 'Kalan bölümleri indir', description: 'Sıradaki bölümden sezon sonuna kadar' }
  const season = status === 'done'
    ? { from: 1, to: total, title: 'Tekrar izlemek için indir', description: 'İzlediklerin dahil bütün bölümler' }
    : { from: 1, to: total, title: 'Sezonu indir', description: 'Sezonun bütün bölümleri' }
  const batchEnd = Math.min(next + 9, total)
  const batch = { from: next, to: batchEnd,
    title: status === 'done' ? '1–10. bölümleri indir' : continuing ? 'Sonraki 10 bölümü indir' : 'İlk 10 bölümü indir',
    description: `${next}–${batchEnd}. bölümler` }
  const cards = (long ? [batch] : continuing ? (hasDownloads ? [remaining, upcoming] : [upcoming, remaining])
    : status === 'done' ? [season] : [season, first]).filter(card => card.from <= card.to && card.to <= total)
  const customRange = { from: Number(custom?.from), to: Number(custom?.to) }
  const { from, to } = customRange
  const valid = Number.isInteger(from) && Number.isInteger(to) && from >= 1 && from <= to && to <= total
  const keys = [...new Set([...cards, ...(valid ? [customRange] : [])].map(dlRangeKey))].join(',')
  const coverage = [...covered].sort((a, b) => a - b).join(',')
  const quality = settings?.downloadQuality
  useEffect(() => {
    let live = true
    setEstimates({})
    for (const key of keys.split(',').filter(Boolean)) {
      const [from, to] = key.split(':').map(Number)
      void estimateRange(anime, episodes, from, to, quality).catch(() => null).then(estimate => {
        if (live) setEstimates(prev => ({ ...prev, [key]: estimate }))
      })
    }
    return () => { live = false }
  }, [anime, episodes, keys, coverage, quality])

  const openDownloads = () => go({ name: 'downloads' })
  const start = async (range: DlRange) => {
    if (starting) return
    setStarting(true)
    setWarning(null)
    try {
      const [estimate, free] = await Promise.all([
        estimateRange(anime, episodes, range.from, range.to), availableDownloadBytes()
      ])
      if (!mounted.current) return
      // a source without a size (some debrid / addon links) can't be checked against the disk: it
      // still downloads (the storage limit in Rust stops it if the disk fills)
      if (estimate.count > 0 && estimate.estBytes > 0) {
        if (estimate.estBytes > free) {
          const fits = Math.min(estimate.count - 1, Math.floor(free / (estimate.estBytes / estimate.count)))
          setWarning({
            text: dlSpaceWarning(estimate.estBytes, free),
            shorter: fits > 0 ? { from: range.from, to: estimate.episodes[fits] - 1 } : undefined
          })
          return
        }
      }
      const plan = await downloadRange(anime, episodes, range.from, range.to)
      if (!mounted.current) return
      close()
      if (plan) toast({ kind: 'success', title: 'Bölümler sıraya alınıyor', action: { label: 'İndirilenleri aç', onClick: openDownloads } })
    } catch {
      if (mounted.current) setWarning({ text: 'İndirme başlatılamadı.' })
    } finally {
      if (mounted.current) setStarting(false)
    }
  }

  const editRange = (value: typeof custom) => { setWarning(null); setCustom(value) }
  return <>
    <p className="dl-pop-quality muted">
      <span>Kalite:</span>{' '}<span>{DL_QUALITIES[quality ?? 'normal']}</span>{' · '}
      <button type="button" className="dl-pop-link" onClick={() => {
        close()
        go({ name: 'settings', tab: 'sources' })
      }}>Ayarlardan değiştir</button>
    </p>
    {hasDownloads && <p className="dl-pop-msg muted" aria-live="polite">
      {active.size ? `${ready.size}/${total} bölüm hazır · ${active.size} iniyor` : `${ready.size}/${total} bölüm hazır`}
    </p>}
    {cards.map((card, index) => {
      const complete = allIn(card, ready)
      const title = complete ? 'Cihazda hazır' : index === 0 && hasDownloads && !allIn(card, covered) ? 'Eksikleri tamamla' : card.title
      return <button type="button" key={card.title} className="dl-pop-q dl-pop-card" disabled={complete || starting}
        onClick={() => void start(card)}>
        <span className="dl-pop-option"><strong>{title}</strong><small className="muted">{card.description}</small></span>
        {!complete && <DlSize estimate={estimates[dlRangeKey(card)]} />}
      </button>
    })}
    {long && <>
      <button type="button" className="dl-pop-q dl-pop-option" aria-expanded={!!custom} onClick={() => {
        const first = Math.min(next, total)
        editRange(custom ? null : { from: String(first), to: String(Math.min(first + 24, total)) })
      }}>
        <strong>Aralık seç</strong><small className="muted">İndirmek istediğin bölümleri seç</small>
      </button>
      {custom && <div className="dl-pop-range">
        <div className="dl-pop-fields">
          <span>Bölüm</span>
          <input type="number" min={1} max={total} value={custom.from} aria-label="İlk bölüm"
            onChange={e => editRange({ ...custom, from: e.target.value })} />
          <span>–</span>
          <input type="number" min={1} max={total} value={custom.to} aria-label="Son bölüm"
            onChange={e => editRange({ ...custom, to: e.target.value })} />
          <button type="button" className="btn ghost sm" onClick={() => editRange({ from: '1', to: String(total) })}>Tümü</button>
        </div>
        <div className="dl-pop-card">
          {valid ? <DlSize estimate={estimates[dlRangeKey(customRange)]} />
            : <small className="muted">{`1–${total} arasında geçerli bir aralık seç.`}</small>}
          <button type="button" className="btn sm" disabled={!valid || starting} onClick={() => void start(customRange)}>İndir</button>
        </div>
      </div>}
    </>}
    {starting && <div className="dl-pop-state" role="status"><span className="spinner sm" />Başlatılıyor…</div>}
    {warning && <div className="dl-pop-warning" role="alert">
      <span>{warning.text}</span>
      {warning.shorter && <button type="button" className="dl-pop-link" onClick={() => {
        if (warning.shorter) void start(warning.shorter)
      }}>{`İlk ${warning.shorter.to - warning.shorter.from + 1} bölümü indir`}</button>}
    </div>}
    <label className="switch dl-pop-switch">
      <input type="checkbox" role="switch" checked={smartOn} onChange={toggleSmart} />
      <span className="dl-pop-option">
        <strong>Akıllı indirme</strong>
        <small className="muted">{`İzlediğin bölümü siler, önündeki ${Math.min(5, Math.max(1, settings?.smartKeepAhead ?? 2))} bölümü hazır tutar. Kendi indirdiklerine dokunmaz.`}</small>
      </span>
    </label>
    <div className="dl-pop-links">
      <button type="button" className="dl-pop-link" disabled={next > total} onClick={() => {
        close()
        pickSource(next)
      }}>Kaynağı kendim seçeyim</button>
      <button type="button" className="dl-pop-link" onClick={() => { close(); openDownloads() }}>İndirilenlere git</button>
    </div>
  </>
}

type Fillers = { filler: number[]; mixed: number[] } | null

const REL_TR: Record<string, string> = { SEQUEL: 'Devamı', PREQUEL: 'Öncesi', SIDE_STORY: 'Yan hikâye', PARENT: 'Ana seri', SPIN_OFF: 'Spin-off', ALTERNATIVE: 'Alternatif', SUMMARY: 'Özet', OTHER: 'İlgili', FRANCHISE: 'Seriden' }

/** Time left until the next episode airs, ticking every 30 seconds. */
function Countdown({ at, ep, compact }: { at: number; ep: number; compact: boolean }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  const s = Math.max(0, Math.floor(at - now / 1000))
  const days = Math.floor(s / 86400)
  const hours = Math.floor(s / 3600) % 24
  const mins = Math.floor(s / 60) % 60
  const units: [string, string][] = days > 0
    ? [[String(days), 'g'], [String(hours).padStart(2, '0'), 's'], [String(mins).padStart(2, '0'), 'd']]
    : hours > 0
      ? [[String(hours).padStart(2, '0'), 's'], [String(mins).padStart(2, '0'), 'd']]
      : [[String(mins), 'd']]
  const d = new Date(at * 1000)
  const datePart = d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short', weekday: 'short' })
  const timePart = d.toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })
  const shortWhen = `${datePart} · ${timePart}`
  const when = d.toLocaleString('tr-TR', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
  if (compact) {
    const remaining = s === 0 ? 'Yayınlandı' : s < 60 ? 'Az kaldı' : units.map(([v, u]) => v + u).join(' ')
    return <div className="countdown cd-compact" title={when}>{ep}. bölüm · {remaining}</div>
  }
  const pct = Math.max(0, Math.min(100, ((604800 - s) / 604800) * 100))
  return (
    <div className="countdown" title={when}>
      <div className="cd-top">
        <span className="cd-label">
          <span className={'cd-dot' + (s === 0 ? ' done' : '')} aria-hidden="true" />
          {ep}. BÖLÜM
        </span>
        <span className="cd-when">{shortWhen}</span>
      </div>
      <div className="cd-main">
        {s === 0 ? (
          <span className="cd-state">Yayınlandı</span>
        ) : s < 60 ? (
          <span className="cd-state">Az kaldı</span>
        ) : (
          units.map(([v, u]) => (
            <span className="cd-unit" key={u}>
              <b className="cd-num">{v}</b>
              <i className="cd-u">{u}</i>
            </span>
          ))
        )}
      </div>
      <div className="cd-bar" aria-hidden="true">
        <div className="cd-fill" style={{ width: `${pct.toFixed(1)}%` }} />
      </div>
    </div>
  )
}

/** The franchise in watch order (release order of the story), opened from the anime page. */
function WatchOrder({ a, onClose }: { a: Anime; onClose: () => void }) {
  const { go } = useStore()
  const [list, setList] = useState<Awaited<ReturnType<typeof watchOrder>> | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => void watchOrder(a).then(setList, e => setErr(e.message)), [a.id])
  let n = 0
  return (
    <div className="dialog worder" role="dialog" aria-label="İzleme sırası">
      <div className="trailer-head">
        <strong>İzleme sırası</strong>
        <button className="xbtn" onClick={onClose} aria-label="Kapat"><Ic d={P.x} /></button>
      </div>
      <p className="muted wo-note">Yayın sırasına göre. Ana hikâye numaralı; OVA, özel bölüm ve yan hikâyeler arada, isteğe bağlı.</p>
      <div className="wo-list">
        {err && <div className="state">{err}</div>}
        {!list && !err && <div className="state"><div className="spinner sm" /></div>}
        {list?.map(x => (
          <button key={x.id} className={'wo-item' + (x.id === a.id ? ' me' : '') + (x.main ? '' : ' opt')} onClick={() => { onClose(); x.id !== a.id && go({ name: 'anime', id: x.id }) }}>
            <span className="wo-n">{x.main ? ++n : '·'}</span>
            <img src={x.cover} alt="" loading="lazy" />
            <span className="wo-t">
              <strong>{x.title}</strong>
              <small>{[FORMAT_TR[x.format ?? ''] ?? x.format, x.year, x.episodes ? x.episodes + ' bölüm' : null, x.main ? null : 'isteğe bağlı'].filter(Boolean).join(' · ')}</small>
            </span>
            {x.id === a.id && <span className="wo-me">Bu anime</span>}
          </button>
        ))}
      </div>
    </div>
  )
}

type CachedTranslation = { src: string; tr: string }
type EpisodeTranslations = Record<number, CachedTranslation>

function sourceHash(text: string): string {
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619)
  return (hash >>> 0).toString(16)
}

const translationIndexKey = 'anisaki:tr:idx'
const translationKeyPattern = /^anisaki:tr:(?:desc|ep):(\d+)$/

function trackTranslations(key: string) {
  const id = translationKeyPattern.exec(key)?.[1]
  if (!id) return
  let stored: unknown
  try {
    stored = JSON.parse(localStorage.getItem(translationIndexKey) ?? 'null')
  } catch {}
  const ids = new Set<string>()
  if (Array.isArray(stored)) {
    for (const entry of stored) {
      if (typeof entry === 'string' && /^\d+$/.test(entry)) ids.add(entry)
    }
  } else {
    for (let i = 0; i < localStorage.length; i++) {
      const existingId = translationKeyPattern.exec(localStorage.key(i) ?? '')?.[1]
      if (existingId) ids.add(existingId)
    }
  }
  ids.delete(id)
  ids.add(id)
  for (const oldest of [...ids].slice(0, Math.max(0, ids.size - 150))) {
    localStorage.removeItem('anisaki:tr:desc:' + oldest)
    localStorage.removeItem('anisaki:tr:ep:' + oldest)
    ids.delete(oldest)
  }
  localStorage.setItem(translationIndexKey, JSON.stringify([...ids]))
}

function readTranslations<T>(key: string): T | null {
  try {
    const cached = JSON.parse(localStorage.getItem(key) ?? 'null') as T | null
    if (cached !== null) {
      try { trackTranslations(key) } catch {}
    }
    return cached
  } catch {
    return null
  }
}

function saveTranslations(key: string, value: CachedTranslation | EpisodeTranslations) {
  try {
    trackTranslations(key)
    localStorage.setItem(key, JSON.stringify(value))
  } catch {}
}

/** Long descriptions are cut to a few lines with "Devamını oku". */
function Synopsis({ id, source, translate }: { id: number; source: string; translate: boolean }) {
  const [open, setOpen] = useState(false)
  const [long, setLong] = useState(false)
  const paragraph = useRef<HTMLParagraphElement>(null)
  const [result, setResult] = useState<(CachedTranslation & { id: number }) | null>(null)
  const src = sourceHash(source)
  useEffect(() => {
    if (!translate || !source.trim()) return
    const key = 'anisaki:tr:desc:' + id
    const cached = readTranslations<CachedTranslation>(key)
    if (cached?.src === src && cached.tr) {
      setResult({ id, ...cached })
      return
    }
    let cancelled = false
    void translateEnToTr(source).then(tr => {
      if (cancelled || tr === source) return
      saveTranslations(key, { src, tr })
      setResult({ id, src, tr })
    }, () => {})
    return () => { cancelled = true }
  }, [id, source, src, translate])
  const text = translate && result?.id === id && result.src === src ? result.tr : source
  useLayoutEffect(() => {
    const el = paragraph.current
    if (!el) return
    const measure = () => {
      const lineHeight = parseFloat(getComputedStyle(el).lineHeight)
      setLong(el.scrollHeight > lineHeight * 4 + 1)
    }
    measure()
    const resize = new ResizeObserver(measure)
    resize.observe(el)
    document.fonts.addEventListener('loadingdone', measure)
    return () => {
      resize.disconnect()
      document.fonts.removeEventListener('loadingdone', measure)
    }
  }, [text, open])
  return (
    <div className="synwrap">
      <p ref={paragraph} className={'syn' + (open ? '' : ' clamp')}>{text}</p>
      {long && <button className="more" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? 'Daha az göster' : 'Devamını oku'}</button>}
    </div>
  )
}

const EP_TR_DEBOUNCE_MS = 600
const EP_TR_FAIL_TTL_MS = 10 * 60_000
const epTrInflight = new Set<string>()
const epTrFailed = new Map<string, number>()

function DetailImage({ src, className, loading, fallback }: {
  src: string | null
  className?: string
  loading?: 'lazy' | 'eager'
  fallback: React.ReactElement
}) {
  const [failed, setFailed] = useState<string | null>(null)
  return src && failed !== src
    ? <img className={className} src={src} alt="" loading={loading} onError={() => setFailed(src)} />
    : fallback
}

export function AnimeDetail({ id, autoEp, rnd }: { id: number; autoEp?: number; rnd?: DiscoverFilters }) {
  const isTv = document.documentElement.classList.contains('tv')
  const { settings, setSettings, setPlay, go, back, forward, canRandomBack, canRandomForward, modal, playerOpen, menu, toast, registerEpisodeNav } = useStore()
  const downloads = useDownloads()
  const online = useOnline()
  // The player's next/previous/episode buttons reach this page through the store while it is open; when the
  // page goes away (mini player, another page) the registration is dropped, so the player stops waiting on it.
  const navRef = useRef<EpisodeNav>({})
  useEffect(
    () =>
      registerEpisodeNav({
        onNext: () => navRef.current.onNext?.(),
        onPrev: () => navRef.current.onPrev?.(),
        onGoto: (n: number) => navRef.current.onGoto?.(n)
      }),
    [registerEpisodeNav]
  )
  const [rel, setRel] = useState<Related[] | null>(null)
  const [rolling, setRolling] = useState(false)
  const roll = useRef(0)
  useLayoutEffect(() => () => { roll.current++ }, [id, rnd])
  // Filler episodes jumped over by the last "next episode" (told in the player)
  const skippedFillers = useRef(0)
  const [detail, setDetail] = useState<Full | null>(null)
  const [m, setM] = useState<Mappings | null>(null)
  // Pictures / titles from Kitsu for episodes ani.zip has none for
  const [art, setArt] = useState<Map<number, { image: string | null; title: string | null }> | null>(null)
  const [fillers, setFillers] = useState<Fillers>(null)
  const [names, setNames] = useState<string[]>([])
  const [err, setErr] = useState<string | null>(null)
  const snapshot = !detail && err ? getDownloadMetadata()[id]?.snapshot : undefined
  const offlineView = !online || !!snapshot || err === 'offline'
  const a: Full | null = detail ?? (snapshot ? {
    ...snapshot,
    episodes: snapshot.episodes.at(-1)?.n ?? null,
    color: null, score: null, duration: null, nextEpisode: null, nextAiringAt: null,
    start: null, status: null, season: null, genres: [], studios: '', studioList: [],
    description: '', trailer: null, relations: []
  } : null)
  const [pickEp, setPickEp] = useState<number | null>(null)
  const [dlPickEp, setDlPickEp] = useState<number | null>(null)
  const [dlMenuOpen, setDlMenuOpen] = useState(false)
  const [dlMenuWarning, setDlMenuWarning] = useState<DlWarning | null>(null)
  const heroDlPicker = useRef(false)
  const dlMenuRef = useRef<HTMLDivElement>(null)
  const [smartOn, setSmartOn] = useState(() => readSmart(id))
  const playLocalRef = useRef<((ep: number, path: string) => void) | null>(null)
  // Episode opened with "Kaynağı kendim seçeyim" (right click / long press): show the list, no automatic choice
  const [manual, setManual] = useState(false)
  const press = useRef(0)
  useEffect(() => void window.api.torrentWarm?.(), [])
  const [range, setRange] = useState(0)
  const [dtab, setDtab] = useState<'eps' | 'rel'>('eps')
  const tab = offlineView ? 'eps' : dtab
  const [epQuery, setEpQuery] = useState('')
  const [newestFirst, setNewestFirst] = useState(false)
  const [hideFiller, setHideFiller] = useState(false)
  // Sources that failed (wrong file, broken audio…) per episode, skipped by the automatic choice.
  const failed = useRef<Record<number, Set<string>>>({})
  // Episode switch started from inside the player (the player stays open while the source is found).
  const fromPlayer = useRef(false)

  useEffect(() => {
    let cancelled = false
    getAnime(id).then(anime => {
      if (cancelled) return
      if (!anime) {
        setErr('Anime yüklenemedi.')
        return
      }
      setDetail(anime)
      setErr(null)
    }, error => {
      if (!cancelled) setErr(error instanceof Error ? error.message || 'Anime yüklenemedi.' : 'Anime yüklenemedi.')
    })
    if (online) {
      getMappings(id).then(mapping => { if (!cancelled) setM(mapping) }, () => {})
      characterNames(id).then(result => { if (!cancelled) setNames(result) })
    }
    return () => { cancelled = true }
  }, [id, online])
  // Prefetch the franchise in the background shortly after the anime loads so the İlişkili tab is ready at once
  useEffect(() => {
    if (!detail || offlineView || rel) return
    let live = true
    const t = setTimeout(() => {
      franchise(id).then(r => live && setRel(r), () => {})
    }, dtab === 'rel' ? 0 : 400)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [detail?.id, offlineView, dtab, id, !!rel])

  useEffect(() => {
    if (!a || !m || offlineView || a.format === 'MOVIE') return
    setArt(null)
    const aired = a.nextEpisode ? a.nextEpisode - 1 : a.episodes ?? m.episodes.length
    const missing = Array.from({ length: aired }, (_, i) => i + 1).some(n => !m.episodes.find(e => e.number === n)?.image)
    if (!missing) return
    let live = true
    kitsuEpisodeArt(a, m).then(x => live && setArt(x), () => {})
    return () => {
      live = false
    }
  }, [a?.id, m, offlineView])

  useEffect(() => {
    if (!detail || offlineView || detail.format === 'MOVIE') return
    let live = true
    window.api.fillers([detail.romaji, detail.title].filter(Boolean)).then(f => { if (live) setFillers(f) }, () => {})
    return () => { live = false }
  }, [detail?.id, offlineView])

  useEffect(() => {
    setSmartOn(readSmart(id))
  }, [id, downloads])

  useEffect(() => {
    setDlMenuOpen(false)
    setDlMenuWarning(null)
    heroDlPicker.current = false
    setDlPickEp(null)
  }, [id, offlineView])

  useEffect(() => {
    if (offlineView) setPickEp(null)
  }, [offlineView])

  useEffect(() => {
    if (!dlMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (!dlMenuRef.current?.contains(e.target as Node)) setDlMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDlMenuOpen(false)
        if (document.documentElement.classList.contains('tv')) {
          dlMenuRef.current?.querySelector<HTMLButtonElement>('.hero-dl-btn')?.focus({ preventScroll: true })
        }
      }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    const onResize = () => setDlMenuOpen(false)
    const onScroll = (e: Event) => {
      if (!dlMenuRef.current?.contains(e.target as Node)) setDlMenuOpen(false)
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [dlMenuOpen])

  // Opened from "latest episodes" / "continue watching": go straight to that episode.
  const autoDone = useRef(false)
  useEffect(() => {
    if (autoEp && a && (m || offlineView) && !autoDone.current) {
      const targetEp = a.format === 'MOVIE' ? 1 : autoEp
      const local = localFileFor(a.id, targetEp)
      if (offlineView && !local) return
      autoDone.current = true
      if (local && playLocalRef.current) {
        playLocalRef.current(targetEp, local)
      } else {
        setPickEp(targetEp)
      }
    }
  }, [a, m, offlineView, downloads])

  // Automatic source choice: the player opens at once with an opening screen (no list, no status box).
  const opening = useRef(false) // the opening screen is showing for the episode being picked
  const toList = useRef(false) // the player was closed on purpose to show the source list
  const quiet = !!settings?.autoSource && settings.engine !== 'builtin' && !manual
  useEffect(() => {
    if (offlineView || pickEp == null || !a || !m || !quiet) return
    opening.current = true
    const info = m.episodes.find(e => e.number === pickEp)
    const loading = {
      title: a.title,
      subtitle: a.format === 'MOVIE' ? undefined : `${pickEp}. bölüm${info?.title ? ' · ' + info.title : ''}`,
      backdrop: info?.image ?? a.banner ?? a.cover,
      ...((window as any).ANISAKI_MOBILE ? { animeId: a.id, episode: pickEp } : {})
    }
    window.api.playerLoading(loading)
  }, [pickEp, quiet, a?.id, !!m, offlineView])
  // Closing the opening screen cancels the search.
  useEffect(
    () =>
      window.api.onPlayerClosed(() => {
        if (toList.current) return void (toList.current = false)
        if (opening.current) {
          opening.current = false
          setPickEp(null)
        }
      }),
    []
  )

  const mine = settings?.library[id]
  const aired = a?.nextEpisode ? a.nextEpisode - 1 : a?.episodes ?? m?.episodes.length ?? 0
  // The next episode is listed too (marked "Yakında"): sources often have it before AniList's air time
  // (early releases, simulcast time zones). Opening it looks for sources like any other episode.
  const upcoming = a && a.format !== 'MOVIE' && a.nextEpisode && (a.episodes == null || a.nextEpisode <= a.episodes) ? a.nextEpisode : null
  const count = a?.format === 'MOVIE' ? 1 : upcoming ?? aired
  const episodes = useMemo<EpisodeInfo[]>(() => {
    const numbers = offlineView
      ? [...downloads.values()]
          .filter(d => canDownload() && d.animeId === id && d.status === 'done' && d.path)
          .map(d => d.ep)
          .sort((a, b) => a - b)
      : Array.from({ length: count }, (_, i) => i + 1)
    return numbers.map(n => {
      const saved = snapshot?.episodes.find(e => e.n === n)
      const e = m?.episodes.find(e => e.number === n) ?? {
        number: n, title: saved?.title ?? null, image: saved?.thumb ?? null,
        airDate: null, overview: null, tvdbSeason: null, tvdbEpisode: null
      }
      const k = art?.get(n)
      return k ? { ...e, image: e.image ?? k.image, title: e.title ?? k.title } : e
    })
  }, [offlineView, downloads, id, snapshot, count, m, art])
  const kind = (n: number) => (fillers?.filler.includes(n) ? 'filler' : fillers?.mixed.includes(n) ? 'mixed' : null)
  // Long shows are split into pages of 100 episodes.
  const PAGE = 100
  const pages = Math.ceil(episodes.length / PAGE)
  const all = range === -1 // "Tümü"
  const curPage = Math.min(range, Math.max(0, pages - 1))
  const q = epQuery.trim().toLowerCase()
  const pageSlice = useMemo(
    () => (episodes.length > PAGE && !all ? episodes.slice(curPage * PAGE, curPage * PAGE + PAGE) : episodes),
    [episodes, all, curPage]
  )
  const listed = useMemo(
    () =>
      pageSlice
        .filter(e => !hideFiller || !fillers?.filler.includes(e.number))
        .filter(e => !q || String(e.number) === q || (e.title ?? '').toLowerCase().includes(q)),
    [pageSlice, hideFiller, fillers, q]
  )
  const translate = !offlineView && getUiLang() === 'tr' && settings?.autoTranslateDescriptions !== false
  const [episodeResult, setEpisodeResult] = useState<{ id: number; entries: EpisodeTranslations } | null>(null)
  const animeId = a?.id
  const movie = a?.format === 'MOVIE'
  const released = a?.status !== 'NOT_YET_RELEASED' && a?.status !== 'CANCELLED'
  const progress = mine?.progress ?? 0
  const hideSpoilers = !!settings?.hideSpoilers

  useEffect(() => {
    if (!translate || animeId !== id || !released || dtab !== 'eps') return
    const key = 'anisaki:tr:ep:' + id
    const cached = readTranslations<EpisodeTranslations>(key) ?? {}
    setEpisodeResult(previous => ({ id, entries: { ...cached, ...(previous?.id === id ? previous.entries : {}) } }))

    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled) return
      const now = Date.now()
      const freshCached = readTranslations<EpisodeTranslations>(key) ?? {}
      const pending = pageSlice.flatMap(({ number, overview, airDate }) => {
        if (!overview || number === upcoming || (airDate && Date.parse(airDate) > now)) return []
        if (!movie && hideSpoilers && number > progress) return []
        const src = sourceHash(overview)
        if (freshCached[number]?.src === src && freshCached[number].tr) return []
        const epKey = `${id}:${number}:${src}`
        if (epTrInflight.has(epKey)) return []
        const failedAt = epTrFailed.get(epKey)
        if (failedAt != null) {
          if (now - failedAt < EP_TR_FAIL_TTL_MS) return []
          epTrFailed.delete(epKey)
        }
        return [{ number, overview, src, epKey }]
      })
      if (!pending.length) return

      for (const item of pending) epTrInflight.add(item.epKey)
      void translateManyEnToTr(pending.map(e => e.overview))
        .then(results => {
          const translated: EpisodeTranslations = {}
          const doneAt = Date.now()
          pending.forEach(({ number, overview, src, epKey }, i) => {
            const tr = results[i]
            if (tr && tr !== overview) {
              translated[number] = { src, tr }
              epTrFailed.delete(epKey)
            } else {
              epTrFailed.set(epKey, doneAt)
            }
          })
          if (!Object.keys(translated).length) return
          const latest = readTranslations<EpisodeTranslations>(key) ?? {}
          saveTranslations(key, { ...latest, ...translated })
          if (!cancelled) {
            setEpisodeResult(previous => ({ id, entries: { ...latest, ...(previous?.id === id ? previous.entries : {}), ...translated } }))
          }
        }, () => {
          const doneAt = Date.now()
          for (const item of pending) epTrFailed.set(item.epKey, doneAt)
        })
        .finally(() => {
          for (const item of pending) epTrInflight.delete(item.epKey)
        })
    }, EP_TR_DEBOUNCE_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [translate, id, animeId, released, dtab, pageSlice, upcoming, movie, hideSpoilers, progress])

  if (!a && err && offlineView) return (
    <div className="page"><div className="state">
      <span>Bu sayfa çevrimdışı kullanılamıyor</span>
      <button className="btn" onClick={() => go({ name: 'downloads' })}>İndirilenler</button>
    </div></div>
  )
  if (!a && err) return <div className="page"><div className="state">{err}</div></div>
  if (!a || a.id !== id) return <div className="page"><div className="state"><div className="spinner sm" /></div></div>

  const later = snapshot?.later ?? laterSeason(a, a.relations)
  const detailBanner = later ? a.banner : m?.fanart ?? a.banner
  const episodeBackdrop = detailBanner ?? a.cover
  const playEpisode = (ep: number, url: string, label: string, src?: { addon: string; size?: string | null; local?: boolean }, key?: string, resolve?: ResolveRequest) => {
    const epIndex = episodes.findIndex(e => e.number === ep)
    const epInfo = episodes[epIndex]
    const localPath = !manual && !src?.local ? localFileFor(a.id, ep) : null
    const downloaded = localPath ? downloadedSourceFor(a.id, ep) : null
    const finalSrc = localPath ?? url
    const finalResolve = localPath ? undefined : resolve
    const finalSource = localPath
      ? { addon: 'İndirilen', label: localPath.split(/[\\/]/).pop() ?? label, size: downloaded?.size, key: downloaded?.key, local: true }
      : { addon: src?.addon ?? '', label, size: src?.size, key, local: src?.local }
    // Next / previous from the player skips filler episodes when that is turned on
    const step = (dir: 1 | -1) => {
      if (offlineView) return { n: episodes[epIndex + dir]?.number ?? ep + dir, skipped: 0 }
      let n = ep + dir
      let skipped = 0
      while (settings?.skipFillers && kind(n) === 'filler' && n + dir >= 1 && n + dir <= episodes.length) (n += dir), skipped++
      return { n, skipped }
    }
    const switchTo = (dir: 1 | -1) => () => {
      const { n, skipped } = step(dir)
      skippedFillers.current = skipped
      fromPlayer.current = true
      openEpisode(n, false)
    }
    const notice = skippedFillers.current ? `${skippedFillers.current} filler bölüm atlandı` : undefined
    skippedFillers.current = 0
    const sequel = offlineView ? undefined : (
      (rel ?? a.relations).find(r => r.relation === 'SEQUEL' && r.format !== 'SPECIAL' && r.format !== 'MUSIC' && r.status !== 'NOT_YET_RELEASED') ??
      (rel ?? a.relations).find(r => r.relation === 'SEQUEL' && r.status !== 'NOT_YET_RELEASED'))
    const nextAction =
      epIndex >= 0 && epIndex < episodes.length - 1
        ? switchTo(1)
        : sequel
          ? () => {
              if (!settings?.autoSource) void window.api.playerManual()
              go({ name: 'anime', id: sequel.id, ep: 1 })
            }
          : undefined
    const onPrev = (offlineView ? epIndex > 0 : ep > 1) && a.format !== 'MOVIE' ? switchTo(-1) : undefined
    const onGoto = a.format === 'MOVIE' ? undefined : (n: number) => {
      if (n === ep) return
      fromPlayer.current = true
      openEpisode(n, false)
    }
    navRef.current = { onNext: nextAction, onPrev, onGoto }
    setPlay({
      src: finalSrc,
      title: a.title,
      subtitle: a.format === 'MOVIE' ? finalSource.label : `${ep}. bölüm${epInfo?.title ? ' · ' + epInfo.title : ''}`,
      animeId: a.id,
      malId: a.idMal,
      episode: ep,
      episodes: a.episodes,
      cover: a.cover,
      onNext: nextAction,
      onPrev,
      notice,
      onGoto,
      episodeList: a.format === 'MOVIE' ? undefined : episodes.map(e => ({ number: e.number, title: e.title, image: e.image ?? episodeBackdrop, filler: kind(e.number) === 'filler' })),
      onPick: offlineView ? undefined : () => {
        if (!isOnline()) return
        fromPlayer.current = false
        setManual(true)
        setPickEp(ep)
      },
      // "Başka kaynak" in the player: remember this one as bad and pick again automatically.
      onRetry: offlineView ? undefined : () => {
        if (!isOnline()) return
        if (key) (failed.current[ep] ??= new Set()).add(key)
        fromPlayer.current = false
        setPickEp(ep)
      },
      expectedDuration: a.duration ? a.duration * 60 : null,
      subIds: m && !offlineView ? streamIds(a, m, ep) : undefined,
      source: finalSource,
      names,
      resolve: finalResolve,
      searchTitles: [a.romaji, a.title, a.native ?? ""].filter(Boolean),
      year: a.year,
      later,
      total: offlineView ? count : episodes.length
    })
  }

  const playLocalEpisode = (ep: number, path: string) => {
    const fileName = path.split(/[\\/]/).pop() ?? path
    const downloaded = downloadedSourceFor(a.id, ep)
    const source = { addon: 'İndirilen', size: downloaded?.size, local: true }
    if (settings?.engine === 'builtin') {
      void window.api.localUrl(path).then(src => playEpisode(ep, src, fileName, source, downloaded?.key))
    } else {
      playEpisode(ep, path, fileName, source, downloaded?.key)
    }
  }
  playLocalRef.current = playLocalEpisode

  const openEpisode = (n: number, forceManual = false) => {
    const localOnly = offlineView || !isOnline()
    if (!forceManual || localOnly) {
      const local = localFileFor(a.id, n)
      if (local) {
        setManual(false)
        setPickEp(null)
        playLocalEpisode(n, local)
        return
      }
    }
    if (localOnly) {
      fromPlayer.current = false
      toast({ kind: 'info', title: OFFLINE_EPISODE })
      return
    }
    setManual(forceManual)
    setPickEp(n)
  }

  const openDownloads = () => go({ name: 'downloads' })
  const downloadAction = { label: 'İndirilenleri aç', onClick: openDownloads }

  const startDownloadEpisode = async (n: number, stream?: ParsedStream) => {
    const epObj = episodes.find(e => e.number === n) ?? n
    toast({ kind: 'info', title: 'İndirme başlatılıyor…', detail: `${a.title} · ${n}. bölüm`, action: downloadAction })
    try {
      await downloadEpisode(a, epObj, { stream })
      toast({ kind: 'success', title: 'İndirmeye eklendi', detail: `${a.title} · ${n}. bölüm`, action: downloadAction })
    } catch (e: any) {
      toast({ kind: 'error', title: 'İndirilemedi', detail: String(e?.message ?? e), action: downloadAction })
    }
  }

  const deleteDownloadEpisode = async (n: number) => {
    try {
      await removeEpisode(a.id, n)
      toast({ kind: 'info', title: 'İndirilen silindi', detail: `${a.title} · ${n}. bölüm`, action: downloadAction })
    } catch (e: any) {
      toast({ kind: 'error', title: 'Silinemedi', detail: String(e?.message ?? e), action: downloadAction })
    }
  }

  const startHeroSourceDownload = async (ep: number, stream: ParsedStream) => {
    const anchor = dlMenuRef.current
    let warning: string | undefined
    try {
      if (!downloads.has(`${a.id}:${ep}`)) {
        const free = await availableDownloadBytes()
        if (stream.sizeBytes <= 0) warning = 'İndirme boyutu belirlenemedi.'
        else if (stream.sizeBytes > free) warning = dlSpaceWarning(stream.sizeBytes, free)
      }
    } catch {
      warning = 'İndirme başlatılamadı.'
    }
    if (dlMenuRef.current !== anchor) return
    if (warning) {
      setDlMenuWarning({ text: warning })
      setDlMenuOpen(true)
    } else {
      await startDownloadEpisode(ep, stream)
    }
  }

  const toggleSmartDownload = async () => {
    const next = !smartOn
    setSmartOn(next)
    try {
      await setSmart(a, next)
      toast({ kind: 'info', title: next ? 'Akıllı indirme açıldı' : 'Akıllı indirme kapatıldı', action: downloadAction })
    } catch (e: any) {
      setSmartOn(!next)
      toast({ kind: 'error', title: 'Akıllı indirme güncellenemedi', detail: String(e?.message ?? e), action: downloadAction })
    }
  }

  const epMenu = (ev: { clientX: number; clientY: number; preventDefault?: () => void }, n: number) => {
    const dl = downloads.get(`${a.id}:${n}`)
    const items: MenuItem[] = [
      { label: 'Oynat', icon: <Ic d={P.play} size={15} />, onClick: () => openEpisode(n, false) },
      ...(offlineView ? [] : [{ label: 'Kaynağı kendim seçeyim', icon: <Ic d={P.list} size={15} />, onClick: () => openEpisode(n, true) }]),
      ...(!canDownload() || (offlineView && !dl) ? [] : [{ sep: true, label: '' }]),
      ...(!canDownload() || (offlineView && !dl) ? [] : !dl
        ? [
            { label: 'İndir', icon: <Ic d={DL_ICON} size={15} />, onClick: () => void startDownloadEpisode(n) },
            { label: 'Kaynağı seçip indir', icon: <Ic d={P.list} size={15} />, onClick: () => setDlPickEp(n) }
          ]
        : [
            { label: 'İndirileni sil', icon: <Ic d={P.trash} size={15} />, danger: true, onClick: () => void deleteDownloadEpisode(n) }
          ])
    ]
    menu(ev, items)
  }

  /** Click plays episode n; right click or a long press opens the menu (play / pick the source myself). */
  const pressProps = (n: number) => ({
    onClick: () => {
      if (press.current === -1) return void (press.current = 0) // long press already opened the menu
      openEpisode(n, false)
    },
    onContextMenu: (ev: React.MouseEvent) => epMenu(ev, n),
    onPointerDown: (ev: React.PointerEvent) => {
      if (ev.button !== 0) return
      const { clientX, clientY } = ev
      press.current = window.setTimeout(() => {
        press.current = -1
        epMenu({ clientX, clientY }, n)
      }, 550)
    },
    onPointerUp: () => press.current > 0 && (clearTimeout(press.current), (press.current = 0)),
    onPointerLeave: () => press.current > 0 && (clearTimeout(press.current), (press.current = 0))
  })

  const ids = !offlineView && pickEp != null && m ? streamIds(a, m, pickEp) : null
  const dlIds = !offlineView && dlPickEp != null && m ? streamIds(a, m, dlPickEp) : null
  const discover = (f: Parameters<typeof go>[0]) => go(f)
  const status = STATUS.find(s => s.id === mine?.status)
  const relations = offlineView ? [] : rel ?? a.relations
  // a second click while it is choosing cancels it
  const nextRandom = async () => {
    if (!rnd) return
    const request = ++roll.current
    if (rolling) return setRolling(false)
    if (canRandomForward) {
      forward()
      document.querySelector('.content')?.scrollTo(0, 0)
      return
    }
    setRolling(true)
    try {
      const r = await randomAnime(rnd, id)
      if (request !== roll.current) return
      if (r) go({ name: 'anime', id: r.id, rnd })
      else toast('Bu filtrelerle başka anime bulunamadı.')
    } catch {
      if (request === roll.current) toast('Rastgele anime seçilemedi.')
    } finally {
      if (request === roll.current) setRolling(false)
    }
  }

  const hasKinds = !!fillers && (fillers.filler.length > 0 || fillers.mixed.length > 0)
  // Finished (status or every episode watched): the button starts over instead of "continue from the last"
  const rewatching = mine?.status === 'rewatch'
  const finished = !!mine && !rewatching && a.format !== 'MOVIE' && (mine.status === 'done' || (a.episodes != null && mine.progress >= a.episodes))
  const resume = settings ? readResume(settings.activeProfile, a.id, settings.profiles[0]?.id) : null
  const nextEp = (finished ? episodes[0] : episodes.find(e => e.number > progress) ?? episodes.at(-1))?.number ?? 1
  const hasActiveDownloads = [...downloads.values()].some(d => d.animeId === a.id && dlActive(d.status))
  const dateFmt = (d: string) => new Date(d).toLocaleDateString(getUiLang() === 'en' ? 'en-US' : 'tr-TR', { day: 'numeric', month: 'short', year: 'numeric' })
  const phone = MOBILE && !isTv
  const countdown = a.status === 'RELEASING' && a.nextAiringAt && a.nextEpisode
    ? <Countdown at={a.nextAiringAt} ep={a.nextEpisode} compact={phone} />
    : null

  return (
    <div className={'detail2' + (detailBanner ? ' has-banner' : '')}>
      <div className="d2-bg" style={{ backgroundImage: `url(${episodeBackdrop})` }} />
      <div className="d2-wrap">
        <aside className="d2-side">
          <button className="circ sm" onClick={back} aria-label="Geri" title="Geri"><Ic d={P.left} size={18} /></button>
          <DetailImage key={String(offlineView)} className="d2-cover" src={a.cover}
            fallback={<div className="d2-cover d2-cover-placeholder"><Ic d={P.film} size={32} /></div>} />
          {!phone && countdown}
          <dl className="d2-facts">
            {a.format && (<><dt>Format</dt><dd><button className="ulink" onClick={() => discover({ name: 'discover', f: { format: a.format! } })}>{FORMAT_TR[a.format] ?? a.format}</button></dd></>)}
            {a.format !== 'MOVIE' && (<><dt>Bölümler</dt><dd>{a.episodes ?? (aired ? `${aired}+` : '?')}</dd></>)}
            {a.duration ? (<><dt>Süre</dt><dd>{`${a.duration} dk`}</dd></>) : null}
            {a.status && (<><dt>Durum</dt><dd><button className="ulink" onClick={() => discover({ name: 'discover', f: { status: a.status! } })}>{STATUS_TR[a.status] ?? a.status}</button></dd></>)}
            {a.score != null && (<><dt>Puan</dt><dd className="d2-score"><Ic d={P.star} size={14} fill /> {a.score.toFixed(1)}</dd></>)}
            {a.studioList.length > 0 && (
              <><dt>Stüdyo</dt><dd>{a.studioList.map(s => <button key={s.id} className="ulink" onClick={() => discover({ name: 'discover', f: { studio: s } })}>{s.name}</button>)}</dd></>
            )}
            {a.season && a.year ? (
              <><dt>Sezon</dt><dd><button className="ulink" onClick={() => discover({ name: 'discover', f: { season: a.season!, year: a.year! } })}>{`${SEASON_TR[a.season]} ${a.year}`}</button></dd></>
            ) : null}
            {mine && (<><dt>İlerlemen</dt><dd>{`${mine.progress}/${a.episodes ?? '?'}`}{mine.score ? ` · ★ ${mine.score}` : ''}</dd></>)}
            {offlineView && status && <><dt>Liste durumu</dt><dd>{status.label}</dd></>}
            {(a.romaji !== a.title || a.native) && (<><dt>Diğer adlar</dt><dd className="d2-alt">{[a.romaji !== a.title ? a.romaji : null, a.native].filter(Boolean).join(' · ')}</dd></>)}
          </dl>
        </aside>

        <main className="d2-main">
          <TitleLogo src={later || offlineView ? null : m?.logo} title={a.title} className="d2-logo" />
          {offlineView && <p className="d2-offline-note muted">Çevrimdışı görünüm — yalnızca indirilen bölümler oynatılabilir</p>}
          <div className="pills">
            {rewatching && (
              <span className="pill"><Ic d={P.rewatch} size={13} /> {mine.repeat == null ? 'Tekrar izleniyor' : `Tekrar izleniyor · ${mine.repeat + 1}. kez`}</span>
            )}
            {a.score != null && <span className="pill"><Ic d={P.star} size={13} fill /> {a.score.toFixed(1)}</span>}
            {mine?.score != null && (
              <button className="pill mine-score" onClick={() => modal(<ListEditor a={a} onClose={() => modal(null)} />)} title="Verdiğin puanı düzenle">
                <Ic d={P.star} size={13} fill /> Puanın: {mine.score}
              </button>
            )}
            {a.year && <button className="pill" onClick={() => discover({ name: 'discover', f: { year: a.year! } })}><Ic d={P.clock} size={13} /> {a.year}</button>}
            {a.format !== 'MOVIE' && aired > 0 && <span className="pill">{`${a.episodes ?? aired} bölüm`}</span>}
            {a.format && <button className="pill" onClick={() => discover({ name: 'discover', f: { format: a.format! } })}>{FORMAT_TR[a.format] ?? a.format}</button>}
            {a.genres.map(g => (
              <button key={g} className="pill" onClick={() => discover({ name: 'discover', f: { genres: [g] } })}>{GENRE_TR[g] ?? g}</button>
            ))}
          </div>
          {a.description && <Synopsis key={a.id} id={a.id} source={a.description} translate={translate} />}

          <div className="hero3-btns">
            {episodes.length > 0 && (
              <button className="pill-play" title={offlineView ? undefined : 'Sağ tık / basılı tut: kaynağı kendin seç'} {...pressProps(nextEp)}>
                <Ic d={P.play} size={18} fill /> {rewatching ? `${nextEp}. bölümle devam et` : a.format === 'MOVIE' ? 'İzle' : finished ? 'Baştan izle' : mine?.progress ? `${nextEp}. bölümden devam et` : '1. bölümü izle'}
              </button>
            )}
            <button className={'circ' + (mine?.status === 'done' ? ' on' : '')} onClick={() => modal(<ListEditor a={a} onClose={() => modal(null)} />)} aria-label={status ? status.label : 'Listeye ekle'} title={status ? status.label : 'Listeye ekle'}>
              <Ic d={status ? status.icon : P.plus} size={20} sw={2.4} />
            </button>
            {!offlineView && a.trailer && (
              <button className="circ" onClick={() => modal(<TrailerDialog id={a.trailer!} mal={a.idMal} title={a.title} onClose={() => modal(null)} />)} aria-label="Fragman" title="Fragman">
                <Ic d={P.film} size={19} />
              </button>
            )}
            {!offlineView && <button className="circ al" onClick={() => window.open(`https://anilist.co/anime/${a.id}`)} aria-label="AniList’te aç" title="AniList’te aç">AL</button>}
            {!offlineView && a.idMal && <button className="circ al" onClick={() => window.open(`https://myanimelist.net/anime/${a.idMal}`)} aria-label="MyAnimeList’te aç" title="MyAnimeList’te aç">MAL</button>}
            {relations.length > 0 && (
              <button className="circ" onClick={() => modal(<WatchOrder a={a} onClose={() => modal(null)} />)} aria-label="İzleme sırası" title="İzleme sırası">
                <Ic d={P.order} size={19} />
              </button>
            )}
            {!offlineView && episodes.length > 0 && canDownload() && (
              <div className="dl-menu-wrap" ref={dlMenuRef}>
                <button
                  className={'hero-dl-btn' + (dlMenuOpen ? ' on' : '')}
                  aria-expanded={dlMenuOpen}
                  aria-haspopup="dialog"
                  onClick={() => { setDlMenuWarning(null); setDlMenuOpen(open => !open) }}
                >
                  <Ic d={DL_ICON} size={17} /> İndir
                  {hasActiveDownloads && <span className="dl-active-dot" role="img" aria-label="Etkin indirmeler" />}
                </button>
                {dlMenuOpen && (
                  <div className="dl-pop" popover="manual" role="dialog" aria-label="İndir" ref={popover => {
                    if (!popover || popover.matches(':popover-open')) return
                    if (isTv) {
                      popover.showPopover()
                      const firstOption = popover.querySelector<HTMLButtonElement>('.dl-pop-q:not(:disabled)')
                        ?? popover.querySelector<HTMLButtonElement>('button:not(:disabled)')
                      firstOption?.focus({ preventScroll: true })
                      return
                    }
                    const anchor = dlMenuRef.current?.getBoundingClientRect()
                    if (!anchor) return
                    const width = Math.min(390, window.innerWidth - 40)
                    const below = window.innerHeight - anchor.bottom
                    const above = anchor.top
                    popover.style.left = `${Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12))}px`
                    popover.style.maxHeight = `${Math.max(above, below) - 20}px`
                    if (below >= above) popover.style.top = `${anchor.bottom + 8}px`
                    else popover.style.bottom = `${window.innerHeight - anchor.top + 8}px`
                    popover.showPopover()
                  }}>
                    <DownloadMenu key={a.id} anime={a} episodes={episodes} status={mine?.status}
                      watched={mine?.progress ?? 0} smartOn={smartOn} toggleSmart={() => void toggleSmartDownload()}
                      close={() => setDlMenuOpen(false)} initialWarning={dlMenuWarning} pickSource={ep => {
                        if (document.documentElement.classList.contains('tv')) setDlMenuOpen(false)
                        heroDlPicker.current = true
                        setDlPickEp(ep)
                      }} />
                  </div>
                )}
                </div>
            )}
          </div>

          {phone && countdown}
          {rnd && !offlineView && (
            <nav className="rnd-nav" aria-label="Rastgele anime">
              <button className="tchip" disabled={!canRandomBack} onClick={() => {
                back()
                document.querySelector('.content')?.scrollTo(0, 0)
              }}><Ic d={P.left} size={15} /> Önceki</button>
              <button className="tchip on" onClick={nextRandom} aria-busy={rolling}>
                <Ic d={rolling ? P.x : canRandomForward ? P.right : P.shuffle} size={15} /> {rolling ? 'İptal' : 'Sıradaki'}
              </button>
            </nav>
          )}
          <nav className="d2-tabs">
            <button aria-pressed={tab === 'eps'} onClick={() => setDtab('eps')}><Ic d={P.list} size={16} /> {a.format === 'MOVIE' ? 'İzle' : 'Bölümler'} <small>{episodes.length}</small></button>
            {relations.length > 0 && (
              <button aria-pressed={dtab === 'rel'} onClick={() => setDtab('rel')}><Ic d={P.film} size={16} /> İlişkili <small>{relations.length}</small></button>
            )}
          </nav>

          {tab === 'eps' && (
            <section className="d2-eps">
              {episodes.length > 12 && (
                <div className="searchbox wide">
                  <Ic d={P.search} size={16} />
                  <input value={epQuery} onChange={e => setEpQuery(e.target.value)} placeholder="Bölüm ara (numara ya da ad)" />
                </div>
              )}
              <div className="d2-tools">
                {episodes.length > 1 && (
                  <button className="tchip" onClick={() => setNewestFirst(v => !v)}><Ic d={P.list} size={14} /> {newestFirst ? 'En yeni' : 'En eski'}</button>
                )}
                {hasKinds && fillers!.filler.length > 0 && (
                  <button className="tchip" aria-pressed={hideFiller} onClick={() => setHideFiller(v => !v)}>Filler’ı gizle <small>{fillers!.filler.length}</small></button>
                )}
                {hasKinds && fillers!.filler.length > 0 && (
                  <button
                    className="tchip"
                    aria-pressed={!!settings?.skipFillers}
                    title="Sonraki bölüme geçerken filler bölümleri atla (oynatıcının ayarlarında da var)"
                    onClick={async () => setSettings(await window.api.setSettings({ skipFillers: !settings?.skipFillers }))}
                  >
                    <Ic d={P.skip} size={13} /> Filler’ı otomatik atla
                  </button>
                )}
                {pages > 1 && <span className="tsep" />}
                {pages > 1 &&
                  Array.from({ length: pages }, (_, i) => (
                    <button key={i} className="tchip" aria-pressed={!all && i === curPage} onClick={() => setRange(i)}>
                      {i * PAGE + 1}–{Math.min(episodes.length, (i + 1) * PAGE)}
                    </button>
                  ))}
                {pages > 1 && <button className="tchip" aria-pressed={all} onClick={() => setRange(-1)}>Tümü</button>}
              </div>
              {hasKinds && (
                <p className="legend">
                  <i className="lg-mixed" /> <b>Karışık: hikâye + filler</b> <i className="lg-filler" /> <b>Filler: hikâye dışı</b>
                </p>
              )}
              {!offlineView && !m?.kitsu && m && <p className="muted">Bu anime eklentilerin kullandığı kimliklerle eşleşmiyor; kaynaklar adıyla aranıyor.</p>}
              {episodes.length === 0 && <div className="state">{offlineView ? 'İndirilmiş bölüm yok.' : 'Henüz yayınlanmış bölüm yok.'}</div>}
              <div className="episodes2">
                {(newestFirst ? [...listed].reverse() : listed).map(e => {
                  const watched = (mine?.progress ?? 0) >= e.number
                  const resumeFraction = resume && resume.ep === e.number ? resume.t / resume.d : 0
                  const k = kind(e.number)
                  const spoil = !!settings?.hideSpoilers && !watched && a.format !== 'MOVIE'
                  const cached = translate && episodeResult?.id === id ? episodeResult.entries[e.number] : undefined
                  const overview = cached && e.overview && cached.src === sourceHash(e.overview) ? cached.tr : e.overview
                  const dl = downloads.get(`${a.id}:${e.number}`)
                  const dlPct = dl ? (dl.status === 'done' ? 100 : dl.total > 0 ? Math.min(100, Math.round((dl.bytes / dl.total) * 100)) : 0) : 0
                  const card = (
                    <button key={e.number} className={'ep2' + (watched ? ' watched' : '') + (spoil ? ' spoil' : '') + (e.number === nextEp && mine ? ' next' : '') + (e.number === upcoming ? ' upcoming' : '')} {...pressProps(e.number)}>
                      <div className="ep2-thumb">
                        <DetailImage key={String(offlineView)} src={e.image}
                          loading={document.documentElement.classList.contains('tv') ? 'eager' : 'lazy'}
                          fallback={<div className="ep-ph art" style={{ backgroundImage: `url(${episodeBackdrop})` }} />} />
                        <span className="ep2-badge">{a.format === 'MOVIE' ? 'Film' : `${e.number}. bölüm`}{k && <span className={'ep2-kind ' + k}>{k === 'filler' ? 'Filler' : 'Karışık'}</span>}</span>
                        {dl?.status === 'done' && (
                          <span className="ep2-dl done" title="İndirildi" aria-label="İndirildi">
                            <Ic d={P.check} size={12} sw={3} />
                          </span>
                        )}
                        {dl?.status === 'downloading' && (
                          <span className="ep2-dl active" title={`İndiriliyor %${dlPct}`}>
                            <svg className="dl-ring" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                              <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.28" strokeWidth="2" />
                              <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray={37.7} strokeDashoffset={37.7 * (1 - dlPct / 100)} transform="rotate(-90 8 8)" />
                            </svg>
                            %{dlPct}
                          </span>
                        )}
                        {(dl?.status === 'queued' || dl?.status === 'waiting_net' || dl?.status === 'expired') && (
                          <span className="ep2-dl queued" title={dl.status === 'waiting_net' ? 'Bağlantı bekleniyor (tarifeli)' : dl.status === 'expired' ? 'Bağlantı yenileniyor' : 'Sırada'}>
                            <Ic d={DL_ICON} size={12} sw={2.4} />
                          </span>
                        )}
                        {dl?.status === 'paused' && (
                          <span className="ep2-dl paused" title="Duraklatıldı">
                            <Ic d={P.pause} size={12} sw={2.6} />
                          </span>
                        )}
                        {dl?.status === 'error' && (
                          <span className="ep2-dl err" title={dl.error ? `Hata: ${dl.error}` : 'Hata'}>!</span>
                        )}
                        {watched && <span className="ep2-watched"><Ic d={P.check} size={12} sw={3} /> İzlendi</span>}
                        {e.number === upcoming && !watched && <span className="ep2-soon">Yakında</span>}
                        {a.duration ? <span className="ep2-dur">{`${a.duration} dk`}</span> : null}
                        {!watched && resumeFraction > 0 && resumeFraction < (settings?.watchedAt ?? 0.8) && (
                          <div className="cw-bar" role="progressbar" aria-label="İzleme ilerlemesi" aria-valuenow={Math.round(resumeFraction * 100)}>
                            <i style={{ width: (resumeFraction * 100) + '%' }} />
                          </div>
                        )}
                        <span className="ep2-play"><Ic d={P.play} size={22} fill /></span>
                      </div>
                      <div className="ep2-text">
                        <strong>{a.format === 'MOVIE' ? a.title : spoil ? `${e.number}. bölüm` : e.title ?? `${e.number}. bölüm`}</strong>
                        {overview && !spoil && <p>{overview}</p>}
                        {e.airDate && <small>{dateFmt(e.airDate)}</small>}
                      </div>
                    </button>
                  )
                  if (!MOBILE || isTv) return card
                  return (
                    <div className="ep2-with-options" key={e.number}>
                      {card}
                      <button type="button" className="ep2-options" aria-label={`${e.number}. bölüm seçenekleri`} onClick={ev => {
                        ev.stopPropagation()
                        const anchor = ev.currentTarget.getBoundingClientRect()
                        epMenu({ clientX: anchor.left, clientY: anchor.bottom }, e.number)
                      }}>⋮</button>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {tab === 'rel' && (
            <div className="grid2">
              {relations.map(r => (
                <div key={r.id} className="rel">
                  <small>{REL_TR[r.relation ?? ''] ?? ''}</small>
                  <AnimeCard a={r} />
                </div>
              ))}
            </div>
          )}
        </main>
      </div>

      {pickEp != null && ids && (
        <StreamPicker
          key={pickEp + (manual ? 'm' : '')}
          type={ids.type}
          ids={ids.ids}
          titles={[a.romaji, a.title, a.native ?? ""].filter(Boolean)}
          title={`${a.title} · ${a.format === 'MOVIE' ? 'Film' : pickEp + '. bölüm'}`}
          episode={a.format === 'MOVIE' ? null : pickEp}
          year={a.year}
          total={episodes.length}
          later={laterSeason(a, a.relations)}
          auto={!!settings?.autoSource && !manual}
          skip={failed.current[pickEp] ?? new Set()}
          onClose={() => setPickEp(null)}
          quiet={quiet}
          onNeedUser={() => {
            // No source could be started automatically: close the opening screen and show the list.
            if (opening.current || (fromPlayer.current && playerOpen)) {
              toList.current = true
              window.api.playerManual()
            }
            opening.current = false
            fromPlayer.current = false
          }}
          onPlay={(url, s, key) => {
            const ep = pickEp
            opening.current = false
            fromPlayer.current = false
            setPickEp(null)
            playEpisode(ep, url, s.label, { addon: s.addon, size: s.size }, key, resolveRequest(s, a.format === 'MOVIE' ? null : ep))
          }}
        />
      )}

      {dlPickEp != null && dlIds && (
        <StreamPicker
          key={'dl:' + dlPickEp}
          type={dlIds.type}
          ids={dlIds.ids}
          titles={[a.romaji, a.title, a.native ?? ''].filter(Boolean)}
          title={`${a.title} · ${a.format === 'MOVIE' ? 'Film' : dlPickEp + '. bölüm'}`}
          episode={a.format === 'MOVIE' ? null : dlPickEp}
          year={a.year}
          total={episodes.length}
          later={laterSeason(a, a.relations)}
          auto={false}
          skip={new Set()}
          heading="İndirilecek kaynağı seç"
          onClose={() => { heroDlPicker.current = false; setDlPickEp(null) }}
          onPick={s => {
            const ep = dlPickEp
            setDlPickEp(null)
            const fromHero = heroDlPicker.current
            heroDlPicker.current = false
            if (fromHero) void startHeroSourceDownload(ep, s)
            else void startDownloadEpisode(ep, s)
          }}
        />
      )}
    </div>
  )
}
