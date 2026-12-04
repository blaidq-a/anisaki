// AniList sign-in: the default browser opens AniList's page (implicit OAuth grant); AniList redirects to
// a small page served here on 127.0.0.1:43219, which posts the token (from the URL fragment) back. The
// page then links the profile with that token. No copy/paste, no in-app browser.
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce, aead::{Aead, OsRng, rand_core::RngCore}};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const PORT: u16 = 43219;
const CALLBACK_HTML: &str = include_str!("anilist_callback.html");

const LOGIN_TTL: Duration = Duration::from_secs(300);

/// This device's address on the home network (for the TV's sign-in QR code).
#[tauri::command]
pub fn lan_ip() -> Option<String> {
  let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
  s.connect("8.8.8.8:80").ok()?; // nothing is sent: this only picks the outgoing interface
  match s.local_addr().ok()?.ip() {
    std::net::IpAddr::V4(v) if v.is_private() => Some(v.to_string()),
    _ => None,
  }
}

type Cancel = (Option<String>, oneshot::Sender<()>);

fn pending() -> &'static Mutex<Option<Cancel>> {
  static P: OnceLock<Mutex<Option<Cancel>>> = OnceLock::new();
  P.get_or_init(Default::default)
}

const MAX_REQUEST: usize = 64 * 1024;
const NOT_FOUND: &[u8] = b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

async fn read_request(socket: &mut tokio::net::TcpStream) -> Option<(String, String)> {
  let mut buf = vec![0; MAX_REQUEST];
  let mut used = 0;
  let (head, body_offset) = loop {
    let n = socket.read(buf.get_mut(used..)?).await.ok()?;
    if n == 0 { return None; }
    used += n;
    if let Some(end) = buf[..used].windows(4).position(|w| w == b"\r\n\r\n") {
      break (std::str::from_utf8(&buf[..end]).ok()?.to_owned(), end.checked_add(4)?);
    }
  };
  let mut length = None;
  for line in head.lines().skip(1) {
    let (name, value) = line.split_once(':')?;
    if name.eq_ignore_ascii_case("transfer-encoding") { return None; }
    if name.eq_ignore_ascii_case("content-length") {
      if length.is_some() { return None; }
      length = Some(value.trim().parse::<usize>().ok()?);
    }
  }
  let end = body_offset.checked_add(length.unwrap_or(0))?;
  if end > MAX_REQUEST { return None; }
  if used < end { socket.read_exact(&mut buf[used..end]).await.ok()?; }
  Some((head.lines().next()?.to_owned(), std::str::from_utf8(&buf[body_offset..end]).ok()?.to_owned()))
}

async fn callback(socket: &mut tokio::net::TcpStream, mal: bool) -> Option<String> {
  let Some((first, body)) = read_request(socket).await else {
    let _ = socket.write_all(NOT_FOUND).await;
    return None;
  };
  let mut words = first.split_whitespace();
  let method = words.next().unwrap_or_default();
  let target = words.next().unwrap_or_default();
  if !matches!(words.next(), Some("HTTP/1.0" | "HTTP/1.1")) || words.next().is_some() {
    let _ = socket.write_all(NOT_FOUND).await;
    return None;
  }
  let (path, query) = target.split_once('?').unwrap_or((target, ""));
  let mut result = None;
  let page = match (mal, method, path) {
    (false, "GET", "/anilist/callback") => Some(CALLBACK_HTML),
    (false, "POST", "/anilist/token") if query.is_empty() && !body.trim().is_empty()
      && body.trim().len() < 4096 => {
      result = Some(body.trim().to_owned());
      Some("")
    }
    (true, "GET", "/mal/callback") if url::form_urlencoded::parse(query.as_bytes())
      .any(|(k, v)| matches!(k.as_ref(), "code" | "error") && !v.is_empty()) => {
      result = Some(query.to_owned());
      Some("<!doctype html><meta charset=utf-8><title>Anisaki</title><h2>MyAnimeList bağlandı</h2><p>Bu sekmeyi kapatıp Anisaki'ye dönebilirsin.</p>")
    }
    _ => None,
  };
  if let Some(page) = page {
    let response = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len());
    let _ = socket.write_all(response.as_bytes()).await;
  } else {
    let _ = socket.write_all(NOT_FOUND).await;
  }
  result
}

