// AniList API calls without Electron: shared by the desktop app and the phone app.
import type { LibraryEntry } from '../shared/types'
import { aniObserve, aniPause, aniSlot, retryAfter } from '../shared/anilimit'

export function normalizeProgress(entry: LibraryEntry): LibraryEntry {
  const total = entry.episodes != null && Number.isInteger(entry.episodes) && entry.episodes > 0 ? entry.episodes : null
  const progress = Number.isFinite(entry.progress) ? Math.max(0, Math.floor(entry.progress)) : 0
  return { ...entry, episodes: total, progress: total ? (entry.status === 'done' ? total : Math.min(total, progress)) : progress }
}

export function listDate(date: any): LibraryEntry['startedAt'] {
  return date?.year ? { year: date.year, month: date.month ?? undefined, day: date.day ?? undefined } : undefined
}

const API = 'https://graphql.anilist.co'

export async function gql<T = any>(token: string | null, query: string, variables: Record<string, unknown> = {}, signal?: AbortSignal, retryServerErrors = true): Promise<T> {
  let res!: Response
  let transientRetries = 0
  // Over AniList's rate limit (429): wait as long as it asks (Retry-After) and try again
  for (let attempt = 0; attempt < 12; attempt++) {
    signal?.throwIfAborted()
    await waitForSlot(signal)
    signal?.throwIfAborted()
    res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify({ query, variables }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
    })
    aniObserve(res)
    if (res.status === 429) {
      aniPause(retryAfter(res))
    } else if (retryServerErrors && res.status >= 500 && transientRetries < 3 && attempt < 11) {
      aniPause(2 ** transientRetries++, 'down')
    } else break
  }
  const json: any = await res.json().catch(() => ({}))
  signal?.throwIfAborted()
  if (res.status === 401) throw new Error('AniList: Oturumun süresi doldu. Yeniden giriş yapın.')
  if (!res.ok || json.errors?.length || json.data == null) throw new Error('AniList: ' + (json.errors?.[0]?.message ?? `HTTP ${res.status}`))
  return json.data
}

// The shared gate has no signal parameter. Stop waiting locally when the sync is cancelled.
async function waitForSlot(signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!signal) return aniSlot()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    await Promise.race([aniSlot(), cancelled])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export interface Account {
  userId: number
  name: string
  avatar: string | null
  token: string
}

/** The logged-in user of a token */
export async function viewer(token: string): Promise<Account> {
  const d = await gql(token, 'query { Viewer { id name avatar { medium } } }')
  return { userId: d.Viewer.id, name: d.Viewer.name, avatar: d.Viewer.avatar?.medium ?? null, token }
}

const TO_AL: Record<LibraryEntry['status'], string> = { watching: 'CURRENT', rewatch: 'REPEATING', plan: 'PLANNING', done: 'COMPLETED', hold: 'PAUSED', drop: 'DROPPED' }
const FROM_AL: Record<string, LibraryEntry['status']> = { CURRENT: 'watching', REPEATING: 'rewatch', PLANNING: 'plan', COMPLETED: 'done', PAUSED: 'hold', DROPPED: 'drop' }
const scoreRaw = (score: LibraryEntry['score']) => Math.round((score ?? 0) * 10)

type DateField = 'startedAt' | 'completedAt'
const dates = ['startedAt', 'completedAt'] as const
declare module '../shared/types' {
  interface LibraryEntry {
    syncClearedDates?: DateField[]
    notes?: string | null
  }
}
export type SyncValues = Pick<LibraryEntry, 'status' | 'progress' | 'score' | 'repeat' | 'notes' | 'anilistPrivate'> &
  Partial<Record<DateField, LibraryEntry['startedAt'] | null>> & { observedAt?: number }
export type SyncField = 'status' | 'score' | 'repeat' | DateField | 'notes' | 'anilistPrivate'
export type ListLifecycle = { removedAt?: number; createdAt?: number }

export function syncValues(entry: LibraryEntry): SyncValues {
  const { status, progress, score, repeat, notes, anilistPrivate } = entry
  const date = (key: DateField) => entry[key] ?? (entry.syncClearedDates?.includes(key) ? null : undefined)
  return { status, progress, score, repeat, notes, anilistPrivate, startedAt: date('startedAt'), completedAt: date('completedAt') }
}

export function withSyncValues(entry: LibraryEntry, values: SyncValues): LibraryEntry {
  const { startedAt, completedAt, observedAt: _observedAt, ...rest } = values
  const cleared = dates.filter(key => values[key] === null)
  return { ...entry, ...rest, startedAt: startedAt ?? undefined, completedAt: completedAt ?? undefined,
    syncClearedDates: cleared.length ? cleared : undefined }
}

export const syncFields = (mal: boolean): SyncField[] =>
  ['status', 'score', 'repeat', ...dates, 'notes', ...(!mal ? ['anilistPrivate' as const] : [])]

