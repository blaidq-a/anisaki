// Streaming straight from BitTorrent (no debrid) with librqbit: only the episode's file is downloaded,
// the pieces under the playback position first, and a small loopback HTTP server hands it to mpv like
// any link (seeking moves the download with it). Uses the user's own connection: peers see their IP.
use librqbit::{AddTorrent, AddTorrentOptions, AddTorrentResponse, ConnectionOptions, ListOnlyResponse, ListenerMode, ListenerOptions, Magnet, ManagedTorrent, ManagedTorrentState, PeerConnectionOptions, Session, SessionOptions, TorrentMetadata};
type ManagedTorrentHandle = Arc<ManagedTorrent>;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TRACKERS: &[&str] = &[
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.stealth.si:80/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://open.tracker.cl:1337/announce",
  "udp://tracker-udp.gbitt.info:80/announce",
  "http://nyaa.tracker.wf:7777/announce",
  "udp://open.demonii.com:1337/announce",
  "udp://explodie.org:6969/announce",
  "udp://tracker.qu.ax:6969/announce",
  "udp://tracker.dler.org:6969/announce",
  "udp://opentracker.io:6969/announce",
];

const METADATA_TTL: Duration = Duration::from_secs(600);

// Serialize opens and cleanup through registration in playing.
static TORRENT_OP: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static SESSION_INIT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static EPOCH: AtomicU64 = AtomicU64::new(0);
const CANCELLED: &str = "iptal edildi";

// Stall watchdog for serve(): a playhead piece reserved by one slow peer blocks the stream until librqbit
// steals it (10x the stealing peer's average piece time, piece_tracker.rs try_steal). After STALL without
// a readable piece and with low download throughput, pause requeues every in-flight piece (PieceTracker::into_chunks)
// and resume reconnects peers, so the playhead piece goes to a fresh peer. Rate-limited; skipped while
// a torrent open/stop holds TORRENT_OP.
const STALL: Duration = Duration::from_secs(12);
const STALL_MIN_BPS: f64 = 200.0 * 1024.0;
const KICK_EVERY: Duration = Duration::from_secs(20);
const MAX_KICKS: u32 = 6;
const MAX_READ_RESUMES: u32 = 3;
static LAST_KICK: tokio::sync::Mutex<Option<tokio::time::Instant>> = tokio::sync::Mutex::const_new(None);

/// The torrent of the last closed episode stays in the session (paused, pieces on disk) for PARK_FOR,
/// so reopening it starts at once instead of fetching the header, index and resume point again.
static PARKED: std::sync::Mutex<Option<(usize, String)>> = std::sync::Mutex::new(None);
static PARK_GEN: AtomicU64 = AtomicU64::new(0);
const PARK_FOR: Duration = Duration::from_secs(600);
fn parked_take(id: usize) -> bool {
  let mut g = PARKED.lock().unwrap_or_else(|e| e.into_inner());
  if g.as_ref().is_some_and(|(p, _)| *p == id) { *g = None; true } else { false }
}

static BASE: OnceLock<std::path::PathBuf> = OnceLock::new();
/// Where downloads go: the system temp folder, or the app's cache folder on the phone (set at start).
pub fn set_base_dir(dir: std::path::PathBuf) {
  let _ = BASE.set(dir);
}
pub fn torrent_dir() -> std::path::PathBuf {
  BASE.get().cloned().unwrap_or_else(std::env::temp_dir).join("anisaki-torrent")
}

