// MyAnimeList: sign-in (OAuth code + PKCE "plain", the only kind MAL takes), token refresh, and the list
// both ways. The app's lists are keyed by AniList id, so MAL ids are mapped through AniList (idMal).
import { invoke } from '@tauri-apps/api/core'
import type { LibraryEntry } from '../../../shared/types'
import { gql, listDate, normalizeProgress, syncFields, syncValues } from '../../../main/anilist-api'
import { retryAfter } from '../../../shared/anilimit'
import { isTvLogin, LOGIN_REDIRECT, signIn } from './login'

// The client id lives in a git-ignored file (mal-client.gen.ts); without it MAL sign-in is off.
const mods = import.meta.glob('./mal-client.gen.ts', { eager: true }) as Record<string, { MAL_CLIENT_ID?: string }>
export const malClientId = () => Object.values(mods)[0]?.MAL_CLIENT_ID ?? ''

// MyAnimeList sends the browser to Anisaki's sign-in page, which passes it on to the app (see login.ts)
const REDIRECT = LOGIN_REDIRECT
const API = 'https://api.myanimelist.net/v2'
export type MalToken = { access: string; refresh: string; expires: number }
export type MalAccount = { userId: number; name: string; avatar: string | null }

const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~'
const random = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => CHARS[b % CHARS.length]).join('')

async function token(params: Record<string, string>, signal?: AbortSignal): Promise<MalToken> {
  const res = await fetch('https://myanimelist.net/v1/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
    body: new URLSearchParams({ client_id: malClientId(), ...params }).toString()
  })
  const j: any = await res.json().catch(() => ({}))
  if (params.grant_type === 'refresh_token' && j.error === 'invalid_grant') throw new Error('MyAnimeList: Oturumun süresi doldu. Yeniden giriş yapın.')
  if (!res.ok || !j.access_token) throw new Error('MyAnimeList: ' + (j.message || j.error || 'HTTP ' + res.status))
  return { access: j.access_token, refresh: j.refresh_token, expires: Date.now() + (j.expires_in ?? 2_592_000) * 1000 }
}

// The sign-in in progress is kept on the device: a phone can put the app to sleep or close it while the
// browser is open (Samsung did), and the browser then showed "127.0.0.1 refused to connect". The address
// it shows still carries the code, so pasting it into the app finishes the sign-in (see malFinish).
const PENDING = 'malPending'
type Pending = { verifier: string; state: string; at: number }
const loadPending = (): Pending | null => {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING) ?? 'null') as Pending | null
    return p && Date.now() - p.at < 30 * 60_000 ? p : null
  } catch {
    return null
  }
}
/** A sign-in was started in the last 30 minutes and not finished (its address can be pasted). */
export const malPending = () => !!loadPending()

/** Opens MAL's sign-in page in the browser and waits for it to come back to the app. */
export async function malLogin(): Promise<{ account: MalAccount; token: MalToken }> {
  if (!malClientId()) throw new Error('MyAnimeList Client ID tanımlı değil.')
  const verifier = random(96)
  const state = random(16)
  const tv = isTvLogin()
  if (!tv) try {
    localStorage.setItem(PENDING, JSON.stringify({ verifier, state, at: Date.now() }))
  } catch {}
  const q = await signIn(
    'MyAnimeList',
    `https://myanimelist.net/v1/oauth2/authorize?response_type=code&client_id=${malClientId()}&code_challenge=${verifier}&code_challenge_method=plain&state=${state}&redirect_uri=${encodeURIComponent(REDIRECT)}`,
    lan => invoke<string>('mal_wait_code', { lan })
  )
  return tv ? JSON.parse(q) : malFinish(q)
}

/** Finishes a sign-in from the callback's query, or from the whole address pasted from the browser. */
export async function malFinish(callback: string): Promise<{ account: MalAccount; token: MalToken }> {
  const q = new URLSearchParams(callback.includes('?') ? callback.slice(callback.indexOf('?') + 1) : callback)
  if (q.get('error')) throw new Error('MyAnimeList girişi onaylanmadı.')
  const p = loadPending()
  if (!p || q.get('state') !== p.state || !q.get('code')) throw new Error('MyAnimeList girişi doğrulanamadı, tekrar dene.')
  const t = await token({ grant_type: 'authorization_code', code: q.get('code')!, redirect_uri: REDIRECT, code_verifier: p.verifier })
  try {
    localStorage.removeItem(PENDING)
  } catch {}
  const me = await api<any>(t.access, '/users/@me?fields=picture')
  return { account: { userId: me.id, name: me.name, avatar: me.picture ?? null }, token: t }
}

/** A token that is still good for a day; refreshed (MAL tokens last 31 days) when it isn't. */
export async function freshToken(t: MalToken, save: (t: MalToken) => void, force = false, signal?: AbortSignal): Promise<string> {
  if (!force && t.expires - Date.now() > 86_400_000) return t.access
  const n = await token({ grant_type: 'refresh_token', refresh_token: t.refresh }, signal)
  n.refresh ||= t.refresh
  save(n)
  return n.access
}

