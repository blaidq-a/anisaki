import { resumeStart } from './lib/resume'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { PublicSettings, ToastInput, ToastKind } from '../../shared/types'
import type { DiscoverFilters } from './lib/anilist'
import type { NewsItem } from './lib/news'

export type SettingsTab = 'watch' | 'app' | 'general' | 'appearance' | 'player' | 'languages' | 'sources' | 'addons' | 'local'
export type Route =
  | { name: 'home' }
  | { name: 'discover'; f?: DiscoverFilters }
  | { name: 'anime'; id: number; ep?: number; /** opened by Keşfet's "random": next random with these filters */ rnd?: DiscoverFilters }
  | { name: 'calendar' }
  | { name: 'notifications'; tab?: 'news' | 'anilist' | 'mal' }
  | { name: 'news'; id: string; article?: NewsItem }
  | { name: 'library' }
  | { name: 'downloads' }
  | { name: 'settings'; tab?: SettingsTab }

export interface PlayRequest {
  src: string
  title: string
  subtitle?: string
  animeId?: number
  malId?: number | null
  episode?: number
  profileId?: string
  start?: number
  episodes?: number | null
  cover?: string
  onNext?: () => void
  onPrev?: () => void
  /** Play episode n (the player's episode list) */
  onGoto?: (n: number) => void
  /** Episode titles / pictures for the player's episode list */
  episodeList?: { number: number; title: string | null; image: string | null; filler?: boolean }[]
  /** Show this episode's source list (phone player's "Kaynaklar") */
  onPick?: () => void
  /** Open another source for this episode (the current one is wrong or broken) */
  onRetry?: () => void
  /** Expected episode length in seconds, to spot a wrong file */
  expectedDuration?: number | null
  /** Stremio ids for asking subtitle addons */
  subIds?: { type: string; ids: string[] }
  /** Where the stream came from, shown in the info panel */
  source?: { addon: string; label: string; size?: string | null; key?: string; local?: boolean }
  /** Shown in the player once it starts (e.g. "2 filler bölüm atlandı") */
  notice?: string
  /** Character names the subtitle translation keeps */
  names?: string[]
  year?: number | null
  total?: number | null
  later?: boolean
  /** How the link was made, to get a fresh one if playback stalls */
  resolve?: import('../../shared/types').ResolveRequest
  searchTitles?: string[]
}

export type EpisodeNav = Pick<PlayRequest, 'onNext' | 'onPrev' | 'onGoto'>

export interface MenuItem {
  label: string
  icon?: ReactNode
  onClick?: () => void
  checked?: boolean
  danger?: boolean
  sep?: boolean
}

interface Store {
  settings: PublicSettings | null
  setSettings: (s: PublicSettings) => void
  refresh: () => Promise<void>
  route: Route
  go: (r: Route) => void
  back: () => void
  forward: () => void
  canBack: boolean
  canForward: boolean
  canRandomBack: boolean
  canRandomForward: boolean
  play: PlayRequest | null
  setPlay: (p: PlayRequest | null) => void
  registerEpisodeNav: (fns: EpisodeNav) => () => void
  /** True while the player is open in the overlay (main window stays underneath) */
  playerOpen: boolean
  toast: (msg: ToastInput, kind?: ToastKind) => void
  /** Context menu at the mouse position */
  menu: (e: { clientX: number; clientY: number; aboveY?: number; preventDefault?: () => void }, items: MenuItem[]) => void
  /** A dialog over the page (list editor, trailer…); null closes it */
  modal: (node: ReactNode | null) => void
}

const Ctx = createContext<Store>(null!)
export const useStore = () => useContext(Ctx)

