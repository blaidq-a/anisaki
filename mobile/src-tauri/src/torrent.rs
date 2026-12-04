// Keep one session, in-memory metadata cache and HTTP server for playback and downloads.
include!("../../../src-tauri/src/torrent.rs");

// Existing mobile callers may still request speculative metadata. Resolve it on demand.
#[tauri::command]
pub async fn torrent_metadata_mobile(magnet: Option<String>, upload_kib: u32) {
  let _ = (magnet, upload_kib);
}

#[tauri::command]
pub async fn torrent_warm_mobile(upload_kib: u32, keep: bool) {
  let start = tokio::time::Instant::now();
  torrent_warm(upload_kib, Some(keep)).await;
  let ready = session_started().await.is_some();
  tlog(&format!("mobile session warm ready={ready} after {:?}", start.elapsed()));
}

#[tauri::command]
pub async fn torrent_stream_mobile(
  magnet: String,
  hash: String,
  index: Option<usize>,
  name: Option<String>,
  episode: Option<u32>,
  upload_kib: u32,
  keep: bool,
) -> Result<String, String> {
  let started = tokio::time::Instant::now();
  let epoch = EPOCH.load(Ordering::SeqCst);
  let hash = hash.to_ascii_lowercase();
  tlog(&format!("mobile resolve {hash} index={index:?} episode={episode:?}"));
  let index = match (index, name.as_deref().filter(|name| !name.is_empty())) {
    (Some(index), None) => index,
    (index, name) => {
      let files = playback_files(&magnet, upload_kib).await.inspect_err(|error| {
        tlog(&format!("mobile metadata {hash} failed after {:?}: {error}", started.elapsed()));
      })?;
      let index = if let Some(index) = index {
        // Preserve the shared engine's name-first rule, preferring the supplied
        // index when several paths have the same basename.
        let name = name.map(playback_basename);
        let matches = |i: usize| files.get(i).is_some_and(|f| Some(playback_basename(&f.path)) == name);
        if matches(index) { index } else { (0..files.len()).find(|&i| matches(i)).unwrap_or(index) }
      } else {
        pick_episode_file(&files, name, episode)?
      };
      tlog(&format!("mobile metadata {hash} selected={index} after {:?}", started.elapsed()));
      index
    }
  };
  if EPOCH.load(Ordering::SeqCst) != epoch {
    return Err(CANCELLED.into());
  }
  open_torrent(magnet, hash.clone(), index, None, upload_kib, keep, epoch).await.inspect_err(|error| {
    tlog(&format!("mobile stream {hash} failed after {:?}: {error}", started.elapsed()));
  })
}

#[tauri::command]
pub async fn torrent_stop_mobile(keep: bool) {
  torrent_stop_all(keep).await;
}

async fn playback_files(magnet: &str, upload_kib: u32) -> Result<Vec<TFile>, String> {
  if let Some(id) = Magnet::parse(magnet).ok().and_then(|m| m.as_id20()) {
    let state = st().lock().await;
    if let Some(metadata) = state.session.as_ref().and_then(|s| s.get(id.into()))
      .and_then(|h| h.metadata.load_full())
    {
      return Ok(metadata.info.iter_file_details().map(|f| TFile {
        path: f.filename.to_vec().join("/"),
        length: f.len,
      }).collect());
    }
    if let Some((_, list)) = state.metadata.get(&id.0).filter(|(at, _)| at.elapsed() < METADATA_TTL) {
      return Ok(list.info.iter_file_details().map(|f| TFile {
        path: f.filename.to_vec().join("/"),
        length: f.len,
      }).collect());
    }
  }
  // The listing caches the metadata bytes and discovered peers for torrent_stream.
  torrent_files(magnet.to_owned(), upload_kib).await
}

fn playback_basename(path: &str) -> &str {
  path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn pick_episode_file(files: &[TFile], name: Option<&str>, episode: Option<u32>) -> Result<usize, String> {
  static VIDEO: OnceLock<regex::Regex> = OnceLock::new();
  let video = VIDEO.get_or_init(|| regex::Regex::new(r"(?i)\.(mkv|mp4|webm|avi|m4v|mov|ts)$").unwrap());
  let videos: Vec<_> = files.iter().enumerate()
    .filter(|(_, f)| video.is_match(&f.path))
    .map(|(i, f)| (i, f, episode.and_then(|_| playback_episode(&f.path))))
    .collect();
  if videos.is_empty() {
    return Err("Torrentte oynatılabilir video dosyası yok.".into());
  }
  if let Some(name) = name {
    let name = name.to_lowercase();
    if let Some((i, _, number)) = videos.iter()
      .find(|(_, f, _)| playback_basename(&f.path).to_lowercase() == name)
    {
      if number.is_none() || *number == episode {
        return Ok(*i);
      }
    }
  }
  if videos.len() == 1 {
    return Ok(videos[0].0);
  }
  // Reverse iteration keeps the first index on ties, like the stable JS sort.
  videos.iter().rev().filter(|(_, _, n)| episode.is_none() || *n == episode)
    .max_by_key(|(_, f, _)| f.length)
    .map(|(i, _, _)| *i)
    .ok_or_else(|| format!("Bu paketin içinde {}. bölüm bulunamadı. Başka bir kaynak seç.", episode.unwrap_or_default()))
}

// Keep the filename rules aligned with src/shared/episode.ts.
fn playback_episode(path: &str) -> Option<u32> {
  static EXTENSION: OnceLock<regex::Regex> = OnceLock::new();
  static GROUPS: OnceLock<regex::Regex> = OnceLock::new();
  static PATTERNS: OnceLock<Vec<regex::Regex>> = OnceLock::new();
  let base = playback_basename(path);
  let stem = EXTENSION.get_or_init(|| regex::Regex::new(
    r"(?i)\.(mkv|mp4|avi|m4v|webm|ts|m2ts|mov|wmv|flv|mpe?g|ogm|rmvb|srt|ass|ssa|vtt|sub|idx|sup)$"
  ).unwrap()).replace(base, "");
  let clean = GROUPS.get_or_init(|| regex::Regex::new(r"\[[^\]]*\]|\([^)]*\)").unwrap())
    .replace_all(&stem, " ").replace(['.', '_'], " ");
  let patterns = PATTERNS.get_or_init(|| [
    r"(?i)S[0-9]{1,2}\s*E([0-9]{1,4})",
    r"(?i)\b(?:E|EP|Episode|Ep\.)\s*([0-9]{1,4})\b",
    r"第\s*([0-9]{1,4})\s*[話话]",
    r"\s-\s*([0-9]{1,4})(?:v[0-9])?(?:\s|$)",
    r"\s([0-9]{1,4})(?:v[0-9])?\s*$",
    r"\[([0-9]{1,3})(?:v[0-9])?\]",
  ].into_iter().map(|p| regex::Regex::new(p).unwrap()).collect());
  patterns[..5].iter().find_map(|p| p.captures(&clean))
    .or_else(|| patterns[5].captures(base))
    .and_then(|m| m[1].parse().ok())
}