async fn wait_callback(lan: Option<bool>, mal: bool) -> Result<String, String> {
  if lan == Some(true) { return Err("TV girişi için QR kodunu yeniden oluştur.".into()); }
  anilist_cancel();
  let (cancel_tx, cancel_rx) = oneshot::channel();
  *pending().lock().unwrap() = Some((None, cancel_tx));
  let wait = async {
    let service = if mal { "MyAnimeList" } else { "AniList" };
    let listener = TcpListener::bind(("127.0.0.1", PORT)).await
      .map_err(|_| format!("{service} girişi için gereken port (43219) kullanımda."))?;
    loop {
      let (mut socket, _) = listener.accept().await.map_err(|err| err.to_string())?;
      if let Ok(Some(value)) = tokio::time::timeout(Duration::from_secs(5), callback(&mut socket, mal)).await {
        return Ok(value);
      }
    }
  };
  tokio::select! {
    result = wait => result,
    _ = cancel_rx => Err("Giriş iptal edildi.".into()),
    _ = tokio::time::sleep(Duration::from_secs(1200)) => Err("Giriş zaman aşımına uğradı.".into()),
  }
}

#[tauri::command]
pub async fn anilist_wait_token(lan: Option<bool>) -> Result<String, String> {
  wait_callback(lan, false).await
}

#[tauri::command]
pub fn anilist_cancel() {
  TV_LOGIN.lock().unwrap().take();
  if let Some((_, tx)) = pending().lock().unwrap().take() {
    let _ = tx.send(());
  }
}

#[tauri::command]
pub async fn mal_wait_code(lan: Option<bool>) -> Result<String, String> {
  wait_callback(lan, true).await
}

struct TvLogin {
  listener: TcpListener,
  state: String,
  key: [u8; 32],
  profile: String,
  service: String,
  expires: Instant,
  cancel: oneshot::Receiver<()>,
}

static TV_LOGIN: Mutex<Option<TvLogin>> = Mutex::new(None);

pub fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
  let mut bytes = [0; N];
  OsRng.try_fill_bytes(&mut bytes).map_err(|_| "Random generator unavailable".to_string())?;
  Ok(bytes)
}

#[derive(serde::Serialize)]
pub struct TvQr {
  state: String,
  key: String,
}

#[tauri::command]
pub async fn tv_login_start(profile: String, service: String) -> Result<TvQr, String> {
  if profile.is_empty() || profile.chars().count() > 256 || !matches!(service.as_str(), "anilist" | "mal") {
    return Err("Geçersiz giriş isteği.".into());
  }
  let state = URL_SAFE_NO_PAD.encode(random_bytes::<32>()?);
  let key = random_bytes::<32>()?;
  let listener = TcpListener::bind(("0.0.0.0", PORT)).await.map_err(|e| e.to_string())?;
  let (tx, cancel) = oneshot::channel();
  let mut current = TV_LOGIN.lock().unwrap();
  *pending().lock().unwrap() = Some((Some(state.clone()), tx));
  *current = Some(TvLogin {
    listener, state: state.clone(), key, profile, service, expires: Instant::now() + LOGIN_TTL, cancel,
  });
  let expiry_state = state.clone();
  tauri::async_runtime::spawn(async move {
    tokio::time::sleep(LOGIN_TTL).await;
    let mut current = TV_LOGIN.lock().unwrap();
    if current.as_ref().is_some_and(|login| login.state == expiry_state) { current.take(); }
  });
  Ok(TvQr { state, key: URL_SAFE_NO_PAD.encode(key) })
}

#[derive(serde::Deserialize)]
struct TvHandoff {
  state: String,
  profile: String,
  service: String,
  value: String,
}