export function StoreProvider({ children, onToast }: { children: ReactNode; onToast: (msg: ToastInput, kind?: ToastKind) => void }) {
  const [settings, setSettings] = useState<PublicSettings | null>(null)
  const [stack, setStack] = useState<{ list: Route[]; i: number }>({ list: [{ name: 'home' }], i: 0 })
  const [play, setBuiltinPlay] = useState<PlayRequest | null>(null)
  const [playerOpen, setPlayerOpen] = useState(false)
  const [menuState, setMenu] = useState<{ x: number; y: number; aboveY?: number; items: MenuItem[] } | null>(null)
  const [modalNode, setModal] = useState<ReactNode | null>(null)
  const nextRef = useRef<(() => void) | undefined>(undefined)
  const prevRef = useRef<(() => void) | undefined>(undefined)
  const retryRef = useRef<(() => void) | undefined>(undefined)
  const pickRef = useRef<(() => void) | undefined>(undefined)
  const gotoRef = useRef<((n: number) => void) | undefined>(undefined)
  const episodeNav = useRef<EpisodeNav | null>(null)
  const registerEpisodeNav = useCallback((fns: EpisodeNav) => {
    const registration = { ...fns }
    episodeNav.current = registration
    return () => {
      if (episodeNav.current !== registration) return
      episodeNav.current = null
      nextRef.current = undefined
      prevRef.current = undefined
      gotoRef.current = undefined
    }
  }, [])

  const refresh = useCallback(async () => setSettings(await window.api.getSettings()), [])
  // Accent color theme (Ayarlar → Görünüm)
  useEffect(() => {
    if (settings?.theme) document.documentElement.dataset.theme = settings.theme
  }, [settings?.theme])

  const go = useCallback((r: Route) => {
    setStack(s => ({ list: [...s.list.slice(0, s.i + 1), r], i: s.i + 1 }))
    document.querySelector('.content')?.scrollTo(0, 0)
  }, [])
  const back = useCallback(() => setStack(s => (s.i > 0 ? { ...s, i: s.i - 1 } : s)), [])
  const forward = useCallback(() => setStack(s => (s.i < s.list.length - 1 ? { ...s, i: s.i + 1 } : s)), [])

  useEffect(() => {
    refresh()
    const runEpisodeNav = async (key: keyof EpisodeNav, n = 0) => {
      const nav = episodeNav.current ?? { onNext: nextRef.current, onPrev: prevRef.current, onGoto: gotoRef.current }
      try {
        await nav[key]?.(n)
      } catch (error) {
        console.warn('Bölüme geçilemedi:', error)
      }
    }
    const offs = [
      window.api.onSettingsChanged(() => refresh()),
      window.api.onPlayerClosed(() => {
        setPlayerOpen(false)
        refresh()
      }),
      window.api.onPlayerNext(() => void runEpisodeNav('onNext')),
      window.api.onPlayerEpisode(d => void runEpisodeNav(d < 0 ? 'onPrev' : 'onNext')),
      window.api.onPlayerGoto(n => void runEpisodeNav('onGoto', n)),
      window.api.onPlayerRetry(() => retryRef.current?.()),
      window.api.onPlayerSources(() => pickRef.current?.()),
      window.api.onNav(d => (d === 'back' ? back() : d === 'home' ? go({ name: 'home' }) : forward()))
    ]
    // Mouse back / forward buttons
    const mouse = (e: MouseEvent) => {
      if (e.button === 3) (e.preventDefault(), back())
      else if (e.button === 4) (e.preventDefault(), forward())
    }
    window.addEventListener('mouseup', mouse)
    return () => {
      offs.forEach(f => f())
      window.removeEventListener('mouseup', mouse)
    }
  }, [refresh, back, forward])

  /** Embedded mpv opens in the overlay window; the browser player renders here. */
  const setPlay = useCallback(
    (p: PlayRequest | null) => {
      if (!p) return setBuiltinPlay(null)
      if (settings?.engine === 'builtin') {
        const profileId = p.profileId ?? settings.activeProfile
        const start = p.start ?? resumeStart(profileId, settings.profiles[0]?.id, p.animeId, p.episode)
        return setBuiltinPlay({ ...p, profileId, start })
      }
      nextRef.current = p.onNext
      prevRef.current = p.onPrev
      retryRef.current = p.onRetry
      pickRef.current = p.onPick
      gotoRef.current = p.onGoto
      const { onNext, onPrev, onRetry, onPick, onGoto, ...payload } = p
      setPlayerOpen(true)
      const nav = episodeNav.current ?? { onNext, onPrev }
      const request = { ...payload, profileId: p.profileId ?? settings?.activeProfile, hasNext: !!nav.onNext, hasPrev: !!nav.onPrev, canRetry: !!onRetry }
      window.api.playerOpen(request).catch((e: any) => {
        setPlayerOpen(false)
        onToast(String(e.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error')
      })
    },
    [settings?.engine, settings?.activeProfile, settings?.profiles, onToast]
  )

  const menu = useCallback<Store['menu']>((e, items) => {
    e.preventDefault?.()
    setMenu({ x: e.clientX, y: e.clientY, aboveY: e.aboveY, items })
  }, [])

  useEffect(() => {
    if (!menuState) return
    const close = () => setMenu(null)
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close()
    window.addEventListener('mousedown', close)
    // (not on a TV: holding the remote's OK, which opens it, also takes the window's focus for a moment)
    const blur = () => !document.documentElement.classList.contains('tv') && close()
    window.addEventListener('blur', blur)
    window.addEventListener('keydown', key)
    document.querySelector('.content')?.addEventListener('scroll', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', blur)
      window.removeEventListener('keydown', key)
      document.querySelector('.content')?.removeEventListener('scroll', close)
    }
  }, [menuState])

  useEffect(() => {
    if (!modalNode) return
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setModal(null)
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [modalNode])

  const route = stack.list[stack.i]
  const isSameRandomRun = (neighbor?: Route) =>
    route.name === 'anime' && !!route.rnd && neighbor?.name === 'anime' && neighbor.rnd === route.rnd

  return (
    <Ctx.Provider
      value={{
        settings, setSettings, refresh, route, go, back, forward, canBack: stack.i > 0, canForward: stack.i < stack.list.length - 1,
        canRandomBack: isSameRandomRun(stack.list[stack.i - 1]), canRandomForward: isSameRandomRun(stack.list[stack.i + 1]),
        play, setPlay, registerEpisodeNav, playerOpen, toast: onToast, menu, modal: setModal
      }}
    >
      {children}
      {menuState && <ContextMenu {...menuState} onClose={() => setMenu(null)} />}
      {modalNode && (
        <div className="modal-back" onMouseDown={e => e.target === e.currentTarget && setModal(null)}>
          {modalNode}
        </div>
      )}
    </Ctx.Provider>
  )
}

function ContextMenu({ x, y, aboveY = y, items, onClose }: { x: number; y: number; aboveY?: number; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const viewport = window.visualViewport
    const place = () => {
      const left = (viewport?.offsetLeft ?? 0) + 8
      const top = (viewport?.offsetTop ?? 0) + 8
      const right = left + (viewport?.width ?? window.innerWidth) - 16
      const safeBottom = parseFloat(getComputedStyle(el).scrollMarginBottom) || 0
      const bottom = top + (viewport?.height ?? window.innerHeight) - 16 - safeBottom
      el.style.setProperty('--ctx-width', `${Math.max(0, right - left)}px`)
      el.style.maxHeight = `${Math.max(0, bottom - top)}px`
      const { offsetWidth: width, offsetHeight: height } = el
      const preferredY = y + height <= bottom ? y : aboveY - height
      el.style.left = `${Math.max(left, Math.min(x, right - width))}px`
      el.style.top = `${Math.max(top, Math.min(preferredY, bottom - height))}px`
    }
    place()
    window.addEventListener('resize', place)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    return () => {
      window.removeEventListener('resize', place)
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
    }
  }, [x, y, aboveY, items])
  return (
    <div className="ctxmenu" ref={ref} onMouseDown={e => e.stopPropagation()} role="menu">
      {items.map((it, i) =>
        it.sep ? (
          <hr key={i} />
        ) : (
          <button
            key={i}
            role="menuitem"
            className={(it.danger ? 'danger' : '') + (it.checked ? ' checked' : '')}
            onClick={() => {
              onClose()
              it.onClick?.()
            }}
          >
            <span className="ctx-ico">{it.icon}</span>
            {it.label}
          </button>
        )
      )}
    </div>
  )
}