/// Torrents owned by the download manager (torrent id -> its wanted files). Playback never deletes
/// these: opening another episode or closing the player only returns them to the download's own files.
static DL_TORRENTS: std::sync::Mutex<Option<HashMap<usize, HashSet<usize>>>> = std::sync::Mutex::new(None);
/// Whether playback currently streams from this torrent (then the download must not delete it).
pub(crate) async fn is_playing(id: usize) -> bool {
  st().lock().await.playing.values().any(|p| p.handle.id() == id)
}
/// Files the player streams from this torrent: a download's file update must keep them selected.
pub(crate) async fn playing_files(id: usize) -> HashSet<usize> {
  st().lock().await.playing.values().filter(|p| p.handle.id() == id).map(|p| p.file).collect()
}
/// Diagnostic trace (temp folder, capped) for open / close / serve problems users report.
pub(crate) fn tlog(msg: &str) {
  use std::io::Write;
  // Android: no writable temp folder and a release app's files can't be read from outside; logcat can.
  #[cfg(target_os = "android")]
  {
    unsafe extern "C" {
      fn __android_log_write(prio: i32, tag: *const std::ffi::c_char, text: *const std::ffi::c_char) -> i32;
    }
    if let Ok(text) = std::ffi::CString::new(msg.replace('\0', " ")) {
      unsafe { __android_log_write(4, c"AnisakiTorrent".as_ptr(), text.as_ptr()) };
    }
  }
  let path = std::env::temp_dir().join("anisaki-torrent.log");
  if std::fs::metadata(&path).is_ok_and(|m| m.len() > 2 * 1024 * 1024) { let _ = std::fs::remove_file(&path); }
  let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
  if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) { let _ = writeln!(f, "{t} {msg}"); }
}
pub(crate) fn dl_set(id: usize, files: Option<HashSet<usize>>) {
  let mut g = DL_TORRENTS.lock().unwrap_or_else(|e| e.into_inner());
  let m = g.get_or_insert_with(HashMap::new);
  match files {
    Some(f) => { m.insert(id, f); }
    None => { m.remove(&id); }
  }
}
/// Info hashes a download is adding right now (not registered by id yet): cleanup must leave them alone.
/// Counted: two episodes of one pack add the same hash, and the first finishing must not unprotect the second.
static DL_PENDING: std::sync::Mutex<Option<HashMap<String, usize>>> = std::sync::Mutex::new(None);
pub(crate) fn dl_pending(hash: &str, on: bool) {
  let mut g = DL_PENDING.lock().unwrap_or_else(|e| e.into_inner());
  let map = g.get_or_insert_with(HashMap::new);
  let key = hash.to_lowercase();
  if on {
    *map.entry(key).or_insert(0) += 1;
  } else if let Some(n) = map.get_mut(&key) {
    *n -= 1;
    if *n == 0 { map.remove(&key); }
  }
}
fn dl_adding(sess: &Arc<Session>, id: usize) -> bool {
  let Some(h) = sess.get(id.into()) else { return false };
  let hash = h.info_hash().as_string();
  DL_PENDING.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|s| s.contains_key(&hash))
}
fn dl_files(id: usize) -> Option<HashSet<usize>> {
  DL_TORRENTS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(&id).cloned())
}
/// Put a download torrent back to only its own files once playback no longer needs one of them.
/// An empty set = every download of it finished while it was playing: drop the torrent, keep the files.
async fn dl_restore(sess: &Arc<Session>, id: usize) {
  if dl_files(id).is_some_and(|f| f.is_empty()) {
    dl_set(id, None);
    let _ = sess.delete(id.into(), false).await;
    return;
  }
  if let (Some(files), Some(h)) = (dl_files(id), sess.get(id.into())) {
    if h.only_files().map(|v| v.into_iter().collect::<HashSet<_>>()) != Some(files.clone()) {
      let _ = sess.update_only_files(&h, &files).await;
    }
  }
}

struct Playing {
  epoch: u64,
  handle: ManagedTorrentHandle,
  file: usize,
  len: u64,
  kicks: u32,
}
struct State {
  session: Option<Arc<Session>>,
  download_bps: Option<NonZeroU32>,
  port: u16,
  token: String,
  playing: HashMap<String, Playing>,
  metadata: HashMap<[u8; 20], (tokio::time::Instant, ListOnlyResponse)>,
}
impl State {
  fn any_playing(&self) -> bool {
    !self.playing.is_empty()
  }

  fn apply_download_limit(&mut self, limit: Option<NonZeroU32>) {
    let limit = if self.any_playing() { None } else { limit };
    if let Some(sess) = &self.session {
      if self.download_bps != limit {
        sess.ratelimits.set_download_bps(limit);
        self.download_bps = limit;
      }
    }
  }
}

pub(crate) async fn set_download_limit(limit: Option<NonZeroU32>) {
  st().lock().await.apply_download_limit(limit);
}

fn st() -> &'static tokio::sync::Mutex<State> {
  static S: OnceLock<tokio::sync::Mutex<State>> = OnceLock::new();
  S.get_or_init(|| tokio::sync::Mutex::new(State {
    session: None,
    download_bps: None,
    port: 0,
    token: String::new(),
    playing: HashMap::new(),
    metadata: HashMap::new(),
  }))
}

/// The engine only if something already started it (downloads must not start it for debrid-only users).
pub(crate) async fn session_started() -> Option<Arc<Session>> {
  st().lock().await.session.clone()
}

