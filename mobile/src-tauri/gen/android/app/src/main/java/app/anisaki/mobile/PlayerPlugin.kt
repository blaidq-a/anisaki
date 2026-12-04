package app.anisaki.mobile

import android.Manifest
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The phone's players for the Rust side (lib.rs → player_call): "play" opens Anisaki's own ExoPlayer
 * (PlayerActivity) with the subtitles and OP/ED times, "open" an installed player (mpv-android, VLC,
 * MX Player). Both answer when the player closes: where it stopped, how long the video is, and what the
 * viewer asked for next ("next", "prev", "sources"). "exit" leaves the app (Back on the first page).
 */
@TauriPlugin
class PlayerPlugin(private val activity: Activity) : Plugin(activity) {
  @InvokeArg
  class CredentialArgs {
    lateinit var operation: String
    lateinit var value: String
  }

  @Command
  @Synchronized
  fun credentialCrypto(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(CredentialArgs::class.java)
      val alias = "anisaki-credential-encryption-v1"
      val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      val key = store.getKey(alias, null) as? SecretKey ?: run {
        require(args.operation == "encrypt")
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
          init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build())
        }.generateKey()
      }
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      val flags = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
      val value = when (args.operation) {
        "encrypt" -> {
          cipher.init(Cipher.ENCRYPT_MODE, key)
          check(cipher.iv.size == 12)
          Base64.encodeToString(cipher.iv + cipher.doFinal(args.value.toByteArray(Charsets.UTF_8)), flags)
        }
        "decrypt" -> {
          val packet = Base64.decode(args.value, flags)
          require(packet.size >= 28)
          cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, packet, 0, 12))
          cipher.doFinal(packet, 12, packet.size - 12).toString(Charsets.UTF_8)
        }
        else -> error("Unknown credential operation")
      }
      invoke.resolve(JSObject().apply { put("value", value) })
    } catch (_: Exception) {
      invoke.reject("Android Keystore credential operation failed")
    }
  }

  private val players = arrayOf("is.xyz.mpv", "org.videolan.vlc", "com.mxtech.videoplayer.ad", "com.mxtech.videoplayer.pro")

  private fun installed(pkg: String) = try {
    activity.packageManager.getPackageInfo(pkg, 0)
    true
  } catch (e: PackageManager.NameNotFoundException) {
    false
  }

  override fun load(webView: WebView) {
    super.load(webView)
    val appCtx = activity.applicationContext
    val cm = appCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    DownloadService.reportMetered(computeMetered(cm))
    if (cm != null && netCallbackRegistered.compareAndSet(false, true)) {
      try {
        cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
          override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            val metered = !networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            DownloadService.reportMetered(metered)
          }

          override fun onLost(network: Network) {
            val activeNet = try { cm.activeNetwork } catch (_: Exception) { null }
            val metered = if (activeNet == null || activeNet == network) true else computeMetered(cm)
            DownloadService.reportMetered(metered)
          }
        })
      } catch (_: Exception) {
        netCallbackRegistered.set(false)
      }
    }
  }

  private fun computeMetered(cm: ConnectivityManager?): Boolean {
    val caps = try {
      cm?.activeNetwork?.let { cm.getNetworkCapabilities(it) }
    } catch (_: Exception) {
      null
    }
    return if (caps != null) {
      !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    } else {
      true
    }
  }

  private fun resolveOpenUri(rawUrl: String): Pair<Uri, Boolean> {
    val parsed = Uri.parse(rawUrl)
    val scheme = parsed.scheme?.lowercase()
    if (scheme == "http" || scheme == "https") {
      return Pair(parsed, false)
    }
    val localPath = when {
      scheme == "file" -> parsed.path
      rawUrl.startsWith("/") -> rawUrl
      else -> null
    }
    if (localPath != null) {
      val downloadsRoot = File(activity.filesDir, "downloads").canonicalFile
      val target = File(localPath).canonicalFile
      if (target.path.startsWith(downloadsRoot.path + File.separator)) {
        val contentUri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", target)
        return Pair(contentUri, true)
      }
    }
    return Pair(parsed, false)
  }

  @Command
  fun open(invoke: Invoke) {
    val a = invoke.getArgs()
    val url = a.getString("url", null) ?: return invoke.reject("Video adresi yok")
    val (mediaUri, grantRead) = try {
      resolveOpenUri(url)
    } catch (e: Exception) {
      return invoke.reject("Video dosyası açılamadı: " + (e.message ?: e.javaClass.simpleName))
    }
    var intent = Intent(Intent.ACTION_VIEW)
    intent.setDataAndType(mediaUri, "video/*")
    if (grantRead) {
      intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      intent.clipData = ClipData.newRawUri(null, mediaUri)
    }
    intent.putExtra("title", a.getString("title", "Anisaki"))
    val position = a.optLong("position", 0L)
    // resume position, understood by mpv-android, VLC and MX Player
    if (position > 0) {
      intent.putExtra("position", position.toInt())
      intent.putExtra("extra_position", position)
    }
    intent.putExtra("return_result", true)
    val pkg = players.firstOrNull { installed(it) }
    if (pkg != null) {
      intent.setPackage(pkg)
    } else {
      intent = Intent.createChooser(intent, "Oynatıcı seç")
      if (grantRead) intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    try {
      startActivityForResult(invoke, intent, "played")
    } catch (e: ActivityNotFoundException) {
      invoke.reject("Telefonda video oynatıcı bulunamadı. Google Play'den mpv ya da VLC kur.")
    }
  }

  /** Everything the player needs for one episode / source, as intent extras. */
  private fun fill(intent: Intent, a: JSObject) {
    intent.putExtra("url", a.getString("url", null))
    intent.putExtra("title", a.getString("title", "Anisaki"))
    intent.putExtra("subtitle", a.getString("subtitle", null))
    intent.putExtra("message", a.getString("message", null))
    intent.putExtra("position", a.optLong("position", 0L))
    intent.putExtra("audioLang", a.getString("audioLang", null))
    intent.putExtra("subLang", a.getString("subLang", null))
    intent.putExtra("prefSubLangs", a.getString("subLangs", null))
    intent.putExtra("autoSync", a.optBoolean("autoSync", true))
    intent.putExtra("autoSkipOp", a.optBoolean("autoSkipOp", false))
    intent.putExtra("autoSkipEd", a.optBoolean("autoSkipEd", false))
    intent.putExtra("autoNext", a.optBoolean("autoNext", true))
    intent.putExtra("hasNext", a.optBoolean("hasNext", false))
    intent.putExtra("hasPrev", a.optBoolean("hasPrev", false))
    intent.putExtra("tozAuto", a.optBoolean("tozAuto", false))
    intent.putExtra("autoTranslate", a.optBoolean("autoTranslate", false))
    intent.putExtra("episode", a.optInt("episode", 0))
    val eps = a.optJSONArray("episodeList")
    if (eps != null) {
      val nums = IntArray(eps.length())
      val titles = arrayOfNulls<String>(eps.length())
      val images = arrayOfNulls<String>(eps.length())
      val fillers = BooleanArray(eps.length())
      for (i in 0 until eps.length()) {
        val o = eps.getJSONObject(i)
        nums[i] = o.optInt("number")
        titles[i] = if (o.isNull("title")) null else o.optString("title")
        images[i] = if (o.isNull("image")) null else o.optString("image")
        fillers[i] = o.optBoolean("filler", false)
      }
      intent.putExtra("epNums", nums)
      intent.putExtra("epTitles", titles)
      intent.putExtra("epImages", images)
      intent.putExtra("epFillers", fillers)
    }
    val segs = a.optJSONArray("segments")
    if (segs != null) {
      val n = segs.length()
      val st = DoubleArray(n)
      val en = DoubleArray(n)
      val kind = arrayOfNulls<String>(n)
      for (i in 0 until n) {
        val o = segs.getJSONObject(i)
        st[i] = o.optDouble("start")
        en[i] = o.optDouble("end")
        kind[i] = o.optString("kind", "op")
      }
      intent.putExtra("segStart", st)
      intent.putExtra("segEnd", en)
      intent.putExtra("segKind", kind)
    }
    val subs = a.optJSONArray("subtitles")
    if (subs != null) {
      val n = subs.length()
      val uris = arrayOfNulls<String>(n)
      val langs = arrayOfNulls<String>(n)
      val labels = arrayOfNulls<String>(n)
      val mimes = arrayOfNulls<String>(n)
      for (i in 0 until n) {
        val o = subs.getJSONObject(i)
        uris[i] = o.optString("uri")
        langs[i] = o.optString("lang", null)
        labels[i] = o.optString("label", null)
        mimes[i] = o.optString("mime", null)
      }
      intent.putExtra("subUris", uris)
      intent.putExtra("subLangs", langs)
      intent.putExtra("subLabels", labels)
      intent.putExtra("subMimes", mimes)
    }
  }

  @Command
  fun play(invoke: Invoke) {
    val intent = Intent(activity, PlayerActivity::class.java)
    fill(intent, invoke.getArgs())
    PlayerActivity.keepPage = true
    // The player is see-through to Android (so the app keeps running behind it), and then Android turns the
    // screen the way the app behind wants: the app goes landscape too while the player is open, or the
    // loading screen came up upright.
    landscape(true)
    startActivityForResult(invoke, intent, "played")
  }

  /**
   * Töz's model files ship as APK assets; ONNX Runtime needs real files, so they are copied once into the
   * app's files folder (again after an update that brings a different model). Answers with that folder.
   */
  @Command
  fun prepareToz(invoke: Invoke) {
    Thread {
      try {
        val r = JSObject()
        r.put("path", unpackToz(activity).absolutePath)
        invoke.resolve(r)
      } catch (e: Exception) {
        invoke.reject("Çeviri modeli açılamadı: " + e.message)
      }
    }.start()
  }

  companion object {
    private const val REQ_POST_NOTIFICATIONS = 2001
    private const val MAX_APK_BYTES = 300L * 1024L * 1024L
    private val netCallbackRegistered = AtomicBoolean(false)
    private val notifPermRequested = AtomicBoolean(false)
    private val apkInstallBusy = AtomicBoolean(false)

    /** Töz's files from the APK into the app's folder (once; again when the model changes). */
    @JvmStatic
    @Synchronized
    fun unpackToz(ctx: android.content.Context): java.io.File {
      val dir = java.io.File(ctx.filesDir, "toz-anime")
      for (name in listOf("tokenizer.model", "onnx/encoder_q8.onnx", "onnx/decoder_q8.onnx")) {
        val out = java.io.File(dir, name)
        val size = try { ctx.assets.openFd(name).use { it.length } } catch (e: Exception) { -1L }
        if (out.exists() && (size < 0 || out.length() == size)) continue
        out.parentFile?.mkdirs()
        val tmp = java.io.File(out.path + ".part")
        ctx.assets.open(name).use { input -> tmp.outputStream().use { input.copyTo(it, 1 shl 20) } }
        tmp.renameTo(out)
      }
      return dir
    }
  }

  /** The next episode / another source into the player that is already open. */
  @Command
  fun load(invoke: Invoke) {
    val args = invoke.getArgs()
    val intent = Intent()
    fill(intent, args)
    intent.putExtra("request", args.optInt("request"))
    val metadataOnly = args.optBoolean("metadataOnly", false)
    val p = PlayerActivity.current
    if (p == null) {
      // still opening (it was started with the waiting screen): it takes the video when it is up
      if (!PlayerActivity.keepPage) return invoke.reject("Oynatıcı kapalı")
      if (metadataOnly) {
        val pending = PlayerActivity.pending
        if (pending != null && pending.getIntExtra("request", 0) == intent.getIntExtra("request", 0)) {
          PlayerActivity.mergeMetadata(pending, intent)
        }
      } else PlayerActivity.pending = intent
      return invoke.resolve()
    }
    p.runOnUiThread {
      if (metadataOnly) p.updateMetadata(intent) else p.startMedia(intent)
      invoke.resolve()
    }
  }

  /** Waiting screen text in the open player ("3. bölüm hazırlanıyor…", "Altyazılar aranıyor…"). */
  @Command
  fun status(invoke: Invoke) {
    val a = invoke.getArgs()
    val p = PlayerActivity.current ?: return invoke.reject("Oynatıcı kapalı")
    val startupOnly = a.optBoolean("startupOnly", false)
    p.runOnUiThread {
      if (startupOnly) p.statusIfStarting(a.getString("title", null), a.getString("subtitle", null), a.getString("message", null))
      else p.status(a.getString("title", null), a.getString("subtitle", null), a.getString("message", null))
    }
    invoke.resolve()
  }

  /** What video this device can decode (hardware or software), so the app ranks sources it can play first. */
  @Command
  fun codecs(invoke: Invoke) {
    val r = JSObject()
    try {
      val list = android.media.MediaCodecList(android.media.MediaCodecList.ALL_CODECS).codecInfos.filter { !it.isEncoder }
      fun has(mime: String, profile: Int? = null) = list.any { c ->
        c.supportedTypes.any { it.equals(mime, true) } && (profile == null ||
          runCatching { c.getCapabilitiesForType(mime).profileLevels.any { it.profile == profile } }.getOrDefault(false))
      }
      r.put("hevc", has("video/hevc"))
      r.put("hevc10", has("video/hevc", android.media.MediaCodecInfo.CodecProfileLevel.HEVCProfileMain10))
      r.put("av1", has("video/av01"))
      r.put("ok", true)
    } catch (e: Throwable) {
      r.put("ok", false)
    }
    invoke.resolve(r)
  }

  /** The source list for the open player. */
  @Command
  fun sources(invoke: Invoke) {
    val list = invoke.getArgs().optJSONArray("list")
    val p = PlayerActivity.current ?: return invoke.reject("Oynatıcı kapalı")
    val n = list?.length() ?: 0
    val labels = Array(n) { list!!.getJSONObject(it).optString("label") }
    val hints = Array(n) { list!!.getJSONObject(it).optString("hint") }
    val current = invoke.getArgs().optInt("current", -1)
    p.runOnUiThread { p.showSources(labels, hints, current) }
    invoke.resolve()
  }

  /** A line for logcat from the page (timing of the source search). */
  @Command
  fun log(invoke: Invoke) {
    // the page's startup timing lines (WebView console output does not reach logcat in release builds)
    android.util.Log.i("AnisakiTiming", "[app] " + invoke.getArgs().optString("msg", "").take(300))
    invoke.resolve()
  }

  /** The app's answer to a startup stall: the torrent is still downloading, wait ms more before switching. */
  @Command
  fun watch(invoke: Invoke) {
    val ms = invoke.getArgs().optLong("ms", 12_000)
    val p = PlayerActivity.current ?: return invoke.reject("Oynatıcı kapalı")
    p.runOnUiThread { p.watch(ms) }
    invoke.resolve()
  }

  /** Close the open player (the source search failed, or the viewer chose to pick a source by hand). */
  @Command
  fun close(invoke: Invoke) {
    val p = PlayerActivity.current
    PlayerActivity.pending = null
    p?.runOnUiThread { p.finishWithResult() }
    invoke.resolve()
  }

  /**
   * One-click update: the new APK (an https address on the release host) is downloaded into a unique
   * cacheDir/update/ .part file, verified against a required SHA-256 digest, renamed to a unique .apk,
   * and opened in Android's installer. Redirect hops are restricted to GitHub's release hosts and size
   * is capped at 300 MB. The first time Android asks to allow installs from Anisaki: its settings page
   * opens instead, and the viewer tries again after allowing it.
   */
  @Command
  fun installApk(invoke: Invoke) {
    val args = invoke.getArgs()
    val url = args.getString("url", null) ?: return invoke.reject("Adres yok")
    val expectedSha = args.getString("sha256", null)?.trim()?.lowercase()
    if (expectedSha == null || !Regex("^[0-9a-f]{64}$").matches(expectedSha)) {
      return invoke.reject("Güncelleme doğrulama bilgisi eksik")
    }
    val uri = try { URI(url).normalize() } catch (e: Exception) {
      return invoke.reject("Güncelleme adresi kabul edilmedi")
    }
    val path = uri.path ?: ""
    val rawPath = uri.rawPath.orEmpty().lowercase()
    val allowed = uri.scheme == "https"
      && !path.contains("..")
      && !rawPath.contains("%2e")
      && !rawPath.contains("%2f")
      && uri.host == "github.com"
      && uri.query == null
      && path.startsWith("/blaidq-a/anisaki/releases/download/")
      && path.lowercase().endsWith(".apk")
    if (!allowed) {
      return invoke.reject("Güncelleme adresi kabul edilmedi")
    }
    if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
      activity.startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.packageName)))
      return invoke.reject("Android, Anisaki'nin güncelleme kurmasına izin istiyor: açılan sayfada izin verip tekrar dene.")
    }
    if (!apkInstallBusy.compareAndSet(false, true)) {
      return invoke.reject("Güncelleme zaten indiriliyor")
    }
    try {
      Thread {
        var partFile: File? = null
        var finalApk: File? = null
        try {
          val dir = File(activity.cacheDir, "update").apply { mkdirs() }
          dir.listFiles()?.forEach { old ->
            try {
              if (old.isFile) old.delete()
            } catch (_: Exception) {}
          }
          val token = UUID.randomUUID().toString()
          val part = File(dir, "$token.part").also { partFile = it }
          val apk = File(dir, "Anisaki-$token.apk").also { finalApk = it }
          val allowedHosts = setOf(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com"
          )
          var current = uri
          var redirects = 0
          while (true) {
            val c = URL(current.toString()).openConnection() as HttpURLConnection
            c.instanceFollowRedirects = false
            c.connectTimeout = 20000
            c.readTimeout = 60000
            val code = c.responseCode
            if (code in intArrayOf(301, 302, 303, 307, 308)) {
              val loc = c.getHeaderField("Location")
              c.disconnect()
              if (loc.isNullOrBlank()) {
                invoke.reject("Güncelleme adresi kabul edilmedi")
                return@Thread
              }
              if (++redirects > 5) {
                invoke.reject("Çok fazla yönlendirme")
                return@Thread
              }
              val next = try { current.resolve(loc) } catch (_: Exception) { null }
              val nextHost = next?.host?.lowercase()
              if (next == null || next.scheme?.lowercase() != "https" || nextHost == null || nextHost !in allowedHosts) {
                invoke.reject("Güncelleme adresi kabul edilmedi")
                return@Thread
              }
              current = next
              continue
            }
            if (code !in 200..299) {
              c.disconnect()
              invoke.reject("Güncelleme indirilemedi: HTTP $code")
              return@Thread
            }
            if (c.contentLengthLong > MAX_APK_BYTES) {
              c.disconnect()
              invoke.reject("Güncelleme dosyası çok büyük")
              return@Thread
            }
            val md = MessageDigest.getInstance("SHA-256")
            var totalBytes = 0L
            var tooLarge = false
            try {
              c.inputStream.use { input ->
                part.outputStream().use { out ->
                  val buf = ByteArray(1 shl 16)
                  while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    totalBytes += n
                    if (totalBytes > MAX_APK_BYTES) {
                      tooLarge = true
                      break
                    }
                    out.write(buf, 0, n)
                    md.update(buf, 0, n)
                  }
                }
              }
            } finally {
              c.disconnect()
            }
            if (tooLarge) {
              part.delete()
              invoke.reject("Güncelleme dosyası çok büyük")
              return@Thread
            }
            val hex = "0123456789abcdef"
            val digest = md.digest()
            val sb = StringBuilder(digest.size * 2)
            for (b in digest) {
              val v = b.toInt() and 0xff
              sb.append(hex[v ushr 4]).append(hex[v and 0x0f])
            }
            if (sb.toString() != expectedSha) {
              part.delete()
              invoke.reject("Güncelleme dosyası doğrulanamadı")
              return@Thread
            }
            if (!part.renameTo(apk)) {
              part.delete()
              apk.delete()
              invoke.reject("Güncelleme dosyası hazırlanamadı")
              return@Thread
            }
            break
          }
          val fileUri = FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", apk)
          val i = Intent(Intent.ACTION_VIEW).setDataAndType(fileUri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
          activity.startActivity(i)
          invoke.resolve()
        } catch (e: Exception) {
          partFile?.delete()
          finalApk?.delete()
          invoke.reject("Güncelleme indirilemedi: " + e.message)
        } finally {
          apkInstallBusy.set(false)
        }
      }.start()
    } catch (e: Throwable) {
      apkInstallBusy.set(false)
      invoke.reject("Güncelleme indirilemedi: " + (e.message ?: e.javaClass.simpleName))
    }
  }

  /** Start, update or stop the foreground download service that keeps the process alive. */
  @Command
  fun dlService(invoke: Invoke) {
    val a = invoke.getArgs()
    val action = a.getString("action", null)
    val title = if (a.has("title") && !a.isNull("title")) a.getString("title", null) else null
    val text = if (a.has("text") && !a.isNull("text")) a.getString("text", null) else null
    val progress = if (a.has("progress") && !a.isNull("progress")) a.optInt("progress", -1) else null
    when (action) {
      "start" -> {
        if (Build.VERSION.SDK_INT >= 33 &&
          ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
          notifPermRequested.compareAndSet(false, true)
        ) {
          try {
            ActivityCompat.requestPermissions(activity, arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIFICATIONS)
          } catch (_: Exception) {}
        }
        val intent = Intent(activity, DownloadService::class.java).apply {
          this.action = DownloadService.ACTION_START
          if (title != null) putExtra(DownloadService.EXTRA_TITLE, title)
          if (text != null) putExtra(DownloadService.EXTRA_TEXT, text)
          putExtra(DownloadService.EXTRA_PROGRESS, progress ?: -1)
        }
        try {
          ContextCompat.startForegroundService(activity, intent)
          invoke.resolve()
        } catch (e: Exception) {
          val msg = if (Build.VERSION.SDK_INT >= 31 && e is android.app.ForegroundServiceStartNotAllowedException) {
            "İndirme servisi arka planda başlatılamadı"
          } else {
            "İndirme servisi başlatılamadı: " + (e.message ?: e.javaClass.simpleName)
          }
          invoke.reject(msg)
        }
      }
      "update" -> {
        try {
          DownloadService.update(activity, title, text, progress)
        } catch (_: Exception) {}
        invoke.resolve()
      }
      "stop" -> {
        try {
          activity.stopService(Intent(activity, DownloadService::class.java))
        } catch (_: Exception) {}
        invoke.resolve()
      }
      else -> invoke.reject("Geçersiz servis komutu")
    }
  }

  /** Current network status for download scheduling: online, metered, wifi/ethernet. */
  @Command
  fun netState(invoke: Invoke) {
    val cm = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    val caps = try {
      cm?.activeNetwork?.let { cm.getNetworkCapabilities(it) }
    } catch (_: Exception) {
      null
    }
    val hasInternet = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    val online = if (Build.VERSION.SDK_INT >= 23) {
      hasInternet && caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
    } else {
      hasInternet
    }
    val wifi = caps != null && (
      caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
      caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
    )
    val metered = if (caps != null) {
      !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
    } else {
      try { cm?.isActiveNetworkMetered ?: false } catch (_: Exception) { false }
    }
    val r = JSObject()
    r.put("online", online)
    r.put("metered", metered)
    r.put("wifi", wifi)
    invoke.resolve(r)
  }

  /** A trailer straight in the YouTube app (the TV's own first), not the website. */
  @Command
  fun youtube(invoke: Invoke) {
    val id = invoke.getArgs().getString("id", null)?.takeIf { Regex("^[A-Za-z0-9_-]{6,20}$").matches(it) }
      ?: return invoke.reject("Fragman bulunamadı")
    for (pkg in listOf("com.google.android.youtube.tv", "com.google.android.youtube.googletv", "com.google.android.youtube")) {
      if (!installed(pkg)) continue
      try {
        activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("vnd.youtube:$id")).setPackage(pkg))
        return invoke.resolve()
      } catch (e: ActivityNotFoundException) { /* next */ }
    }
    try {
      activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("vnd.youtube:$id")))
      invoke.resolve()
    } catch (e: ActivityNotFoundException) {
      invoke.reject("YouTube uygulaması bulunamadı")
    }
  }

  @Command
  fun exit(invoke: Invoke) {
    invoke.resolve()
    // closed for good (not left running in the background with the torrent engine)
    activity.finishAndRemoveTask()
    android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ android.os.Process.killProcess(android.os.Process.myPid()) }, 400)
  }

  private fun num(data: Intent, key: String): Long = (data.extras?.get(key) as? Number)?.toLong() ?: 0L

  private fun landscape(on: Boolean) {
    val um = activity.getSystemService(android.content.Context.UI_MODE_SERVICE) as? android.app.UiModeManager
    if (um?.currentModeType == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION) return
    try {
      activity.requestedOrientation =
        if (on) android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE else android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    } catch (e: IllegalStateException) { /* Android 8.0 */ }
  }

  @ActivityCallback
  fun played(invoke: Invoke, result: ActivityResult) {
    landscape(false)
    val data = result.data
    var pos = 0L
    var dur = 0L
    if (data != null) {
      // Anisaki / mpv-android / MX Player: "position" + "duration"; VLC: "extra_position" + "extra_duration" (ms)
      pos = num(data, "position")
      dur = num(data, "duration")
      if (pos == 0L) pos = num(data, "extra_position")
      if (dur == 0L) dur = num(data, "extra_duration")
    }
    val r = JSObject()
    r.put("position", pos)
    r.put("duration", dur)
    r.put("player", data?.component?.packageName ?: "")
    r.put("action", data?.getStringExtra("action") ?: "")
    invoke.resolve(r)
  }
}
