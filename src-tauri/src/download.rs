// Offline downloads: a persistent queue of episodes, each fetched either over HTTP (a debrid link) or
// from BitTorrent through the same librqbit session as streaming (torrent.rs keeps these torrents alive
// when the player opens/closes). The list survives restarts in <app_data>/downloads.json; unfinished
// jobs continue on the next start (HTTP resumes with Range, torrents re-check the pieces on disk).
use crate::torrent;
use librqbit::{AddTorrent, AddTorrentOptions};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DlJob {
  pub id: String,
  pub anime_id: i64,
  pub ep: u32,
  pub kind: String, // "torrent" | "http"
  pub magnet: Option<String>,
  pub hash: Option<String>,
  pub file_idx: Option<usize>,
  pub source_name: Option<String>,
  pub url: Option<String>,
  pub filename: String,
  pub quality: String,
  pub size_hint: Option<u64>,
  /// Folder assigned to this job, carried forward when the configured folder changes.
  #[serde(default)]
  pub dir: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Status { Queued, Downloading, Paused, Done, Error, Expired, WaitingNet }

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DlState {
  pub id: String,
  pub anime_id: i64,
  pub ep: u32,
  pub status: Status,
  pub bytes: u64,
  pub total: u64,
  pub speed: f64,
  pub path: Option<String>,
  pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DlConfig {
  pub dir: String,
  pub max_concurrent: u32,
  pub speed_limit_kib: u32,
  pub allow_metered: bool,
  pub storage_limit_gb: u32,
}

/// Shared with an HTTP transfer while it runs.
pub struct Ctl {
  pub bytes: AtomicU64,
  pub total: AtomicU64,
  pub cancel: AtomicBool,
  pub limit_kib: AtomicU64,
}
/// Why an HTTP transfer stopped early.
pub enum HttpErr { Cancelled, Expired, Other(String) }

enum Run {
  Http(Arc<Ctl>),
  Torrent { id: usize, file: usize },
  /// a torrent being added (metadata from peers can take a while)
  Starting(Arc<AtomicBool>),
}

#[derive(Serialize, Deserialize)]
struct Saved {
  job: DlJob,
  state: DlState,
  #[serde(default)]
  validator: Option<String>,
  #[serde(default)]
  torrent_path: Option<PathBuf>,
}

struct Entry { job: DlJob, state: DlState, run: Option<Run>, last: (Instant, u64), copying: bool, retries: u32, failed_at: Option<Instant>, worker: Weak<()>, validator: Option<String>, torrent_path: Option<PathBuf>, moved: (Instant, u64) }

struct Inner {
  app: Option<AppHandle>,
  file: PathBuf,
  cfg: DlConfig,
  jobs: Vec<Entry>,
  dirty: bool,
  removing: Vec<Removal>,
  config_ready: bool,
}

struct Removal {
  anime_id: i64,
  id: String,
  worker: Weak<()>,
  settling: Arc<()>,
  root: PathBuf,
  files: Vec<PathBuf>,
  folder: Option<PathBuf>,
  delete_file: bool,
}

fn mgr() -> &'static Mutex<Inner> {
  static M: OnceLock<Mutex<Inner>> = OnceLock::new();
  M.get_or_init(|| Mutex::new(Inner {
    app: None,
    file: PathBuf::new(),
    cfg: DlConfig { dir: default_dir().to_string_lossy().into(), max_concurrent: 2, speed_limit_kib: 0, allow_metered: false, storage_limit_gb: 0 },
    jobs: Vec::new(),
    dirty: false,
    removing: Vec::new(),
    config_ready: false,
  }))
}
fn lock() -> std::sync::MutexGuard<'static, Inner> {
  mgr().lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(target_os = "android")]
static DEFAULT_DIR: OnceLock<PathBuf> = OnceLock::new();

#[cfg(target_os = "android")]
pub fn set_default_dir(dir: PathBuf) {
  let _ = DEFAULT_DIR.set(dir);
}

#[cfg(target_os = "android")]
pub fn default_dir() -> PathBuf {
  DEFAULT_DIR.get().expect("download directory initialized in setup").clone()
}

#[cfg(not(target_os = "android"))]
pub fn default_dir() -> PathBuf {
  let home = std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
  home.join("Videos").join("Anisaki")
}

fn safe_name(s: &str) -> String {
  let s: String = s.chars().map(|c| if r#"<>:"/\|?*"#.contains(c) || c.is_control() { '_' } else { c }).collect();
  s.trim().trim_end_matches('.').chars().take(120).collect()
}
/// "E005 - <title…>.mkv": the episode number always survives truncation (one job per anime+episode).
fn file_for(job: &DlJob, dir: &Path) -> (PathBuf, PathBuf) {
  let name = safe_name(&job.filename);
  let (stem, ext) = match name.rsplit_once('.') {
    Some((s, e)) if !e.is_empty() && e.len() <= 5 => (s.to_string(), e.to_string()),
    _ => (name.clone(), "mkv".to_string()),
  };
  let stem: String = stem.chars().take(100).collect();
  let target = dir.join(format!("E{:03} - {}.{}", job.ep, stem.trim(), ext));
  let part = dir.join(format!("E{:03} - {}.{}.part", job.ep, stem.trim(), ext));
  (target, part)
}
fn job_dir(m: &Inner, job: &DlJob) -> PathBuf {
  job.dir.as_ref().map(PathBuf::from).unwrap_or_else(|| anime_dir(&m.cfg, job.anime_id))
}
fn anime_dir(cfg: &DlConfig, anime_id: i64) -> PathBuf {
  PathBuf::from(&cfg.dir).join(anime_id.to_string())
}

const STORAGE_FULL: &str = "Depolama sınırı doldu";
/// A torrent that got no data at all for DEAD_AFTER (its seed count was stale): the renderer swaps in the next source.
pub(crate) const DEAD_SOURCE: &str = "Kaynakta eş yok: 3 dakikadır veri gelmedi";
/// The torrent could not even be opened (no peers sent its metadata): the renderer swaps in the next source too.
pub(crate) const NO_PEERS: &str = "Eş bulunamadı (seed yok). Başka kaynak dene.";
const DEAD_AFTER: Duration = Duration::from_secs(180);

/// One spelling for comparing folders: Windows writes the same folder as "C:\x" or "\\?\C:\x"
/// (canonicalize), in any letter case. Jobs queued before the settings arrived kept the plain form, so a
/// plain `==` never matched and their files were left on disk.
#[cfg(not(target_os = "android"))]
fn same_dir(a: &Path, b: &Path) -> bool {
  let norm = |p: &Path| {
    let s = p.to_string_lossy().replace('/', "\\");
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s).trim_end_matches('\\').to_string();
    if cfg!(windows) { s.to_lowercase() } else { s }
  };
  norm(a) == norm(b)
}

#[cfg(target_os = "android")]
fn same_dir(a: &Path, b: &Path) -> bool {
  a == b
}

fn canonical_root(path: &Path) -> std::io::Result<PathBuf> {
  std::fs::create_dir_all(path)?;
  path.canonicalize()
}

