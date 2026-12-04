// AniList / MyAnimeList sign-in: both sites send the browser back to Anisaki's sign-in page on GitHub Pages
// (pages/giris.html), which passes the sign-in on to the Anisaki waiting for it. On a PC or phone that is
// the device itself (127.0.0.1:43219). A TV has no browser to sign in with: it shows a QR code, the phone
// signs in, and the page sends the sign-in to the TV's address on the home network.
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'

export const LOGIN_PAGES = 'https://blaidq-a.github.io/anisaki/'
/** The address registered at AniList and MyAnimeList as the app's redirect URL */
export const LOGIN_REDIRECT = LOGIN_PAGES + 'giris.html'

export const isTvLogin = () => document.documentElement.classList.contains('tv')

type Qr = { url: string; service: string } | null
const qrListeners = new Set<(q: Qr) => void>()
let qr: Qr = null
const setQr = (q: Qr) => ((qr = q), qrListeners.forEach(f => f(q)))
/** The QR code the TV shows while a sign-in waits for the phone (null: none) */
export const onLoginQr = (cb: (q: Qr) => void) => (cb(qr), qrListeners.add(cb), () => void qrListeners.delete(cb))

let loginProfile: string | null = null

export async function withLoginProfile<T>(profile: string, login: () => Promise<T>): Promise<T> {
  if (!isTvLogin()) return login()
  if (loginProfile) throw new Error('TV girişi zaten açık.')
  loginProfile = profile
  try {
    return await login()
  } finally {
    loginProfile = null
  }
}

/**
 * Opens the sign-in (`authorize`: the site's own sign-in address) and waits for it to come back through
 * `wait` (the Rust listener; `lan` = also on the home network, for the TV).
 */
export async function signIn(service: string, authorize: string, wait: (lan: boolean) => Promise<string>): Promise<string> {
  const tv = isTvLogin()
  const ip = tv ? await invoke<string | null>('lan_ip').catch(() => null) : '127.0.0.1'
  if (!ip) throw new Error('TV bir Wi-Fi ya da kablolu ağa bağlı görünmüyor; QR ile giriş için telefonla aynı ağda olmalı.')
  if (!tv) {
    const result = wait(false)
    try {
      await openUrl(`${LOGIN_PAGES}basla.html?to=${ip}&go=${encodeURIComponent(authorize)}`)
    } catch (error) {
      void result.catch(() => {})
      await invoke('anilist_cancel').catch(() => {})
      throw error
    }
    return result
  }
  const profile = loginProfile
  if (!profile) throw new Error('TV girişi için profil seç.')
  const svc = service === 'MyAnimeList' ? 'mal' : 'anilist'
  const { state, key } = await invoke<{ state: string; key: string }>('tv_login_start', { profile, service: svc })
  const go = new URL(authorize)
  const mal = svc === 'mal' ? { clientId: go.searchParams.get('client_id'), verifier: go.searchParams.get('code_challenge') } : null
  go.searchParams.set('state', state)
  const qrParams = new URLSearchParams({ to: ip, go: go.href, state, key, profile, svc })
  setQr({ url: `${LOGIN_PAGES}basla.html#${qrParams}`, service })
  try {
    return await invoke<string>('tv_login_wait', { profile, service: svc, state, mal })
  } finally {
    setQr(null)
  }
}
