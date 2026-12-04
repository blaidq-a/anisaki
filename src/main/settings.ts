import { app, safeStorage } from 'electron'
import { builtinTorBoxKey } from './embedded'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { THEME_IDS, type DebridProvider, type LibraryEntry, type ProfileInfo, type PublicSettings } from '../shared/types'

/** A profile as stored on disk: its own watch list and (optionally) an AniList login. */
interface StoredProfile extends Omit<ProfileInfo, 'anilist' | 'mal'> {
  anilist: (NonNullable<ProfileInfo['anilist']> & { token: string }) | null
  /** token = sealed JSON { access, refresh, expires } */
  mal?: (NonNullable<ProfileInfo['mal']> & { token: string }) | null
  library: Record<string, LibraryEntry>
}

interface StoredSettings extends Omit<PublicSettings, 'debridKeys' | 'library' | 'profiles' | 'builtinDebrid'> {
  /** Encrypted with the OS keychain (DPAPI on Windows), base64. */
  debridKeys: { realdebrid?: string; torbox?: string }
  profiles: StoredProfile[]
}

const newProfile = (name: string, library: Record<string, LibraryEntry> = {}): StoredProfile => ({
  id: crypto.randomBytes(6).toString('hex'),
  name,
  avatar: null,
  anilist: null,
  library
})

const isAvailableTheme = (theme: StoredSettings['theme']) => theme !== 'mono' && THEME_IDS.includes(theme)

const defaultTheme = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'kagit' : 'grafit'

const DEFAULTS = (): StoredSettings => {
  const p = newProfile('Profil 1')
  return {
    addons: [],
    debridKeys: {},
    // A copy with a built-in key works out of the box
    debridProvider: builtinTorBoxKey() ? 'torbox' : 'none',
    anime4k: 'A',
    engine: 'mpv',
    anime4kQuality: 'hq',
    builtinSubs: false,
    autoTranslate: true,
    mpvArgs: '',
    localFolders: [],
    audioLangs: ['ja', 'en'],
    subLangs: ['tr', 'en'],
    autoSubs: true,
    watchedAt: 0.8,
    autoSource: true,
    preferredQuality: '1080p',
    preferEmbedded: true,
    streamMode: 'auto',
    torrentUploadLimit: 300,
    torrentKeep: false,
    downloadQuality: 'normal',
    downloadDir: '',
    downloadMaxConcurrent: 2,
    downloadSpeedLimitKib: 0,
    downloadAllowMetered: false,
    downloadStorageLimitGb: 0,
    smartDownloadDefault: false,
    smartKeepAhead: 2,
    theme: defaultTheme(),
    anime4kOff4k: true,
    anime4kHqForced: false,
    skipFillers: false,
    hideSpoilers: false,
    notifsEnabled: true,
    notifsNews: true,
    autoTranslateNews: true,
    autoTranslateDescriptions: true,
    notifsAniList: true,
    notifsMal: true,
    noAccountWarn: false,
    profiles: [p],
    activeProfile: p.id,
    startProfile: null,
    anilistClientId: ''
  }
}

const file = () => path.join(app.getPath('userData'), 'settings.json')
let cache: StoredSettings | null = null
let themeSaved = false
// The text the cache was read from. The app's two windows (main and the player overlay) each run this code
// with their own cache: without checking, a window kept the settings it read when it opened, saved them
// back over the other window's changes (progress marked in the player was lost, the player didn't see a
// sync or a profile switch made in the main window). The stored text is read every time (cheap) and parsed
// again only when it changed.
let cacheRaw: string | null = null

function loadStored(): StoredSettings {
  let text: string | null = null
  try {
    text = fs.readFileSync(file(), 'utf8')
  } catch {
    text = null
  }
  if (cache && text === cacheRaw) return cache
  cacheRaw = text
  themeSaved = false
  try {
    if (text == null) throw new Error('no settings yet')
    const raw = JSON.parse(text)
    themeSaved = isAvailableTheme(raw.theme)
    // Older versions: external mpv settings, and one watch list without profiles.
    delete raw.player
    delete raw.mpvPath
    // The old engine choice now resolves to the on-device model. Keep the automatic translation toggle.
    delete raw.localTranslate
    const base = DEFAULTS()
    if (!raw.profiles?.length) {
      raw.profiles = [{ ...base.profiles[0], library: raw.library ?? {} }]
      raw.activeProfile = raw.profiles[0].id
    }
    delete raw.library
    // Linked profiles still called "Profil N" take the AniList user name.
    for (const p of raw.profiles) if (p.anilist?.name && /^Profil \d+$/.test(p.name)) p.name = p.anilist.name
    cache = { ...base, ...raw }
    // Themes of older versions (accent colors only) → the new default
    if (!themeSaved) cache!.theme = base.theme
  } catch {
    cache = DEFAULTS()
  }
  return cache!
}