fn is_reparse(meta: &std::fs::Metadata) -> bool {
  #[cfg(windows)]
  {
    use std::os::windows::fs::MetadataExt;
    if meta.file_attributes() & 0x400 != 0 { return true; }
  }
  meta.file_type().is_symlink()
}

/// Check each component without following links, including dangling links.
fn contained(root: &Path, path: &Path) -> std::io::Result<bool> {
  let Ok(relative) = path.strip_prefix(root) else { return Ok(false) };
  if relative.as_os_str().is_empty() || root.canonicalize()? != root { return Ok(false); }
  let mut current = root.to_owned();
  for component in relative.components() {
    let std::path::Component::Normal(name) = component else { return Ok(false) };
    current.push(name);
    match std::fs::symlink_metadata(&current) {
      Ok(meta) if is_reparse(&meta) => return Ok(false),
      Ok(_) => {
        if !current.canonicalize()?.starts_with(root) { return Ok(false); }
      }
      Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
      Err(err) => return Err(err),
    }
  }
  Ok(true)
}

/// `path` re-spelled under `root` when only the spelling differs ("C:\x\a" vs root "\\?\C:\x").
#[cfg(not(target_os = "android"))]
fn rebase(root: &Path, path: &Path) -> PathBuf {
  if path.starts_with(root) { return path.to_path_buf(); }
  let plain = |p: &Path| p.to_string_lossy().replace('/', "\\").trim_start_matches(r"\\?\").to_string();
  let (r, p) = (plain(root), plain(path));
  let r = r.trim_end_matches('\\');
  if p.len() > r.len() + 1 && p.is_char_boundary(r.len()) && p[..r.len()].eq_ignore_ascii_case(r) && p.as_bytes()[r.len()] == b'\\' {
    return root.join(&p[r.len() + 1..]);
  }
  path.to_path_buf()
}

#[cfg(target_os = "android")]
fn rebase(_root: &Path, path: &Path) -> PathBuf {
  path.to_path_buf()
}

fn delete_owned(root: &Path, path: &Path, folder: bool) -> bool {
  use std::io::ErrorKind;
  let path = &rebase(root, path);
  match contained(root, path) {
    Ok(false) => return true,
    Err(err) => return err.kind() == ErrorKind::NotFound,
    Ok(true) => {}
  }
  let result = if folder {
    // A folder containing only our marker can become empty. Keep any other contents.
    if let Ok(mut entries) = std::fs::read_dir(path) {
      if matches!(entries.next(), Some(Ok(entry)) if entry.file_name() == MARKER)
        && entries.next().is_none()
        && !delete_owned(root, &path.join(MARKER), false)
      {
        return false;
      }
    }
    std::fs::remove_dir(path)
  } else {
    std::fs::remove_file(path)
  };
  result.is_ok() || result.is_err_and(|err| {
    err.kind() == ErrorKind::NotFound || (folder && err.kind() == ErrorKind::DirectoryNotEmpty)
  })
}

/// Deletes an anime folder with everything in it. A torrent pack also writes the edges of its pieces into
/// the neighbouring episodes' files, which no job owns: removing only the jobs' files left those (and the
/// folder) behind. Links are never followed or removed.
fn delete_tree(root: &Path, path: &Path) -> bool {
  let path = rebase(root, path);
  if let Ok(entries) = std::fs::read_dir(&path) {
    for entry in entries.flatten() {
      let child = entry.path();
      match std::fs::symlink_metadata(&child) {
        Ok(meta) if is_reparse(&meta) => {}
        Ok(meta) if meta.is_dir() => { delete_tree(root, &child); }
        Ok(_) => { delete_owned(root, &child, false); }
        Err(_) => {}
      }
    }
  }
  // a folder still in use counts as done (as before): a pending removal holds back new downloads of the
  // anime, and the next start's sweep clears what is left
  delete_owned(root, &path, true)
}

fn carry_over(old_dir: &Path, new_dir: &Path, files: impl IntoIterator<Item = PathBuf>) {
  use std::fs;
  use std::io::ErrorKind;

  if same_dir(old_dir, new_dir) { return; }
  let (Some(old_root), Some(new_root)) = (old_dir.parent(), new_dir.parent()) else { return };
  for path in files {
    let Ok(relative) = path.strip_prefix(old_dir) else { continue };
    if !contained(old_root, &path).unwrap_or(false) || !path.is_file() { continue; }
    let dest = new_dir.join(relative);
    if !contained(new_root, &dest).unwrap_or(false)
      || !fs::symlink_metadata(&dest).is_err_and(|err| err.kind() == ErrorKind::NotFound)
    {
      continue;
    }
    let Some(parent) = dest.parent() else { continue };
    if fs::create_dir_all(parent).is_ok() && fs::rename(&path, &dest).is_err() {
      let _ = delete_owned(old_root, &path, false);
    }
  }
  let _ = delete_owned(old_root, old_dir, true);
}

fn retry_removals(m: &mut Inner) {
  let busy: HashSet<_> = m.removing.iter()
    .filter(|r| r.worker.upgrade().is_some() || Arc::strong_count(&r.settling) > 1)
    .map(|r| r.anime_id).collect();
  m.removing.retain_mut(|r| {
    if busy.contains(&r.anime_id) { return true; }
    if !same_dir(Path::new(&m.cfg.dir), &r.root) {
      #[cfg(not(target_os = "android"))]
      return false;
      #[cfg(target_os = "android")]
      if legacy_anime_dir(&m.file, r.anime_id).and_then(|dir| dir.parent().map(Path::to_owned)).as_ref() != Some(&r.root) {
        return false;
      }
    }
    r.files.retain(|p| {
      if m.jobs.iter().any(|e| e.torrent_path.as_ref() == Some(p)) { return false; }
      !delete_owned(&r.root, p, false)
    });
    if r.files.is_empty() && r.folder.as_ref().is_some_and(|p| {
      m.jobs.iter().any(|e| e.torrent_path.as_ref().is_some_and(|f| f.starts_with(p)))
        || delete_tree(&r.root, p)
    }) {
      r.folder = None;
    }
    !r.files.is_empty() || r.folder.is_some()
  });
}

/// Remove per-anime folders (and what is left in them) of anime without any download.
fn sweep_orphans(m: &mut Inner) {
  let root = PathBuf::from(&m.cfg.dir);
  let own_root = canonical_root(&default_dir()).is_ok_and(|d| same_dir(&d, &root));
  let Ok(list) = std::fs::read_dir(&root) else { return };
  for entry in list.flatten() {
    let path = entry.path();
    let Some(id) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.parse::<i64>().ok()) else { continue };
    if m.jobs.iter().any(|e| e.job.anime_id == id) || m.removing.iter().any(|r| r.anime_id == id) { continue; }
    if !(own_root || path.join(MARKER).is_file()) { continue; }
    let _ = delete_tree(&root, &path);
  }
}
const MARKER: &str = ".anisaki";

fn disk_bytes(entry: &Entry) -> u64 {
  match &entry.run {
    Some(Run::Http(ctl)) => ctl.bytes.load(Ordering::Relaxed),
    _ => entry.state.bytes,
  }
}

