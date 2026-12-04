import type { Anime } from '../../lib/anilist'
import { useStore } from '../../store'
import { useCardMenu } from '../ui'

type CardAnime = Pick<Anime, 'id' | 'title' | 'cover' | 'score' | 'format' | 'episodes' | 'year'> & Partial<Pick<Anime, 'nextEpisode' | 'duration' | 'genres' | 'banner'>>

/**
 * Landscape card for the TV rows (Home): the show's wide picture, the title and one line of info. Same
 * click / menu as the poster card (components/AnimeCard.tsx), which the phone and desktop keep.
 */
export function TvCard({ a, ep, sub, rank, progress }: { a: CardAnime; ep?: number; sub?: string; rank?: number; progress?: number }) {
  const { go, settings } = useStore()
  const cardMenu = useCardMenu()
  const mine = settings?.library[a.id]
  const pct = progress ?? (mine && a.episodes ? Math.min(100, (mine.progress / a.episodes) * 100) : null)
  const eps = a.episodes ?? (a.nextEpisode ? a.nextEpisode - 1 : null)
  return (
    <button className="tvcard" onClick={() => go({ name: 'anime', id: a.id, ep })} onContextMenu={e => cardMenu(e, a, ep)} title={a.title}>
      <div className="tvcard-img" style={{ backgroundImage: `url(${a.banner ?? a.cover})` }}>
        {rank != null && <span className="tvcard-rank">{rank}</span>}
        {ep != null && <span className="tvcard-ep">{`${ep}. bölüm`}</span>}
        {pct != null && (
          <div className="tvcard-bar">
            <i style={{ width: pct + '%' }} />
          </div>
        )}
      </div>
      <div className="tvcard-txt">
        <strong>{a.title}</strong>
        <small>{sub ?? (mine ? `${mine.progress}/${a.episodes ?? '?'} bölüm izlendi` : [a.format === 'MOVIE' ? 'Film' : eps ? `${eps} bölüm` : null, a.score != null ? `★ ${a.score.toFixed(1)}` : null].filter(Boolean).join(' · '))}</small>
      </div>
    </button>
  )
}
