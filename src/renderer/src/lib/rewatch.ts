import type { LibraryEntry } from '../../../shared/types'

export const REWATCH_MARKED = 'Tekrar izleniyor olarak işaretlendi'

// The main window and mpv overlay have separate sessionStorage but share localStorage.
const sharedAskedKey = 'anisaki:rewatch-asked'
if (location.hash !== '#overlay') localStorage.removeItem(sharedAskedKey)

export const rewatchRevision = (entry: LibraryEntry) => [entry.status, entry.progress, entry.repeat ?? 'unknown'].join(':')

export function shouldAskRewatch(profileId: string, entry: LibraryEntry): boolean {
  const id = `${encodeURIComponent(profileId)}:${entry.id}:${rewatchRevision(entry)}`
  const key = `anisaki:rewatch-asked:${id}`
  const asked = (localStorage.getItem(sharedAskedKey) ?? '').split(',')
  if (sessionStorage.getItem(key) || asked.includes(id)) return false
  sessionStorage.setItem(key, '1')
  localStorage.setItem(sharedAskedKey, [...asked.filter(Boolean), id].join(','))
  return true
}

/** One more episode of a rewatch. `total` = the player's episode count when the list entry has none.
 *  Reaching the last episode completes it; the rewatch count goes up only when it is known (an unknown
 *  count stays unknown, so the sync never overwrites the real count on AniList/MAL with 1). */
export function advanceRewatch(entry: LibraryEntry, episode: number, total?: number | null): LibraryEntry {
  const progress = Math.max(entry.progress, episode)
  const episodes = entry.episodes != null && entry.episodes > 0 ? entry.episodes : total ?? null
  if (episodes != null && episodes > 0 && progress >= episodes) {
    return { ...entry, status: 'done', progress: episodes, repeat: entry.repeat != null ? entry.repeat + 1 : undefined }
  }
  return progress === entry.progress ? entry : { ...entry, progress }
}
