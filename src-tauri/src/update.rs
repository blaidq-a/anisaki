// One-click update for the desktop app: the new installer (from the address in the update manifest, see
// src/renderer/src/lib/update.ts) is downloaded into the temp folder and started, and the app closes so the
// installer can replace it. Only https addresses on the release host are accepted, and the file must match the
// SHA-256 the manifest gives for it (`windowsSha256` in latest.json): a cut-off or swapped file is never run.
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// Where update files may come from (the release host); anything else is refused.
fn allowed(url: &url::Url) -> bool {
  url.scheme() == "https" && matches!(url.host_str(),
    Some("github.com" | "objects.githubusercontent.com" | "release-assets.githubusercontent.com"))
}

struct Installer(PathBuf);
impl Drop for Installer {
  fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); }
}

#[tauri::command]
pub async fn update_install(app: AppHandle, url: String, sha256: Option<String>) -> Result<(), String> {
  if !url::Url::parse(&url).is_ok_and(|url| allowed(&url)) {
    return Err("Güncelleme adresi kabul edilmedi".into());
  }
  let want = sha256.map(|h| h.trim().to_ascii_lowercase()).unwrap_or_default();
  if want.len() != 64 || !want.bytes().all(|b| b.is_ascii_hexdigit()) {
    return Err("Güncelleme bilgisinde dosyanın SHA-256 özeti yok; güvenli kurulamaz".into());
  }
  let client = reqwest::Client::builder()
    .redirect(reqwest::redirect::Policy::custom(|attempt| {
      if attempt.previous().len() >= 10 || !allowed(attempt.url()) {
        attempt.error("Güncelleme yönlendirmesi kabul edilmedi")
      } else {
        attempt.follow()
      }
    }))
    .connect_timeout(Duration::from_secs(15))
    .read_timeout(Duration::from_secs(60))
    .build()
    .map_err(|e| e.to_string())?;
  let mut res = client.get(&url).send().await.map_err(|e| format!("İndirilemedi: {e}"))?;
  if !res.status().is_success() {
    return Err(format!("İndirilemedi ({})", res.status()));
  }
  let total = res.content_length().unwrap_or(0);
  let path = std::env::temp_dir().join(format!("Anisaki-{}.exe", crate::torrent::random_token()?));
  let file = std::fs::OpenOptions::new().write(true).create_new(true).open(&path)
    .map_err(|e| e.to_string())?;
  let installer = Installer(path);
  let mut f = file;
  let mut got: u64 = 0;
  while let Some(chunk) = res.chunk().await.map_err(|e| format!("İndirme kesildi: {e}"))? {
    f.write_all(&chunk).map_err(|e| e.to_string())?;
    got += chunk.len() as u64;
    if total > 0 {
      let _ = app.emit("update:progress", (got * 100 / total) as u32);
    }
  }
  f.sync_all().map_err(|e| e.to_string())?;
  drop(f);
  let mut options = std::fs::OpenOptions::new();
  options.read(true);
  #[cfg(windows)]
  {
    use std::os::windows::fs::OpenOptionsExt;
    // Hold the verified executable open through process creation, denying writes and replacement.
    options.share_mode(1);
  }
  let mut verified = options.open(&installer.0).map_err(|e| e.to_string())?;
  let mut hasher = Sha256::new();
  let mut buf = [0; 64 * 1024];
  loop {
    let n = verified.read(&mut buf).map_err(|e| e.to_string())?;
    if n == 0 { break; }
    hasher.update(&buf[..n]);
  }
  let got_hash: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
  if got_hash != want {
    return Err("İndirilen güncelleme doğrulanamadı (SHA-256 uyuşmuyor); kurulmadı".into());
  }
  std::process::Command::new(&installer.0).spawn().map_err(|e| format!("Kurulum başlatılamadı: {e}"))?;
  drop(verified);
  std::mem::forget(installer); // The launched installer may still need its file.
  app.exit(0);
  Ok(())
}
