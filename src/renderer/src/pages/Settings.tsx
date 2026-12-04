import { localReady } from '../desktop/localmt'
import { getUiLang, setUiLang } from '../lib/i18n'
import { useEffect, useRef, useState } from 'react'
import { DownloadSettings, LanguageSettings, ProfileSettings, SourceSettings, TorrentSettings } from '../components/SettingsExtra'
import { onTv } from '../components/tv/onTv'
import type { Anime4KMode, DebridProvider, PublicSettings } from '../../../shared/types'
import { MODES } from '../lib/anime4k'
import { useStore, type SettingsTab } from '../store'
import { Addons } from './Addons'
import { Local } from './Local'
import { checkUpdate, installUpdate, updatesOn, VERSION_LABEL, type Release } from '../lib/update'

const MOBILE = !!(window as any).ANISAKI_MOBILE

/** Phone: the app's own player or an installed one (choice kept on the device). */
function PhonePlayerSettings({ value, onChange }: { value: PhonePlayer; onChange: (value: PhonePlayer) => void }) {
  return (
    <section className="panel">
      <h3>Oynatıcı</h3>
      <div className="modes">
        <button className="mode" aria-pressed={value === 'internal'} onClick={() => onChange('internal')}>
          <strong>Uygulama içi</strong>
          <small>Altyazılar (Türkçe çeviri dahil) otomatik eklenir, kaldığın yer ve izlendi bilgisi tutulur.</small>
        </button>
        <button className="mode" aria-pressed={value === 'external'} onClick={() => onChange('external')}>
          <strong>Harici (mpv / VLC)</strong>
          <small>Telefondaki oynatıcı açılır. Süslü ASS altyazılar ve her ses formatı için en iyisi mpv.</small>
        </button>
      </div>
      <p className="muted">Bir video uygulama içinde açılmazsa harici oynatıcıyı seç.</p>
    </section>
  )
}

type PhonePlayer = 'internal' | 'external'

type SetSettings = (patch: Parameters<typeof window.api.setSettings>[0]) => Promise<void>

function AutoTransitions({ settings, set, external }: { settings: PublicSettings; set: SetSettings; external: boolean }) {
  const [autoSkipOp, setAutoSkipOp] = useState(() => (localStorage.getItem('player.autoSkipOp') ?? localStorage.getItem('player.autoSkip')) === 'on')
  const [autoSkipEd, setAutoSkipEd] = useState(() => (localStorage.getItem('player.autoSkipEd') ?? localStorage.getItem('player.autoSkip')) === 'on')
  const [autoNext, setAutoNext] = useState(() => localStorage.getItem('player.autoNext') !== 'off')
  const toggle = (key: string, value: string, setter: (b: boolean) => void, b: boolean) => {
    localStorage.setItem(key, value)
    setter(b)
  }
  return (
    <section className="panel">
      <h3>Otomatik geçişler</h3>
      {external && <p className="hint" id="external-player-note">Harici oynatıcıda çalışmaz</p>}
      <label className="switch">
        <input type="checkbox" disabled={external} aria-describedby={external ? 'external-player-note' : undefined} tabIndex={external ? -1 : undefined} checked={autoNext} onChange={e => toggle('player.autoNext', e.target.checked ? 'on' : 'off', setAutoNext, e.target.checked)} />
        <span>
          Otomatik sonraki bölüm
          <small>Bölüm bitince sıradaki kendiliğinden açılır.</small>
        </span>
      </label>
      <label className="switch">
        <input type="checkbox" disabled={external} aria-describedby={external ? 'external-player-note' : undefined} tabIndex={external ? -1 : undefined} checked={autoSkipOp} onChange={e => toggle('player.autoSkipOp', e.target.checked ? 'on' : 'off', setAutoSkipOp, e.target.checked)} />
        <span>
          Openingi atla
          <small>Kapalıyken opening sırasında "Atla" düğmesi çıkar.</small>
        </span>
      </label>
      <label className="switch">
        <input type="checkbox" disabled={external} aria-describedby={external ? 'external-player-note' : undefined} tabIndex={external ? -1 : undefined} checked={autoSkipEd} onChange={e => toggle('player.autoSkipEd', e.target.checked ? 'on' : 'off', setAutoSkipEd, e.target.checked)} />
        <span>
          Endingi atla
          <small>Kapalıyken ending sırasında "Atla" düğmesi çıkar.</small>
        </span>
      </label>
      <label className="switch">
        <input id="skipFillers" type="checkbox" disabled={external} aria-describedby={external ? 'external-player-note' : undefined} tabIndex={external ? -1 : undefined} checked={settings.skipFillers} onChange={e => set({ skipFillers: e.target.checked })} />
        <span>
          Filler bölümleri atla
          <small>Sonraki bölüme geçerken hikâye dışı (filler) bölümler atlanır; oynatıcı kaç bölüm atlandığını söyler. Anime sayfasından ve oynatıcının ayarlarından da açılıp kapatılır.</small>
        </span>
      </label>
    </section>
  )
}

