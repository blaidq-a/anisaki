import { useMemo, useState } from 'react'
import { getDownloadMetadata, useDownloads } from '../lib/downloads'
import { useStore } from '../store'

type Snapshot = ReturnType<typeof getDownloadMetadata>[number]['snapshot']
type DownloadedAnime = { snapshot: Snapshot; count: number }

export function useOfflineLibrary(active: boolean): DownloadedAnime[] {
  const downloads = useDownloads()
  return useMemo(() => {
    if (!active) return []

    const counts = new Map<number, number>()
    for (const { animeId, status } of downloads.values()) {
      if (status === 'done') counts.set(animeId, (counts.get(animeId) ?? 0) + 1)
    }

    const metadata = getDownloadMetadata()
    const anime: DownloadedAnime[] = []
    for (const [id, count] of counts) {
      const snapshot = metadata[id]?.snapshot
      if (snapshot) anime.push({ snapshot, count })
    }
    return anime
  }, [active, downloads])
}

function OfflineCard({ snapshot: { id, title, cover }, count }: DownloadedAnime) {
  const { go } = useStore()
  const [failedCover, setFailedCover] = useState<string | null>(null)

  return (
    <button className="card" onClick={() => go({ name: 'anime', id })} title={title}>
      <div className="poster" style={{ width: '100%', backgroundColor: '#181818' }}>
        {cover && cover !== failedCover ? (
          <img src={cover} alt="" loading="lazy" draggable={false} onError={() => setFailedCover(cover)} />
        ) : (
          <span aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', color: '#fff', fontSize: '2rem' }}>
            {Array.from(title.trim())[0]?.toUpperCase()}
          </span>
        )}
        <div className="poster-txt">
          <h3>{title}</h3>
          <div className="meta">{`${count} bölüm indirildi`}</div>
        </div>
      </div>
    </button>
  )
}

export function OfflineLibrary({ anime }: { anime: DownloadedAnime[] }) {
  return (
    <div className="page">
      <div className="row-head"><h2>Animeler</h2></div>
      {anime.length ? (
        <div className="grid">
          {anime.map(item => <OfflineCard key={item.snapshot.id} {...item} />)}
        </div>
      ) : (
        <div className="state">Henüz indirilmiş anime yok.</div>
      )}
    </div>
  )
}