#[cfg(target_os = "android")]
fn legacy_anime_dir(saved_file: &Path, anime_id: i64) -> Option<PathBuf> {
  let root = saved_file.parent()?.join("downloads");
  let canonical = root.canonicalize().ok()?;
  // The old root was directly under app_data_dir, never a link to another directory.
  if canonical != saved_file.parent()?.canonicalize().ok()?.join("downloads") { return None; }
  Some(canonical.join(anime_id.to_string()))
}

fn prepare_dir(dir: &Path) -> std::io::Result<&Path> {
  use std::io::ErrorKind;
  let root = dir.parent().ok_or(ErrorKind::PermissionDenied)?;
  if !contained(root, dir)? { return Err(ErrorKind::PermissionDenied.into()); }
  match std::fs::create_dir(dir) {
    Ok(()) => {
      let _ = std::fs::write(dir.join(MARKER), b"");
      Ok(root)
    }
    Err(err) if err.kind() == ErrorKind::AlreadyExists && dir.is_dir() => Ok(root),
    Err(err) => Err(err),
  }
}

/// Load the saved list and start the scheduler. Called once from setup.
pub fn init(app: &AppHandle) {
  let file = app.path().app_data_dir().map(|d| d.join("downloads.json")).unwrap_or_else(|_| std::env::temp_dir().join("anisaki-downloads.json"));
  let saved: Vec<Saved> = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
  {
    let mut m = lock();
    m.app = Some(app.clone());
    m.file = file;
    for Saved { job, mut state, validator, torrent_path } in saved {
      if state.status == Status::Downloading || state.status == Status::WaitingNet { state.status = Status::Queued; }
      state.speed = 0.0;
      m.jobs.push(Entry { job, state, run: None, last: (Instant::now(), 0), copying: false, retries: 0, failed_at: None, worker: Weak::new(), validator, torrent_path, moved: (Instant::now(), 0) });
    }
  }
  tauri::async_runtime::spawn(scheduler());
}

fn save(m: &mut Inner) {
  let list: Vec<Saved> = m.jobs.iter().map(|e| Saved { job: e.job.clone(), state: e.state.clone(), validator: e.validator.clone(), torrent_path: e.torrent_path.clone() }).collect();
  let Ok(bytes) = serde_json::to_vec(&list) else { return };
  if let Some(dir) = m.file.parent() { let _ = std::fs::create_dir_all(dir); }
  let tmp = m.file.with_extension("json.tmp");
  if std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, &m.file).is_ok() {
    m.dirty = false;
  }
}