export function fieldValue(values: SyncValues, key: SyncField, mal: boolean): unknown {
  if (key === 'status') return [values.status, values.progress]
  if (key === 'score') return mal ? Math.round(values.score ?? 0) : scoreRaw(values.score)
  if (key === 'startedAt' || key === 'completedAt') {
    const date = values[key]
    if (mal && date && (!date.month || !date.day)) return undefined
    return date ? [date.year, date.month ?? null, date.day ?? null] : date
  }
  return values[key]
}

export const sameField = (a: SyncValues, b: SyncValues, key: SyncField, mal: boolean) =>
  JSON.stringify(fieldValue(a, key, mal)) === JSON.stringify(fieldValue(b, key, mal))

export function copyField(target: SyncValues, source: SyncValues, key: SyncField) {
  Object.assign(target, key === 'status' ? { status: source.status, progress: source.progress } : { [key]: source[key] })
}

/** Push one entry (status, progress, score) to AniList. */
export async function pushEntry(token: string, e: LibraryEntry, signal?: AbortSignal, fields = syncFields(false), listId?: number): Promise<number | false> {
  e = normalizeProgress(e)
  const values = syncValues(e)
  const date = (key: DateField) => values[key] === null ? { year: null, month: null, day: null } : values[key]
  const d = await gql(
    token,
    // scoreRaw is always 0–100, whatever score format the account uses ("score" follows the account's
    // format: a 10-point score sent to a 100-point account became 8/100).
    `mutation ($id: Int, $mediaId: Int, $status: MediaListStatus, $progress: Int, $scoreRaw: Int, $repeat: Int, $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput, $private: Boolean, $notes: String) {
      SaveMediaListEntry(id: $id, mediaId: $mediaId, status: $status, progress: $progress, scoreRaw: $scoreRaw, repeat: $repeat, startedAt: $startedAt, completedAt: $completedAt, private: $private, notes: $notes) { id updatedAt }
    }`,
    // no score = 0, which clears it on AniList (leaving it out kept the old score, and the next sync brought it back)
    { id: listId, mediaId: listId === undefined ? e.id : undefined,
      ...(fields.includes('status') && { status: TO_AL[e.status], progress: e.progress }),
      ...(fields.includes('score') && { scoreRaw: scoreRaw(e.score) }),
      ...(fields.includes('repeat') && { repeat: e.repeat }),
      ...(fields.includes('startedAt') && { startedAt: date('startedAt') }),
      ...(fields.includes('completedAt') && { completedAt: date('completedAt') }),
      ...(fields.includes('anilistPrivate') && { private: e.anilistPrivate }),
      ...(fields.includes('notes') && { notes: e.notes === null ? '' : e.notes }) },
    signal, false
  )
  const saved = d?.SaveMediaListEntry
  return saved?.id ? (saved.updatedAt ?? 0) * 1000 : false
}

export async function deleteEntry(token: string, userId: number, mediaId: number, signal?: AbortSignal): Promise<void> {
  const d = await gql(token, 'query ($userId: Int, $mediaId: Int) { MediaList(userId: $userId, mediaId: $mediaId) { id } }', { userId, mediaId }, signal).catch((error: unknown) => {
    if (error instanceof Error && /^AniList: (?:HTTP 404|Not Found)$/i.test(error.message)) return null
    throw error
  })
  const id = d?.MediaList?.id
  if (!id) return
  await deleteListEntry(token, id, signal)
}

export async function deleteListEntry(token: string, id: number, signal?: AbortSignal) {
  const result = await gql(token, 'mutation ($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }', { id }, signal, false)
  if (result?.DeleteMediaListEntry?.deleted !== true) throw new Error('AniList: Liste kaydı silinemedi')
}

const entryFields = `
  mediaId status progress repeat score(format: POINT_10_DECIMAL) updatedAt private notes
  startedAt { year month day } completedAt { year month day }
  media { episodes title { romaji english } coverImage { extraLarge large } }
`

function aniEntry(e: any): LibraryEntry {
  return normalizeProgress({
    id: e.mediaId,
    title: e.media.title.english || e.media.title.romaji,
    cover: e.media.coverImage?.extraLarge || e.media.coverImage?.large || '',
    episodes: e.media.episodes,
    status: FROM_AL[e.status],
    progress: e.progress ?? 0,
    repeat: typeof e.repeat === 'number' ? e.repeat : undefined,
    startedAt: listDate(e.startedAt),
    completedAt: listDate(e.completedAt),
    syncClearedDates: dates.filter(key => e[key] !== undefined && !listDate(e[key])),
    notes: typeof e.notes === 'string' ? e.notes || null : e.notes === null ? null : undefined,
    anilistPrivate: e.private === true,
    score: e.score || null,
    updated: (e.updatedAt ?? 0) * 1000
  })
}

export async function pullEntry(token: string, userId: number, id: number, signal?: AbortSignal): Promise<(LibraryEntry & { listId: number }) | undefined> {
  const d = await gql(token, `query ($id: Int) { Viewer { id } Media(id: $id, type: ANIME) { mediaListEntry { ${entryFields} id userId } } }`, { id }, signal)
  if (d.Viewer?.id !== userId || !d.Media) throw new Error('AniList: Liste kaydı okunamadı')
  const entry = d.Media.mediaListEntry
  if (entry == null) return undefined
  if (!Number.isInteger(entry.id) || entry.userId !== userId || !entry.media?.title || !FROM_AL[entry.status]) throw new Error('AniList: Liste kaydı okunamadı')
  return { ...aniEntry(entry), listId: entry.id }
}