const THEMES = [
  { id: 'grafit', label: 'Grafit', hint: 'Düz koyu gri, beyaz vurgu', bg: '#0a0a0d', s: '#1d1d25', a: '#f3f3f6' },
  { id: 'grafit-isik', label: 'Grafit ışıklı', hint: 'Grafit + ışık hüzmesi', bg: '#0a0a0d', s: '#1d1d25', a: '#b9d4ff' },
  { id: 'oled', label: 'OLED siyahı', hint: 'Tam siyah, ekran parlamaz', bg: '#000000', s: '#141414', a: '#f5f5f5' },
  { id: 'kagit', label: 'Kâğıt', hint: 'Açık: kırık beyaz, siyah yazı', bg: '#f4f2ee', s: '#ffffff', a: '#17161a' },
  { id: 'sakura', label: 'Sakura', hint: 'Açık: kiraz çiçeği pembesi', bg: '#fbf1f4', s: '#ffffff', a: '#e2557f' }
] as const

const TAB_TARGETS = { appearance: 'app', player: 'watch', addons: 'sources', local: 'sources' } as const
type CurrentTab = Exclude<SettingsTab, keyof typeof TAB_TARGETS>

const TABS: { id: CurrentTab; label: string; hint: string }[] = [
  { id: 'watch', label: 'İzleme', hint: 'Oynatma, atlamalar, spoiler' },
  { id: 'languages', label: 'Dil ve çeviri', hint: 'Arayüz, ses, altyazı, çeviri' },
  { id: 'sources', label: 'Kaynaklar', hint: 'Kalite, debrid, torrent, eklentiler' },
  { id: 'general', label: 'Hesaplar ve bildirimler', hint: 'Profiller, AniList, MAL, bildirimler' },
  { id: 'app', label: 'Uygulama', hint: 'Tema, sürüm' }
]

const clean = (e: any) => String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

function DebridKey({ provider, label, link }: { provider: Exclude<DebridProvider, 'none'>; label: string; link: string }) {
  const { settings, refresh, toast } = useStore()
  const [key, setKey] = useState('')
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const saved = settings?.debridKeys[provider]
  // The key built into this copy: usable, but not shown or deletable
  const builtin = provider === 'torbox' && !!settings?.builtinDebrid

  const run = async (fn: () => Promise<string>) => {
    setBusy(true)
    setStatus(null)
    try {
      const account = await fn()
      setStatus({ ok: true, text: account })
      await refresh()
      return true
    } catch (e) {
      setStatus({ ok: false, text: clean(e) })
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="keyrow">
      <div className="keyhead">
        <strong>{label}</strong>
        <span className={saved ? 'pill ok' : 'pill'}>{builtin ? 'Uygulamaya gömülü anahtar' : saved ? 'Anahtar kayıtlı' : 'Anahtar yok'}</span>
        {!(MOBILE && onTv()) && <a href={link} target="_blank" rel="noreferrer">API anahtarını al ↗</a>}
      </div>
      <form
        className="addrow"
        onSubmit={async e => {
          e.preventDefault()
          if (await run(() => window.api.setDebridKey(provider, key.trim()))) {
            setKey('')
            toast(`${label} anahtarı kaydedildi`)
          }
        }}
      >
        <input id={'key-' + provider} type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} placeholder={saved ? 'Yeni anahtar girerek değiştir' : 'API anahtarı'} />
        <button className="btn" disabled={busy || !key.trim()} tabIndex={busy || !key.trim() ? -1 : undefined}>Kaydet ve doğrula</button>
        {saved && !builtin && (
          <>
            <button type="button" className="btn ghost" disabled={busy} tabIndex={busy ? -1 : undefined} onClick={() => run(() => window.api.testDebrid(provider))}>Test et</button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => run(async () => (await window.api.setDebridKey(provider, ''), 'Anahtar silindi'))}>Sil</button>
          </>
        )}
      </form>
      {status && <div className={status.ok ? 'okmsg' : 'error'}>{status.text}</div>}
    </div>
  )
}