export function save(patch: Partial<StoredSettings>): void {
  const next = { ...loadStored(), ...patch }
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  const saveTheme = patch.theme === undefined ? themeSaved : isAvailableTheme(patch.theme)
  if (!saveTheme) next.theme = defaultTheme()
  const text = JSON.stringify({ ...next, theme: saveTheme ? next.theme : undefined }, null, 2)
  try {
    fs.writeFileSync(file(), text)
  } catch (err: any) {
    const quota =
      err?.name === 'QuotaExceededError' ||
      err?.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
      err?.code === 22 ||
      err?.code === 1014 ||
      /quota/i.test(String(err?.message ?? ''))
    const msg = quota ? 'Ayarlar kaydedilemedi: depolama dolu' : 'Ayarlar kaydedilemedi'
    console.error(msg, err)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent('anisaki:toast', { detail: { kind: 'error', title: msg } }))
      } catch {}
    }
    if (quota) {
      const out = new Error(msg, { cause: err })
      out.name = 'QuotaExceededError'
      throw out
    }
    throw err
  }
  cache = next
  cacheRaw = text
  themeSaved = saveTheme
}

/* --------------------------------- profiles -------------------------------- */
export function activeProfile(): StoredProfile {
  const s = load()
  return s.profiles.find(p => p.id === s.activeProfile) ?? s.profiles[0]
}

function updateProfile(id: string, patch: Partial<StoredProfile>) {
  save({ profiles: loadStored().profiles.map(p => (p.id === id ? { ...p, ...patch } : p)) })
}

export function setLibrary(library: Record<string, LibraryEntry>) {
  updateProfile(activeProfile().id, { library })
}

const sameEntry = (a?: LibraryEntry, b?: LibraryEntry) =>
  a === b || (!!a && !!b && a.id === b.id && a.title === b.title && a.cover === b.cover && a.episodes === b.episodes &&
    a.status === b.status && a.progress === b.progress && a.score === b.score && a.repeat === b.repeat && a.updated === b.updated)

export function setLibraryFor(id: string, library: Record<string, LibraryEntry>, snapshot?: Record<string, LibraryEntry>) {
  const current = load().profiles.find(p => p.id === id)?.library
  if (!current) return
  if (snapshot) {
    const entries = Object.entries(library).filter(([key, entry]) => !sameEntry(snapshot[key], entry) && sameEntry(snapshot[key], current[key]))
    // entries the sync dropped (removed on the other side), unless changed here while the sync ran
    const gone = Object.keys(snapshot).filter(key => !(key in library) && key in current && sameEntry(snapshot[key], current[key]))
    if (entries.length || gone.length) {
      library = { ...current, ...Object.fromEntries(entries) }
      for (const key of gone) delete library[key]
    } else library = current
  }
  if (library !== current) updateProfile(id, { library })
  return { before: current, after: library }
}

export function addProfile(name: string): string {
  const p = newProfile(name.trim() || `Profil ${load().profiles.length + 1}`)
  save({ profiles: [...loadStored().profiles, p], activeProfile: p.id })
  return p.id
}

export function removeProfile(id: string) {
  const s = loadStored()
  if (s.profiles.length <= 1) throw new Error('Son profil silinemez.')
  const profiles = s.profiles.filter(p => p.id !== id)
  save({ profiles, activeProfile: s.activeProfile === id ? profiles[0].id : s.activeProfile, startProfile: s.startProfile === id ? null : s.startProfile })
}

export function switchProfile(id: string) {
  if (load().profiles.some(p => p.id === id)) save({ activeProfile: id })
}

export function renameProfile(id: string, name: string) {
  if (name.trim()) updateProfile(id, { name: name.trim() })
}