fn states(m: &Inner) -> Vec<DlState> {
  m.jobs.iter().map(|e| e.state.clone()).collect()
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn summary() -> serde_json::Value {
  let m = lock();
  let mut active = 0;
  let mut waiting_net = 0;
  let mut percent_sum = 0.0;
  let mut known = true;
  let mut text = None;
  for e in &m.jobs {
    match e.state.status {
      Status::WaitingNet => waiting_net += 1,
      Status::Queued | Status::Downloading => {
        active += 1;
        let total = match &e.run {
          Some(Run::Http(ctl)) => ctl.total.load(Ordering::Relaxed),
          _ => e.state.total,
        };
        known &= total > 0;
        let percent = if total > 0 { (disk_bytes(e) as f64 / total as f64 * 100.0).min(100.0) } else { 0.0 };
        percent_sum += percent;
        if text.is_none() && e.state.status == Status::Downloading {
          // Download filenames include the anime title, followed by the episode and quality.
          let filename = &e.job.filename;
          let suffix = format!(" - {:02} [", e.job.ep);
          let anime = filename.rsplit_once(&suffix).map(|(title, _)| title).unwrap_or(filename);
          text = Some(format!("{anime} · {}. bölüm · %{}", e.job.ep, percent.round() as i32));
        }
      }
      _ => {}
    }
  }
  let progress = if active > 0 && known { (percent_sum / f64::from(active)).round() as i32 } else { -1 };
  serde_json::json!({
    "active": active,
    "waitingNet": waiting_net,
    "title": format!("Anisaki · {active} bölüm indiriliyor"),
    "text": text.unwrap_or_default(),
    "progress": progress,
  })
}

/// The files of `hash` that unfinished, unpaused jobs still want.
fn wanted(m: &Inner, id: usize) -> HashSet<usize> {
  m.jobs.iter().filter_map(|e| match e.run {
    Some(Run::Torrent { id: t, file }) if t == id => Some(file),
    _ => None,
  }).collect()
}

async fn scheduler() {
  #[cfg(not(target_os = "android"))]
  let mut metered = false;
  let mut swept = false;
  #[cfg(not(target_os = "android"))]
  let mut checked = Instant::now() - Duration::from_secs(60);
  let mut saved_at = Instant::now();
  loop {
    tokio::time::sleep(Duration::from_secs(1)).await;
    #[cfg(not(target_os = "android"))]
    if checked.elapsed() >= Duration::from_secs(30) {
      metered = tokio::task::spawn_blocking(is_metered).await.unwrap_or(false);
      checked = Instant::now();
    }
    #[cfg(target_os = "android")]
    let metered = is_metered();
    let sess = torrent::session_started().await;
    let mut finished_torrents: Vec<usize> = Vec::new();
    let mut copies: Vec<(String, PathBuf, PathBuf, Arc<()>)> = Vec::new();
    let mut to_pause: Vec<usize> = Vec::new();
    let mut starts: Vec<(String, DlJob, PathBuf, Option<PathBuf>, Arc<()>)> = Vec::new();
    let (app, list, download_bps) = {
      let mut g = lock();
      let m = &mut *g;
      let blocked = metered && !m.cfg.allow_metered;
      let limit = m.cfg.storage_limit_gb as u64 * 1_073_741_824;
      retry_removals(m);
      if m.config_ready && !swept {
        swept = true;
        sweep_orphans(m);
      }
      // progress of running jobs
      for e in m.jobs.iter_mut() {
        let before = e.state.status.clone();
        match &e.run {
          Some(Run::Http(c)) => {
            e.state.bytes = c.bytes.load(Ordering::Relaxed);
            e.state.total = c.total.load(Ordering::Relaxed);
          }
          Some(Run::Torrent { id, file }) => {
            let (id, file) = (*id, *file);
            let h = sess.as_ref().and_then(|s| s.get(id.into()));
            if h.is_none() && sess.is_some() {
              // the torrent left the session behind our back: start it again
              e.run = None;
              e.state.status = Status::Queued;
              e.state.speed = 0.0;
            }
            if let Some(h) = h {
              let st = h.stats();
              e.state.bytes = st.file_progress.get(file).copied().unwrap_or(0);
              {
                static LAST: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
                let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
                if last.is_none_or(|t| t.elapsed() >= Duration::from_secs(10)) {
                  *last = Some(Instant::now());
                  let (peers, mbps) = st.live.as_ref().map(|l| (l.snapshot.peer_stats.live, l.download_speed.mbps)).unwrap_or((0, 0.0));
                  torrent::tlog(&format!("download {} ep={} torrent={id} file={file} state={} peers={peers} mbps={mbps:.2} bytes={} only={:?} err={:?}",
                    e.job.id, e.job.ep, h.with_state(|s| s.name().to_string()), e.state.bytes, h.only_files(), st.error));
                }
              }
              if let Some(err) = st.error { e.state.status = Status::Error; e.state.error = Some(err); }
              // the whole torrent (not only this file: a pack's later episodes wait their turn) stands still
              if st.progress_bytes != e.moved.1 { e.moved = (Instant::now(), st.progress_bytes); }
              else if e.state.status == Status::Downloading && !e.copying && e.moved.0.elapsed() >= DEAD_AFTER && !st.finished
                && (e.state.total == 0 || e.state.bytes < e.state.total) {
                torrent::tlog(&format!("download {} dead source after {:?}", e.job.id, e.moved.0.elapsed()));
                e.state.status = Status::Error;
                e.state.error = Some(DEAD_SOURCE.into());
              }
              let len = h.metadata.load_full().and_then(|md| md.info.iter_file_details().nth(file).map(|f| f.len)).unwrap_or(0);
              if len > 0 {
                e.state.total = len;
                if e.state.bytes >= len && !e.copying {
                  let rel = h.metadata.load_full().and_then(|md| md.info.iter_file_details().nth(file).map(|f| f.filename.to_vec().join("/")));
                  let src = rel.map(|r| h.output_folder().join(r));
                  let dir = e.job.dir.as_ref().map(PathBuf::from).unwrap_or_else(|| anime_dir(&m.cfg, e.job.anime_id));
                  match src {
                    // the torrent was already open for playback (temp folder): copy the file over first
                    Some(src) if !h.output_folder().starts_with(&dir) => {
                      e.copying = true;
                      let worker = Arc::new(());
                      e.worker = Arc::downgrade(&worker);
                      copies.push((e.job.id.clone(), src, file_for(&e.job, &dir).0, worker));
                    }
                    src => {
                      e.state.status = Status::Done;
                      e.state.path = src.map(|p| p.to_string_lossy().into_owned());
                    }
                  }
                }
              }
            }
          }
          _ => {}
        }
        let (t, b) = e.last;
        let dt = t.elapsed().as_secs_f64();
        if dt >= 1.0 {
          // smoothed (a pack's files take turns, so the per-second rate jumped between 0 and full speed and the
          // label flickered "bekleniyor" / "x MB/s"): from full speed it takes ~20 s of no data to read as waiting
          let now = e.state.bytes.saturating_sub(b) as f64 / dt;
          e.state.speed = if e.state.status != Status::Downloading { 0.0 }
            else if e.state.speed > 0.0 { e.state.speed * 0.7 + now * 0.3 } else { now };
          e.last = (Instant::now(), e.state.bytes);
        }
        if e.state.status != before { m.dirty = true; }
      }
      // finished / failed torrent jobs leave the torrent's wanted set
      let ids: Vec<usize> = m.jobs.iter_mut().filter(|e| matches!(e.state.status, Status::Done | Status::Error)).filter_map(|e| match e.run.take() {
        Some(Run::Torrent { id, .. }) => Some(id),
        Some(Run::Http(_)) | Some(Run::Starting(_)) | None => None,
      }).collect();
      finished_torrents.extend(ids);
      // a failed job tries again on its own: 3 more times, 3 minutes apart (a busy swarm, a dropped link)
      for e in m.jobs.iter_mut() {
        if e.state.status != Status::Error || e.run.is_some() || e.copying {
          e.failed_at = None;
          continue;
        }
        if e.state.error.as_deref() == Some(STORAGE_FULL) || e.state.error.as_deref() == Some(DEAD_SOURCE) || e.state.error.as_deref() == Some(NO_PEERS) || e.retries >= 3 { continue; }
        let at = *e.failed_at.get_or_insert_with(Instant::now);
        if at.elapsed() >= Duration::from_secs(180) {
          e.retries += 1;
          e.failed_at = None;
          e.state.status = Status::Queued;
          m.dirty = true;
        }
      }
      // metered connection: hold everything that runs
      for e in m.jobs.iter_mut() {
        if blocked && (e.state.status == Status::Downloading || e.state.status == Status::Queued) {
          stop_run(e, &mut to_pause);
          e.state.status = Status::WaitingNet;
          e.state.speed = 0.0;
          m.dirty = true;
        } else if !blocked && e.state.status == Status::WaitingNet {
          e.state.status = Status::Queued;
          m.dirty = true;
        }
      }
      // start queued jobs up to the limit
      // a season pack is one torrent: its episodes share one slot (and one swarm), so another anime's
      // download or a debrid link can still run next to it
      let mut packs = HashSet::new();
      let running = m.jobs.iter().filter(|e| e.state.status == Status::Downloading).filter(|e| match &e.run {
        Some(Run::Torrent { id, .. }) => packs.insert(*id),
        _ => true,
      }).count() as u32;
      let free = m.cfg.max_concurrent.max(1).saturating_sub(running);
      let cfg = m.cfg.clone();
      let mut used = m.jobs.iter().map(|e| {
        let bytes = disk_bytes(e);
        if e.state.status == Status::Downloading { bytes.max(e.state.total) } else { bytes }
      }).fold(0u64, u64::saturating_add);
      let removing: HashSet<_> = m.removing.iter().map(|r| r.anime_id).collect();
      let mut n = 0;
      for e in m.jobs.iter_mut() {
        if n >= free || blocked || !m.config_ready { break; }
        if e.state.status != Status::Queued || e.worker.upgrade().is_some()
          || removing.contains(&e.job.anime_id) || m.removing.iter().any(|r| r.id == e.job.id) { continue; }
        let bytes = disk_bytes(e);
        let reserved = e.state.total.max(e.job.size_hint.unwrap_or(0)).saturating_sub(bytes);
        if limit > 0 && used.saturating_add(reserved) > limit {
          m.dirty = true;
          e.state.status = Status::Error;
          e.state.error = Some(STORAGE_FULL.into());
          continue;
        }
        e.state.status = Status::Downloading;
        e.state.error = None;
        e.last = (Instant::now(), e.state.bytes);
        e.moved = (Instant::now(), u64::MAX); // the first progress reading starts the clock
        let flag = Arc::new(AtomicBool::new(false));
        if e.job.kind == "http" {
          let c = Arc::new(Ctl { bytes: AtomicU64::new(e.state.bytes), total: AtomicU64::new(e.state.total), cancel: AtomicBool::new(false), limit_kib: AtomicU64::new(cfg.speed_limit_kib as u64) });
          e.run = Some(Run::Http(c));
        } else {
          e.run = Some(Run::Starting(flag));
        }
        let dir = anime_dir(&cfg, e.job.anime_id);
        #[cfg(target_os = "android")]
        let dir = legacy_anime_dir(&m.file, e.job.anime_id)
          .filter(|legacy| e.job.dir.as_deref().map(Path::new) == Some(legacy.as_path()))
          .unwrap_or(dir);
        let old_dir = e.job.dir.as_ref().map(PathBuf::from);
        e.job.dir = Some(dir.to_string_lossy().into_owned());
        let worker = Arc::new(());
        e.worker = Arc::downgrade(&worker);
        starts.push((e.job.id.clone(), e.job.clone(), dir, old_dir, worker));
        used = used.saturating_add(reserved);
        n += 1;
      }
      if !starts.is_empty() { m.dirty = true; }
      for id in finished_torrents.iter().chain(to_pause.iter()) {
        let w = wanted(m, *id);
        torrent::dl_set(*id, Some(w));
      }
      if m.dirty && saved_at.elapsed() >= Duration::from_secs(2) {
        save(m);
        saved_at = Instant::now();
      }
      let download_bps = m.jobs.iter().any(|e| e.state.status == Status::Downloading && e.run.is_some())
        .then(|| NonZeroU32::new(cfg.speed_limit_kib.saturating_mul(1024))).flatten();
      (m.app.clone(), states(m), download_bps)
    };
    torrent::set_download_limit(download_bps).await;
    if let Some(s) = &sess {
      for id in finished_torrents.into_iter().chain(to_pause) { settle_torrent(s, id).await; }
    }
    for (id, src, dst, worker) in copies {
      tauri::async_runtime::spawn(async move {
        let _worker = worker;
        let tmp = dst.with_extension("copy.part");
        let r = tokio::task::spawn_blocking({
          let (src, dst, tmp) = (src.clone(), dst.clone(), tmp.clone());
          move || -> std::io::Result<()> {
            let dir = dst.parent().ok_or(std::io::ErrorKind::PermissionDenied)?;
            let root = prepare_dir(dir)?;
            if !contained(root, &tmp)? || !contained(root, &dst)? {
              return Err(std::io::ErrorKind::PermissionDenied.into());
            }
            let mut input = std::fs::File::open(src)?;
            let mut output = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
            let result = std::io::copy(&mut input, &mut output);
            drop(output);
            if let Err(err) = result {
              let _ = std::fs::remove_file(&tmp);
              return Err(err);
            }
            let result = std::fs::rename(&tmp, &dst);
            if result.is_err() { let _ = std::fs::remove_file(&tmp); }
            result
          }
        }).await;
        set_status(&id, |e| {
          if !e.worker.ptr_eq(&Arc::downgrade(&_worker)) { return; }
          e.copying = false;
          match r {
            Ok(Ok(())) => { e.state.status = Status::Done; e.state.path = Some(dst.to_string_lossy().into_owned()); }
            Ok(Err(err)) => { e.state.status = Status::Error; e.state.error = Some(err.to_string()); }
            Err(err) => { e.state.status = Status::Error; e.state.error = Some(err.to_string()); }
          }
        });
      });
    }
    for (id, job, dir, old_dir, worker) in starts {
      tauri::async_runtime::spawn(async move {
        let _worker = worker;
        if job.kind == "http" { run_http(id, job, dir, old_dir).await; }
        else { run_torrent(id, job, dir, old_dir).await; }
      });
    }
    if let Some(app) = app { let _ = app.emit("dl:progress", list); }
  }
}

/// Stop whatever runs for this job (HTTP cancel, torrent file leaves the set).
fn stop_run(e: &mut Entry, paused_torrents: &mut Vec<usize>) {
  match e.run.take() {
    Some(Run::Http(c)) => c.cancel.store(true, Ordering::SeqCst),
    Some(Run::Starting(f)) => f.store(true, Ordering::SeqCst),
    Some(Run::Torrent { id, .. }) => paused_torrents.push(id),
    None => {}
  }
}

/// Apply a torrent's wanted set: none left → drop it from the session (files stay), unless playing.
async fn settle_torrent(sess: &Arc<librqbit::Session>, id: usize) {
  let w = { let m = lock(); wanted(&m, id) };
  let Some(h) = sess.get(id.into()) else { torrent::dl_set(id, None); return };
  if w.is_empty() {
    if torrent::is_playing(id).await {
      torrent::dl_set(id, Some(HashSet::new())); // torrent.rs drops it (keeping files) when playback ends
    } else {
      torrent::dl_set(id, None);
      let _ = sess.delete(id.into(), false).await;
    }
  } else {
    torrent::dl_set(id, Some(w.clone()));
    // keep the file the player streams from this torrent (dropping it stalled playback)
    let mut files = w;
    files.extend(torrent::playing_files(id).await);
    let _ = sess.update_only_files(&h, &files).await;
  }
}

fn set_status(id: &str, f: impl FnOnce(&mut Entry)) {
  let mut m = lock();
  if let Some(e) = m.jobs.iter_mut().find(|e| e.job.id == id) { f(e); }
  m.dirty = true;
}

async fn run_torrent(id: String, job: DlJob, dir: PathBuf, old_dir: Option<PathBuf>) {
  let flag = { let m = lock(); m.jobs.iter().find(|e| e.job.id == id).and_then(|e| match &e.run { Some(Run::Starting(f)) => Some(f.clone()), _ => None }) };
  let Some(flag) = flag else { return };
  let fail = |msg: String| set_status(&id, |e| {
    if matches!(&e.run, Some(Run::Starting(f)) if Arc::ptr_eq(f, &flag)) {
      e.state.status = Status::Error;
      e.state.error = Some(msg);
      e.run = None;
    }
  });
  let (Some(magnet), Some(idx)) = (job.magnet.clone(), job.file_idx) else { return fail("torrent bilgisi eksik".into()) };
  let sess = match torrent::session(None).await { Ok(s) => s, Err(e) => return fail(e) };
  if flag.load(Ordering::SeqCst) { return; }
  if let Err(err) = prepare_dir(&dir) { return fail(err.to_string()); }
  // until registered by id below, playback cleanup must not delete (and wipe the files of) this torrent
  struct Pending(String);
  impl Drop for Pending { fn drop(&mut self) { torrent::dl_pending(&self.0, false); } }
  let hash = job.hash.clone().filter(|h| !h.is_empty())
    .or_else(|| librqbit::Magnet::parse(&magnet).ok().and_then(|m| m.as_id20()).map(|h| h.as_string()))
    .unwrap_or_default().to_lowercase();
  torrent::dl_pending(&hash, true);
  // Episodes of one season pack share a torrent: one add at a time per hash, and later episodes take
  // the torrent that is already open (adding the same magnet again waited for metadata that never came
  // while the first add held the peers, and every other episode of the pack timed out).
  static ADDING: Mutex<Option<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = Mutex::new(None);
  let lk = ADDING.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Default::default).entry(hash.clone()).or_default().clone();
  let _adding = lk.lock_owned().await;
  let _pending = Pending(hash);
  let existing = librqbit::Magnet::parse(&magnet).ok().and_then(|m| m.as_id20()).and_then(|h| sess.get(h.into()));
  let h = match existing {
    Some(h) => h,
    None => {
      if let Some(old_dir) = old_dir.as_deref() {
        let old_path = {
          let m = lock();
          m.jobs.iter().find(|e| e.job.id == id).and_then(|e| e.torrent_path.clone())
        };
        carry_over(old_dir, &dir, old_path.filter(|path| path.starts_with(old_dir)));
      }
      let opts = AddTorrentOptions { only_files: Some(vec![idx]), output_folder: Some(dir.to_string_lossy().into_owned()), overwrite: true, ..Default::default() };
      let add = sess.add_torrent(AddTorrent::from_url(torrent::with_trackers(&magnet)), Some(opts));
      let r = match tokio::time::timeout(Duration::from_secs(120), add).await {
        Err(_) => { torrent::tlog(&format!("download {id} add timed out")); return fail(NO_PEERS.into()) }
        Ok(Err(e)) => return fail(format!("Torrent açılamadı: {e}")),
        Ok(Ok(r)) => r,
      };
      let Some(h) = r.into_handle() else { return fail("torrent eklenemedi".into()) };
      torrent::tlog(&format!("download {id} added torrent {}", h.id()));
      h
    }
  };
  let initialized = h.wait_until_initialized().await;
  let base = job.source_name.as_deref().and_then(|name| name.rsplit(['/', '\\']).next()).filter(|name| !name.is_empty());
  let idx = h.metadata.load_full().map_or(idx, |meta| torrent::selected_file(&meta, base, idx));
  let tid = h.id();
  let torrent_path = h.metadata.load_full().and_then(|md| {
    md.info.iter_file_details().nth(idx).map(|f| h.output_folder().join(f.filename.to_vec().join("/")))
  });
  // paused / removed while the metadata was coming
  let w = {
    let mut m = lock();
    if let Some(e) = m.jobs.iter_mut().find(|e| e.job.id == id && matches!(&e.run, Some(Run::Starting(f)) if Arc::ptr_eq(f, &flag))) {
      match &initialized {
        Ok(()) => {
          e.torrent_path = torrent_path.clone();
          e.run = Some(Run::Torrent { id: tid, file: idx });
        }
        Err(err) => {
          e.state.status = Status::Error;
          e.state.error = Some(err.to_string());
          e.run = None;
        }
      }
    }
    if let Some(removal) = m.removing.iter_mut().find(|r| r.id == id && r.worker.upgrade().is_some()) {
      if removal.delete_file { removal.files.extend(torrent_path); }
    }
    m.dirty = true;
    wanted(&m, tid)
  };
  if w.is_empty() && !torrent::is_playing(tid).await {
    torrent::dl_set(tid, None);
    let _ = sess.delete(tid.into(), false).await;
    return;
  }
  // also keep a file the player is streaming from this torrent
  let mut files = w.clone();
  files.extend(torrent::playing_files(tid).await);
  torrent::dl_set(tid, Some(w));
  let result = sess.update_only_files(&h, &files).await;
  let result = match result {
    Ok(()) if h.is_paused() => sess.unpause(&h).await,
    result => result,
  };
  if let Err(err) = result {
    set_status(&id, |e| {
      if matches!(&e.run, Some(Run::Torrent { id, file }) if *id == tid && *file == idx) {
        e.state.status = Status::Error;
        e.state.error = Some(err.to_string());
      }
    });
  }
}