fn open_tv_handoff(request: &str, body: &str, state: &str, key: &[u8; 32], profile: &str, service: &str) -> Option<String> {
  if !matches!(request, "POST /tv/complete HTTP/1.0" | "POST /tv/complete HTTP/1.1") {
    return None;
  }
  let mut posted_state = None;
  let mut ciphertext = None;
  for (name, value) in url::form_urlencoded::parse(body.as_bytes()) {
    match name.as_ref() {
      "state" if posted_state.is_none() => posted_state = Some(value),
      "ciphertext" if ciphertext.is_none() => ciphertext = Some(value),
      _ => return None,
    }
  }
  if posted_state?.as_ref() != state { return None; }
  let packet = URL_SAFE_NO_PAD.decode(ciphertext?.as_bytes()).ok()?;
  let nonce = Nonce::from_slice(packet.get(..12)?);
  let value = Aes256Gcm::new(key.into()).decrypt(nonce, packet.get(12..)?).ok()?;
  let handoff: TvHandoff = serde_json::from_slice(&value).ok()?;
  (handoff.state == state && handoff.profile == profile && handoff.service == service
    && !handoff.value.is_empty() && handoff.value.len() < 4096).then_some(handoff.value)
}

async fn verify_anilist(token: &str) -> Result<(), String> {
  let error = || "AniList hesabı doğrulanamadı.".to_string();
  let response = reqwest::Client::builder()
    .timeout(Duration::from_secs(15))
    .redirect(reqwest::redirect::Policy::none())
    .build().map_err(|_| error())?
    .post("https://graphql.anilist.co")
    .bearer_auth(token)
    .header("Content-Type", "application/json")
    .body(r#"{"query":"query { Viewer { id } }"}"#)
    .send().await.map_err(|_| error())?.error_for_status().map_err(|_| error())?;
  let data: serde_json::Value = serde_json::from_slice(&response.bytes().await.map_err(|_| error())?)
    .map_err(|_| error())?;
  data.pointer("/data/Viewer/id").and_then(serde_json::Value::as_u64).filter(|id| *id > 0)
    .map(|_| ()).ok_or_else(error)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MalExchange {
  client_id: String,
  verifier: String,
}

async fn verify_mal(code: &str, exchange: &MalExchange) -> Result<String, String> {
  let error = || "MyAnimeList account verification failed".to_string();
  let client = reqwest::Client::builder()
    .timeout(Duration::from_secs(15))
    .redirect(reqwest::redirect::Policy::none())
    .build().map_err(|_| error())?;
  let response = client.post("https://myanimelist.net/v1/oauth2/token")
    .form(&[
      ("grant_type", "authorization_code"),
      ("client_id", &exchange.client_id),
      ("code", code),
      ("code_verifier", &exchange.verifier),
      ("redirect_uri", "https://blaidq-a.github.io/anisaki/giris.html"),
    ])
    .send().await.map_err(|_| error())?.error_for_status().map_err(|_| error())?;
  let token: serde_json::Value = serde_json::from_slice(&response.bytes().await.map_err(|_| error())?)
    .map_err(|_| error())?;
  let access = token["access_token"].as_str().filter(|s| !s.is_empty()).ok_or_else(error)?;
  let refresh = token["refresh_token"].as_str().filter(|s| !s.is_empty()).ok_or_else(error)?;
  let response = client.get("https://api.myanimelist.net/v2/users/@me?fields=picture")
    .bearer_auth(access)
    .send().await.map_err(|_| error())?.error_for_status().map_err(|_| error())?;
  let account: serde_json::Value = serde_json::from_slice(&response.bytes().await.map_err(|_| error())?)
    .map_err(|_| error())?;
  let id = account["id"].as_u64().filter(|id| *id > 0).ok_or_else(error)?;
  let name = account["name"].as_str().ok_or_else(error)?;
  let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
    .map_err(|_| error())?.as_millis() as u64;
  let expires = now.saturating_add(token["expires_in"].as_u64().unwrap_or(2_592_000).saturating_mul(1000));
  Ok(serde_json::json!({
    "account": { "userId": id, "name": name, "avatar": account["picture"].as_str() },
    "token": { "access": access, "refresh": refresh, "expires": expires }
  }).to_string())
}

#[tauri::command]
pub async fn tv_login_wait(state: String, profile: String, service: String, mal: Option<MalExchange>) -> Result<String, String> {
  let TvLogin { listener, key, expires, cancel, .. } = {
    let mut current = TV_LOGIN.lock().unwrap();
    if !current.as_ref().is_some_and(|login| login.state == state && login.profile == profile && login.service == service) {
      return Err("Geçersiz TV girişi.".into());
    }
    current.take().unwrap()
  };
  let wait = async {
    loop {
      let (mut socket, _) = listener.accept().await.map_err(|e| e.to_string())?;
      let request = tokio::time::timeout(Duration::from_secs(2), read_request(&mut socket)).await;
      if let Ok(Some((line, body))) = request {
        if let Some(value) = open_tv_handoff(&line, &body, &state, &key, &profile, &service) {
          // Only one authenticated submission gets an exchange or viewer lookup.
          let verified = if expires <= Instant::now() {
            Err("TV sign-in expired".into())
          } else if let Some(exchange) = mal.as_ref().filter(|_| service == "mal") {
            verify_mal(&value, exchange).await
          } else if service == "anilist" {
            verify_anilist(&value).await.map(|_| value)
          } else {
            Err("Missing MyAnimeList exchange parameters".into())
          };
          let (status, page) = if verified.is_ok() {
            ("200 OK", "Anisaki'ye dön.")
          } else {
            ("400 Bad Request", "Giriş doğrulanamadı.")
          };
          let response = format!("HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len());
          let _ = tokio::time::timeout(Duration::from_secs(2), socket.write_all(response.as_bytes())).await;
          return verified;
        }
      }
      let _ = tokio::time::timeout(Duration::from_secs(2), socket.write_all(NOT_FOUND)).await;
    }
  };
  let result = tokio::select! {
    biased;
    _ = cancel => Err("Giriş iptal edildi.".into()),
    _ = tokio::time::sleep_until(expires.into()) => Err("Giriş zaman aşımına uğradı.".into()),
    result = wait => result,
  };
  let mut active = pending().lock().unwrap();
  if active.as_ref().and_then(|(id, _)| id.as_ref()) == Some(&state) { active.take(); }
  result
}

#[cfg(not(target_os = "android"))]
pub async fn keyring_credential_crypto(app: tauri::AppHandle, operation: String, value: String) -> Result<String, String> {
  use tauri::Manager;
  let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
  let service = app.config().identifier.clone();
  tauri::async_runtime::spawn_blocking(move || {
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let lock = std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true)
      .open(dir.join("credential-key.lock")).map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    let entry = keyring::Entry::new(&service, "credential-encryption-v1").map_err(|e| e.to_string())?;
    let secret = match entry.get_secret() {
      Ok(secret) => secret,
      Err(keyring::Error::NoEntry) if operation == "encrypt" => {
        let key = random_bytes::<32>()?;
        entry.set_secret(&key).map_err(|e| e.to_string())?;
        let secret = entry.get_secret().map_err(|e| e.to_string())?;
        if secret != key { return Err("Credential key verification failed".into()); }
        secret
      }
      Err(e) => return Err(e.to_string()),
    };
    let cipher = Aes256Gcm::new_from_slice(&secret).map_err(|_| "Invalid credential key")?;
    match operation.as_str() {
      "encrypt" => {
        let nonce = random_bytes::<12>()?;
        let ciphertext = cipher.encrypt(Nonce::from_slice(&nonce), value.as_bytes())
          .map_err(|_| "Credential encryption failed")?;
        Ok(URL_SAFE_NO_PAD.encode([nonce.as_slice(), &ciphertext].concat()))
      }
      "decrypt" => {
        let packet = URL_SAFE_NO_PAD.decode(value).map_err(|_| "Invalid credential ciphertext")?;
        let nonce = packet.get(..12).ok_or("Invalid credential nonce")?;
        let plaintext = cipher.decrypt(Nonce::from_slice(nonce), &packet[12..])
          .map_err(|_| "Credential decryption failed")?;
        String::from_utf8(plaintext).map_err(|_| "Invalid credential text".into())
      }
      _ => Err("Unknown credential operation".into()),
    }
  }).await.map_err(|e| e.to_string())?
}