pub(crate) async fn session(upload_kib: Option<u32>) -> Result<Arc<Session>, String> {
  let limit = |kib: u32| {
    let kib = if cfg!(target_arch = "arm") {
      if kib == 0 { 256 } else { kib.min(256) }
    } else {
      kib
    };
    NonZeroU32::new(kib.saturating_mul(1024))
  };
  let _init = SESSION_INIT.lock().await;
  let existing = st().lock().await.session.clone();
  if let Some(x) = existing {
    if let Some(kib) = upload_kib {
      let bps = limit(kib);
      if x.ratelimits.get_upload_bps() != bps {
        x.ratelimits.set_upload_bps(bps);
      }
    }
    return Ok(x);
  }
  let l = TcpListener::bind("127.0.0.1:0").await.map_err(|e| e.to_string())?;
  let token = random_token()?;
  let port = l.local_addr().map_err(|e| e.to_string())?.port();
  let _ = std::fs::create_dir_all(torrent_dir());
  // Listening for incoming peers (TCP + uTP, port opened on the router with UPnP) and the well-known
  // trackers for every torrent: without these only outgoing TCP connections were made, and many peers
  // (behind NAT, uTP-only) were never reached.
  let mut last = String::new();
  let mut made = None;
  // The DHT's saved state is locked by one process: a second Anisaki (an installed copy next to a dev
  // build) failed with "error initializing persistent DHT". Then the DHT runs without saving.
  let mut dht_persist = true;
  let mut tries: Vec<u16> = vec![42069, 42070, 42071, 0];
  while !tries.is_empty() {
    let port = tries[0];
    let mut opts = SessionOptions { fastresume: false, persistence: None, ..Default::default() };
    #[cfg(target_os = "android")]
    {
      opts.disable_upload = true;
    }
    opts.ratelimits.upload_bps = limit(upload_kib.unwrap_or_default());
    opts.connect = Some(ConnectionOptions {
      peer_opts: Some(PeerConnectionOptions {
        connect_timeout: Some(Duration::from_secs(6)),
        read_write_timeout: Some(Duration::from_secs(8)),
        max_request_window: Some(256),
        ..Default::default()
      }),
      ..Default::default()
    });
    opts.trackers = TRACKERS.iter().filter_map(|t| url::Url::parse(t).ok()).collect();
    // Huge packs list thousands of peers, most of them gone: with 200 slots nearly all were busy on
    // connection attempts (192 connecting, 3-12 live). More slots leave room for the ones that answer.
    opts.peer_limit = Some(400);
    // 32-bit ARM = the weak TVs (2 GB RAM, slow eMMC): 200 peers and an unlimited download flooded the
    // network soft-IRQs and the disk (iowait > 100 %). Fewer peers and a capped upload; the download
    // stays uncapped (a 3 MB/s cap was tried and made the playhead pieces arrive later).
    if cfg!(target_arch = "arm") {
      opts.peer_limit = Some(60);
    }
    // The DHT's peer list is saved between runs; on the phone the default (a desktop config folder) does
    // not exist and the engine didn't start, so it goes next to the downloads there.
    if BASE.get().is_some() {
      if let Some(p) = opts.dht.as_mut().and_then(|d| d.persistence.as_mut()) {
        p.config_filename = Some(torrent_dir().join("dht.json"));
      }
    }
    if !dht_persist {
      if let Some(d) = opts.dht.as_mut() { d.persistence = None; }
    }
    opts.ipv4_only = cfg!(any(target_os = "android", target_arch = "arm"));
    opts.listen = Some(ListenerOptions {
      // 32-bit ARM TVs: uTP's per-packet UDP work saturated the soft-IRQs (ksoftirqd 57 %, sirq 97 % while
      // streaming, 0 % with the app closed, measured 2026-12-03); TCP only there (also no outgoing uTP).
      mode: if cfg!(target_arch = "arm") { ListenerMode::TcpOnly } else { ListenerMode::TcpAndUtp },
      listen_addr: (std::net::Ipv6Addr::UNSPECIFIED, port).into(),
      enable_upnp_port_forwarding: port != 0,
      announce_port: if port != 0 { Some(port) } else { None },
      ipv4_only: opts.ipv4_only,
      ..Default::default()
    });
    match Session::new_with_opts(torrent_dir(), opts).await {
      Ok(s) => {
        made = Some(s);
        break;
      }
      Err(e) => {
        last = format!("{e:#}");
        if dht_persist && last.contains("DHT") {
          dht_persist = false; // same port again, without the saved DHT
        } else {
          tries.remove(0);
        }
      }
    }
  }
  let sess = made.ok_or_else(|| format!("Torrent başlatılamadı: {last}"))?;
  {
    let mut s = st().lock().await;
    s.session = Some(sess.clone());
    s.port = port;
    s.token = token;
  }
  tokio::spawn(async move {
    let slots = Arc::new(tokio::sync::Semaphore::new(16));
    while let Ok((sock, _)) = l.accept().await {
      if let Ok(permit) = slots.clone().try_acquire_owned() {
        tokio::spawn(async move { let _permit = permit; serve(sock, port).await; });
      }
    }
  });
  Ok(sess)
}

// Use the operating system CSPRNG on desktop and Android.
pub(crate) fn random_token() -> Result<String, String> {
  let mut bytes = [0u8; 16];
  #[cfg(windows)]
  {
    #[link(name = "bcrypt")]
    unsafe extern "system" {
      fn BCryptGenRandom(handle: *mut core::ffi::c_void, buffer: *mut u8, length: u32, flags: u32) -> i32;
    }
    const USE_SYSTEM_PREFERRED_RNG: u32 = 2;
    let status = unsafe {
      BCryptGenRandom(core::ptr::null_mut(), bytes.as_mut_ptr(), bytes.len() as u32, USE_SYSTEM_PREFERRED_RNG)
    };
    if status < 0 { return Err(format!("BCryptGenRandom: {status:#x}")); }
  }
  #[cfg(not(windows))]
  {
    use std::io::Read;
    std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes))
      .map_err(|err| err.to_string())?;
  }
  Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn stream_path(path: &str) -> Option<(&str, &str)> {
  let (token, hash) = path.split('?').next()?.strip_prefix("/t/")?.split_once('/')?;
  (token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit())
    && !hash.is_empty() && !hash.contains('/')).then_some((token, hash))
}

pub(crate) fn is_stream_url(src: &str) -> bool {
  url::Url::parse(src).is_ok_and(|url| {
    url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port().is_some()
      && stream_path(url.path()).is_some()
  })
}