/** Version, and the one-click update (PC, phone and TV: lib/update.ts). */
function UpdateSettings() {
  const [state, setState] = useState<{ busy?: boolean; msg?: string; rel?: Release | null }>({})
  const check = async () => {
    setState({ busy: true })
    try {
      const rel = await checkUpdate()
      setState({ rel, msg: rel ? undefined : 'Anisaki güncel.' })
    } catch (e: any) {
      setState({ msg: String(e?.message ?? e) })
    }
  }
  const install = async (rel: Release) => {
    setState({ busy: true, rel, msg: 'Yeni sürüm indiriliyor…' })
    try {
      await installUpdate(rel)
    } catch (e: any) {
      setState({ rel, msg: String(e?.message ?? e) })
    }
  }
  return (
    <section className="panel">
      <h3>Sürüm ve güncellemeler</h3>
      <p className="muted">Anisaki {VERSION_LABEL}</p>
      {updatesOn() ? (
        <div className="addrow">
          {state.rel ? (
            <button className="btn" disabled={state.busy} tabIndex={state.busy ? -1 : undefined} onClick={() => install(state.rel!)}>{`${state.rel.version} sürümünü kur`}</button>
          ) : (
            <button className="btn ghost" disabled={state.busy} tabIndex={state.busy ? -1 : undefined} onClick={check}>Güncellemeleri denetle</button>
          )}
        </div>
      ) : (
        <p className="hint">Güncelleme sunucusu henüz ayarlanmadı: yeni sürümler şimdilik elle kurulur.</p>
      )}
      {state.rel?.notes && <p className="muted">{state.rel.notes}</p>}
      {state.msg && <p className="muted">{state.msg}</p>}
    </section>
  )
}

