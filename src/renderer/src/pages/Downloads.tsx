import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { DlState } from '../../../shared/types'
import { Ic, P } from '../components/ui'
import { cancelPlan, retryPlan, retryEpisode, downloadedSourceFor, getDownloadMetadata, handleExpired, removeEpisode, setSmart, useDownloads, usePlans } from '../lib/downloads'
import { isOnline, useOnline } from '../lib/net'
import { useStore } from '../store'

const DL_ICON = 'M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2'
const CHEVRON = 'm6 9 6 6 6-6'
const MOBILE = !!(window as any).ANISAKI_MOBILE

const isActive = ({ status }: DlState) => status === 'queued' || status === 'downloading' || status === 'waiting_net'
const isResumable = ({ status }: DlState) => status === 'paused' || status === 'error' || status === 'expired'
const opensByDefault = (st: DlState) => isActive(st) || st.status === 'error' || st.status === 'expired'

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 MB'
  if (n >= 1_073_741_824) return `${(n / 1_073_741_824).toFixed(2)} GB`
  return `${(n / 1_048_576).toFixed(n >= 100 * 1_048_576 ? 0 : 1)} MB`
}

function progressPct(st: DlState): number {
  if (st.status === 'done') return 100
  if (st.total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((st.bytes / st.total) * 100)))
}

function statusText(st: DlState): string {
  switch (st.status) {
    case 'queued':
      return 'Sırada'
    case 'downloading': {
      const pct = progressPct(st)
      const mbps = (Math.max(0, st.speed) / 1_048_576).toFixed(1)
      // one season pack = one torrent: its pieces come mostly in file order, so later episodes wait
      // the native speed is smoothed, so this shows only after ~20 s without data
      if (st.speed < 1024) return pct > 0 ? `İndiriliyor %${pct} · veri bekleniyor` : 'Eşlere bağlanılıyor…'
      return `İndiriliyor %${pct} · ${mbps} MB/s`
    }
    case 'paused':
      return 'Duraklatıldı'
    case 'done':
      return 'Tamamlandı'
    case 'error':
      return st.error ? `Hata: ${st.error}` : 'Hata'
    case 'waiting_net':
      return 'Bağlantı bekleniyor (tarifeli)'
    case 'expired':
      return 'Bağlantı yenileniyor'
  }
}

function OfflineCover({ src, title }: { src?: string | null; title: string }) {
  const [broken, setBroken] = useState(false)
  useEffect(() => { setBroken(false) }, [src])
  if (!src || broken) {
    return (
      <div className="dl-cover dl-cover-fb" aria-hidden="true">
        <span>{title.trim()[0]?.toUpperCase() || '?'}</span>
      </div>
    )
  }
  return <img className="dl-cover" src={src} alt="" onError={() => setBroken(true)} />
}

