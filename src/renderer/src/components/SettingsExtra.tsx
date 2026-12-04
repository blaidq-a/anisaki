import { useEffect, useState } from 'react'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import type { DownloadQuality, PublicSettings } from '../../../shared/types'
import { langName } from '../lib/subtitles'
import { useStore } from '../store'
import { withLoginProfile } from '../desktop/login'

const MOBILE = !!(window as any).ANISAKI_MOBILE

const clean = (e: any) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
const waitForCredentialWrite = (profile: string, service: 'anilist' | 'mal') =>
  import('../../../main/settings').then(settings => settings.waitForCredentialWrite(profile, service))
const LANGS = ['tr', 'en', 'ja', 'de', 'fr', 'es', 'pt', 'it', 'ru', 'ar', 'zh', 'ko', 'id', 'pl']

type SetFn = (patch: Parameters<typeof window.api.setSettings>[0]) => Promise<void>

/* --------------------------------- languages --------------------------------- */
function LangPair({ label, value, onChange }: { label: string; value: string[]; onChange: (v: string[]) => void }) {
  const [main, backup] = [value[0] ?? '', value[1] ?? '']
  const opts = (exclude?: string) => LANGS.filter(l => l !== exclude).map(l => <option key={l} value={l}>{langName(l)}</option>)
  return (
    <div className="langpair">
      <strong>{label}</strong>
      <label htmlFor={label + '-main'}>
        Ana dil
        <select id={label + '-main'} value={main} onChange={e => onChange([e.target.value, backup === e.target.value ? '' : backup].filter(Boolean))}>
          {opts()}
        </select>
      </label>
      <label htmlFor={label + '-backup'}>
        Yedek dil
        <select id={label + '-backup'} value={backup} onChange={e => onChange([main, e.target.value].filter(Boolean))}>
          <option value="">— Yok —</option>
          {opts(main)}
        </select>
      </label>
    </div>
  )
}

export function LanguageSettings({ settings, set }: { settings: PublicSettings; set: SetFn }) {
  return (
    <section className="panel">
      <h3>Ses ve altyazı dilleri</h3>
      <LangPair label="Ses" value={settings.audioLangs} onChange={v => set({ audioLangs: v })} />
      <LangPair label="Altyazı" value={settings.subLangs} onChange={v => set({ subLangs: v })} />
    </section>
  )
}