type Service = 'anilist' | 'mal'
const services: Service[] = ['anilist', 'mal']
const nativePrefix = 'native:v1:'
const decrypted = new Map<string, string>()
const pendingCredentials = new Map<string, Partial<StoredProfile>>()
const credentialWrites = new Map<string, Promise<boolean>>()
const slot = (id: string, service: Service) => id + ':' + service
const unseal = (v: string) => v.startsWith(nativePrefix) ? decrypted.get(v) ?? null
  : v.startsWith('raw:') ? v.slice(4) : v.startsWith('enc:') ? null : v

export function load(): StoredSettings {
  const stored = loadStored()
  if (!pendingCredentials.size) return stored
  return {
    ...stored,
    profiles: stored.profiles.map(p => ({
      ...p,
      ...pendingCredentials.get(slot(p.id, 'anilist')),
      ...pendingCredentials.get(slot(p.id, 'mal'))
    }))
  }
}

async function seal(value: string, migrationSlot?: string) {
  const ciphertext = await safeStorage.encryptString(value)
  const stagingKey = migrationSlot && 'anisaki:credential-migration:' + migrationSlot
  try {
    if (stagingKey) localStorage.setItem(stagingKey, ciphertext)
    const staged = stagingKey ? localStorage.getItem(stagingKey) : ciphertext
    if (staged !== ciphertext || await safeStorage.decryptString(staged) !== value) {
      throw new Error('Credential verification failed')
    }
    const sealed = nativePrefix + staged
    decrypted.set(sealed, value)
    return sealed
  } finally {
    if (stagingKey && localStorage.getItem(stagingKey) === ciphertext) localStorage.removeItem(stagingKey)
  }
}

export async function waitForCredentialWrite(id: string, service: Service) {
  const key = slot(id, service)
  let task = credentialWrites.get(key)
  while (task) {
    const saved = await task
    const latest = credentialWrites.get(key)
    if (task === latest) {
      if (!saved) throw new Error('Hesap bilgileri güvenli depolamaya kaydedilemedi.')
      return
    }
    task = latest
  }
}

function credentialError() {
  console.warn('Anisaki credential storage failed')
}

function setCredential(id: string, service: Service, patch: Partial<StoredProfile>) {
  const key = slot(id, service)
  const account = patch[service]
  if (!account) {
    pendingCredentials.delete(key)
    credentialWrites.delete(key)
    updateProfile(id, patch)
    return
  }
  const original = loadStored().profiles.find(p => p.id === id)
  if (!original) return
  pendingCredentials.set(key, patch)
  const task = (async () => {
    try {
      let stored = account.token
      try {
        stored = await seal(account.token.slice(4))
      } catch (error) {
        credentialError()
      }
      if (pendingCredentials.get(key) !== patch) return true
      const current = loadStored().profiles.find(p => p.id === id)
      const oldToken = original[service]?.token
      const currentToken = current?.[service]?.token
      const migrated = oldToken && !oldToken.startsWith(nativePrefix) && currentToken?.startsWith(nativePrefix) &&
        unseal(currentToken) !== null && unseal(oldToken) === unseal(currentToken)
      if (current && (currentToken === oldToken || migrated)) {
        updateProfile(id, { ...patch, [service]: { ...account, token: stored } })
        return true
      }
      return false
    } catch (error) {
      credentialError()
      window.dispatchEvent(new CustomEvent('anisaki:toast', {
        detail: { kind: 'error', title: 'Hesap bilgileri güvenli depolamaya kaydedilemedi' }
      }))
      return false
    } finally {
      if (pendingCredentials.get(key) === patch) pendingCredentials.delete(key)
    }
  })()
  credentialWrites.set(key, task)
}

async function hydrateCredentials(migrate: boolean) {
  const work = loadStored().profiles.flatMap(p => services.map(async service => {
    const token = p[service]?.token
    if (!token) return
    try {
      if (token.startsWith(nativePrefix)) {
        if (!decrypted.has(token)) decrypted.set(token, await safeStorage.decryptString(token.slice(nativePrefix.length)))
      } else if (migrate && !token.startsWith('enc:')) {
        const raw = unseal(token)
        if (raw === null) return
        const sealed = await seal(raw, slot(p.id, service))
        const current = loadStored().profiles.find(x => x.id === p.id)?.[service]
        if (current?.token === token) updateProfile(p.id, { [service]: { ...current, token: sealed } })
      }
    } catch (error) {
      credentialError()
    }
  }))
  await Promise.all(work)
}