pub(crate) fn with_trackers(magnet: &str) -> String {
  let mut m = magnet.to_string();
  for t in TRACKERS {
    m.push_str("&tr=");
    m.push_str(&urlencode(t));
  }
  m
}
fn urlencode(s: &str) -> String {
  s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

#[derive(Serialize)]
pub struct TFile {
  path: String,
  length: u64,
}

/// Start the torrent engine ahead of time (an anime page opened): finding peers through the DHT is slow
/// from a cold start, and the first episode waited for it.
#[tauri::command]
pub async fn torrent_warm(upload_kib: u32, keep: Option<bool>) {
  // Torrents live only for one run (no persistence), so before the engine starts nothing in its folder
  // is in use: parts left by a run that closed mid-episode (or with an episode parked) go, unless kept.
  if keep == Some(false) && st().lock().await.session.is_none() {
    let _guard = SESSION_INIT.lock().await;
    if st().lock().await.session.is_none() {
      if let Ok(entries) = std::fs::read_dir(torrent_dir()) {
        for e in entries.flatten() {
          let path = e.path();
          if path.file_name().is_some_and(|n| n == "dht.json") { continue; }
          let Ok(ft) = e.file_type() else { continue };
          if ft.is_symlink() { continue; }
          // never a downloads folder someone pointed inside it (its anime folders carry the marker)
          let owned_by_downloads = |dir: &std::path::Path| std::fs::read_dir(dir).map(|it| it.flatten().any(|c| {
            c.file_name() == ".anisaki" || (c.path().is_dir() && c.path().join(".anisaki").exists())
          })).unwrap_or(true);
          if ft.is_dir() && owned_by_downloads(&path) { continue; }
          let _ = if ft.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
        }
      }
    }
  }
  let _ = session(Some(upload_kib)).await;
}

/// The files of a torrent (its metadata comes from peers), so the page can pick the episode's file.
#[tauri::command]
pub async fn torrent_files(magnet: String, upload_kib: u32) -> Result<Vec<TFile>, String> {
  let sess = session(Some(upload_kib)).await?;
  let add = sess.add_torrent(AddTorrent::from_url(with_trackers(&magnet)), Some(AddTorrentOptions { list_only: true, ..Default::default() }));
  let r = tokio::time::timeout(Duration::from_secs(22), add)
    .await
    .map_err(|_| "Bu torrent için eş bulunamadı (seed yok ya da ağın torrenti engelliyor). Başka bir kaynak dene.".to_string())?
    .map_err(|e| format!("Torrent açılamadı: {e}"))?;
  let info = match r {
    AddTorrentResponse::ListOnly(l) => {
      let files = l.info.iter_file_details().map(|f| TFile { path: f.filename.to_vec().join("/"), length: f.len }).collect();
      let mut s = st().lock().await;
      s.metadata.retain(|_, (cached_at, _)| cached_at.elapsed() < METADATA_TTL);
      s.metadata.insert(l.info_hash.0, (tokio::time::Instant::now(), l));
      return Ok(files);
    }
    AddTorrentResponse::AlreadyManaged(_, h) | AddTorrentResponse::Added(_, h) => {
      let m = h.metadata.load_full().ok_or("torrent bilgisi yok")?;
      m.info.clone()
    }
  };
  Ok(info.iter_file_details().map(|f| TFile { path: f.filename.to_vec().join("/"), length: f.len }).collect())
}

pub(crate) fn selected_file(meta: &TorrentMetadata, base: Option<&str>, index: usize) -> usize {
  let Some(base) = base else { return index };
  let mut matches = meta.info.iter_file_details().enumerate()
    .filter_map(|(i, f)| (f.filename.to_vec().last().is_some_and(|name| name == base)).then_some(i));
  let first = matches.next().unwrap_or(index);
  if matches.any(|i| i == index) { index } else { first }
}

/// Start downloading one file of the torrent and return a local URL that streams it.
#[tauri::command]
pub async fn torrent_stream(magnet: String, hash: String, index: usize, name: Option<String>, upload_kib: u32, keep: bool) -> Result<String, String> {
  let epoch = EPOCH.load(Ordering::SeqCst);
  open_torrent(magnet, hash, index, name, upload_kib, keep, epoch).await
}

async fn open_torrent(magnet: String, hash: String, index: usize, name: Option<String>, upload_kib: u32, keep: bool, epoch: u64) -> Result<String, String> {
  let hash = hash.to_lowercase();
  let t0 = tokio::time::Instant::now();
  tlog(&format!("stream open {hash} idx={index} name={name:?} keep={keep}"));
  // the episode's file, by name when the source gives one (an addon's file number was off by one in a pack)
  let base = name.as_deref().map(|n| n.rsplit(['/', '\\']).next().unwrap_or(n).to_string()).filter(|n| !n.is_empty());
  let reusable = |s: &State| {
    if let Some(p) = s.playing.get(&hash) {
      let same = p.epoch == epoch && p.handle.stats().error.is_none()
        && p.handle.metadata.load_full().is_some_and(|m| selected_file(&m, base.as_deref(), index) == p.file);
      if same {
        return Some(format!("http://127.0.0.1:{}/t/{}/{hash}", s.port, s.token));
      }
    }
    None
  };
  // A registered file can be reused without joining the queue for metadata and cleanup.
  {
    let s = st().lock().await;
    if epoch != EPOCH.load(Ordering::SeqCst) {
      return Err(CANCELLED.into());
    }
    if let Some(url) = reusable(&s) {
      return Ok(url);
    }
  }
  let _op = TORRENT_OP.lock().await;
  tlog(&format!("stream {hash} op lock after {:?}", t0.elapsed()));
  if epoch != EPOCH.load(Ordering::SeqCst) {
    return Err(CANCELLED.into());
  }
  let sess = session(Some(upload_kib)).await?;
  let to_delete: Vec<(usize, bool)> = {
    let mut s = st().lock().await;
    if epoch != EPOCH.load(Ordering::SeqCst) {
      return Err(CANCELLED.into());
    }
    if let Some(url) = reusable(&s) {
      return Ok(url);
    }
    // another episode / source: stop all torrents (including any orphans left from a cancelled open).
    // Lock is released before awaiting sess.delete so other requests never deadlock on st().
    let mut list: Vec<(usize, bool)> = s.playing.drain().map(|(h, p)| (p.handle.id(), h != hash && !keep)).collect();
    let all_ids: Vec<usize> = sess.with_torrents(|iter| iter.map(|(id, _)| id).collect());
    for id in all_ids {
      if !list.iter().any(|(x, _)| *x == id) {
        list.push((id, !keep));
      }
    }
    list
  };
  for (id, delete_files) in to_delete {
    if dl_adding(&sess, id) {
      continue;
    }
    let was_parked = parked_take(id);
    if dl_files(id).is_some() {
      dl_restore(&sess, id).await;
    } else if was_parked && sess.get(id.into()).is_some_and(|h| h.info_hash().as_string() == hash) {
      *PARKED.lock().unwrap_or_else(|e| e.into_inner()) = Some((id, hash.clone())); // reopened: reuse below
    } else {
      let _ = sess.delete(id.into(), delete_files).await;
    }
  }
  tlog(&format!("stream {hash} cleanup done after {:?}", t0.elapsed()));
  let parsed_magnet = Magnet::parse(&magnet).ok();
  let cached = {
    let mut s = st().lock().await;
    s.metadata.retain(|_, (cached_at, _)| cached_at.elapsed() < METADATA_TTL);
    parsed_magnet.as_ref().and_then(Magnet::as_id20).and_then(|id| {
      s.metadata.get(&id.0).map(|(_, l)| (l.torrent_bytes.clone(), l.seen_peers.clone()))
    })
  };
  let add = async |mut only: AddTorrentOptions| {
    if epoch != EPOCH.load(Ordering::SeqCst) {
      return Err((true, CANCELLED.into()));
    }
    let input = if let Some((bytes, peers)) = &cached {
      only.initial_peers = Some(peers.clone());
      only.trackers = parsed_magnet.as_ref().map(|m| m.trackers.clone());
      if only.only_files.is_none() {
        only.only_files = parsed_magnet.as_ref().and_then(Magnet::get_select_only);
      }
      AddTorrent::TorrentFileBytes(bytes.clone())
    } else {
      AddTorrent::from_url(with_trackers(&magnet))
    };
    let add = sess.add_torrent(input, Some(only));
    match tokio::time::timeout(Duration::from_secs(22), add).await {
      Err(_) => Err((true, "Torrent zaman aşımına uğradı (eş bulunamadı). Başka bir kaynak dene.".to_string())),
      Ok(Err(e)) => Err((false, format!("Torrent açılamadı: {e}"))),
      Ok(Ok(r)) => Ok(r),
    }
  };
  let by_name = base.as_ref().map(|b| AddTorrentOptions { only_files_regex: Some(format!(r"(^|[/\\]){}$", regex::escape(b))), overwrite: true, ..Default::default() });
  // Already in the session (the parked episode, or a download of the same pack): use it directly.
  // Adding the magnet again resolved its metadata from peers before librqbit said "already managed".
  let managed = parsed_magnet.as_ref().and_then(Magnet::as_id20).and_then(|id| sess.get(id.into()));
  let handle = if let Some(h) = managed {
    tlog(&format!("stream {hash} reusing managed torrent {} after {:?}", h.id(), t0.elapsed()));
    h
  } else {
  let r = match by_name {
    Some(o) => match add(o).await {
      Ok(r) => r,
      // On timeout, fail immediately instead of waiting a second timeout on the same dead magnet link
      Err((true, msg)) => return Err(msg),
      Err((false, _)) => add(AddTorrentOptions { only_files: Some(vec![index]), overwrite: true, ..Default::default() }).await.map_err(|(_, m)| m)?,
    },
    None => add(AddTorrentOptions { only_files: Some(vec![index]), overwrite: true, ..Default::default() }).await.map_err(|(_, m)| m)?,
  };
  tlog(&format!("stream {hash} added ({}) after {:?}", if matches!(r, AddTorrentResponse::AlreadyManaged(..)) { "already managed" } else { "new" }, t0.elapsed()));
  r.into_handle().ok_or("torrent eklenemedi")?
  };
  // The parked torrent of the closed episode: wake it and select this episode's file.
  if parked_take(handle.id()) && dl_files(handle.id()).is_none() {
    if let Some(m) = handle.metadata.load_full() {
      let _ = sess.update_only_files(&handle, &HashSet::from([selected_file(&m, base.as_deref(), index)])).await;
    }
    if handle.is_paused() {
      let _ = sess.unpause(&handle).await;
    }
    tlog(&format!("stream {hash} reused parked torrent"));
  }
  // The same torrent is being downloaded: it was already managed, so add the episode's file to it.
  let owned = dl_files(handle.id());
  if let Some(mut files) = owned.clone() {
    if let Some(m) = handle.metadata.load_full() {
      files.insert(selected_file(&m, base.as_deref(), index));
      let _ = sess.update_only_files(&handle, &files).await;
    }
  } else if let Some(m) = handle.metadata.load_full() {
    // The name filter matched every copy of the episode in packs that hold it several times (subbed,
    // dubbed, other folder): only the one being played, or the swarm's speed was split between them.
    let want = HashSet::from([selected_file(&m, base.as_deref(), index)]);
    if handle.only_files().map(|v| v.into_iter().collect::<HashSet<_>>()) != Some(want.clone()) {
      if let Err(e) = sess.update_only_files(&handle, &want).await { tlog(&format!("stream {hash} select file failed: {e:#}")); }
    }
  }
  let mut s = st().lock().await;
  if epoch != EPOCH.load(Ordering::SeqCst) {
    drop(s);
    if owned.is_some() {
      dl_restore(&sess, handle.id()).await;
    } else {
      let _ = sess.delete(handle.id().into(), !keep).await;
    }
    return Err(CANCELLED.into());
  }
  let meta = handle.metadata.load_full().ok_or("torrent bilgisi yok")?;
  let file = selected_file(&meta, base.as_deref(), index);
  let len = meta.info.iter_file_details().nth(file).map(|f| f.len).ok_or("dosya bulunamadı")?;
  tlog(&format!("stream {hash} ready file={file} len={len} cached_meta={} after {:?}", cached.is_some(), t0.elapsed()));
  s.playing.insert(hash.clone(), Playing { epoch, handle, file, len, kicks: 0 });
  s.apply_download_limit(None);
  Ok(format!("http://127.0.0.1:{}/t/{}/{hash}", s.port, s.token))
}

#[derive(Serialize)]
pub struct TStats {
  peers: usize,
  down: f64,
  up: f64,
  progress: f64,
}
/// librqbit's `Speed::mbps` is MiB/s (bytes / 1024 / 1024), not megabits: this turns it into bytes/s.
const MIB: f64 = 1024.0 * 1024.0;

/// Live numbers for the info panel and the opening screen.
#[tauri::command]
pub async fn torrent_stats(hash: String) -> Option<TStats> {
  let s = st().lock().await;
  let p = s.playing.get(&hash.to_lowercase())?;
  let stats = p.handle.stats();
  let (peers, down, up) = stats
    .live
    .as_ref()
    .map(|l| (l.snapshot.peer_stats.live, l.download_speed.mbps * MIB, l.upload_speed.mbps * MIB))
    .unwrap_or((0, 0.0, 0.0));
  let done = stats.file_progress.get(p.file).copied().unwrap_or(0);
  Some(TStats { peers: peers as usize, down, up, progress: if p.len > 0 { done as f64 / p.len as f64 } else { 0.0 } })
}

/// Player closed: stop downloading / uploading and (unless kept) delete the downloaded parts.
#[tauri::command]
pub async fn torrent_stop_all(keep: bool) {
  let t0 = tokio::time::Instant::now();
  tlog(&format!("stop_all keep={keep}"));
  // Invalidate an open even if it still holds TORRENT_OP while resolving the magnet.
  {
    let _s = st().lock().await;
    EPOCH.fetch_add(1, Ordering::SeqCst);
  }
  let _op = TORRENT_OP.lock().await;
  let (sess, ids, park) = {
    let mut s = st().lock().await;
    let Some(sess) = s.session.clone() else { return };
    let played: Vec<(String, usize)> = s.playing.drain().map(|(h, p)| (h, p.handle.id())).collect();
    let park = played.first().filter(|(_, id)| dl_files(*id).is_none()).cloned();
    let mut ids: Vec<usize> = played.iter().map(|(_, id)| *id).collect();
    let all_ids: Vec<usize> = sess.with_torrents(|iter| iter.map(|(id, _)| id).collect());
    for id in all_ids {
      if !ids.contains(&id) {
        ids.push(id);
      }
    }
    (sess, ids, park)
  };
  for id in ids {
    if dl_adding(&sess, id) {
      continue;
    }
    if park.as_ref().is_some_and(|(_, p)| *p == id) {
      continue;
    }
    // a repeated stop with nothing playing keeps the episode parked by the earlier one
    if park.is_none() && PARKED.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|(p, _)| *p == id) {
      continue;
    }
    parked_take(id);
    if dl_files(id).is_some() {
      dl_restore(&sess, id).await;
    } else {
      let _ = sess.delete(id.into(), !keep).await;
    }
  }
  if let Some((hash, id)) = park {
    // a download may have taken this torrent meanwhile: then it must keep running
    if let Some(h) = sess.get(id.into()).filter(|_| !dl_adding(&sess, id) && dl_files(id).is_none()) {
      if !h.is_paused() { let _ = sess.pause(&h).await; }
      *PARKED.lock().unwrap_or_else(|e| e.into_inner()) = Some((id, hash));
      let park_gen = PARK_GEN.fetch_add(1, Ordering::SeqCst) + 1;
      let sess = sess.clone();
      tokio::spawn(async move {
        tokio::time::sleep(PARK_FOR).await;
        let _op = TORRENT_OP.lock().await;
        if PARK_GEN.load(Ordering::SeqCst) != park_gen { return; } // parked again later: that timer decides
        let playing = st().lock().await.playing.values().any(|p| p.handle.id() == id);
        if !playing && !dl_adding(&sess, id) && parked_take(id) && dl_files(id).is_none() {
          let _ = sess.delete(id.into(), !keep).await;
        }
      });
    }
  }
  tlog(&format!("stop_all done after {:?}", t0.elapsed()));
}

