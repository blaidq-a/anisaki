// Töz on the phone / TV: the same model and runner as the desktop (src-tauri/src/toz.rs). ONNX Runtime
// comes from Microsoft's Android package (libonnxruntime.so in the APK, loaded at run time); the model
// files ship inside the APK and are unpacked once into the app's files folder (PlayerPlugin.prepareToz),
// since ONNX Runtime needs real files.
use crate::toz::Toz;
use ort::session::RunOptions;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;

struct State {
  model: Option<Toz>,
  used: Instant,
}
fn state() -> &'static Mutex<State> {
  static S: OnceLock<Mutex<State>> = OnceLock::new();
  S.get_or_init(|| {
    // free the model (~300 MB) after 10 minutes idle so brief pauses or quiet scenes don't force a cold reload
    std::thread::spawn(|| loop {
      std::thread::sleep(Duration::from_secs(30));
      let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
      if s.model.is_some() && s.used.elapsed() > Duration::from_secs(if cfg!(target_arch = "arm") { 90 } else { 600 }) {
        s.model = None;
      }
    });
    Mutex::new(State { model: None, used: Instant::now() })
  })
}

static DIR: OnceLock<PathBuf> = OnceLock::new();

/// Where the model is on this device (unpacked from the APK the first time).
async fn dir(app: &AppHandle) -> Result<PathBuf, String> {
  if let Some(d) = DIR.get() {
    return Ok(d.clone());
  }
  let d = crate::player_dir(app, "prepareToz").await?;
  let _ = DIR.set(d.clone());
  Ok(d)
}

fn files_ok(d: &std::path::Path) -> bool {
  ["onnx/encoder_q8.onnx", "onnx/decoder_q8.onnx", "tokenizer.model"].iter().all(|f| d.join(f).exists())
}

#[tauri::command]
pub async fn mt_ready(app: AppHandle) -> bool {
  match dir(&app).await {
    Ok(d) => files_ok(&d),
    Err(_) => false,
  }
}

#[tauri::command]
pub async fn mt_warm(app: AppHandle) -> Result<(), String> {
  let d = dir(&app).await?;
  tokio::task::spawn_blocking(move || {
    let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
    load(&mut s, &d)
  })
  .await
  .map_err(|e| e.to_string())?
}

/// The model in memory (ONNX Runtime opened once).
fn load(s: &mut State, d: &std::path::Path) -> Result<(), String> {
  s.used = Instant::now();
  if s.model.is_none() {
    static INIT: OnceLock<Result<(), String>> = OnceLock::new();
    INIT
      .get_or_init(|| ort::init_from("libonnxruntime.so").commit().map(|_| ()).map_err(|e| format!("ONNX Runtime açılamadı: {e}")))
      .clone()?;
    // On 32-bit ARM TVs (typically 4-core), cap ONNX to 2 threads so 2 full cores stay free for UI & ExoPlayer;
    // on 64-bit phones (typically 8-core), use up to 4 threads.
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    #[cfg(target_arch = "arm")]
    let threads = (cores / 2).clamp(2, 2);
    #[cfg(not(target_arch = "arm"))]
    let threads = cores.saturating_sub(1).clamp(2, 4);
    s.model = Some(Toz::load(d, threads)?);
  }
  Ok(())
}

/// A subtitle line (one or more sentences, maybe on two lines) into Turkish, sentence by sentence.
fn translate_line(d: &std::path::Path, text: &str) -> Result<String, String> {
  let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
  load(&mut s, d)?;
  let options = RunOptions::new().map_err(|e| e.to_string())?;
  let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
  let mut out = Vec::new();
  let mut cur = String::new();
  let chars: Vec<char> = flat.chars().collect();
  // Greedy decoding (beam=1) on 32-bit ARM TVs is ~4x faster so lines finish before appearing on screen.
  #[cfg(target_arch = "arm")]
  let beam = 1usize;
  #[cfg(not(target_arch = "arm"))]
  let beam = 4usize;
  for (i, c) in chars.iter().enumerate() {
    cur.push(*c);
    let end = matches!(c, '.' | '!' | '?' | '…') && chars.get(i + 1).map(|n| *n == ' ').unwrap_or(true);
    let is_abbr = *c == '.' && {
      let lower = cur.trim_end().to_ascii_lowercase();
      ["mr.", "ms.", "mrs.", "dr.", "jr.", "sr.", "st.", "prof.", "vs.", "no."].iter().any(|a| {
        lower.ends_with(a) && (lower.len() == a.len() || !lower.as_bytes()[lower.len() - a.len() - 1].is_ascii_alphabetic())
      })
    };
    if end && !is_abbr && cur.trim().chars().count() > 1 {
      out.push(s.model.as_mut().ok_or("model yok")?.sentence(cur.trim(), beam, &options)?);
      cur.clear();
    }
  }
  if !cur.trim().is_empty() {
    out.push(s.model.as_mut().ok_or("model yok")?.sentence(cur.trim(), beam, &options)?);
  }
  Ok(out.join(" "))
}

/// Live translation in the phone's player (PlayerActivity.tozTranslate): the line on screen, now.
/// Empty answer on any error (the player then keeps the English line).
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_anisaki_mobile_PlayerActivity_tozTranslate<'l>(
  mut env: jni::JNIEnv<'l>,
  _cls: jni::objects::JClass<'l>,
  dir: jni::objects::JString<'l>,
  text: jni::objects::JString<'l>,
) -> jni::sys::jstring {
  let dir: String = env.get_string(&dir).map(|s| s.into()).unwrap_or_default();
  let text: String = env.get_string(&text).map(|s| s.into()).unwrap_or_default();
  let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
    match translate_line(std::path::Path::new(&dir), &text) {
      Ok(t) => t,
      Err(_) => {
        eprintln!("[AnisakiToz] translate_line failed");
        String::new()
      }
    }
  }))
  .unwrap_or_else(|_| {
    state().lock().unwrap_or_else(|e| e.into_inner()).model = None;
    eprintln!("[AnisakiToz] translate_line panicked");
    String::new()
  });
  env.new_string(out).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

/// Pre-load Töz ONNX sessions in the background when a video starts so the first subtitle line translates instantly.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_anisaki_mobile_PlayerActivity_tozWarm<'l>(
  mut env: jni::JNIEnv<'l>,
  _cls: jni::objects::JClass<'l>,
  dir: jni::objects::JString<'l>,
) {
  let dir: String = env.get_string(&dir).map(|s| s.into()).unwrap_or_default();
  let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
    let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
    if load(&mut s, std::path::Path::new(&dir)).is_err() {
      eprintln!("[AnisakiToz] warm failed");
    }
  }));
}

#[tauri::command]
pub async fn mt_sentence(app: AppHandle, text: String) -> Result<String, String> {
  mt_warm(app).await?;
  tokio::task::spawn_blocking(move || {
    let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
    s.used = Instant::now();
    let options = RunOptions::new().map_err(|e| e.to_string())?;
    s.model.as_mut().ok_or("model yok")?.sentence(&text, 4, &options)
  })
  .await
  .map_err(|e| e.to_string())?
}