async fn run_http(id: String, job: DlJob, dir: PathBuf, old_dir: Option<PathBuf>) {
  let ctl = { let m = lock(); m.jobs.iter().find(|e| e.job.id == id).and_then(|e| match &e.run { Some(Run::Http(c)) => Some(c.clone()), _ => None }) };
  let Some(ctl) = ctl else { return };
  let Some(url) = job.url.clone() else { return set_status(&id, |e| { e.state.status = Status::Expired; e.run = None; }) };
  let (target, part) = file_for(&job, &dir);
  let prepared = prepare_dir(&dir).and_then(|root| {
    if contained(root, &part)? && contained(root, &target)? { Ok(()) }
    else { Err(std::io::ErrorKind::PermissionDenied.into()) }
  });
  let r = match prepared {
    Ok(()) => {
      if let Some(old_dir) = old_dir.as_deref() {
        carry_over(old_dir, &dir, [file_for(&job, old_dir).1]);
      }
      http_run(&id, &url, &part, &ctl).await
    }
    Err(err) => Err(HttpErr::Other(err.to_string())),
  };
  set_status(&id, |e| {
    // a newer attempt (paused + resumed meanwhile) owns the job now
    if !matches!(&e.run, Some(Run::Http(c)) if Arc::ptr_eq(c, &ctl)) { return; }
    e.run = None;
    e.state.speed = 0.0;
    e.state.bytes = ctl.bytes.load(Ordering::Relaxed);
    e.state.total = ctl.total.load(Ordering::Relaxed);
    match r {
      Ok(()) => match std::fs::rename(&part, &target) {
        Ok(()) => { e.state.status = Status::Done; e.state.path = Some(target.to_string_lossy().into_owned()); }
        Err(err) => { e.state.status = Status::Error; e.state.error = Some(err.to_string()); }
      },
      Err(HttpErr::Cancelled) => {} // status already set by pause/remove/metered
      Err(HttpErr::Expired) => { e.state.status = Status::Expired; }
      Err(HttpErr::Other(msg)) => { e.state.status = Status::Error; e.state.error = Some(msg); }
    }
  });
}