export function Downloads() {
  const online = useOnline()
  const { settings, setPlay, go, modal, toast } = useStore()
  const downloads = useDownloads()
  const plans = usePlans()
  const [metaVer, setMetaVer] = useState(0)
  const [disk, setDisk] = useState<{ free: number; used: number } | null>(null)
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set())
  const [groupOpen, setGroupOpen] = useState<Map<number, boolean>>(() => new Map())
  const [bulkDeleting, setBulkDeleting] = useState(false)

  const metaMap = useMemo(() => getDownloadMetadata(), [downloads, metaVer])

  const doneCount = useMemo(() => {
    let n = 0
    for (const st of downloads.values()) if (st.status === 'done') n++
    return n
  }, [downloads])

  useEffect(() => {
    let live = true
    const read = async () => {
      try {
        const dir = settings?.downloadDir || (await window.api.downloads.defaultDir())
        const info = await window.api.downloads.diskInfo(dir)
        if (live) setDisk(info)
      } catch {
        /* ignore disk read errors */
      }
    }
    read()
    // files are deleted (and written) after the list changes: re-measure while the page is open
    const t = window.setInterval(read, 4000)
    return () => { live = false; window.clearInterval(t) }
  }, [settings?.downloadDir, downloads.size, doneCount])

  const groups = useMemo(() => {
    const map = new Map<number, DlState[]>()
    for (const st of downloads.values()) {
      const list = map.get(st.animeId)
      if (list) list.push(st)
      else map.set(st.animeId, [st])
    }
    return [...map.entries()]
      .map(([animeId, items]) => {
        const sorted = [...items].sort((a, b) => a.ep - b.ep)
        const meta = metaMap[animeId]
        const title = meta?.snapshot.title ?? `Anime #${animeId}`
        const totalSize = sorted.reduce((acc, s) => acc + Math.max(s.bytes, s.total), 0)
        return { animeId, items: sorted, meta, title, totalSize }
      })
      .sort((a, b) => a.title.localeCompare(b.title))
  }, [downloads, metaMap])

  useEffect(() => {
    if (!MOBILE) return
    setGroupOpen(prev => {
      const unopened = groups.filter(({ animeId, items }) => !prev.has(animeId) && items.some(opensByDefault))
      if (!unopened.length) return prev
      const next = new Map(prev)
      for (const { animeId } of unopened) next.set(animeId, true)
      return next
    })
  }, [groups])

  const runAction = async (id: string, fn: () => Promise<unknown>) => {
    setBusyIds(prev => new Set(prev).add(id))
    try {
      await fn()
    } catch (e: any) {
      toast({ kind: 'error', title: 'İşlem başarısız', detail: String(e?.message ?? e) })
    } finally {
      setBusyIds(prev => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }

  const playDownloaded = async (st: DlState, meta: ReturnType<typeof getDownloadMetadata>[number] | undefined) => {
    if (!st.path) return
    if (!MOBILE && isOnline()) {
      go({ name: 'anime', id: st.animeId, ep: st.ep })
      return
    }
    const src = settings?.engine === 'builtin' ? await window.api.localUrl(st.path) : st.path
    const snap = meta?.snapshot
    const epSnap = snap?.episodes.find(e => e.n === st.ep)
    const title = snap?.title ?? `Anime #${st.animeId}`
    const isMovie = snap?.format === 'MOVIE'
    const subtitle = isMovie ? 'Film' : `${st.ep}. bölüm${epSnap?.title ? ' · ' + epSnap.title : ''}`
    const fileName = st.path.split(/[\\/]/).pop() ?? st.path
    const downloaded = downloadedSourceFor(st.animeId, st.ep)
    setPlay({
      src,
      title,
      subtitle,
      animeId: st.animeId,
      malId: snap?.idMal ?? null,
      episode: st.ep,
      episodes: snap?.episodes.length || null,
      cover: snap?.cover,
      source: { addon: 'İndirilen', label: fileName, key: downloaded?.key, local: true, size: downloaded?.size }
    })
  }

  const bulkControl = (items: DlState[], all = false) => {
    const active = items.filter(isActive)
    if (!active.length && !items.some(st => st.status === 'paused' || st.status === 'expired')) return null
    const targets = active.length ? active : items.filter(isResumable)
    const action = active.length ? 'pause' : 'resume'
    const label = active.length
      ? (all ? 'Tümünü duraklat' : 'Duraklat')
      : (all ? 'Tümünü sürdür' : 'Sürdür')
    return (
      <button
        className="btn ghost sm"
        disabled={bulkDeleting || items.some(st => busyIds.has(st.id))}
        onClick={e => {
          e.stopPropagation()
          void Promise.all(targets.map(st => runAction(st.id, () =>
            action === 'resume' && st.status === 'expired' ? handleExpired(st) : window.api.downloads[action](st.id))))
        }}
      >
        {label}
      </button>
    )
  }

  const toggleGroup = (animeId: number, defaultOpen: boolean) => {
    setGroupOpen(prev => new Map(prev).set(animeId, !(prev.get(animeId) ?? defaultOpen)))
  }

  const deleteEpisodes = async (items: DlState[]) => {
    setBulkDeleting(true)
    let failed = false
    try {
      for (const { animeId, ep } of items) {
        try {
          await removeEpisode(animeId, ep)
        } catch (error) {
          failed = true
          console.error('Download deletion failed', { animeId, ep, error })
        }
      }
      if (failed) toast({ kind: 'error', title: 'Bazı bölümler silinemedi.' })
    } finally {
      setBulkDeleting(false)
    }
  }

  const confirmDelete = (title: string, message: ReactNode, onDelete: () => Promise<unknown>) => {
    modal(
      <div className="dialog dl-confirm" role="dialog" aria-label={title}>
        <div className="trailer-head">
          <strong>{title}</strong>
          <button className="xbtn" onClick={() => modal(null)} aria-label="Kapat"><Ic d={P.x} /></button>
        </div>
        <div className="dialog-body">
          {message}
        </div>
        <div className="dialog-foot">
          <span className="grow" />
          <button className="btn ghost" onClick={() => modal(null)}>Vazgeç</button>
          <button
            className="btn danger"
            onClick={() => {
              modal(null)
              void onDelete()
            }}
          >
            Sil
          </button>
        </div>
      </div>
    )
  }

  const confirmDeleteAll = () => {
    const items = [...downloads.values()]
    const size = fmtBytes(groups.reduce((sum, group) => sum + group.totalSize, 0))
    confirmDelete('Tüm indirilenleri sil', (
      <p className="dl-confirm-msg">
        {'Tüm indirilenler'} ({`${items.length} bölüm`}, {size}) {'silinecek.'} {'Bu geri alınamaz.'}
      </p>
    ), () => deleteEpisodes(items))
  }

  const toggleSmart = async (animeId: number, on: boolean) => {
    try {
      await setSmart(animeId, on)
      setMetaVer(v => v + 1)
    } catch (e: any) {
      toast({ kind: 'error', title: 'Akıllı indirme güncellenemedi', detail: String(e?.message ?? e) })
    }
  }

  return (
    <div className="page dl-page">
      <div className="dl-head">
        <div className="row-head">
          <h1>İndirilenler</h1>
          {!online && <p>Çevrimdışı moddasın — indirdiğin bölümleri izleyebilirsin. İzleme ilerlemen bağlandığında AniList/MAL'a gönderilecek.</p>}
          <p>
            {disk
              ? `Kullanılan: ${fmtBytes(disk.used)} · Boş alan: ${fmtBytes(disk.free)}`
              : 'İndirilen bölümler çevrimdışı izlenebilir.'}
          </p>
        </div>
        <div className="dl-head-actions">
          <button className="btn ghost sm" onClick={() => go({ name: 'settings', tab: 'sources' })}>
            <Ic d={P.gear} size={15} /> İndirme ayarları
          </button>
          {bulkControl([...downloads.values()], true)}
          <button className="btn danger sm" disabled={!downloads.size || bulkDeleting || busyIds.size > 0} onClick={confirmDeleteAll}>
            Tüm indirilenleri sil
          </button>
        </div>
      </div>

      {plans.length > 0 && (
        <div className="dl-groups">
          {plans.map(plan => {
            const total = plan.episodes.length
            const finished = plan.done === total
            const status = finished
              ? `${plan.failed.length} bölüm için kaynak bulunamadı`
              : `bölümler sıraya alınıyor: ${plan.done}/${total}`
            return (
              <div key={plan.id} className="dl-row">
                <div className="dl-row-main">
                  <div><strong data-noi18n>{plan.title}</strong> — <span>{status}</span></div>
                  {finished ? (
                    <small className="muted">{`Bölümler: ${plan.failed.join(', ')}`}</small>
                  ) : (
                    <div className="dl-prog" role="progressbar" aria-label={status}
                      aria-valuenow={plan.done} aria-valuemin={0} aria-valuemax={total}>
                      <i style={{ width: `${100 * plan.done / total}%` }} />
                    </div>
                  )}
                </div>
                {finished && plan.failed.length > 0 && (
                  <button className="btn ghost sm" disabled={busyIds.has(plan.id)}
                    onClick={() => void runAction(plan.id, async () => retryPlan(plan.id))}>
                    Tekrar dene
                  </button>
                )}
                <button className="btn ghost sm" disabled={busyIds.has(plan.id)}
                  onClick={() => void runAction(plan.id, async () => cancelPlan(plan.id))}>
                  {finished ? 'Kapat' : 'İptal'}
                </button>
              </div>
            )
          })}
        </div>
      )}

      {groups.length === 0 ? (
        <div className="state dl-empty">
          <div className="dl-empty-ico"><Ic d={DL_ICON} size={28} /></div>
          <strong>Henüz indirilen bölüm yok.</strong>
          <p className="muted">Bir anime sayfasından bölümleri ya da sezonu indirerek internetsiz izleyebilirsin.</p>
        </div>
      ) : (
        <div className="dl-groups">
          {groups.map(({ animeId, items, meta, title, totalSize }) => {
            const snap = meta?.snapshot
            const smart = !!meta?.smart
            const defaultOpen = MOBILE && items.some(opensByDefault)
            const open = groupOpen.get(animeId) ?? defaultOpen
            const unfinished = items.filter(st => st.status !== 'done')
            const downloading = unfinished.filter(st => st.status === 'downloading').length
            const averagePct = downloading
              ? Math.round(unfinished.reduce((sum, st) => sum + progressPct(st), 0) / unfinished.length)
              : 0
            return (
              <section key={animeId} className="panel dl-group">
                <div
                  className="dl-group-head"
                  role="button"
                  tabIndex={0}
                  aria-expanded={open}
                  aria-labelledby={`dl-anime-name-${animeId}`}
                  onClick={() => toggleGroup(animeId, defaultOpen)}
                  onKeyDown={e => {
                    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
                    e.preventDefault()
                    if (!e.repeat) toggleGroup(animeId, defaultOpen)
                  }}
                >
                  <div className="dl-anime-btn">
                    <OfflineCover src={snap?.cover} title={title} />
                    <div className="dl-anime-info">
                      <button id={`dl-anime-name-${animeId}`} className="dl-anime-name" onClick={e => {
                        e.stopPropagation()
                        go({ name: 'anime', id: animeId })
                      }} title="Anime sayfasına git">
                        <strong>{title}</strong>
                      </button>
                      <small className="muted">
                        {`${items.length} bölüm · ${fmtBytes(totalSize)}`}
                        {!open && downloading > 0 && <> · {downloading} {'iniyor'} %{averagePct}</>}
                      </small>
                    </div>
                  </div>
                  <label className="switch dl-smart-sw" onClick={e => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={smart}
                      onChange={e => void toggleSmart(animeId, e.target.checked)}
                    />
                    <span>Akıllı indirme</span>
                  </label>
                  {bulkControl(items)}
                  <button
                    className="btn danger sm"
                    disabled={bulkDeleting || items.some(st => busyIds.has(st.id))}
                    onClick={e => {
                      e.stopPropagation()
                      confirmDelete('Tümünü sil', (
                        <p className="dl-confirm-msg">
                          <strong data-noi18n>{title}</strong> {'için indirilen'} {`${items.length} bölüm`} {'silinecek.'}
                        </p>
                      ), () => deleteEpisodes(items))
                    }}
                  >
                    Tümünü sil
                  </button>
                  <span className="dl-chevron" aria-hidden="true"><Ic d={CHEVRON} size={18} /></span>
                </div>

                {open && <div className="dl-list">
                  {items.map(st => {
                    const epSnap = snap?.episodes.find(e => e.n === st.ep)
                    const epLabel = `${st.ep}. bölüm${epSnap?.title ? ' — ' + epSnap.title : ''}`
                    const pct = progressPct(st)
                    const busy = bulkDeleting || busyIds.has(st.id)
                    const canPause = isActive(st)
                    const canResume = isResumable(st)
                    return (
                      <div key={st.id} className={'dl-row' + (st.status === 'error' ? ' is-error' : '')}>
                        <div className="dl-row-main">
                          <div className="dl-row-top">
                            <strong className="dl-ep-title">{epLabel}</strong>
                            <span className={'dl-status ' + st.status}>{statusText(st)}</span>
                          </div>
                          <div className="dl-prog" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                            <i className={st.status} style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                        <div className="dl-row-acts">
                          {st.status === 'done' && st.path && (
                            <button className="btn sm" disabled={busy} onClick={() => void playDownloaded(st, meta)}>
                              <Ic d={P.play} size={14} fill /> İzle
                            </button>
                          )}
                          {canPause && (
                            <button
                              className="btn ghost sm"
                              disabled={busy}
                              onClick={() => void runAction(st.id, () => window.api.downloads.pause(st.id))}
                            >
                              Duraklat
                            </button>
                          )}
                          {canResume && (
                            <button
                              className="btn ghost sm"
                              disabled={busy}
                              onClick={() => void runAction(st.id, () => st.status === 'expired' ? handleExpired(st) : st.status === 'error' ? retryEpisode(st) : window.api.downloads.resume(st.id))}
                            >
                              {!MOBILE ? 'Devam' : st.status === 'error' ? 'Tekrar dene' : st.status === 'expired' ? 'Bağlantıyı yenile' : 'İndirmeye devam et'}
                            </button>
                          )}
                          <button
                            className="btn danger sm"
                            disabled={busy}
                            onClick={() => confirmDelete('İndirileni sil', (
                              <>
                                <p className="dl-confirm-msg"><strong>{title}</strong> · <span>{epLabel}</span></p>
                                <p className="dl-confirm-msg">Bu bölüm diskten kalıcı olarak silinecek.</p>
                              </>
                            ), () => runAction(st.id, () => removeEpisode(st.animeId, st.ep)))}
                          >
                            Sil
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