/** The user's whole anime list on AniList, as library entries. */
export async function pullList(token: string, userId: number, signal?: AbortSignal): Promise<Record<string, LibraryEntry>> {
  const out: Record<string, LibraryEntry> = {}
  for (let chunk = 1; ; chunk++) {
    const d = await gql(
      token,
      `query ($userId: Int, $chunk: Int) {
        Viewer { id }
        MediaListCollection(userId: $userId, type: ANIME, chunk: $chunk, perChunk: 500) {
          hasNextChunk lists { entries {
            ${entryFields}
          } }
        }
      }`,
      { userId, chunk },
      signal
    )
    const collection = d.MediaListCollection
    if (d.Viewer?.id !== userId || !Array.isArray(collection?.lists) || typeof collection.hasNextChunk !== 'boolean')
      throw new Error('AniList: Liste okunamadı')
    for (const list of collection.lists) {
      if (!Array.isArray(list?.entries)) throw new Error('AniList: Liste eksik geldi')
      for (const e of list.entries) {
        if (!e?.media?.title || !FROM_AL[e.status]) throw new Error('AniList: Liste kaydı okunamadı')
        const updated = (e.updatedAt ?? 0) * 1000
        if (out[e.mediaId]?.updated >= updated) continue
        out[e.mediaId] = aniEntry(e)
      }
    }
    if (!collection.hasNextChunk) break
  }
  // AniList caps this query at 11,000 unique entries. Never infer deletions from a capped list.
  if (Object.keys(out).length >= 11_000) throw new Error('AniList: Liste sunucu sınırına ulaştı')
  return out
}


/** Resolve each field against its last shared value. Status and progress form one field. */
export function merge(
  local: Record<string, LibraryEntry>,
  remote: Record<string, LibraryEntry>,
  mal = false,
  known?: { ids: Set<string>; at: number; checkedAt?: number },
  base?: Record<string, SyncValues>,
  lifecycle?: Record<string, ListLifecycle>
): { merged: Record<string, LibraryEntry>; toPush: LibraryEntry[]; toDelete: number[] } {
  const fields = syncFields(mal)
  const matchesBase = (values: SyncValues, b: SyncValues) => fields.every(key =>
    fieldValue(b, key, mal) === undefined || sameField(values, b, key, mal))
  const merged = { ...remote }
  const toPush: LibraryEntry[] = []
  const toDelete: number[] = []
  for (const [id, r] of Object.entries(remote)) {
    const b = base?.[id]
    const removedAt = lifecycle?.[id]?.removedAt
    if (!local[id] && removedAt !== undefined && Math.floor(r.updated / 1000) < Math.floor(removedAt / 1000) &&
      (b ? matchesBase(syncValues(r), b) : known?.ids.has(id) && r.updated <= known.at)) {
      delete merged[id]
      toDelete.push(r.id)
    }
  }
  for (const [id, l] of Object.entries(local)) {
    const r = remote[id]
    const b = base?.[id]
    const lv = syncValues(l)
    if (!r) {
      const event = lifecycle?.[id]
      const recreated = event?.createdAt !== undefined && event.createdAt > (b?.observedAt ?? known?.checkedAt ?? known?.at ?? 0)
      if (!recreated && (b ? matchesBase(lv, b) : known?.ids.has(id) && l.updated <= known.at)) continue
      toPush.push(merged[id] = l)
      continue
    }
    const rv = syncValues(r)
    const result = { ...lv }
    const newer = Math.floor(l.updated / 1000) > Math.floor(r.updated / 1000)
    for (const key of fields) {
      const left = fieldValue(lv, key, mal)
      const right = fieldValue(rv, key, mal)
      if (right === undefined || sameField(lv, rv, key, mal)) continue
      if (left === undefined && mal && (key === 'startedAt' || key === 'completedAt') && lv[key] &&
        (b ? sameField(rv, b, key, mal) : right === null)) continue
      if (left !== undefined) {
        if (!b && !mal && key === 'score' && lv.status === rv.status && lv.progress === rv.progress &&
          lv.score != null && rv.score != null && Math.round(rv.score) === lv.score) {
          copyField(result, rv, key)
          continue
        }
        const hasBase = b && fieldValue(b, key, mal) !== undefined
        if (hasBase ? sameField(rv, b, key, mal) || (!sameField(lv, b, key, mal) && newer) : newer) continue
      }
      copyField(result, rv, key)
    }
    const changed = fields.some(key => fieldValue(result, key, mal) !== undefined && !sameField(result, rv, key, mal))
    merged[id] = withSyncValues({ ...r, updated: changed ? l.updated : Math.max(l.updated, r.updated) }, result)
    if (changed) toPush.push(merged[id])
  }
  return { merged, toPush, toDelete }
}