async function api<T>(access: string, path: string, init: RequestInit = {}): Promise<T> {
  const url = new URL(path.startsWith('/') ? API + path : path)
  if (url.protocol !== 'https:' || url.origin !== 'https://api.myanimelist.net') throw new Error('Geçersiz MyAnimeList sayfa adresi.')
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url.href, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000), redirect: 'error', headers: { Authorization: 'Bearer ' + access, ...(init.headers ?? {}) } })
    if ((res.status === 429 || (res.status >= 500 && (!init.method || init.method === 'GET'))) && attempt < 4) {
      const delay = res.status === 429 ? retryAfter(res) * 1000 : 2000 * (attempt + 1)
      await waitForRetry(delay, init.signal)
      continue
    }
    if (!res.ok) throw new Error('MyAnimeList: HTTP ' + res.status)
    return (res.status === 204 ? null : await res.json().catch(() => null)) as T
  }
}

async function waitForRetry(delay: number, signal?: AbortSignal | null) {
  signal?.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, delay)
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

const TO_MAL: Record<LibraryEntry['status'], string> = { watching: 'watching', rewatch: 'completed', plan: 'plan_to_watch', done: 'completed', hold: 'on_hold', drop: 'dropped' }
const FROM_MAL: Record<string, LibraryEntry['status']> = { watching: 'watching', plan_to_watch: 'plan', completed: 'done', on_hold: 'hold', dropped: 'drop' }
const malScore = (score: LibraryEntry['score']) => Math.round(score ?? 0)
/** AniList id → MAL id (remembered: AniList is asked once per anime). */
const malIds = new Map<number, number | null>()
async function malIdOf(anilistId: number, signal?: AbortSignal): Promise<number | null> {
  if (malIds.has(anilistId)) return malIds.get(anilistId)!
  const d = await gql<any>(null, 'query ($id:Int) { Media(id:$id, type:ANIME) { idMal } }', { id: anilistId }, signal)
  const m = d?.Media?.idMal
  if (m === undefined) throw new Error('MyAnimeList: AniList eşlemesi okunamadı')
  malIds.set(anilistId, m)
  return m
}

/** MAL ids for many anime at once, 50 per AniList request (one request per anime hit AniList's rate limit). */
export async function resolveMalIds(anilistIds: number[], signal?: AbortSignal): Promise<void> {
  const todo = [...new Set(anilistIds)].filter(id => !malIds.has(id))
  for (let i = 0; i < todo.length; i += 50) {
    const chunk = todo.slice(i, i + 50)
    const d = await gql<any>(null, 'query ($ids:[Int]) { Page(page:1, perPage:50) { media(id_in:$ids, type:ANIME) { id idMal } } }', { ids: chunk }, signal).catch(() => null)
    signal?.throwIfAborted()
    if (!Array.isArray(d?.Page?.media)) continue
    const found = new Map<number, number | null>(d.Page.media.map((m: any) => [m.id, m.idMal ?? null]))
    for (const [id, mal] of found) malIds.set(id, mal)
  }
}

export const isMalUnmapped = (anilistId: number) => malIds.get(anilistId) === null

/**
 * May a list entry missing from the last MAL pull be read as "removed on MAL"? Only when its MAL id is known
 * and that id really isn't on the MAL list: a MAL row AniList couldn't match (or a lookup that failed) is
 * left out of the pull too, and must not delete the anime here and on AniList.
 */
export const surelyGoneFromMal = (anilistId: number, listedMal: ReadonlySet<number>) => {
  const mal = malIds.get(anilistId)
  return !!mal && !listedMal.has(mal)
}

/** The user's whole MAL list as library entries keyed by AniList id (shows AniList doesn't know are skipped). */
export async function malPullList(access: string, signal?: AbortSignal): Promise<{ entries: Record<string, LibraryEntry>; listedMal: Set<number> }> {
  const rows: any[] = []
  let next: string | null = '/users/@me/animelist?fields=list_status{status,score,num_episodes_watched,is_rewatching,num_times_rewatched,start_date,finish_date,comments,updated_at},num_episodes&limit=1000&nsfw=true'
  while (next) {
    const page: any = await api(access, next, { signal })
    // an unreadable page must stop the sync: a short list would read as "removed on MAL"
    if (!Array.isArray(page?.data)) throw new Error('MyAnimeList listesi okunamadı')
    rows.push(...page.data)
    const nextPage = page?.paging?.next
    next = nextPage == null ? null : new URL(nextPage).href
  }
  const listedMal = new Set(rows.map(r => r?.node?.id).filter((x: unknown): x is number => typeof x === 'number'))
  const out: Record<string, LibraryEntry> = {}
  for (let i = 0; i < rows.length; i += 50) {
    signal?.throwIfAborted()
    const chunk = rows.slice(i, i + 50)
    const d = await gql<any>(
      null,
      'query ($ids:[Int]) { Page(page:1, perPage:50) { media(idMal_in:$ids, type:ANIME) { id idMal episodes title { romaji english } coverImage { extraLarge large } } } }',
      { ids: chunk.map(r => r.node.id) },
      signal
    )
    if (!Array.isArray(d?.Page?.media)) throw new Error('MyAnimeList listesi AniList ile eşlenemedi')
    const byMal = new Map<number, any>(d.Page.media.map((m: any) => [m.idMal, m]))
    for (const r of chunk) {
      const m = byMal.get(r.node.id)
      if (!m) continue
      malIds.set(m.id, r.node.id)
      const st = r.list_status
      if (!st || !FROM_MAL[st.status]) throw new Error('MyAnimeList: Liste kaydı okunamadı')
      out[m.id] = malEntry({ id: m.id, title: m.title.english || m.title.romaji,
        cover: m.coverImage?.extraLarge || m.coverImage?.large || '', episodes: m.episodes ?? r.node.num_episodes ?? null }, st)
    }
  }
  return { entries: out, listedMal }
}

