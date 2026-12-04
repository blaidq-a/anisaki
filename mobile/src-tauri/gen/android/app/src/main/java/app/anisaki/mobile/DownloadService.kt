package app.anisaki.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Self-driven foreground service keeping the app process, CPU and Wi-Fi awake while Rust downloads
 * episodes. Rust performs the actual network I/O; this service polls Rust's summary() every 2 s to
 * update the notification, renew locks, and stop itself after 10 s with no active downloads.
 */
class DownloadService : Service() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private var lastLockRenewMs = 0L
  private var idleSinceMs = 0L
  private var pollGen = 0
  private var pollExec: ScheduledExecutorService? = null
  private var pollTask: ScheduledFuture<*>? = null
  @Volatile private var isForeground = false
  private var curTitle = "Anisaki"
  private var curText = ""
  private var curProgress = -1

  private val lockTimeoutRunnable = Runnable {
    synchronized(this) {
      releaseLocksLocked()
    }
  }

  override fun onCreate() {
    super.onCreate()
    ensureChannel()
    active = this
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent == null) {
      if (!isForeground) stopSelf()
      return START_NOT_STICKY
    }
    val action = intent.action
    if (action == ACTION_STOP) {
      shutdown()
      return START_NOT_STICKY
    }
    var stopNow = false
    synchronized(this) {
      when (action) {
        ACTION_START -> {
          curTitle = intent.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotEmpty() } ?: "Anisaki"
          curText = intent.getStringExtra(EXTRA_TEXT) ?: ""
          curProgress = intent.getIntExtra(EXTRA_PROGRESS, -1)
          idleSinceMs = 0L
          pollGen++
          acquireOrRenewLocksLocked()
          if (enterForegroundLocked(buildNotification())) {
            startPollingLocked()
          } else {
            stopNow = true
          }
        }
        ACTION_UPDATE -> {
          if (!isForeground) {
            stopNow = true
          } else {
            if (intent.hasExtra(EXTRA_TITLE)) {
              curTitle = intent.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotEmpty() } ?: curTitle
            }
            if (intent.hasExtra(EXTRA_TEXT)) curText = intent.getStringExtra(EXTRA_TEXT) ?: ""
            if (intent.hasExtra(EXTRA_PROGRESS)) curProgress = intent.getIntExtra(EXTRA_PROGRESS, curProgress)
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            try {
              nm?.notify(NOTIF_ID, buildNotification())
            } catch (_: Exception) {}
          }
        }
        else -> {
          if (!isForeground) stopNow = true
        }
      }
    }
    if (stopNow) stopSelf()
    return START_NOT_STICKY
  }

  @Synchronized
  fun updateNotification(title: String?, text: String?, progress: Int?) {
    if (!title.isNullOrEmpty()) curTitle = title
    if (text != null) curText = text
    if (progress != null) curProgress = progress
    if (!isForeground) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    try {
      nm.notify(NOTIF_ID, buildNotification())
    } catch (_: Exception) {}
  }

  override fun onTimeout(startId: Int) {
    shutdown()
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    shutdown()
  }

  override fun onDestroy() {
    if (active === this) active = null
    synchronized(this) {
      pollGen++
      stopPollingLocked()
      pollExec?.shutdownNow()
      pollExec = null
      isForeground = false
      idleSinceMs = 0L
      releaseLocksLocked()
    }
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun shutdown() {
    synchronized(this) {
      pollGen++
      stopPollingLocked()
      idleSinceMs = 0L
      if (isForeground) {
        try {
          ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {}
        isForeground = false
      }
      releaseLocksLocked()
    }
    stopSelf()
  }

  private fun startPollingLocked() {
    if (pollTask != null && pollTask?.isCancelled == false) return
    if (pollExec == null || pollExec?.isShutdown == true) {
      pollExec = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "anisaki-dl-svc").apply { isDaemon = true }
      }
    }
    pollTask = pollExec?.scheduleWithFixedDelay(
      {
        try {
          pollOnce()
        } catch (_: Throwable) {}
      },
      POLL_INTERVAL_MS,
      POLL_INTERVAL_MS,
      TimeUnit.MILLISECONDS
    )
  }

  private fun stopPollingLocked() {
    pollTask?.cancel(false)
    pollTask = null
  }

  private fun pollOnce() {
    val gen: Int
    synchronized(this) {
      if (!isForeground) return
      gen = pollGen
    }
    val raw = readSummary()
    var activeCount = 0
    var title: String? = null
    var text: String? = null
    var progress: Int? = null
    var parsed = false
    if (!raw.isNullOrBlank()) {
      try {
        val obj = JSONObject(raw)
        // waitingNet-only (active == 0, waitingNet > 0) intentionally counts as idle so locks/FGS stop after 10 s
        activeCount = obj.optInt("active", 0)
        if (obj.has("title") && !obj.isNull("title")) title = obj.optString("title", "")
        if (obj.has("text") && !obj.isNull("text")) text = obj.optString("text", "")
        if (obj.has("progress") && !obj.isNull("progress")) progress = obj.optInt("progress", -1)
        parsed = true
      } catch (_: Exception) {}
    }

    val now = SystemClock.elapsedRealtime()
    var shouldStop = false
    var notif: Notification? = null
    synchronized(this) {
      if (!isForeground || gen != pollGen) return
      var changed = false
      if (parsed) {
        val nextTitle = if (!title.isNullOrEmpty()) title else curTitle
        val nextText = text ?: curText
        val nextProgress = progress ?: curProgress
        if (nextTitle != curTitle || nextText != curText || nextProgress != curProgress) {
          curTitle = nextTitle
          curText = nextText
          curProgress = nextProgress
          changed = true
        }
      }
      if (activeCount > 0) {
        idleSinceMs = 0L
        if (now - lastLockRenewMs >= LOCK_RENEW_MS || wakeLock?.isHeld != true || wifiLock?.isHeld != true) {
          acquireOrRenewLocksLocked()
        }
      } else {
        if (idleSinceMs == 0L) {
          idleSinceMs = now
        } else if (now - idleSinceMs >= IDLE_STOP_MS) {
          shouldStop = true
        }
      }
      if (changed && !shouldStop) {
        notif = buildNotification()
      }
    }

    if (shouldStop) {
      mainHandler.post {
        var doStop = false
        synchronized(this) {
          if (gen == pollGen) {
            pollGen++
            stopPollingLocked()
            idleSinceMs = 0L
            if (isForeground) {
              try {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
              } catch (_: Exception) {}
              isForeground = false
            }
            releaseLocksLocked()
            doStop = true
          }
        }
        if (doStop) stopSelf()
      }
      return
    }

    if (notif != null) {
      val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
      try {
        nm?.notify(NOTIF_ID, notif)
      } catch (_: Exception) {}
    }
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < 26) return
    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    val ch = NotificationChannel(CHANNEL_ID, "İndirmeler", NotificationManager.IMPORTANCE_LOW).apply {
      setShowBadge(false)
    }
    nm.createNotificationChannel(ch)
  }

  private fun enterForegroundLocked(notif: Notification): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      } else {
        startForeground(NOTIF_ID, notif)
      }
      isForeground = true
      true
    } catch (_: Throwable) {
      isForeground = false
      stopPollingLocked()
      releaseLocksLocked()
      false
    }
  }

  private fun buildNotification(): Notification {
    val openIntent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val pi = PendingIntent.getActivity(
      this,
      0,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val b = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle(curTitle)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setCategory(NotificationCompat.CATEGORY_PROGRESS)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .setContentIntent(pi)
    if (curText.isNotEmpty()) b.setContentText(curText)
    if (curProgress < 0) {
      b.setProgress(0, 0, true)
    } else {
      b.setProgress(100, curProgress.coerceIn(0, 100), false)
    }
    return b.build()
  }

  @Suppress("DEPRECATION")
  private fun acquireOrRenewLocksLocked() {
    if (wakeLock == null) {
      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
      wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "app.anisaki.mobile:downloads")?.apply {
        setReferenceCounted(false)
      }
    }
    try {
      wakeLock?.acquire(LOCK_TIMEOUT_MS)
    } catch (_: Exception) {}

    if (wifiLock == null) {
      val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      wifiLock = wm?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "app.anisaki.mobile:downloads")?.apply {
        setReferenceCounted(false)
      }
    }
    try {
      if (wifiLock?.isHeld == false) wifiLock?.acquire()
    } catch (_: Exception) {}

    lastLockRenewMs = SystemClock.elapsedRealtime()
    mainHandler.removeCallbacks(lockTimeoutRunnable)
    mainHandler.postDelayed(lockTimeoutRunnable, LOCK_TIMEOUT_MS)
  }

  private fun releaseLocksLocked() {
    mainHandler.removeCallbacks(lockTimeoutRunnable)
    try {
      if (wakeLock?.isHeld == true) wakeLock?.release()
    } catch (_: Exception) {}
    wakeLock = null
    try {
      if (wifiLock?.isHeld == true) wifiLock?.release()
    } catch (_: Exception) {}
    wifiLock = null
    lastLockRenewMs = 0L
  }

  companion object {
    const val CHANNEL_ID = "downloads"
    const val NOTIF_ID = 1001
    const val ACTION_START = "app.anisaki.mobile.action.DL_START"
    const val ACTION_UPDATE = "app.anisaki.mobile.action.DL_UPDATE"
    const val ACTION_STOP = "app.anisaki.mobile.action.DL_STOP"
    const val EXTRA_TITLE = "title"
    const val EXTRA_TEXT = "text"
    const val EXTRA_PROGRESS = "progress"

    private const val POLL_INTERVAL_MS = 2_000L
    private const val IDLE_STOP_MS = 10_000L
    private const val LOCK_TIMEOUT_MS = 10L * 60L * 1000L
    private const val LOCK_RENEW_MS = 4L * 60L * 1000L

    @Volatile var active: DownloadService? = null

    @JvmStatic private external fun setMetered(metered: Boolean)
    @JvmStatic private external fun summary(): String

    @JvmStatic
    internal fun reportMetered(metered: Boolean) {
      try {
        setMetered(metered)
      } catch (_: Throwable) {}
    }

    private fun readSummary(): String? = try {
      summary()
    } catch (_: Throwable) {
      null
    }

    /** Update the running service directly, or queue an UPDATE intent if it is still starting. */
    fun update(ctx: Context, title: String?, text: String?, progress: Int?) {
      val svc = active
      if (svc != null) {
        svc.updateNotification(title, text, progress)
        return
      }
      val i = Intent(ctx, DownloadService::class.java).apply {
        action = ACTION_UPDATE
        if (title != null) putExtra(EXTRA_TITLE, title)
        if (text != null) putExtra(EXTRA_TEXT, text)
        if (progress != null) putExtra(EXTRA_PROGRESS, progress)
      }
      try {
        ctx.startService(i)
      } catch (_: Exception) {}
    }
  }
}