/** "Töz'ü dene": one English line through the model, with how long it took (the first one loads it). */
function TozTry() {
  const [text, setText] = useState("I'll never forgive you for what you did to her!")
  const [out, setOut] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const go = async () => {
    setBusy(true)
    setOut(null)
    const t0 = performance.now()
    try {
      const r = await window.api.mtTry(text)
      setOut(`${r} · ${((performance.now() - t0) / 1000).toFixed(1)} sn`)
    } catch (e: any) {
      setOut('Hata: ' + String(e?.message ?? e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="toztry">
      <span className="pmenu2-label">Çeviriyi dene</span>
      <div className="row-btns">
        <input value={text} onChange={e => setText(e.target.value)} onKeyDown={e => e.key === 'Enter' && go()} aria-label="İngilizce cümle" />
        <button className="btn" disabled={busy || !text.trim()} tabIndex={busy || !text.trim() ? -1 : undefined} onClick={go}>{busy ? 'Çevriliyor…' : 'Çevir'}</button>
      </div>
      {out && <p className="hint">{out}</p>}
    </div>
  )
}

export function Settings({ tab: initial }: { tab?: SettingsTab }) {
  const { settings, setSettings } = useStore()
  const subtitleLang = settings?.subLangs[0] || 'tr'
  const [localModelReady, setLocalModelReady] = useState(false)
  const localTranslationReady = subtitleLang === 'tr' && localModelReady
  const [tab, setTab] = useState<CurrentTab>(() => {
    if (initial === 'appearance' || initial === 'player' || initial === 'addons' || initial === 'local') return TAB_TARGETS[initial]
    return initial ?? 'watch'
  })
  useEffect(() => {
    if (tab === 'languages') void localReady('tr').then(setLocalModelReady)
  }, [tab])
  const [phonePlayer, setPhonePlayer] = useState<PhonePlayer>(() => MOBILE && localStorage.getItem('phonePlayer') === 'external' ? 'external' : 'internal')
  const sourceTarget = useRef<HTMLDivElement>(null)
  const settingsReady = !!settings

  // On a phone the tabs are one sideways strip: keep the chosen one in view
  const nav = useRef<HTMLElement>(null)
  useEffect(() => {
    nav.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' })
  }, [tab, settingsReady])
  useEffect(() => {
    const target = sourceTarget.current
    if (!target) return
    const frame = requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }))
    return () => cancelAnimationFrame(frame)
  }, [initial, settingsReady])

  if (!settings) return null
  const set: SetSettings = async patch => { setSettings(await window.api.setSettings(patch)) }
  const activeProfile = settings.profiles.find(p => p.id === settings.activeProfile)
  const changePhonePlayer = (value: PhonePlayer) => {
    localStorage.setItem('phonePlayer', value)
    setPhonePlayer(value)
  }

  return (
    <div className="settings">
      <aside className="settings-nav" ref={nav}>
        <h1>Ayarlar</h1>
        {TABS.map(t => (
          <button key={t.id} aria-current={tab === t.id} onClick={() => setTab(t.id)}>
            <strong>{t.label}</strong>
            <small>{t.hint}</small>
          </button>
        ))}
      </aside>
      <div className="settings-main">
        {tab === 'watch' && (
          <>
            {MOBILE && <PhonePlayerSettings value={phonePlayer} onChange={changePhonePlayer} />}
            <AutoTransitions settings={settings} set={set} external={phonePlayer === 'external'} />
            <section className="panel">
              <h3>İlerleme ve spoiler</h3>
              <label className="switch">
                <input id="hideSpoilers" type="checkbox" checked={!!settings.hideSpoilers} onChange={e => set({ hideSpoilers: e.target.checked })} />
                <span>
                  Spoiler gizle
                  <small>İzlemediğin bölümlerin resmi bulanıklaşır, adı ve özeti gizlenir. Sadece izlediğin bölümler açık görünür.</small>
                </span>
              </label>
              <label className="field" htmlFor="watchedAt">
                İzlendi sayılma oranı · %{Math.round(settings.watchedAt * 100)}
                <input id="watchedAt" type="range" min={50} max={95} step={5} value={Math.round(settings.watchedAt * 100)} onChange={e => set({ watchedAt: Number(e.target.value) / 100 })} />
                <small className="muted">Bölümün bu kadarı izlenince izlendi sayılır; listen ve bağlı hesaplardaki ilerleme güncellenir.</small>
              </label>
            </section>
            {!MOBILE && (
              <>
                <section className="panel">
                  <h3>Görüntü iyileştirme (Anime4K)</h3>
                  <p className="muted">Animeyi ekran kartında gerçek zamanlı keskinleştirip büyütür. Oynatma sırasında <kbd>A</kbd> tuşuyla modlar arasında geçebilirsin.</p>
                  <div className="modes">
                    {MODES.map(m => (
                      <button key={m.id} className="mode" aria-pressed={settings.anime4k === m.id} onClick={() => set({ anime4k: m.id as Anime4KMode })}>
                        <strong>{m.label}</strong>
                        <small>{m.hint}</small>
                      </button>
                    ))}
                  </div>
                  {settings.anime4k !== 'off' && (
                    <>
                      <div className="seg">
                        <button aria-pressed={settings.anime4kQuality === 'hq'} onClick={() => set({ anime4kQuality: 'hq' })}>Yüksek kalite</button>
                        <button aria-pressed={settings.anime4kQuality === 'fast'} onClick={() => set({ anime4kQuality: 'fast', anime4kHqForced: false })}>Hızlı</button>
                      </div>
                      {settings.anime4kQuality === 'hq' && (
                        <p className="hint warn">Yüksek kalite güçlü bir ekran kartı ister. Dahili grafikli ya da eski bilgisayarlarda görüntü takılabilir, kare atlayabilir; öyle olursa “Hızlı”ya geç.</p>
                      )}
                      <label className="switch">
                        <input id="anime4kOff4k" type="checkbox" checked={settings.anime4kOff4k} onChange={e => set({ anime4kOff4k: e.target.checked })} />
                        <span>
                          4K videolarda Anime4K’yı kapat
                          <small>4K (2160p) görüntü zaten keskindir; Anime4K orada fark yaratmaz, ekran kartını boşuna yorar. 1080p ve altında çalışmaya devam eder.</small>
                        </span>
                      </label>
                    </>
                  )}
                </section>
                <section className="panel">
                  <h3>Gelişmiş</h3>
                  <label className="field" htmlFor="mpvArgs">
                    Ek mpv ayarları (isteğe bağlı)
                    <input id="mpvArgs" defaultValue={settings.mpvArgs} onBlur={e => set({ mpvArgs: e.target.value })} placeholder="--deband=yes" />
                  </label>
                </section>
              </>
            )}
          </>
        )}

        {tab === 'languages' && (
          <>
            <section className="panel">
              <h3>Uygulama dili</h3>
              <p className="muted">Arayüzün dili. Değiştirince uygulama yenilenir.</p>
              <div className="seg" data-noi18n>
                <button aria-pressed={getUiLang() === 'tr'} onClick={() => getUiLang() !== 'tr' && setUiLang('tr')}>Türkçe</button>
                <button aria-pressed={getUiLang() === 'en'} onClick={() => getUiLang() !== 'en' && setUiLang('en')}>English</button>
              </div>
              {getUiLang() === 'tr' && (
                <div className="settings-subgroup">
                  <h4>İçerik çevirisi</h4>
                  <label className="switch">
                    <input type="checkbox" checked={settings.autoTranslateDescriptions !== false} onChange={e => set({ autoTranslateDescriptions: e.target.checked })} />
                    <span>Anime ve bölüm açıklamalarını Türkçeye çevir</span>
                  </label>
                  <label className="switch">
                    <input type="checkbox" checked={settings.autoTranslateNews} onChange={e => set({ autoTranslateNews: e.target.checked })} />
                    <span>Haberleri otomatik Türkçeye çevir</span>
                  </label>
                </div>
              )}
            </section>
            <LanguageSettings settings={settings} set={set} />
            <section className="panel">
              <h3>Altyazı bulma</h3>
              <label className="switch">
                <input id="preferEmbedded" type="checkbox" checked={settings.preferEmbedded} onChange={e => set({ preferEmbedded: e.target.checked })} />
                <span>
                  Videonun içindeki altyazıyı otomatik aç
                  <small>Dosyada tercih ettiğin dillerden birinde altyazı varsa doğrudan o açılır; internetten aranan ya da çevrilen altyazıya geçilmez. Gömülü altyazı videoyla her zaman uyumludur.</small>
                </span>
              </label>
              <label className="switch">
                <input id="builtinSubs" type="checkbox" checked={settings.builtinSubs} onChange={e => set({ builtinSubs: e.target.checked })} />
                <span>
                  OpenSubtitles’tan da ara
                  <small>Eklenti kurulu olmasa da Türkçe ve İngilizce altyazılar aranır.</small>
                </span>
              </label>
              <label className="switch">
                <input id="autoSubs" type="checkbox" checked={settings.autoSubs} onChange={e => set({ autoSubs: e.target.checked })} />
                <span>Altyazıyı sesle otomatik eşitle (videoya uyan altyazıyı seçer, kayıksa kaydırır)</span>
              </label>
              <p className="muted">
                Sıra: dosyadaki ana dil altyazısı → internetteki ana dil altyazısı (videoya uyanı, gerekirse kaydırılarak) → ana dil Türkçeyse cihazda İngilizceden çeviri → yedek dil. “Signs &amp; Songs” gibi yalnızca tabela/şarkı içeren parçalar ana altyazı olarak seçilmez.
              </p>
            </section>
            <section className="panel">
              <h3>Altyazı çevirisi</h3>
              <label className="switch">
                <input id="autoTranslate" type="checkbox" disabled={!localTranslationReady} checked={localTranslationReady && settings.autoTranslate} onChange={e => set({ autoTranslate: e.target.checked })} />
                <span>
                  Türkçe altyazı yoksa İngilizceden cihazda çevir
                  <small>{localTranslationReady ? 'Çeviri hazırlanırken İngilizce gösterilir.' : 'Cihazda çeviri modeli bu dil için hazır değil.'}</small>
                </span>
              </label>
              {localModelReady && <TozTry />}
            </section>
          </>
        )}

        {tab === 'sources' && (
          <>
            <SourceSettings settings={settings} set={set} />
            <section className="panel">
              <h3>Debrid</h3>
              <p className="muted">Eklentilerden gelen torrent kaynakları seçtiğin hizmet üzerinden doğrudan linke çevrilir. Anahtarlar yalnızca bu cihazda, uygulamanın kendi verisinde saklanır.</p>
              <div className="seg">
                {([['none', 'Kullanma'], ['realdebrid', 'Real-Debrid'], ['torbox', 'TorBox']] as const).map(([v, l]) => (
                  <button key={v} aria-pressed={settings.debridProvider === v} onClick={() => set({ debridProvider: v })}>{l}</button>
                ))}
              </div>
              <DebridKey provider="realdebrid" label="Real-Debrid" link="https://real-debrid.com/apitoken" />
              <DebridKey provider="torbox" label="TorBox" link="https://torbox.app/settings" />
            </section>
            <TorrentSettings settings={settings} set={set} />
            {window.api.downloads && <DownloadSettings settings={settings} set={set} />}
            <div className="panel" ref={initial === 'addons' ? sourceTarget : undefined}><Addons /></div>
            {!MOBILE && <div ref={initial === 'local' ? sourceTarget : undefined}><Local /></div>}
          </>
        )}

        {tab === 'general' && (
          <>
            <ProfileSettings settings={settings} set={set} />
            <section className="panel">
              <h3>Bildirimler</h3>
              <label className="switch">
                <input type="checkbox" checked={settings.notifsEnabled} onChange={e => set({ notifsEnabled: e.target.checked })} />
                <span>
                  Bildirimler
                  <small>Kapalıyken zil ve bildirim sayfası gizlenir.</small>
                </span>
              </label>
              {settings.notifsEnabled && (
                <>
                  <label className="switch">
                    <input type="checkbox" checked={settings.notifsNews} onChange={e => set({ notifsNews: e.target.checked })} />
                    <span>Haberler</span>
                  </label>
                  {([
                    ['notifsAniList', 'AniList bildirimleri', !!activeProfile?.anilist],
                    ['notifsMal', 'MyAnimeList bildirimleri', !!activeProfile?.mal]
                  ] as const).map(([key, label, linked]) => (
                    <label key={key} className="switch">
                      <input type="checkbox" checked={settings[key]} disabled={!linked} tabIndex={linked ? undefined : -1} onChange={e => set({ [key]: e.target.checked })} />
                      <span>{label}{!linked && <small>Bu profile bağlı değil</small>}</span>
                    </label>
                  ))}
                </>
              )}
            </section>
          </>
        )}

        {tab === 'app' && (
          <>
            <section className="panel">
              <h3>Tema</h3>
              <p className="muted">Seçince hemen uygulanır. Oynatıcı her temada koyu kalır.</p>
              <div className="themes">
                {THEMES.map(t => (
                  <button key={t.id} className="themecard" aria-pressed={settings.theme === t.id} onClick={() => set({ theme: t.id })}>
                    <span className="themeswatch" style={{ background: t.bg }}>
                      <i style={{ background: t.s }} />
                      <b style={{ background: t.a }} />
                    </span>
                    <strong>{t.label}</strong>
                    <small className="muted">{t.hint}</small>
                  </button>
                ))}
              </div>
            </section>
            <UpdateSettings />
            <section className="panel">
              <h3>Hakkında</h3>
              <p className="muted">This product uses the TMDB API but is not endorsed or certified by TMDB.</p>
            </section>
          </>
        )}
      </div>
    </div>
  )
}