export function setAniList(id: string, account: { userId: number; name: string; avatar: string | null; token: string } | null) {
  setCredential(id, 'anilist', {
    anilist: account ? { ...account, token: 'raw:' + account.token } : null,
    // Use the AniList name/avatar for a profile that still has its default name.
    ...(account ? { avatar: account.avatar } : {}),
    ...(account && isDefaultName(id) ? { name: account.name } : {})
  })
}

export function setMal(id: string, account: { userId: number; name: string; avatar: string | null; token: { access: string; refresh: string; expires: number } } | null) {
  setCredential(id, 'mal', {
    mal: account ? { userId: account.userId, name: account.name, avatar: account.avatar, token: 'raw:' + JSON.stringify(account.token) } : null,
    ...(account && !load().profiles.find(p => p.id === id)?.avatar ? { avatar: account.avatar } : {}),
    ...(account && isDefaultName(id) ? { name: account.name } : {})
  })
}

export function malToken(id = activeProfile().id): { access: string; refresh: string; expires: number } | null {
  const p = load().profiles.find(x => x.id === id)
  if (!p?.mal) return null
  try {
    const token = unseal(p.mal.token)
    return token === null ? null : JSON.parse(token)
  } catch {
    return null
  }
}

export function saveMalToken(id: string, token: { access: string; refresh: string; expires: number }) {
  const p = load().profiles.find(x => x.id === id)
  if (p?.mal) setCredential(id, 'mal', {
    ...pendingCredentials.get(slot(id, 'mal')),
    mal: { ...p.mal, token: 'raw:' + JSON.stringify(token) }
  })
}

/** "Profil 1", "Profil 2"… — the profile was never named by the user. */
function isDefaultName(id: string) {
  const p = load().profiles.find(x => x.id === id)
  return !p || /^Profil \d+$/.test(p.name)
}

export function aniListToken(id = activeProfile().id): string | null {
  const p = load().profiles.find(x => x.id === id)
  return p?.anilist ? unseal(p.anilist.token) : null
}

/* ------------------------------ public settings ------------------------------ */
export function publicSettings(): PublicSettings {
  const s = load()
  const active = activeProfile()
  return {
    ...s,
    autoTranslateNews: s.autoTranslateNews ?? true,
    autoTranslateDescriptions: s.autoTranslateDescriptions ?? true,
    library: active.library,
    activeProfile: active.id,
    profiles: s.profiles.map(({ library: _l, anilist, mal, ...p }) => ({ ...p, anilist: anilist ? { userId: anilist.userId, name: anilist.name, avatar: anilist.avatar } : null, mal: mal ? { userId: mal.userId, name: mal.name, avatar: mal.avatar } : null })),
    debridKeys: { realdebrid: !!s.debridKeys.realdebrid, torbox: !!s.debridKeys.torbox || !!builtinTorBoxKey() },
    builtinDebrid: !s.debridKeys.torbox && !!builtinTorBoxKey()
  }
}

export function setDebridKey(provider: Exclude<DebridProvider, 'none'>, key: string): void {
  const keys = { ...load().debridKeys }
  if (!key) delete keys[provider]
  else keys[provider] = 'raw:' + key
  save({ debridKeys: keys })
}

export function getDebridKey(provider: Exclude<DebridProvider, 'none'>): string | null {
  const v = load().debridKeys[provider]
  if (v) return unseal(v)
  // No key of the user's own: the key built into this copy of the app, if any.
  return provider === 'torbox' ? builtinTorBoxKey() : null
}

/** The TorBox key in use is the built-in one (its account details are not shown). */
export const usingBuiltinKey = (provider: Exclude<DebridProvider, 'none'>) => provider === 'torbox' && !load().debridKeys.torbox && !!builtinTorBoxKey()

try {
  await safeStorage.initialize()
} catch (error) {
  credentialError()
}
await hydrateCredentials(safeStorage.isEncryptionAvailable())
if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === 'fs:' + file()) void hydrateCredentials(false)
  })
}