/// Download `url` into `part`, appending from its current length with a Range request.
/// Updates ctl.bytes/total as it goes, stops with Cancelled when ctl.cancel is set, honours
/// ctl.limit_kib (0 = unlimited). 401/403/404/410 or an HTML page → Expired (debrid link died).
async fn http_run(id: &str, url: &str, part: &Path, ctl: &Arc<Ctl>) -> Result<(), HttpErr> {
  use tauri_plugin_http::reqwest;
  use reqwest::{header, StatusCode};
  use std::fs::{self, OpenOptions};
  use std::io::{ErrorKind, Write};

  let io_error = |err: std::io::Error| HttpErr::Other(err.to_string());
  let incomplete = || HttpErr::Other("Dosya eksik indi".into());
  let unknown_size = || HttpErr::Other("Sunucu dosya boyutunu bildirmedi".into());
  let truncate_part = || OpenOptions::new().create(true).write(true).truncate(true).open(part).map_err(io_error);
  let client = reqwest::Client::builder()
    .connect_timeout(Duration::from_secs(20))
    .read_timeout(Duration::from_secs(60))
    .user_agent("Anisaki")
    .build()
    .map_err(|err| HttpErr::Other(err.to_string()))?;
  let mut validator = {
    let m = lock();
    m.jobs.iter().find(|e| e.job.id == id).and_then(|e| e.validator.clone())
  };
  let mut retries = 0;
  let mut furthest = 0;
  loop {
    if ctl.cancel.load(Ordering::Relaxed) {
      return Err(HttpErr::Cancelled);
    }
    let mut existing = match fs::metadata(part) {
      Ok(meta) => meta.len(),
      Err(err) if err.kind() == ErrorKind::NotFound => 0,
      Err(err) => return Err(io_error(err)),
    };
    // Older jobs and servers without a usable validator must restart from zero.
    if existing > 0 && validator.is_none() {
      truncate_part()?;
      existing = 0;
    }
    furthest = furthest.max(existing);
    ctl.bytes.store(existing, Ordering::Relaxed);
    let mut request = client.get(url);
    if existing > 0 {
      request = request.header(header::RANGE, format!("bytes={existing}-"));
      if let Some(value) = &validator { request = request.header(header::IF_RANGE, value); }
    }
    let response = request.send().await;
    if ctl.cancel.load(Ordering::Relaxed) {
      return Err(HttpErr::Cancelled);
    }
    let mut response = match response {
      Ok(response) => response,
      Err(err) if retries == 0 || retries == 5 => return Err(HttpErr::Other(err.to_string())),
      Err(_) => {
        http_wait(Duration::from_secs(2 << retries), ctl).await?;
        retries += 1;
        continue;
      }
    };
    let status = response.status();
    if existing > 0 && status == StatusCode::RANGE_NOT_SATISFIABLE {
      truncate_part()?;
      ctl.bytes.store(0, Ordering::Relaxed);
      continue;
    }
    let is_html = response.headers().get(header::CONTENT_TYPE)
      .and_then(|value| value.to_str().ok())
      .is_some_and(|value| value.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("text/html"));
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND | StatusCode::GONE) || is_html {
      return Err(HttpErr::Expired);
    }
    if !status.is_success() {
      return Err(HttpErr::Other(format!("HTTP {}", status.as_u16())));
    }

    let response_validator = response.headers().get(header::ETAG)
      .and_then(|value| value.to_str().ok())
      .filter(|value| value.starts_with('"') && value.ends_with('"'))
      .or_else(|| response.headers().get(header::LAST_MODIFIED).and_then(|value| value.to_str().ok()))
      .map(str::to_owned);
    let append = status == StatusCode::PARTIAL_CONTENT;
    if append && existing > 0 && response_validator != validator {
      truncate_part()?;
      ctl.bytes.store(0, Ordering::Relaxed);
      continue;
    }
    let offset = if append { existing } else { 0 };
    let total = if append {
      let range = response.headers().get(header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("bytes "))
        .and_then(|value| value.split_once('/'));
      let start = range.and_then(|(span, _)| span.split_once('-'))
        .and_then(|(start, _)| start.parse::<u64>().ok());
      if start != Some(offset) {
        if offset == 0 { return Err(incomplete()); }
        truncate_part()?;
        continue;
      }
      range.and_then(|(_, total)| total.parse::<u64>().ok())
    } else {
      response.content_length()
    };
    let mut file = OpenOptions::new().create(true).write(true)
      .append(append).truncate(!append).open(part).map_err(io_error)?;
    ctl.bytes.store(offset, Ordering::Relaxed);
    if !append || offset == 0 {
      let mut m = lock();
      let Some(e) = m.jobs.iter_mut().find(|e| e.job.id == id
        && matches!(&e.run, Some(Run::Http(active)) if Arc::ptr_eq(active, ctl))) else {
        return Err(HttpErr::Cancelled);
      };
      validator = response_validator;
      if e.validator != validator {
        e.validator = validator.clone();
        m.dirty = true;
        save(&mut m);
        if m.dirty { return Err(HttpErr::Other("İndirme bilgisi kaydedilemedi".into())); }
      }
    }
    ctl.total.store(total.unwrap_or(0), Ordering::Relaxed);

    let stream_error = loop {
      let started = Instant::now();
      let chunk = response.chunk().await;
      if ctl.cancel.load(Ordering::Relaxed) {
        file.flush().map_err(io_error)?;
        return Err(HttpErr::Cancelled);
      }
      let chunk = match chunk {
        Ok(Some(chunk)) => chunk,
        Ok(None) => {
          file.flush().map_err(io_error)?;
          let total = total.ok_or_else(unknown_size)?;
          if file.metadata().map_err(io_error)?.len() != total { return Err(incomplete()); }
          file.sync_all().map_err(io_error)?;
          return Ok(());
        }
        Err(err) => break err,
      };
      {
        // Serialize budget checks and writes so simultaneous HTTP jobs cannot spend the same bytes.
        let m = lock();
        if ctl.cancel.load(Ordering::Relaxed) { return Err(HttpErr::Cancelled); }
        let limit = u64::from(m.cfg.storage_limit_gb) * 1_073_741_824;
        let used = m.jobs.iter().map(|e| match e.run {
          Some(Run::Torrent { .. }) => disk_bytes(e).max(e.state.total),
          _ => disk_bytes(e),
        }).fold(0u64, u64::saturating_add);
        if limit > 0 && used.saturating_add(chunk.len() as u64) > limit {
          return Err(HttpErr::Other(STORAGE_FULL.into()));
        }
        if let Err(err) = file.write_all(&chunk) {
          if let Ok(meta) = file.metadata() { ctl.bytes.store(meta.len(), Ordering::Relaxed); }
          return Err(io_error(err));
        }
        let bytes = ctl.bytes.fetch_add(chunk.len() as u64, Ordering::Relaxed) + chunk.len() as u64;
        if bytes > furthest {
          furthest = bytes;
          retries = 0;
        }
      }
      let limit = ctl.limit_kib.load(Ordering::Relaxed);
      if limit > 0 {
        let interval = Duration::from_secs_f64(chunk.len() as f64 / (limit as f64 * 1024.0));
        if let Err(err) = http_wait(interval.saturating_sub(started.elapsed()), ctl).await {
          file.flush().map_err(io_error)?;
          return Err(err);
        }
      }
    };
    file.flush().map_err(io_error)?;
    drop(file);
    drop(response);
    if retries == 5 {
      return Err(HttpErr::Other(stream_error.to_string()));
    }
    http_wait(Duration::from_secs(2 << retries), ctl).await?;
    retries += 1;
  }
}