/* ------------------------------ loopback server ------------------------------ */
fn kick_stalled(hash: &str, handle: &ManagedTorrentHandle) {
  let Ok(op) = TORRENT_OP.try_lock() else { return };
  let hash = hash.to_owned();
  let handle = handle.clone();
  tokio::spawn(async move {
    let sess = {
      let mut s = st().lock().await;
      let Some(sess) = s.session.clone() else { return };
      let Some(p) = s.playing.get_mut(&hash) else { return };
      if p.kicks >= MAX_KICKS || !Arc::ptr_eq(&p.handle, &handle) {
        return;
      }
      let mut last = LAST_KICK.lock().await;
      if last.is_some_and(|t| t.elapsed() < KICK_EVERY) {
        return;
      }
      *last = Some(tokio::time::Instant::now());
      p.kicks += 1;
      sess
    };
    if !handle.is_paused() && sess.pause(&handle).await.is_err() {
      return;
    }
    if sess.unpause(&handle).await.is_ok() {
      return;
    }
    drop(op);
    // Allow five attempts including the first. Release the operation lock between attempts so stop can proceed.
    let mut delay = 1u64;
    for _ in 1..5 {
      tokio::time::sleep(Duration::from_secs(delay)).await;
      delay = (delay * 2).min(30);
      let _op = TORRENT_OP.lock().await;
      // closed (and maybe parked) since: leave it paused
      let still_playing = st().lock().await.playing.values().any(|p| Arc::ptr_eq(&p.handle, &handle));
      if !still_playing || !sess.with_torrents(|iter| iter.map(|(_, h)| h).any(|h| Arc::ptr_eq(h, &handle)))
        || !is_paused(&handle)
        || sess.unpause(&handle).await.is_ok()
      {
        return;
      }
    }
    eprintln!("Torrent {}: watchdog failed to unpause after 5 attempts", hash);
  });
}