/* -------------------------------- profiles -------------------------------- */
export function ProfileSettings({ settings, set }: { settings: PublicSettings; set: SetFn }) {
  const { setSettings, toast } = useStore()
  const [busy, setBusy] = useState<string | null>(null)
  const [waiting, setWaiting] = useState<string | null>(null) // profile waiting for the browser login
  const [err, setErr] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [clientId, setClientId] = useState(settings.anilistClientId)
  const [ready, setReady] = useState(true)
  const [malReady, setMalReady] = useState(false)
  const [malWaiting, setMalWaiting] = useState<string | null>(null)
  useEffect(() => {
    window.api.aniListReady().then(setReady)
    ;(window.api as any).malReady?.().then(setMalReady, () => {})
  }, [settings.anilistClientId])
  const api = window.api as any
  // MAL sign-in the app missed (a phone put it to sleep while the browser was open): the browser's
  // "127.0.0.1…" address can be pasted to finish it. Checked again when the app comes back.
  const [malPaste, setMalPaste] = useState('')
  const [, recheck] = useState(0)
  useEffect(() => {
    const f = () => document.visibilityState === 'visible' && recheck(n => n + 1)
    document.addEventListener('visibilitychange', f)
    return () => document.removeEventListener('visibilitychange', f)
  }, [])
  const malMissed = !!api.malPending?.()
  // syncs in progress (they run in the app, not this page: they go on if the page is left)
  const [syncing, setSyncing] = useState<string[]>([])
  useEffect(() => {
    api.syncState?.().then(setSyncing, () => {})
    return api.onSyncState?.(setSyncing)
  }, [])
  const isSyncing = (service: string, id: string) => syncing.includes(service + ':' + id)

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id)
    setErr(null)
    try {
      await fn()
      setSettings(await window.api.getSettings())
    } catch (e) {
      const msg = clean(e)
      if (msg !== 'Giriş iptal edildi.') setErr(msg)
    } finally {
      setBusy(null)
      setWaiting(null)
    }
  }

  const connect = (id: string) =>
    run(id, async () => {
      setWaiting(id)
      await withLoginProfile(id, () => window.api.aniListLogin(id))
      await waitForCredentialWrite(id, 'anilist')
    })

  return (
    <section className="panel">
      <h3>Profiller ve hesaplar</h3>
      <p className="muted">Her profilin kendi listesi olur; AniList’e, MyAnimeList’e ya da ikisine birden bağlanabilir.</p>
      <div className="profiles">
        {settings.profiles.map(p => {
          const active = p.id === settings.activeProfile
          return (
            <div key={p.id} className={'profile' + (active ? ' active' : '')}>
              <div className="pavatar">{p.avatar ? <img src={p.avatar} alt="" /> : p.name[0]?.toUpperCase()}</div>
              <div className="pinfo2">
                {editing === p.id ? (
                  <form className="rename" onSubmit={e => { e.preventDefault(); run(p.id, () => window.api.renameProfile(p.id, editName)).then(() => setEditing(null)) }}>
                    <input autoFocus value={editName} onChange={e => setEditName(e.target.value)} onKeyDown={e => e.key === 'Escape' && setEditing(null)} aria-label="Profil adı" />
                    <button className="btn sm" disabled={!editName.trim()} tabIndex={!editName.trim() ? -1 : undefined}>Kaydet</button>
                  </form>
                ) : (
                  <strong>
                    {p.name}
                    <button className="editname" onClick={() => { setEditing(p.id); setEditName(p.name) }} title="Adı değiştir" aria-label="Profil adını değiştir">✎</button>
                    {active && <span className="pill ok">Etkin</span>}
                  </strong>
                )}
                <small>
                  {waiting === p.id
                    ? 'Tarayıcında AniList açıldı: giriş yapıp “Approve”a bas, gerisi otomatik.'
                    : malWaiting === p.id
                      ? 'Tarayıcında MyAnimeList açıldı: giriş yapıp “Allow”a bas, gerisi otomatik.'
                      : [p.anilist ? `AniList: ${p.anilist.name}` : 'AniList bağlı değil', p.mal ? `MyAnimeList: ${p.mal.name}` : 'MyAnimeList bağlı değil'].join(' · ')}
                </small>
              </div>
              <div className="pactions">
                {!active && <button className="btn ghost sm" disabled={!!busy} tabIndex={!!busy ? -1 : undefined} onClick={() => run(p.id, () => window.api.switchProfile(p.id))}>Geç</button>}
                {p.anilist ? (
                  <>
                    <button className="btn ghost sm" disabled={isSyncing('anilist', p.id)} tabIndex={isSyncing('anilist', p.id) ? -1 : undefined} onClick={() => window.api.aniListSync(p.id).catch(() => {})}>
                      {isSyncing('anilist', p.id) ? 'AniList eşitleniyor…' : 'AniList eşitle'}
                    </button>
                    {isSyncing('anilist', p.id) ? (
                      <button className="btn ghost sm" onClick={() => api.cancelSync('anilist:' + p.id)}>İptal</button>
                    ) : (
                      <button className="btn ghost sm" disabled={!!busy} onClick={() => run(p.id, () => window.api.aniListLogout(p.id))}>AniList çıkış</button>
                    )}
                  </>
                ) : waiting === p.id ? (
                  <button className="btn ghost sm" onClick={() => window.api.aniListCancel()}>Vazgeç</button>
                ) : (
                  <button className="btn sm" disabled={!!busy || !ready} tabIndex={!!busy || !ready ? -1 : undefined} title={!ready ? 'AniList Client ID tanımlı değil' : ''} onClick={() => connect(p.id)}>
                    AniList ile bağla
                  </button>
                )}
                {malReady && (p.mal ? (
                  <>
                    <button className="btn ghost sm" disabled={isSyncing('mal', p.id)} tabIndex={isSyncing('mal', p.id) ? -1 : undefined} onClick={() => api.malSync(p.id).catch(() => {})}>{isSyncing('mal', p.id) ? 'MAL eşitleniyor…' : 'MAL eşitle'}</button>
                    {isSyncing('mal', p.id) ? (
                      <button className="btn ghost sm" onClick={() => api.cancelSync('mal:' + p.id)}>İptal</button>
                    ) : (
                      <button className="btn ghost sm" disabled={!!busy} onClick={() => run(p.id, () => api.malLogout(p.id))}>MAL çıkış</button>
                    )}
                  </>
                ) : malWaiting === p.id ? (
                  <button className="btn ghost sm" onClick={() => window.api.aniListCancel()}>Vazgeç</button>
                ) : (
                  <button className="btn sm" disabled={!!busy} tabIndex={!!busy ? -1 : undefined} onClick={() => run(p.id, async () => {
                    setMalWaiting(p.id)
                    try {
                      await withLoginProfile(p.id, () => api.malLogin(p.id))
                      await waitForCredentialWrite(p.id, 'mal')
                    } finally {
                      setMalWaiting(null)
                    }
                  })}>
                    MyAnimeList ile bağla
                  </button>
                ))}
                {settings.profiles.length > 1 && <button className="btn ghost sm" disabled={!!busy} onClick={() => run(p.id, () => window.api.removeProfile(p.id))}>Sil</button>}
              </div>
              {malReady && !p.mal && (malWaiting === p.id || (malMissed && p.id === settings.activeProfile)) && (
                <form
                  className="addrow malpaste"
                  onSubmit={e => {
                    e.preventDefault()
                    run(p.id, async () => {
                      await api.malPaste(p.id, malPaste)
                      await waitForCredentialWrite(p.id, 'mal')
                    }).then(() => setMalPaste(''))
                  }}
                >
                  <input
                    value={malPaste}
                    onChange={e => setMalPaste(e.target.value)}
                    placeholder="Tarayıcı “127.0.0.1 … bağlanmayı reddetti” dediyse oradaki adresi buraya yapıştır"
                    aria-label="MyAnimeList giriş adresi"
                  />
                  <button className="btn ghost sm" disabled={!!busy || !/code=/.test(malPaste)} tabIndex={!!busy || !/code=/.test(malPaste) ? -1 : undefined}>Bağla</button>
                </form>
              )}
            </div>
          )
        })}
      </div>
      {settings.profiles.length > 1 && (
        <label className="field" htmlFor="startProfile">
          Uygulama açılınca
          <select id="startProfile" value={settings.startProfile ?? ''} onChange={e => set({ startProfile: e.target.value || null })}>
            <option value="">Profil seçme ekranını göster</option>
            {settings.profiles.map(p => <option key={p.id} value={p.id}>{p.name} ile aç</option>)}
          </select>
        </label>
      )}
      <form className="addrow" onSubmit={e => { e.preventDefault(); run('new', () => window.api.addProfile(newName)).then(() => setNewName('')) }}>
        <input id="newProfile" value={newName} onChange={e => setNewName(e.target.value)} placeholder="Yeni profil adı" />
        <button className="btn ghost" disabled={!!busy} tabIndex={!!busy ? -1 : undefined}>Profil ekle</button>
      </form>
      {err && <div className="error">{err}</div>}
      <p className="muted">Giriş AniList’in ve MyAnimeList’in kendi sitesinde, varsayılan tarayıcında yapılır; şifren bu uygulamaya hiç girilmez. Uygulama yalnızca sitenin verdiği erişim anahtarını saklar.</p>

      {!ready && (
        <details className="howto" open>
          <summary>Geliştirici: AniList Client ID tanımlı değil</summary>
          <p className="muted">Uygulamanın içine gömülü bir Client ID yok. <a href="https://anilist.co/settings/developer" target="_blank" rel="noreferrer">anilist.co/settings/developer</a> sayfasında “Create New Client” ile bir tane oluştur (Redirect URL: <code>{'https://blaidq-a.github.io/anisaki/giris.html'}</code>) ve ID’yi buraya gir.</p>
          <form className="addrow" onSubmit={e => { e.preventDefault(); set({ anilistClientId: clientId.trim() }).then(() => toast('Client ID kaydedildi')) }}>
            <input id="anilistClientId" value={clientId} onChange={e => setClientId(e.target.value)} placeholder="Client ID (ör. 12345)" inputMode="numeric" />
            <button className="btn" disabled={!/^\d+$/.test(clientId.trim())} tabIndex={!/^\d+$/.test(clientId.trim()) ? -1 : undefined}>Kaydet</button>
          </form>
        </details>
      )}
    </section>
  )
}