async fn http_wait(duration: Duration, ctl: &Ctl) -> Result<(), HttpErr> {
  let started = Instant::now();
  loop {
    if ctl.cancel.load(Ordering::Relaxed) {
      return Err(HttpErr::Cancelled);
    }
    let remaining = duration.saturating_sub(started.elapsed());
    if remaining.is_zero() {
      return Ok(());
    }
    tokio::time::sleep(remaining.min(Duration::from_millis(100))).await;
  }
}

/// Windows "metered connection" flag of the current internet profile.
#[cfg(windows)]
fn is_metered() -> bool {
  use windows::Networking::Connectivity::{NetworkCostType, NetworkInformation};

  let metered = || -> windows::core::Result<bool> {
    let cost = NetworkInformation::GetInternetConnectionProfile()?.GetConnectionCost()?;
    let kind = cost.NetworkCostType()?;
    let over_limit = cost.OverDataLimit()?;
    let roaming = cost.Roaming()?;
    Ok(matches!(kind, NetworkCostType::Fixed | NetworkCostType::Variable) || over_limit || roaming)
  };
  metered().unwrap_or(false)
}

#[cfg(target_os = "android")]
static METERED: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "android")]
#[tauri::command]
pub fn net_set_metered(metered: bool) {
  METERED.store(metered, Ordering::Relaxed);
}

#[cfg(target_os = "android")]
fn is_metered() -> bool {
  METERED.load(Ordering::Relaxed)
}

#[cfg(not(any(windows, target_os = "android")))]
fn is_metered() -> bool {
  false
}

// ---- commands ----

#[tauri::command]
pub fn dl_add(mut job: DlJob) -> Result<String, String> {
  let mut m = lock();
  if let Some(e) = m.jobs.iter().find(|e| e.job.anime_id == job.anime_id && e.job.ep == job.ep) {
    return Ok(e.job.id.clone());
  }
  let root = canonical_root(Path::new(&m.cfg.dir)).map_err(|err| err.to_string())?;
  m.cfg.dir = root.to_string_lossy().into_owned();
  m.config_ready = true;
  job.dir = Some(anime_dir(&m.cfg, job.anime_id).to_string_lossy().into_owned());
  if m.jobs.iter().any(|e| e.job.id == job.id) { return Err("İndirme kimliği zaten kullanılıyor".into()); }
  let state = DlState { id: job.id.clone(), anime_id: job.anime_id, ep: job.ep, status: Status::Queued, bytes: 0, total: job.size_hint.unwrap_or(0), speed: 0.0, path: None, error: None };
  let id = job.id.clone();
  m.jobs.push(Entry { job, state, run: None, last: (Instant::now(), 0), copying: false, retries: 0, failed_at: None, worker: Weak::new(), validator: None, torrent_path: None, moved: (Instant::now(), 0) });
  save(&mut m);
  Ok(id)
}

