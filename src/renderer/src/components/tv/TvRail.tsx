import type { ReactNode } from 'react'
import { useStore, type Route } from '../../store'
import { canDownload } from '../../lib/downloads'
import { useOnline } from '../../lib/net'
import { Ic, P } from '../ui'

/** The TV's left icon rail: narrow when idle, labels open up when the remote is in it (mobile.css, html.tv). */
const ITEMS: { route: Route; label: string; icon: string }[] = [
  { route: { name: 'home' }, label: 'Ana sayfa', icon: P.home },
  { route: { name: 'discover' }, label: 'Keşfet', icon: P.compass },
  { route: { name: 'calendar' }, label: 'Takvim', icon: P.calendar },
  { route: { name: 'library' }, label: 'Listem', icon: P.bookmark },
  { route: { name: 'downloads' }, label: 'İndirilenler', icon: 'M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2' }
]

/**
 * Ara (search) opens Keşfet with its search box ready; Bildirimler is the bell (its popup as on the desktop);
 * Ayarlar and the profile sit at the bottom. Left from the page's first column enters the rail, Right / Back
 * leave it (tv.ts).
 */
export function TvRail({ bell, profile }: { bell: ReactNode; profile: ReactNode }) {
  const { route, go, settings } = useStore()
  const online = useOnline()
  const items = ITEMS.filter(item => item.route.name === 'downloads' ? canDownload() : online)
  const libCount = settings ? Object.keys(settings.library).length : 0
  const search = () => {
    go({ name: 'discover' })
    // the page is drawn after the route changes: the search box gets the focus then (not the keyboard)
    setTimeout(() => document.getElementById('dsearch')?.focus(), 150)
  }
  return (
    <aside className="tvrail" aria-label="Ana menü">
      <div>
        <div className="tvrail-brand" aria-hidden="true">
          <span className="seal" lang="ja">咲</span>
          <span className="tvrail-lbl">Anisaki</span>
        </div>
        <nav className="tvrail-nav">
          {online && <button className="tvrail-item" onClick={search} title="Ara">
            <Ic d={P.search} size={22} />
            <span className="tvrail-lbl">Ara</span>
          </button>}
          {items.map(n => (
            <button key={n.label} className="tvrail-item" aria-current={route.name === n.route.name ? 'page' : undefined} onClick={() => go(n.route)} title={n.label}>
              <Ic d={n.icon} size={22} />
              <span className="tvrail-lbl">{n.label}</span>
              {n.route.name === 'library' && libCount > 0 && <span className="tvrail-count">{libCount}</span>}
            </button>
          ))}
          {online && <div className="tvrail-bell">
            {bell}
            <span className="tvrail-lbl">Bildirimler</span>
          </div>}
        </nav>
      </div>
      <div className="tvrail-foot">
        <button className="tvrail-item" aria-current={route.name === 'settings' ? 'page' : undefined} onClick={() => go({ name: 'settings' })} title="Ayarlar">
          <Ic d={P.gear} size={22} />
          <span className="tvrail-lbl">Ayarlar</span>
        </button>
        {online && <div className="tvrail-profile">{profile}</div>}
      </div>
    </aside>
  )
}