export function SourceSettings({ settings, set }: { settings: PublicSettings; set: SetFn }) {
  return (
    <section className="panel">
      <h3>Kaynak seçimi</h3>
      <label className="switch">
        <input id="autoSource" type="checkbox" checked={settings.autoSource} onChange={e => set({ autoSource: e.target.checked })} />
        <span>
          Bölüme tıklayınca en iyi kaynağı otomatik seç ve oynat
          <small>Kaynağı kendin seçmek için bölüme {MOBILE ? 'basılı tut' : 'sağ tıkla ya da basılı tut'}.</small>
        </span>
      </label>
      <span className="field">Tercih edilen kalite</span>
      <div className="seg">
        {(['2160p', '1080p', '720p'] as const).map(q => (
          <button key={q} aria-pressed={settings.preferredQuality === q} onClick={() => set({ preferredQuality: q })}>{q === '2160p' ? '4K' : q}</button>
        ))}
      </div>
    </section>
  )
}

export function TorrentSettings({ settings, set }: { settings: PublicSettings; set: SetFn }) {
  const hasDebrid = settings.debridProvider !== 'none' && settings.debridKeys[settings.debridProvider]
  return (
    <section className="panel">
      <h3>Torrent</h3>
      <div className="modes">
        {([
          ['auto', 'Otomatik', 'Debrid önbelleğinde varsa debrid (anında), yoksa doğrudan torrent.'],
          ['debrid', 'Sadece debrid', 'Her şey debrid üzerinden. Önbellekte olmayan kaynakta debrid indirene kadar beklenir.'],
          ['torrent', 'Sadece torrent', 'Debrid kullanılmaz; bölüm doğrudan eşlerden indirilerek oynatılır.']
        ] as const).map(([v, l, h]) => (
          <button key={v} className="mode" aria-pressed={settings.streamMode === v} onClick={() => set({ streamMode: v })}>
            <strong>{l}</strong>
            <small>{h}</small>
          </button>
        ))}
      </div>
      {!hasDebrid && <p className="hint">Debrid anahtarı yok: torrent kaynakları doğrudan torrentle açılır.</p>}
      {settings.streamMode !== 'debrid' && (
        <>
          <p className="muted">
            Doğrudan torrentte hız seed sayısına bağlıdır; otomatik seçim bu yüzden çok seed’li kaynakları öne alır. İzlerken kendi bağlantınla eşlere bağlanır ve başkalarına da yükleme yaparsın (IP adresin görünür).
          </p>
          <label className="field" htmlFor="upl">
            Yükleme hızı sınırı
            <select id="upl" value={settings.torrentUploadLimit} onChange={e => set({ torrentUploadLimit: Number(e.target.value) })}>
              {[[100, '100 KB/sn'], [300, '300 KB/sn'], [1000, '1 MB/sn'], [0, 'Sınırsız']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label className="switch">
            <input id="torrentKeep" type="checkbox" checked={settings.torrentKeep} onChange={e => set({ torrentKeep: e.target.checked })} />
            <span>
              İndirilen dosyaları sakla
              <small>Kapalıyken oynatıcı kapanınca indirilen parçalar silinir ve yükleme durur.</small>
            </span>
          </label>
        </>
      )}
    </section>
  )
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 MB'
  if (n >= 1_073_741_824) return `${(n / 1_073_741_824).toFixed(2)} GB`
  return `${(n / 1_048_576).toFixed(n >= 100 * 1_048_576 ? 0 : 1)} MB`
}

const DL_QUALITIES: [DownloadQuality, string][] = [
  ['high', 'Yüksek (4K/1080p)'],
  ['normal', 'Normal (720p)'],
  ['low', 'Düşük (480p)']
]

export function DownloadSettings({ settings, set }: { settings: PublicSettings; set: SetFn }) {
  const [defaultDir, setDefaultDir] = useState('')
  const [dirInput, setDirInput] = useState(settings.downloadDir)
  const [disk, setDisk] = useState<{ free: number; used: number } | null>(null)

  useEffect(() => {
    setDirInput(settings.downloadDir)
  }, [settings.downloadDir])

  useEffect(() => {
    let live = true
    window.api.downloads?.defaultDir?.().then(d => { if (live) setDefaultDir(d) }, () => {})
    return () => { live = false }
  }, [])

  const activeDir = settings.downloadDir || defaultDir
  useEffect(() => {
    if (!activeDir) return
    let live = true
    window.api.downloads?.diskInfo?.(activeDir).then(info => { if (live) setDisk(info) }, () => {})
    return () => { live = false }
  }, [activeDir])

  const commitDir = () => {
    const v = dirInput.trim()
    if (v !== settings.downloadDir) void set({ downloadDir: v })
  }

  return (
    <section className="panel">
      <h3>İndirmeler</h3>
      <span className="field">Varsayılan indirme kalitesi</span>
      <div className="seg">
        {DL_QUALITIES.map(([q, label]) => (
          <button key={q} aria-pressed={settings.downloadQuality === q} onClick={() => set({ downloadQuality: q })}>
            {label}
          </button>
        ))}
      </div>

      <div className="field">
        <span>İndirme klasörü</span>
        {MOBILE ? <output>Uygulama depolaması</output> : <div className="addrow">
          <input
            id="downloadDir"
            value={dirInput}
            placeholder={defaultDir || 'Varsayılan klasör'}
            onChange={e => setDirInput(e.target.value)}
            onBlur={commitDir}
            onKeyDown={e => e.key === 'Enter' && commitDir()}
          />
          <button
            type="button"
            className="btn ghost"
            onClick={async () => {
              const picked = await openDialog({ directory: true, multiple: false })
              if (typeof picked === 'string' && picked) {
                setDirInput(picked)
                await set({ downloadDir: picked })
              }
            }}
          >
            Klasör seç
          </button>
          <button
            type="button"
            className="btn ghost"
            disabled={!settings.downloadDir}
            onClick={() => {
              setDirInput('')
              void set({ downloadDir: '' })
            }}
          >
            Varsayılan
          </button>
        </div>}
        {disk && (
          <small className="muted">
            {`Boş alan: ${fmtBytes(disk.free)} · İndirilenler: ${fmtBytes(disk.used)}`}
          </small>
        )}
      </div>

      <div className="dl-settings-grid">
        <label className="field" htmlFor="dlMaxConcurrent">
          Aynı anda en fazla indirme
          <select
            id="dlMaxConcurrent"
            value={settings.downloadMaxConcurrent}
            onChange={e => set({ downloadMaxConcurrent: Number(e.target.value) })}
          >
            {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <label className="field" htmlFor="dlSpeedLimit">
          Hız sınırı (KB/sn · 0 = sınırsız)
          <input
            id="dlSpeedLimit"
            type="number"
            min={0}
            step={100}
            value={settings.downloadSpeedLimitKib}
            onChange={e => set({ downloadSpeedLimitKib: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
          />
        </label>
        <label className="field" htmlFor="dlStorageLimit">
          Depolama sınırı (GB · 0 = sınırsız)
          <input
            id="dlStorageLimit"
            type="number"
            min={0}
            step={1}
            value={settings.downloadStorageLimitGb}
            onChange={e => set({ downloadStorageLimitGb: Math.max(0, Math.round(Number(e.target.value) || 0)) })}
          />
        </label>
      </div>

      <label className="switch">
        <input
          id="dlAllowMetered"
          type="checkbox"
          checked={MOBILE ? !settings.downloadAllowMetered : settings.downloadAllowMetered}
          onChange={e => set({ downloadAllowMetered: MOBILE ? !e.target.checked : e.target.checked })}
        />
        <span>
          {MOBILE ? 'Sadece Wi‑Fi üzerinden indir' : 'Tarifeli bağlantıda indir'}
          <small>{MOBILE ? 'Mobil veride indirme bekler' : "Kapalıyken Windows'ta tarifeli olarak işaretli bağlantıda indirmeler bekler"}</small>
        </span>
      </label>

      <label className="switch">
        <input
          id="smartDownloadDefault"
          type="checkbox"
          checked={settings.smartDownloadDefault}
          onChange={e => set({ smartDownloadDefault: e.target.checked })}
        />
        <span>
          Yeni dizilerde akıllı indirme
          <small>Bölüm izlenince silinir ve sıradaki bölümler otomatik indirilir.</small>
        </span>
      </label>

      <label className="field" htmlFor="smartKeepAhead">
        İleride hazır tutulacak bölüm
        <select
          id="smartKeepAhead"
          value={settings.smartKeepAhead}
          onChange={e => set({ smartKeepAhead: Number(e.target.value) })}
        >
          {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
    </section>
  )
}