#[tauri::command]
pub fn dl_list() -> Vec<DlState> {
  states(&lock())
}

#[tauri::command]
pub async fn dl_pause(id: String) {
  let mut tids = Vec::new();
  {
    let mut m = lock();
    if let Some(e) = m.jobs.iter_mut().find(|e| e.job.id == id) {
      if !matches!(e.state.status, Status::Done) {
        stop_run(e, &mut tids);
        e.state.status = Status::Paused;
        e.state.speed = 0.0;
      }
    }
    save(&mut m);
  }
  if let Some(s) = torrent::session_started().await { for t in tids { settle_torrent(&s, t).await; } }
}

#[tauri::command]
pub fn dl_resume(id: String, url: Option<String>) {
  let mut m = lock();
  if let Some(e) = m.jobs.iter_mut().find(|e| e.job.id == id) {
    if url.is_some() { e.job.url = url; }
    if !matches!(e.state.status, Status::Done | Status::Downloading) {
      e.retries = 0;
      e.failed_at = None;
      e.state.status = Status::Queued;
      e.state.error = None;
    }
  }
  save(&mut m);
}

#[tauri::command]
pub async fn dl_remove(id: String, delete_file: bool) {
  let mut tids = Vec::new();
  let settling = Arc::new(());
  {
    let mut m = lock();
    let Some(i) = m.jobs.iter().position(|e| e.job.id == id) else { return };
    let mut e = m.jobs.remove(i);
    let root = PathBuf::from(&m.cfg.dir);
    let dir = anime_dir(&m.cfg, e.job.anime_id);
    #[cfg(target_os = "android")]
    let (root, dir) = match legacy_anime_dir(&m.file, e.job.anime_id)
      .filter(|legacy| e.job.dir.as_deref().map(Path::new) == Some(legacy.as_path()))
    {
      Some(legacy) => (legacy.parent().expect("legacy anime directory has a parent").to_owned(), legacy),
      None => (root, dir),
    };
    let mut files = Vec::new();
    let mut folder = None;
    if delete_file {
      files.extend(e.torrent_path.take());
      let job_dir = job_dir(&m, &e.job);
      if same_dir(&job_dir, &dir) {
        let (target, part) = file_for(&e.job, &dir);
        files.extend([target.with_extension("copy.part"), target, part]);
        if !m.jobs.iter().any(|other| other.job.anime_id == e.job.anime_id) {
          folder = Some(dir);
        }
      }
    }
    let worker = e.worker.clone();
    stop_run(&mut e, &mut tids);
    m.removing.push(Removal { anime_id: e.job.anime_id, id, worker, settling: settling.clone(), root, files, folder, delete_file });
    save(&mut m);
  }
  if let Some(s) = torrent::session_started().await {
    for tid in tids { settle_torrent(&s, tid).await; }
  }
  drop(settling);
  retry_removals(&mut lock());
}

#[tauri::command]
pub fn dl_set_config(mut cfg: DlConfig) -> Result<(), String> {
  if cfg!(target_os = "android") || cfg.dir.trim().is_empty() { cfg.dir = default_dir().to_string_lossy().into(); }
  cfg.dir = canonical_root(Path::new(&cfg.dir)).map_err(|err| err.to_string())?.to_string_lossy().into_owned();
  let mut m = lock();
  m.config_ready = true;
  for e in m.jobs.iter() {
    if let Some(Run::Http(c)) = &e.run { c.limit_kib.store(cfg.speed_limit_kib as u64, Ordering::Relaxed); }
  }
  m.cfg = cfg;
  Ok(())
}

#[tauri::command]
pub fn dl_default_dir() -> String {
  default_dir().to_string_lossy().into_owned()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskInfo {
  free: u64,
  used: u64,
}

#[cfg(windows)]
fn volume_free(dir: &Path) -> u64 {
  use std::os::windows::ffi::OsStrExt;
  use windows::{core::PCWSTR, Win32::Storage::FileSystem::GetDiskFreeSpaceExW};

  let Ok(absolute) = std::path::absolute(dir) else { return 0 };
  let Some(ancestor) = absolute.ancestors().find(|path| path.is_dir()) else { return 0 };
  let ancestor = ancestor.join("");
  let wide: Vec<u16> = ancestor.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
  let mut free = 0;
  unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free), None, None) }
    .map(|()| free).unwrap_or(0)
}

#[cfg(target_os = "android")]
fn volume_free(dir: &Path) -> u64 {
  use std::ffi::CString;
  use std::mem::MaybeUninit;
  use std::os::unix::ffi::OsStrExt;

  let Ok(absolute) = std::path::absolute(dir) else { return 0 };
  let Some(ancestor) = absolute.ancestors().find(|path| path.is_dir()) else { return 0 };
  let Ok(path) = CString::new(ancestor.as_os_str().as_bytes()) else { return 0 };
  let mut stats = MaybeUninit::<libc::statvfs>::uninit();
  // statvfs initializes the output only on success.
  if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 { return 0; }
  let stats = unsafe { stats.assume_init() };
  (stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64)
}

#[cfg(not(any(windows, target_os = "android")))]
fn volume_free(_dir: &Path) -> u64 {
  0
}

#[tauri::command]
pub fn dl_disk_info(dir: String) -> DiskInfo {
  let dir = PathBuf::from(dir);
  #[cfg(target_os = "android")]
  let dir = {
    let restricted = || -> std::io::Result<PathBuf> {
      let root = default_dir().canonicalize()?;
      let dir = dir.canonicalize()?;
      if dir.starts_with(root) { Ok(dir) }
      else { Err(std::io::ErrorKind::PermissionDenied.into()) }
    };
    match restricted() {
      Ok(dir) => dir,
      Err(_) => return DiskInfo { free: 0, used: 0 },
    }
  };
  let free = volume_free(&dir);
  let mut used = 0_u64;
  let mut pending = vec![dir];
  while let Some(folder) = pending.pop() {
    let Ok(entries) = std::fs::read_dir(folder) else { continue };
    for entry in entries.flatten() {
      #[cfg(target_os = "android")]
      if entry.file_type().map_or(true, |kind| kind.is_symlink()) { continue; }
      let Ok(meta) = entry.metadata() else { continue };
      if meta.is_dir() {
        #[cfg(windows)]
        {
          use std::os::windows::fs::MetadataExt;
          use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

          if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            continue;
          }
        }
        pending.push(entry.path());
      } else if meta.is_file() {
        used = used.saturating_add(meta.len());
      }
    }
  }
  DiskInfo { free, used }
}

#[tauri::command]
pub fn net_is_metered() -> bool {
  is_metered()
}