fn is_paused(handle: &ManagedTorrentHandle) -> bool {
  // librqbit clears its pause flag before attempting the transition to Live.
  handle.with_state(|state| matches!(state, ManagedTorrentState::Paused(_)))
}

async fn resume_for_read(hash: &str, handle: &ManagedTorrentHandle) -> bool {
  let _op = TORRENT_OP.lock().await;
  let sess = {
    let s = st().lock().await;
    match s.playing.get(hash) {
      Some(p) if Arc::ptr_eq(&p.handle, handle) => s.session.clone(),
      _ => None,
    }
  };
  let Some(sess) = sess else { return false };
  !is_paused(handle) || sess.unpause(handle).await.is_ok()
}

// GET /t/<token>/<hash> with an optional Range header; one response per connection.
async fn serve(mut sock: TcpStream, port: u16) {
  let mut head = Vec::new();
  let mut b = [0u8; 1];
  let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
  while !head.ends_with(b"\r\n\r\n") && head.len() < 16 * 1024 {
    match tokio::time::timeout_at(deadline, sock.read(&mut b)).await {
      Ok(Ok(1)) => head.push(b[0]),
      _ => return,
    }
  }
  let text = String::from_utf8_lossy(&head).to_string();
  let mut lines = text.lines();
  let first = lines.next().unwrap_or("");
  let mut parts = first.split_whitespace();
  let method = parts.next().unwrap_or("").to_string();
  let path = parts.next().unwrap_or("");
  if !head.ends_with(b"\r\n\r\n") { return; }
  let (token, hash) = stream_path(path).unwrap_or_default();
  let hash = hash.to_ascii_lowercase();
  let mut hosts = Vec::new();
  let mut range = None;
  for line in lines {
    if let Some((name, value)) = line.split_once(':') {
      if name.eq_ignore_ascii_case("host") { hosts.push(value.trim()); }
      if name.eq_ignore_ascii_case("range") {
        range = value.trim().to_ascii_lowercase().strip_prefix("bytes=").map(str::to_owned);
      }
    }
  }
  let valid_host = hosts.len() == 1 && ["127.0.0.1", "localhost"].iter()
    .any(|host| hosts[0].eq_ignore_ascii_case(&format!("{host}:{port}")));
  let found = {
    let s = st().lock().await;
    if valid_host && token == s.token && matches!(method.as_str(), "GET" | "HEAD") {
      s.playing.get(&hash).map(|p| (s.session.clone(), p.handle.clone(), p.file, p.len))
    } else { None }
  };
  if found.is_none() { tlog(&format!("serve 404 {hash} {method} valid_host={valid_host}")); }
  let Some((Some(session), handle, file, size)) = found else {
    let _ = sock.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
    return;
  };
  if size == 0 {
    let _ = sock.write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */0\r\nConnection: close\r\n\r\n").await;
    return;
  }
  let (start, end) = match &range {
    Some(r) => {
      let number = |s: &str| {
        if s.bytes().all(|b| b.is_ascii_digit()) {
          s.parse::<u64>().ok()
        } else {
          None
        }
      };
      match r.split_once('-') {
        Some(("", z)) => number(z).filter(|&suffix| suffix > 0).map(|suffix| (size.saturating_sub(suffix), size - 1)),
        Some((a, "")) => number(a).map(|start| (start, size - 1)),
        Some((a, z)) => number(a).zip(number(z)).map(|(start, end)| (start, end.min(size - 1))),
        None => None,
      }.unwrap_or((size, 0))
    }
    None => (0, size - 1),
  };
  if start >= size || end < start {
    let _ = sock.write_all(format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{size}\r\nConnection: close\r\n\r\n").as_bytes()).await;
    return;
  }
  let stream = async {
    // The stream asks for these pieces first; a seek moves the priority with it.
    let mut stream = handle.clone().stream(file).await.ok()?;
    stream.seek(std::io::SeekFrom::Start(start)).await.ok()?;
    Some(stream)
  };
  let t0 = tokio::time::Instant::now();
  let mut stream = if method == "HEAD" { None } else { tokio::time::timeout(Duration::from_secs(60), stream).await.ok().flatten() };
  tlog(&format!("serve {hash} {method} range={range:?} stream={} after {:?} state={}", stream.is_some(), t0.elapsed(), handle.with_state(|s| s.name().to_string())));
  if stream.is_none() && method != "HEAD" {
    let _ = sock.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
    return;
  }
  let len = end - start + 1;
  let status = if range.is_some() { "206 Partial Content" } else { "200 OK" };
  let cr = if range.is_some() { format!("Content-Range: bytes {start}-{end}/{size}\r\n") } else { String::new() };
  let hdr = format!("HTTP/1.1 {status}\r\nContent-Type: video/x-matroska\r\nAccept-Ranges: bytes\r\nContent-Length: {len}\r\n{cr}Connection: close\r\n\r\n");
  if sock.write_all(hdr.as_bytes()).await.is_err() || method == "HEAD" {
    return;
  }
  let Some(mut stream) = stream.take() else { return };
  let (mut request, mut response) = sock.split();
  // ExoPlayer and mpv keep the request side open while reading. Watch it even while
  // waiting for a piece or a blocked write so librqbit can release this stream priority.
  tokio::select! {
    biased;
    _ = async {
      let mut ignored = [0u8; 1024];
      while matches!(request.read(&mut ignored).await, Ok(n) if n > 0) {}
    } => {},
    _ = async {
      let mut left = len;
      let mut resume_failures = 0;
      let mut buf = vec![0u8; 256 * 1024];
      let fetched_bytes = || handle.live().map(|live| live.stats_snapshot().fetched_bytes);
      while left > 0 {
        let want = left.min(buf.len() as u64) as usize;
        let started = tokio::time::Instant::now();
        let fetched_before = fetched_bytes();
        // Retry a stalled read, reconnecting peers only when the swarm was also slow over the wait.
        // Cancelling poll_read here is safe: it only registers a waker before it returns Pending.
        let got = match tokio::time::timeout(STALL, stream.read(&mut buf[..want])).await {
          Ok(r) => r,
          Err(_) => {
            {
              let st = handle.stats();
              let peers = st.live.as_ref().map(|l| { let p = &l.snapshot.peer_stats; format!("live={} connecting={} queued={} seen={} dead={} speed={:.2}MiB/s", p.live, p.connecting, p.queued, p.seen, p.dead, l.download_speed.mbps) }).unwrap_or_default();
              tlog(&format!("serve {hash} read stall paused={} selected={:?} {peers}", is_paused(&handle), handle.only_files()));
            }
            if is_paused(&handle) {
              if matches!(tokio::time::timeout(STALL, resume_for_read(&hash, &handle)).await, Ok(true)) {
                resume_failures = 0;
              } else {
                resume_failures += 1;
                if resume_failures >= MAX_READ_RESUMES {
                  return;
                }
              }
            } else if let Some(fetched_after) = fetched_bytes() {
              let downloaded = fetched_after.saturating_sub(fetched_before.unwrap_or(0));
              if (downloaded as f64) / started.elapsed().as_secs_f64() < STALL_MIN_BPS {
                kick_stalled(&hash, &handle);
              }
            } else if !session.with_torrents(|iter| iter.map(|(_, h)| h).any(|h| Arc::ptr_eq(h, &handle))) || handle.stats().error.is_some() {
              return;
            }
            continue;
          }
        };
        match got {
          Ok(0) | Err(_) => break,
          Ok(n) => {
            if !matches!(tokio::time::timeout(Duration::from_secs(60), response.write_all(&buf[..n])).await, Ok(Ok(()))) {
              return;
            }
            left -= n as u64;
          }
        }
      }
    } => {},
  }
}