function malEntry(anime: Pick<LibraryEntry, 'id' | 'title' | 'cover' | 'episodes'>, st: any): LibraryEntry {
  if (!FROM_MAL[st.status]) throw new Error('MyAnimeList: Liste kaydı okunamadı')
  return normalizeProgress({
    id: anime.id, title: anime.title, cover: anime.cover, episodes: anime.episodes,
    status: st.status === 'completed' && st.is_rewatching === true ? 'rewatch' : FROM_MAL[st.status] ?? 'watching',
    progress: st.num_episodes_watched ?? 0,
    repeat: typeof st.num_times_rewatched === 'number' ? st.num_times_rewatched : undefined,
    startedAt: malDate(st.start_date),
    completedAt: malDate(st.finish_date),
    syncClearedDates: [...(st.start_date == null || st.start_date === '' ? ['startedAt' as const] : []),
      ...(st.finish_date == null || st.finish_date === '' ? ['completedAt' as const] : [])],
    notes: typeof st.comments === 'string' ? st.comments || null : undefined,
    score: st.score || null,
    updated: st.updated_at ? (Date.parse(st.updated_at) || 0) : 0
  })
}

export async function malPullEntry(access: string, anime: LibraryEntry, signal?: AbortSignal): Promise<LibraryEntry | undefined> {
  const id = await malIdOf(anime.id, signal)
  if (!id) throw new Error('MyAnimeList: Bu anime eşleştirilemedi.')
  const data = await api<any>(access, `/anime/${id}?fields=my_list_status{status,score,num_episodes_watched,is_rewatching,num_times_rewatched,start_date,finish_date,comments,updated_at}`, { signal })
  if (data?.id !== id) throw new Error('MyAnimeList: Liste kaydı okunamadı')
  return data.my_list_status == null ? undefined : malEntry(anime, data.my_list_status)
}

function malDate(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{1,2}-\d{1,2}$/.test(value)) return
  const [year, month, day] = value.split('-').map(Number)
  if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return listDate({ year, month, day })
}

/** Save one entry on MAL. */
export async function malPush(access: string, e: LibraryEntry, signal?: AbortSignal, fields = syncFields(true)): Promise<number | false> {
  const id = await malIdOf(e.id, signal)
  if (!id) return false
  e = normalizeProgress(e)
  // score 0 clears it on MAL (malScore(null) = 0), so a removed score doesn't come back on the next sync

  const body = new URLSearchParams()
  if (fields.includes('status')) {
    body.set('status', TO_MAL[e.status])
    body.set('is_rewatching', String(e.status === 'rewatch'))
    body.set('num_watched_episodes', String(e.progress))
  }
  if (fields.includes('score')) body.set('score', String(malScore(e.score)))
  if (fields.includes('repeat') && typeof e.repeat === 'number') body.set('num_times_rewatched', String(e.repeat))
  if (fields.includes('notes') && e.notes !== undefined) body.set('comments', e.notes ?? '')
  const values = syncValues(e)
  for (const [field, parameter] of [['startedAt', 'start_date'], ['completedAt', 'finish_date']] as const) {
    if (!fields.includes(field)) continue
    const date = values[field]
    if (date === null) body.set(parameter, '')
    else if (date?.month && date.day) body.set(parameter, [date.year, date.month, date.day].map(n => String(n).padStart(2, '0')).join('-'))
  }
  const saved = await api<{ updated_at?: string } | null>(access, `/anime/${id}/my_list_status`, {
    signal, method: 'PATCH', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString()
  })
  return Date.parse(saved?.updated_at ?? '') || 0
}

export async function malDelete(access: string, anilistId: number, signal?: AbortSignal): Promise<void> {
  const id = await malIdOf(anilistId, signal)
  // "not on the list" (404) is a done removal; anything else is a failure the caller retries
  if (id)
    await api(access, `/anime/${id}/my_list_status`, { signal, method: 'DELETE' }).catch((e: any) => {
      if (!/HTTP 404\b/.test(String(e?.message))) throw e
    })
}
