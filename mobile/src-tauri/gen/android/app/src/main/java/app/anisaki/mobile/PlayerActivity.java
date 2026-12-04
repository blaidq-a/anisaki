package app.anisaki.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.TypedValue;
import android.view.ScaleGestureDetector;
import android.view.ViewConfiguration;
import android.view.KeyEvent;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.TrackGroup;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.TransferListener;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.ui.PlayerView;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Anisaki's in-app player (ExoPlayer + FFmpeg audio): own controls like the desktop player —
 * OP/ED marked on the bar with a skip button (or automatic skipping), previous / next episode,
 * speed, audio and subtitle tracks, other sources, aspect ratio, lock. On close it reports the
 * position, length and what the user asked for next ("next", "prev", "sources").
 */
public class PlayerActivity extends Activity {
    private ExoPlayer player;
    private PlayerView view;
    private View controls, lockOverlay;
    private View playBtn; // a phone's ImageButton; on TV the big play pill (a LinearLayout)
    private SeekBar seek;
    private SegmentBar segBar;
    private TextView posText, durText, qualityText, skipBtn, flash;
    // Töz live translation: the English (or unlabeled) subtitle in the file is translated line by line as it
    // shows; ExoPlayer's own subtitle view is hidden meanwhile and liveSub shows the Turkish line.
    private TextView liveSub;
    private boolean tozLive, tozAuto, tozTried, autoTranslateAllowed, refScanning, refScanDone, refClockStarted, midVerifyDone;
    private long refScanStartMs, refFirstShiftMs;
    private int refPickedIdx = -1, refStartGen;
    private final java.util.Set<String> refTriedTracks = new java.util.HashSet<>();
    private String[] extSubUris = new String[0], extSubLangs = new String[0], extSubLabels = new String[0];
    private int autoSyncRetries, tozLogCount, midRetries;
    private volatile long mediaStartedAt;
    /** Set in onDestroy: no background work is submitted and no worker result reaches the player/UI after it. */
    private volatile boolean destroyed;
    /** Bumped by startMedia: results and retries of an earlier episode/source are dropped. */
    private volatile int mediaGen;
    /** Between onPause and onResume: the startup watchdog and the IO-error reconnect wait. */
    private boolean paused;
    /** Pending IO-error reconnect (cancelled while paused, re-posted by onResume). */
    private Runnable ioRetry;
    /** Media generation of the last logged DataSource open/close (one line per media, not per retry). */
    private volatile int openLogGen = -1, closeLogGen = -1;
    private final java.util.concurrent.atomic.AtomicInteger firstBytesLogGen = new java.util.concurrent.atomic.AtomicInteger(-1);

    private void timing(String step) {
        timing(step, mediaStartedAt);
    }

    private static void timing(String step, long startedAt) {
        if (startedAt != 0) android.util.Log.i("AnisakiTiming", step + " +" + (SystemClock.elapsedRealtime() - startedAt) + "ms");
    }

    /** Worker result for the UI thread; dropped once the activity is destroyed. */
    private void postUi(Runnable r) {
        if (destroyed) return;
        ui.post(() -> { if (!destroyed) r.run(); });
    }

    /** Background work; ignored once the executor has been shut down (activity destroyed). */
    private void submit(java.util.concurrent.ExecutorService ex, Runnable r) {
        if (destroyed) return;
        try {
            ex.execute(r);
        } catch (java.util.concurrent.RejectedExecutionException ignored) {
            // shut down while the activity was closing
        }
    }

    /** Short, non-reversible tag for a URL path (the path itself may carry tokens). */
    private static String shortHash(String s) {
        return s == null ? "-" : String.format(Locale.ROOT, "%08x", s.hashCode());
    }

    private static final long TORRENT_STARTUP_GRACE_MS = 25_000;
    private static final long TORRENT_STARTUP_IDLE_MS = 10_000;
    private final Runnable startupWatchdog = this::onStartupStall;
    private volatile Uri torrentMediaUri;
    private volatile long lastMediaByteAt;
    private String startupSwitchReason;
    private int startupIoRetries;
    private boolean startupSwitchRequested;

    private long torrentStartupWaitMs() {
        if (torrentMediaUri == null) return 0;
        long now = SystemClock.elapsedRealtime();
        return Math.max(mediaStartedAt + TORRENT_STARTUP_GRACE_MS,
            lastMediaByteAt + TORRENT_STARTUP_IDLE_MS) - now;
    }

    private void onStartupStall() {
        if (firstFrame || player == null || isFinishing() || paused || startupSwitchRequested) return;
        long wait = torrentStartupWaitMs();
        if (wait > 0) {
            armWatchdog(wait);
            return;
        }
        watchdogAt = 0;
        if (startupSwitchReason != null) {
            startupSwitchRequested = true;
            timing("automatic source switch reason=" + startupSwitchReason + " bytes=" + mediaBytes);
            status(null, null, "Bu kaynak bu cihazda oynatılamıyor · başka kaynak deneniyor…");
            send("player:nextSource", "0");
        } else {
            timing("request automatic source switch check reason=startup_stall bytes=" + mediaBytes);
            send("player:stall", String.valueOf(mediaBytes));
        }
    }

    private void switchAfterStartupGrace(String reason) {
        startupSwitchReason = reason;
        armWatchdog(Math.max(0, torrentStartupWaitMs()));
    }

    private volatile long mediaBytes;
    /** The "no decoder for this video" switch went out for the current source. */
    private boolean unsupportedSent;
    /** When the startup watchdog fires (elapsedRealtime); onResume re-arms it with what is left. */
    private long watchdogAt;
    private void armWatchdog(long ms) {
        watchdogAt = SystemClock.elapsedRealtime() + ms;
        ui.removeCallbacks(startupWatchdog);
        if (!paused) ui.postDelayed(startupWatchdog, ms);
    }
    /** The app's answer to a stall: the torrent is downloading, check again in ms. */
    void watch(long ms) {
        if (firstFrame || player == null || isFinishing()) return;
        armWatchdog(Math.max(3_000, Math.min(ms, 30_000)));
    }
    /** The viewer's subtitle languages (Ayarlar → Dil) as ISO 639-2 codes; English is always among them. */
    private final java.util.Set<String> subLangs = new java.util.LinkedHashSet<>();
    /** "Diğer diller" opened in the subtitle list */
    private boolean allSubs;

    private static java.util.concurrent.ExecutorService bgExecutor(String name, int priority) {
        return java.util.concurrent.Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(() -> {
                // Stay in the foreground cgroup (nice +2..+4): THREAD_PRIORITY_BACKGROUND (+10) puts both this
                // thread and ONNX Runtime's worker threads into Android's throttled bg_non_interactive cgroup.
                android.os.Process.setThreadPriority(priority);
                r.run();
            }, name);
            t.setDaemon(true);
            return t;
        });
    }

    private static String iso3(String l) {
        if (l == null || l.isEmpty() || l.equals("und")) return "";
        try {
            return Locale.forLanguageTag(l).getISO3Language();
        } catch (Exception e) {
            return l;
        }
    }
    private final java.util.concurrent.ExecutorService tozExec = bgExecutor("anisaki-toz", android.os.Process.THREAD_PRIORITY_DEFAULT + 4);
    private final java.util.Map<String, String> tozCache = new java.util.concurrent.ConcurrentHashMap<>(); // read by Töz's thread too
    private final Runnable warmTozLater = () -> {
        if (!isFinishing() && player != null && (tozAuto || autoTranslateAllowed)) submit(tozExec, this::warmToz);
    };
    private Tracks deferredTracks;
    private final Runnable handleDeferredTracks = () -> {
        Tracks d = deferredTracks;
        deferredTracks = null;
        if (d != null && player != null && !isFinishing()) handleTracks(d);
    };
    private volatile String tozShown = "";
    // An English subtitle file from the internet is translated in the background as well (from where the
    // viewer is), so its lines are ready before they show and the bar can say how far it got.
    private String enFile, enLabel;
    private TextView tozState;
    private volatile int preDone, preTotal, tozGen;
    private volatile boolean preRunning;
    private java.io.File tozDir;
    private static native String tozTranslate(String dir, String text);
    private static native void tozWarm(String dir);
    private final Handler ui = new Handler(Looper.getMainLooper());
    private double[] segStart = new double[0], segEnd = new double[0];
    private String[] segKind = new String[0];
    private boolean autoSkipOp, autoSkipEd, autoNext, hasNext, hasPrev, locked, dragging;
    private final java.util.Set<Integer> skipped = new java.util.HashSet<>();
    private int aspect = 0;
    private String action = "";

    private int dp(float v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private static String time(long ms) {
        long s = Math.max(0, ms / 1000);
        return s >= 3600 ? String.format(Locale.US, "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60) : String.format(Locale.US, "%d:%02d", s / 60, s % 60);
    }

    private ImageButton icon(int res, int size, View.OnClickListener l) {
        ImageButton b = new ImageButton(this);
        b.setImageResource(res);
        b.setBackground(focusFrame());
        b.setScaleType(android.widget.ImageView.ScaleType.FIT_CENTER);
        b.setPadding(dp(10), dp(10), dp(10), dp(10));
        b.setLayoutParams(new LinearLayout.LayoutParams(dp(size), dp(size)));
        b.setOnClickListener(v -> { l.onClick(v); poke(); });
        return b;
    }

    /** Icon + label button of the bottom row */
    private LinearLayout action(int res, String label, View.OnClickListener l) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(10), dp(6), dp(14), dp(6));
        android.widget.ImageView i = new android.widget.ImageView(this);
        i.setImageResource(res);
        row.addView(i, new LinearLayout.LayoutParams(dp(22), dp(22)));
        TextView t = new TextView(this);
        t.setText(label);
        t.setTextColor(Color.WHITE);
        t.setTextSize(14);
        t.setPadding(dp(8), 0, 0, 0);
        row.addView(t);
        row.setOnClickListener(v -> { l.onClick(v); poke(); });
        row.setFocusable(true);
        row.setBackground(focusFrame());
        return row;
    }

    /** Clear when idle, a light rounded frame when the remote's focus is on it (TV). */
    private android.graphics.drawable.StateListDrawable focusFrame() {
        android.graphics.drawable.StateListDrawable d = new android.graphics.drawable.StateListDrawable();
        GradientDrawable f = round(0x40FFFFFF, 12);
        f.setStroke(dp(2), Color.WHITE);
        d.addState(new int[] { android.R.attr.state_focused }, f);
        d.addState(new int[] {}, new android.graphics.drawable.ColorDrawable(Color.TRANSPARENT));
        return d;
    }

    /** Android TV (remote control instead of touch) */
    private boolean tv() {
        android.app.UiModeManager m = (android.app.UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
        return (m != null && m.getCurrentModeType() == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION);
    }

    /**
     * TV remote. Controls hidden: OK plays / pauses, left / right seek 10 s, up / down bring the controls
     * up with the focus on Play. Controls shown: the arrows move between the buttons (and keep them up),
     * Back hides them first. Media keys (play/pause, rewind, fast-forward, next) work either way.
     */
    @Override public boolean dispatchKeyEvent(KeyEvent e) {
        if (player == null || locked) return super.dispatchKeyEvent(e);
        int k = e.getKeyCode();
        if (epPanel != null) {
            if (k == KeyEvent.KEYCODE_BACK) { if (e.getAction() == KeyEvent.ACTION_UP) panelBack(); return true; }
            // the arrows stay inside the panel (held down they used to slip out to Play behind it)
            int dir = k == KeyEvent.KEYCODE_DPAD_UP ? View.FOCUS_UP : k == KeyEvent.KEYCODE_DPAD_DOWN ? View.FOCUS_DOWN
                : k == KeyEvent.KEYCODE_DPAD_LEFT ? View.FOCUS_LEFT : k == KeyEvent.KEYCODE_DPAD_RIGHT ? View.FOCUS_RIGHT : 0;
            if (dir != 0) {
                if (e.getAction() == KeyEvent.ACTION_DOWN) {
                    View cur = getCurrentFocus();
                    if (cur == null || !isInside(cur, epPanel)) {
                        focusPanel(null);
                    } else {
                        View next = android.view.FocusFinder.getInstance().findNextFocus((ViewGroup) epPanel, cur, dir);
                        if (next != null) next.requestFocus();
                        else if (dir == View.FOCUS_UP || dir == View.FOCUS_DOWN) focusPanelInReadingOrder(cur, dir);
                    }
                }
                return true;
            }
            return super.dispatchKeyEvent(e);
        }
        if (errorOverlay != null && errorOverlay.getVisibility() == View.VISIBLE) {
            if (k == KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(e);
            int dir = k == KeyEvent.KEYCODE_DPAD_UP ? View.FOCUS_UP : k == KeyEvent.KEYCODE_DPAD_DOWN ? View.FOCUS_DOWN
                : k == KeyEvent.KEYCODE_DPAD_LEFT ? View.FOCUS_LEFT : k == KeyEvent.KEYCODE_DPAD_RIGHT ? View.FOCUS_RIGHT : 0;
            if (dir != 0) {
                if (e.getAction() == KeyEvent.ACTION_DOWN) {
                    View cur = getCurrentFocus();
                    if (cur == null || !isInside(cur, errorOverlay)) {
                        errorRetryBtn.requestFocus();
                    } else {
                        View next = android.view.FocusFinder.getInstance().findNextFocus(errorOverlay, cur, dir);
                        if (next != null) next.requestFocus();
                    }
                }
                return true;
            }
            if (k == KeyEvent.KEYCODE_DPAD_CENTER || k == KeyEvent.KEYCODE_ENTER) {
                View cur = getCurrentFocus();
                if (cur == null || !isInside(cur, errorOverlay)) {
                    if (e.getAction() == KeyEvent.ACTION_DOWN) errorRetryBtn.requestFocus();
                    return true;
                }
            }
            return super.dispatchKeyEvent(e);
        }
        if (loading != null && loading.getVisibility() == View.VISIBLE) {
            boolean dpadKey = k == KeyEvent.KEYCODE_DPAD_CENTER || k == KeyEvent.KEYCODE_ENTER || k == KeyEvent.KEYCODE_DPAD_LEFT
                || k == KeyEvent.KEYCODE_DPAD_RIGHT || k == KeyEvent.KEYCODE_DPAD_UP || k == KeyEvent.KEYCODE_DPAD_DOWN;
            if (!dpadKey) return super.dispatchKeyEvent(e);
            if (loadSourcesBtn != null && loadSourcesBtn.getVisibility() == View.VISIBLE) {
                if (k == KeyEvent.KEYCODE_DPAD_CENTER || k == KeyEvent.KEYCODE_ENTER) {
                    if (getCurrentFocus() != loadSourcesBtn) {
                        if (e.getAction() == KeyEvent.ACTION_DOWN) loadSourcesBtn.requestFocus();
                        return true;
                    }
                    return super.dispatchKeyEvent(e);
                }
                if (e.getAction() == KeyEvent.ACTION_DOWN) loadSourcesBtn.requestFocus();
            }
            return true;
        }
        boolean down = e.getAction() == KeyEvent.ACTION_DOWN;
        switch (k) {
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE: case KeyEvent.KEYCODE_MEDIA_PLAY: case KeyEvent.KEYCODE_MEDIA_PAUSE:
                if (down && e.getRepeatCount() == 0) {
                    if (k == KeyEvent.KEYCODE_MEDIA_PLAY) { if (player.getPlayerError() != null) togglePlay(); else player.play(); }
                    else if (k == KeyEvent.KEYCODE_MEDIA_PAUSE) player.pause();
                    else togglePlay();
                    poke();
                }
                return true;
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD: if (down) seekBy(30000); return true;
            case KeyEvent.KEYCODE_MEDIA_REWIND: if (down) seekBy(-10000); return true;
            case KeyEvent.KEYCODE_MEDIA_NEXT: if (down && hasNext) goEp(1); return true;
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS: if (down && hasPrev) goEp(-1); return true;
        }
        boolean shown = controls.getVisibility() == View.VISIBLE;
        if (k == KeyEvent.KEYCODE_BACK && shown && down) { controls.setVisibility(View.GONE); subPos(); return true; }
        if (k == KeyEvent.KEYCODE_BACK && shown) return true;
        boolean dpad = k == KeyEvent.KEYCODE_DPAD_CENTER || k == KeyEvent.KEYCODE_ENTER || k == KeyEvent.KEYCODE_DPAD_LEFT
            || k == KeyEvent.KEYCODE_DPAD_RIGHT || k == KeyEvent.KEYCODE_DPAD_UP || k == KeyEvent.KEYCODE_DPAD_DOWN;
        if (!dpad) return super.dispatchKeyEvent(e);
        boolean skipVisible = isTv && skipBtn.isShown() && !loading.isShown();
        if (!shown) {
            if (!down) return true;
            if (skipVisible && (k == KeyEvent.KEYCODE_DPAD_CENTER || k == KeyEvent.KEYCODE_ENTER)) {
                if (e.getRepeatCount() == 0) skipBtn.performClick();
                return true;
            }
            if (k == KeyEvent.KEYCODE_DPAD_LEFT) seekBy(-10000);
            else if (k == KeyEvent.KEYCODE_DPAD_RIGHT) seekBy(10000);
            else {
                if ((k == KeyEvent.KEYCODE_DPAD_CENTER || k == KeyEvent.KEYCODE_ENTER) && e.getRepeatCount() == 0) {
                    togglePlay();
                }
                poke();
                playBtn.requestFocus();
            }
            return true;
        }
        poke();
        View f = getCurrentFocus();
        // TV: UP to the skip button (or the seek bar), DOWN back, LEFT / RIGHT along the row; the seek bar keeps its arrows
        if (isTv && down && f != null) {
            boolean onRow = isInside(f, tvActRow);
            if (k == KeyEvent.KEYCODE_DPAD_UP) {
                if (f != skipBtn && skipVisible) skipBtn.requestFocus();
                else if (f != skipBtn && onRow) seek.requestFocus();
                return true;
            }
            if (k == KeyEvent.KEYCODE_DPAD_DOWN) {
                if (f == skipBtn) seek.requestFocus();
                else if (f == seek) playBtn.requestFocus();
                return true;
            }
            if (k == KeyEvent.KEYCODE_DPAD_LEFT || k == KeyEvent.KEYCODE_DPAD_RIGHT) {
                if (onRow) {
                    View next = android.view.FocusFinder.getInstance().findNextFocus(tvActRow, f, k == KeyEvent.KEYCODE_DPAD_LEFT ? View.FOCUS_LEFT : View.FOCUS_RIGHT);
                    if (next != null) next.requestFocus();
                    return true;
                }
                if (f == skipBtn) return true;
                return super.dispatchKeyEvent(e); // the seek bar: LEFT / RIGHT move it
            }
        }
        if (down && skipVisible && f != skipBtn && (k == KeyEvent.KEYCODE_DPAD_RIGHT || k == KeyEvent.KEYCODE_DPAD_DOWN)) {
            // Keep horizontal navigation within the controls until the row runs out of targets.
            if (k == KeyEvent.KEYCODE_DPAD_DOWN || f == null || !isInside(f, controls)
                || android.view.FocusFinder.getInstance().findNextFocus((ViewGroup) controls, f, View.FOCUS_RIGHT) == null) {
                skipBtn.requestFocus();
                return true;
            }
        }
        if (down && f == skipBtn && (k == KeyEvent.KEYCODE_DPAD_LEFT || k == KeyEvent.KEYCODE_DPAD_UP)) {
            (nextBtn.isShown() ? nextBtn : playBtn).requestFocus();
            return true;
        }
        if (down && (f == null || (f != skipBtn && !isInside(f, controls)))) { playBtn.requestFocus(); return true; }
        return super.dispatchKeyEvent(e);
    }

    private static boolean isInside(View v, View parent) {
        for (android.view.ViewParent p = v.getParent(); p != null; p = p.getParent()) if (p == parent) return true;
        return v == parent;
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        // landscape on phones (TV is already landscape; Android 8.0 refuses fixed orientation on translucent windows)
        if (!tv()) {
            try { setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE); } catch (IllegalStateException e) { /* Android 8.0 */ }
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // over the camera notch too (else the app behind showed through a strip at the side)
        if (android.os.Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams wl = getWindow().getAttributes();
            wl.layoutInDisplayCutoutMode = android.os.Build.VERSION.SDK_INT >= 30
                ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(wl);
        }
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WindowInsetsControllerCompat ic = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        ic.hide(WindowInsetsCompat.Type.systemBars());
        ic.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);

        current = this;
        // Android 13+ (mandatory in Android 16/17 predictive back): intercept gesture/Back so open panels and screen lock aren't bypassed
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                this::handleBack
            );
        }
        Intent in = getIntent();

        FrameLayout root = new FrameLayout(this);
        rootView = root;
        root.setBackgroundColor(Color.BLACK);
        // On Android TV, use zero-copy SurfaceView (Hardware Overlay) — TextureView saturates low-end 4K TV GPUs
        // and freezes Choreographer / system_server. On phones, TextureView avoids translucent-window black screens.
        if (tv()) {
            view = new PlayerView(this);
            view.setUseController(false);
            view.setResizeMode(AspectRatioFrameLayout.RESIZE_MODE_FIT);
        } else {
            view = (PlayerView) getLayoutInflater().inflate(R.layout.player_view, root, false);
        }
        view.setKeepScreenOn(true);
        root.addView(view, new FrameLayout.LayoutParams(-1, -1));
        if (isTv) {
            subtitleView = view.getSubtitleView();
        } else {
            if (view.getSubtitleView() != null) view.getSubtitleView().setVisibility(View.GONE);
            subtitleView = new androidx.media3.ui.SubtitleView(this);
            subtitleView.setPadding(dp(24), 0, dp(24), dp(8));
            root.addView(subtitleView, new FrameLayout.LayoutParams(-1, -1));
            androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
                androidx.core.graphics.Insets safe = insets.getInsets(
                    WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.systemBars());
                subtitleView.setPadding(safe.left + dp(24), safe.top, safe.right + dp(24), safe.bottom + dp(8));
                FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) subNotice.getLayoutParams();
                params.setMargins(safe.left + dp(12), 0, safe.right + dp(12), safe.bottom + dp(12));
                subNotice.setLayoutParams(params);
                return insets;
            });
        }
        liveSub = new TextView(this);
        liveSub.setTextColor(Color.WHITE);
        liveSub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        liveSub.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        liveSub.setGravity(Gravity.CENTER);
        liveSub.setShadowLayer(6f, 0f, 0f, Color.BLACK);
        liveSub.setPadding(dp(8), dp(2), dp(8), dp(2));
        liveSub.setVisibility(View.GONE);
        if (tv()) { // TV: the Turkish line on a soft dark backing, sized like the mockup
            liveSub.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(30));
            liveSub.setBackground(card(0xB808080B, tvPx(12), 0, 0));
            liveSub.setPadding(tvPx(22), tvPx(10), tvPx(22), tvPx(10));
        }
        FrameLayout.LayoutParams sl = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        sl.setMargins(dp(40), 0, dp(40), dp(28));
        root.addView(liveSub, sl);

        // One tap toggles controls; two on the same side start a seek sequence.
        // Hold (380 ms while playing): 2x speed while held (same as PC player), release restores previous speed.
        View touch = new View(this);
        final TextView fastBadge = new TextView(this);
        fastBadge.setText("2x ▶▶");
        fastBadge.setTextColor(Color.WHITE);
        fastBadge.setTextSize(14);
        fastBadge.setTypeface(null, android.graphics.Typeface.BOLD);
        fastBadge.setPadding(dp(14), dp(6), dp(14), dp(6));
        fastBadge.setBackground(round(0xCC000000, 999));
        fastBadge.setVisibility(View.GONE);
        FrameLayout.LayoutParams fbp = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        fbp.setMargins(0, dp(22), 0, 0);
        final boolean[] holdActive = { false };
        final boolean[] holdSwallow = { false };
        final float[] holdPrevSpeed = { 1f };
        final float[] holdDown = { 0f, 0f };
        final Runnable holdStart = () -> {
            if (locked || player == null || !player.isPlaying()) return;
            holdActive[0] = true;
            holdPrevSpeed[0] = player.getPlaybackParameters().speed;
            player.setPlaybackSpeed(2f);
            fastBadge.setVisibility(View.VISIBLE);
        };
        final Runnable holdEnd = () -> {
            ui.removeCallbacks(holdStart);
            if (!holdActive[0]) return;
            holdActive[0] = false;
            holdSwallow[0] = true;
            if (player != null) player.setPlaybackSpeed(holdPrevSpeed[0]);
            fastBadge.setVisibility(View.GONE);
        };
        final int tapSlop = ViewConfiguration.get(this).getScaledTouchSlop();
        final boolean[] tap = { false };
        final long[] downAt = { 0 };
        final Runnable singleTap = () -> {
            pendingTapSide = 0;
            if (locked) {
                lockOverlay.setVisibility(lockOverlay.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE);
            } else if (controls.getVisibility() == View.VISIBLE) {
                controls.setVisibility(View.GONE);
            } else {
                poke();
            }
        };
        ScaleGestureDetector pinch = new ScaleGestureDetector(this, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
            private float initialSpan;
            @Override public boolean onScaleBegin(ScaleGestureDetector detector) {
                initialSpan = detector.getCurrentSpan();
                return !locked && !isTv;
            }
            @Override public boolean onScale(ScaleGestureDetector detector) {
                float ratio = detector.getCurrentSpan() / initialSpan;
                if (ratio > 1.12f) setAspect(1);
                else if (ratio < 0.88f) setAspect(0);
                return true;
            }
        });
        pinch.setQuickScaleEnabled(false);
        touch.setOnTouchListener((v, e) -> {
            if (isTv) return false;
            pinch.onTouchEvent(e);
            int act = e.getActionMasked();
            if (act == MotionEvent.ACTION_DOWN) {
                tap[0] = true;
                holdSwallow[0] = false;
                downAt[0] = e.getEventTime();
                holdDown[0] = e.getX();
                holdDown[1] = e.getY();
                if (!locked && player != null && player.isPlaying()) ui.postDelayed(holdStart, 380);
            } else if (act == MotionEvent.ACTION_POINTER_DOWN) {
                tap[0] = false;
                pendingTapSide = seekTapSide = 0;
                ui.removeCallbacks(singleTap);
                holdEnd.run();
            } else if (act == MotionEvent.ACTION_MOVE) {
                if (Math.abs(e.getX() - holdDown[0]) > tapSlop || Math.abs(e.getY() - holdDown[1]) > tapSlop) {
                    tap[0] = false;
                    ui.removeCallbacks(holdStart);
                }
            } else if (act == MotionEvent.ACTION_UP || act == MotionEvent.ACTION_CANCEL) {
                holdEnd.run();
                long now = e.getEventTime();
                if (act == MotionEvent.ACTION_UP && tap[0] && !holdSwallow[0]
                        && now - downAt[0] <= ViewConfiguration.getLongPressTimeout()) {
                    int side = e.getX() >= touch.getWidth() / 2f ? 1 : -1;
                    boolean continuing = seekTapSide == side && now - seekTapAt <= SEEK_TAP_WINDOW_MS;
                    boolean doubleTap = pendingTapSide == side
                        && now - pendingTapAt <= ViewConfiguration.getDoubleTapTimeout();
                    ui.removeCallbacks(singleTap);
                    if (!locked && player != null && (continuing || doubleTap)) {
                        pendingTapSide = 0;
                        seekTap(side, now, continuing);
                    } else {
                        seekTapSide = 0;
                        pendingTapSide = side;
                        pendingTapAt = now;
                        ui.postDelayed(singleTap, ViewConfiguration.getDoubleTapTimeout());
                    }
                }
            }
            return true;
        });
        touch.setFocusable(false);
        view.setFocusable(false);
        root.addView(touch, new FrameLayout.LayoutParams(-1, -1));
        root.addView(fastBadge, fbp);

        bufSpin = new android.widget.ProgressBar(this);
        bufSpin.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(Color.WHITE));
        bufSpin.setVisibility(View.GONE);
        root.addView(bufSpin, new FrameLayout.LayoutParams(dp(44), dp(44), Gravity.CENTER));

        flash = new TextView(this);
        flash.setTextColor(Color.WHITE);
        flash.setTextSize(18);
        flash.setVisibility(View.GONE);
        flash.setPadding(dp(16), dp(8), dp(16), dp(8));
        flash.setBackground(round(0xAA000000, 12));

        controls = buildControls();
        root.addView(controls, new FrameLayout.LayoutParams(-1, -1));

        skipBtn = new TextView(this);
        skipBtn.setTextColor(Color.BLACK);
        skipBtn.setTextSize(15);
        skipBtn.setTypeface(null, android.graphics.Typeface.BOLD);
        skipBtn.setPadding(dp(18), dp(10), dp(18), dp(10));
        android.graphics.drawable.StateListDrawable skipBackground = new android.graphics.drawable.StateListDrawable();
        skipBackground.addState(new int[] { android.R.attr.state_focused }, round(0xFFFFCF66, 12));
        skipBackground.addState(new int[0], round(Color.WHITE, 12));
        skipBtn.setBackground(skipBackground);
        skipBtn.setFocusable(isTv);
        skipBtn.setVisibility(View.GONE);
        if (isTv) { // TV: a big pill, white with the accent ring while the remote is on it
            skipBtn.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(26));
            skipBtn.setTypeface(null, android.graphics.Typeface.BOLD);
            skipBtn.setTextColor(tvInk(0xFFF3F3F6));
            skipBtn.setGravity(Gravity.CENTER);
            skipBtn.setMinHeight(tvPx(76));
            skipBtn.setPadding(tvPx(36), 0, tvPx(36), 0);
            skipBtn.setBackground(tvPillBg(true));
            tvFocusScale(skipBtn);
        }
        FrameLayout.LayoutParams sp = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.END);
        sp.setMargins(0, 0, isTv ? tvPx(96) : dp(28), isTv ? tvPx(330) : dp(64));
        root.addView(skipBtn, sp);

        if (isTv) {
            tvHint = new TextView(this);
            tvHint.setText("◀ ▶ 10 sn · OK duraklat · ▼ menü");
            tvHint.setTextColor(0xFFF3F3F6);
            tvHint.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(22));
            tvHint.setTypeface(null, android.graphics.Typeface.BOLD);
            tvHint.setBackground(card(0xE00D0D12, tvPx(16), tvPx(2), 0x33F3F3F6));
            tvHint.setPadding(tvPx(26), tvPx(12), tvPx(26), tvPx(12));
            tvHint.setVisibility(View.GONE);
            FrameLayout.LayoutParams thp = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
            thp.setMargins(0, tvPx(124), 0, 0);
            root.addView(tvHint, thp);
        }

        lockOverlay = icon(R.drawable.ic_lock, 52, v -> { locked = false; lockOverlay.setVisibility(View.GONE); poke(); });
        lockOverlay.setBackground(round(0x88000000, 26));
        lockOverlay.setVisibility(View.GONE);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(dp(52), dp(52), Gravity.TOP | Gravity.END);
        lp.setMargins(0, dp(20), dp(28), 0);
        root.addView(lockOverlay, lp);
        loading = buildLoading();
        root.addView(loading, new FrameLayout.LayoutParams(-1, -1));
        errorOverlay = buildErrorCard();
        root.addView(errorOverlay, new FrameLayout.LayoutParams(-1, -1));
        root.addView(flash, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER));
        subNotice = new TextView(this);
        subNotice.setTextColor(Color.WHITE);
        subNotice.setTextSize(13);
        subNotice.setGravity(Gravity.CENTER);
        subNotice.setPadding(dp(12), dp(6), dp(12), dp(6));
        subNotice.setBackground(round(0xCC16161A, 20));
        subNotice.setVisibility(View.GONE);
        FrameLayout.LayoutParams noticeParams = new FrameLayout.LayoutParams(-2, -2,
            (isTv ? Gravity.TOP : Gravity.BOTTOM) | Gravity.CENTER_HORIZONTAL);
        noticeParams.setMargins(dp(12), isTv ? tvPx(56) : 0, dp(12), dp(12));
        root.addView(subNotice, noticeParams);
        setContentView(root);

        // Phone decoders for video; the bundled FFmpeg handles audio formats phones get wrong (EAC3, DTS…).
        // subtitles go through Anisaki's own renderer (CueRenderer): it sees the lines before their time
        DefaultRenderersFactory rf = new DefaultRenderersFactory(this) {
            @Override protected void buildTextRenderers(Context c, androidx.media3.exoplayer.text.TextOutput o, Looper l, int mode, ArrayList<androidx.media3.exoplayer.Renderer> out) {
                cueRenderer = new CueRenderer(cueListener, ui);
                out.add(cueRenderer);
            }
            // the sound as it plays, for the automatic subtitle sync (AudioTap)
            @Override protected androidx.media3.exoplayer.audio.AudioSink buildAudioSink(Context c, boolean floatOut, boolean params) {
                androidx.media3.exoplayer.audio.AudioSink s = super.buildAudioSink(c, floatOut, params);
                return s == null ? null : (audioTap = new AudioTap(s, isTv ? 120 : 200));
            }
        }.setEnableDecoderFallback(true)
            .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER);
        // The Android emulator's video decoder fails on real files: there the software decoder goes first.
        if (android.os.Build.HARDWARE.contains("ranchu") || android.os.Build.HARDWARE.contains("goldfish")) {
            rf.setMediaCodecSelector((mime, secure, tunneling) -> {
                List<androidx.media3.exoplayer.mediacodec.MediaCodecInfo> l = new ArrayList<>(androidx.media3.exoplayer.mediacodec.MediaCodecUtil.getDecoderInfos(mime, secure, tunneling));
                java.util.Collections.sort(l, (x, y) -> Boolean.compare(!x.name.startsWith("c2.android"), !y.name.startsWith("c2.android")));
                return l;
            });
        }
        // A torrent's first pieces can take a while to arrive (peers still being found): the default 8 s
        // read timeout gave up on them. One player serves every episode, so the long limit is kept for all.
        androidx.media3.datasource.DefaultHttpDataSource.Factory http = new androidx.media3.datasource.DefaultHttpDataSource.Factory()
            .setConnectTimeoutMs(30000)
            .setReadTimeoutMs(150000)
            .setAllowCrossProtocolRedirects(true);
        DefaultDataSource.Factory data = new DefaultDataSource.Factory(this, http);
        DataSource.Factory timedData = () -> {
            DataSource source = data.createDataSource();
            source.addTransferListener(new TransferListener() {
                private long bytes, startedAt;
                private int gen;
                @Override public void onTransferInitializing(DataSource source, DataSpec spec, boolean network) {
                    bytes = 0;
                    gen = mediaGen;
                    startedAt = mediaStartedAt;
                    if (openLogGen != mediaGen) { // once per media: retries and range requests stay out of the log
                        openLogGen = mediaGen;
                        timing("DataSource open position=" + spec.position + " length=" + spec.length
                            + " scheme=" + spec.uri.getScheme() + " host=" + spec.uri.getHost()
                            + " path#" + shortHash(spec.uri.getEncodedPath()), startedAt);
                    }
                }
                @Override public void onTransferStart(DataSource source, DataSpec spec, boolean network) {}
                @Override public void onBytesTransferred(DataSource source, DataSpec spec, boolean network, int count) {
                    bytes += count;
                    Uri torrentUri = torrentMediaUri;
                    if (gen == mediaGen && (torrentUri == null || torrentUri.equals(spec.uri))) {
                        mediaBytes += count;
                        if (count > 0) lastMediaByteAt = SystemClock.elapsedRealtime();
                        if (count > 0 && firstBytesLogGen.get() < gen
                            && firstBytesLogGen.getAndAccumulate(gen, Math::max) < gen) {
                            timing("DataSource first bytes generation=" + gen + " count=" + count, startedAt);
                        }
                    }
                }
                @Override public void onTransferEnd(DataSource source, DataSpec spec, boolean network) {
                    if (closeLogGen != mediaGen) {
                        closeLogGen = mediaGen;
                        timing("DataSource close position=" + spec.position + " bytes=" + bytes, startedAt);
                    }
                }
            });
            return source;
        };
        // 500 ms startup on phones and 1 s + 18-35 s lookahead on TV so CueRenderer feeds upcoming cues to
        // Töz well before they appear on screen, while keeping RAM lighter than ExoPlayer's 50 s default.
        androidx.media3.exoplayer.DefaultLoadControl loadControl = new androidx.media3.exoplayer.DefaultLoadControl.Builder()
            .setBufferDurationsMs(isTv ? 18_000 : 20_000, isTv ? 35_000 : 50_000, isTv ? 1_000 : 500, 2_000)
            .build();
        player = new ExoPlayer.Builder(this, rf)
            .setLoadControl(loadControl)
            .setMediaSourceFactory(new androidx.media3.exoplayer.source.DefaultMediaSourceFactory(timedData)
                .experimentalParseSubtitlesDuringExtraction(true))
            .build();
        view.setPlayer(player);
        applySubStyle();

        player.addListener(new Player.Listener() {
            @Override public void onTracksChanged(Tracks t) {
                timing("onTracksChanged");
                if (player == null) return;
                // A video track this device has no decoder for: move on now instead of waiting for the
                // decoder error once enough data has arrived (measured 21 s later on the TV).
                if (!firstFrame && !unsupportedSent) {
                    boolean anyVideo = false, playable = false;
                    for (Tracks.Group g : t.getGroups()) {
                        if (g.getType() != C.TRACK_TYPE_VIDEO) continue;
                        anyVideo = true;
                        for (int i = 0; i < g.length; i++) {
                            int f = g.getTrackSupport(i);
                            String mime = g.getTrackFormat(i).sampleMimeType;
                            // H.264 beyond the decoder (Hi10P, 10-bit): no phone or TV decodes it, the software one neither
                            String cs = g.getTrackFormat(i).codecs;
                            boolean hi10 = cs != null && (cs.startsWith("avc1.6E") || cs.startsWith("avc1.6e") || cs.startsWith("avc1.7A") || cs.startsWith("avc1.7a") || cs.startsWith("avc1.F4") || cs.startsWith("avc1.f4"));
                            boolean avcTooMuch = f == C.FORMAT_EXCEEDS_CAPABILITIES && "video/avc".equals(mime) && hi10;
                            android.util.Log.i("AnisakiTiming", "video track " + mime + " " + g.getTrackFormat(i).codecs + " support=" + f);
                            if (f != C.FORMAT_UNSUPPORTED_TYPE && f != C.FORMAT_UNSUPPORTED_SUBTYPE && !avcTooMuch) playable = true;
                        }
                    }
                    if (anyVideo && !playable) {
                        unsupportedSent = true;
                        switchAfterStartupGrace("unsupported_video");
                        return;
                    }
                }
                if (isTv && !firstFrame) {
                    deferredTracks = t;
                    return;
                }
                if (isTv) deferredTracks = null;
                handleTracks(t);
            }
            @Override public void onIsPlayingChanged(boolean playing) {
                if (isTv) {
                    playIcon.setImageResource(playing ? R.drawable.ic_pause : R.drawable.ic_play);
                    playLabel.setText(playing ? "Duraklat" : "Oynat");
                } else ((ImageButton) playBtn).setImageResource(playing ? R.drawable.ic_pause : R.drawable.ic_play);
                if (pausedMark != null) pausedMark.setVisibility(playing ? View.GONE : View.VISIBLE);
            }
            @Override public void onPlaybackParametersChanged(PlaybackParameters pp) {
                if (speedTag != null) speedTag.setText(speedLabel(pp.speed));
            }
            @Override public void onPositionDiscontinuity(Player.PositionInfo oldPosition,
                    Player.PositionInfo newPosition, int reason) {
                if (reason == Player.DISCONTINUITY_REASON_SEEK
                        || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) {
                    subtitleSeekPosition = newPosition.positionMs;
                    refreshCues();
                }
            }
            @Override public void onRenderedFirstFrame() {
                timing("onRenderedFirstFrame");
                renderedMediaFrame = true;
                resumeSubtitleCues();
                if (isTv && !firstFrame) afterTvFirstFrame();
                firstFrame = true;
                ui.removeCallbacks(startupWatchdog); watchdogAt = 0;
                resetLoadSourcesBtn();
                hideErrorCard();
                loading.setVisibility(View.GONE);
                setBuffering(false);
                poke();
                ui.post(PlayerActivity.this::applyLateSubtitles);
            }
            @Override public void onPlaybackStateChanged(int s) {
                if (s == Player.STATE_BUFFERING) {
                    timing("STATE_BUFFERING");
                    refreshCues();
                    if (firstFrame) setBuffering(true);
                    else loadMsg.setText("Yükleniyor…");
                } else if (s == Player.STATE_READY) {
                    timing("STATE_READY");
                    refreshCues();
                    setBuffering(false);
                    if (!firstFrame) {
                        // Fallback if a track has no video frame or surface already rendered
                        int readyGen = mediaGen;
                        ui.postDelayed(() -> {
                            if (readyGen == mediaGen && !firstFrame && player != null && player.getPlaybackState() == Player.STATE_READY) {
                                firstFrame = true;
                                if (isTv) afterTvFirstFrame();
                                ui.removeCallbacks(startupWatchdog); watchdogAt = 0;
                                resetLoadSourcesBtn();
                                hideErrorCard();
                                loading.setVisibility(View.GONE);
                                poke();
                            }
                        }, 400);
                    }
                } else if (s == Player.STATE_ENDED) {
                    setBuffering(false);
                    // the next episode opens in this same player (it was prepared near the end)
                    if (autoNext && hasNext) goEp(1);
                    else finishWithResult();
                } else {
                    setBuffering(false);
                }
            }
            @Override public void onVideoSizeChanged(androidx.media3.common.VideoSize vs) {
                int h = Math.min(vs.height, vs.width);
                String q = h >= 2000 ? "4K" : h >= 1400 ? "2K" : h >= 1000 ? "FHD" : h >= 700 ? "HD" : h > 0 ? "SD" : "";
                qualityText.setText(q);
                qualityText.setVisibility(q.isEmpty() ? View.GONE : View.VISIBLE);
                if (srcTag != null) { srcTag.setText(q); srcTag.setVisibility(q.isEmpty() ? View.GONE : View.VISIBLE); }
            }
            @Override public void onPlayerError(PlaybackException error) {
                ui.removeCallbacks(startupWatchdog); watchdogAt = 0;
                setBuffering(false);
                int ec = error.errorCode;
                boolean ioErr = ec >= 2000 && ec < 3000;
                boolean codecErr = ec == PlaybackException.ERROR_CODE_DECODER_INIT_FAILED
                    || ec == PlaybackException.ERROR_CODE_DECODING_FAILED;
                Throwable cause = error.getCause();
                String httpDetail = cause instanceof androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException
                    ? " httpStatus=" + ((androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) cause).responseCode
                    : "";
                timing("player error code=" + error.getErrorCodeName() + " firstFrame=" + firstFrame
                    + " bytes=" + mediaBytes + " cause=" + (cause == null ? "-" : cause.getClass().getSimpleName())
                    + httpDetail);
                boolean startupTorrentIo = !firstFrame && torrentMediaUri != null && ioErr;
                if (startupTorrentIo && startupIoRetries >= 2) {
                    switchAfterStartupGrace(error.getErrorCodeName());
                    return;
                }
                if (!firstFrame && !startupTorrentIo && (codecErr || ioErr)) {
                    switchAfterStartupGrace(error.getErrorCodeName());
                    return;
                }
                if (startupTorrentIo || (ioErr && firstFrame && midRetries < 2)) {
                    long at = player.getCurrentPosition();
                    boolean playWhenReady = player.getPlayWhenReady() || resumeAfterPause;
                    if (startupTorrentIo) {
                        startupIoRetries++;
                        timing("retry torrent startup I/O attempt=" + startupIoRetries);
                        armWatchdog(Math.max(1_000, torrentStartupWaitMs()));
                    } else {
                        midRetries++;
                        showFlash("Bağlantı koptu · yeniden bağlanılıyor…", 1000);
                    }
                    final int mg = mediaGen;
                    ioRetry = () -> {
                        ioRetry = null;
                        if (mg == mediaGen && !paused && player != null && !isFinishing() && player.getPlayerError() == error) {
                            player.seekTo(at);
                            player.prepare();
                            player.setPlayWhenReady(playWhenReady);
                        }
                    };
                    if (!paused) ui.postDelayed(ioRetry, 1000);
                    return;
                }
                showErrorCard(error);
            }
        });
        // Opened while the app still looks for a source: the waiting screen (already landscape, Back cancels);
        // the video comes with "load", which may even have arrived before this screen was up.
        if (in.getStringExtra("url") == null) {
            status(in.getStringExtra("title"), in.getStringExtra("subtitle"), in.getStringExtra("message") != null ? in.getStringExtra("message") : "Yükleniyor…");
            Intent p = pending;
            pending = null;
            if (p != null) startMedia(p);
        } else startMedia(in);
        ui.post(tick);
    }

    /* ---------------- one player for the whole session: episodes and sources load into it ---------------- */
    static PlayerActivity current;
    /** Set before the player starts (PlayerPlugin.play), cleared when it closes: the app page keeps running. */
    static volatile boolean keepPage;
    /** A video sent ("load") before the player had finished opening. */
    static volatile Intent pending;
    /** To the app (Rust emits it to the page): "player:episode", "player:goto", "player:progress"… */
    private static native void toApp(String ch, String json);
    private void send(String ch, String json) {
        try { toApp(ch, json); } catch (Throwable e) { /* the app is gone */ }
    }

    private FrameLayout loading, errorOverlay;
    private android.widget.ProgressBar bufSpin;
    private boolean firstFrame, resumeAfterPause;
    private TextView loadTitle, loadSub, loadMsg, t1, t2;
    private TextView loadSourcesBtn, errorReasonView, errorDetailView, errorToggleBtn, errorRetryBtn, errorSourcesBtn;
    private TextView tvHint;
    private boolean tvHintChecked;
    private int loadSourcesGen = -1;
    private final Runnable hideTvHint = () -> { if (this.tvHint != null) this.tvHint.setVisibility(View.GONE); };
    private final Runnable showLoadSources = () -> {
        if (destroyed || isFinishing() || this.loading == null || this.loading.getVisibility() != View.VISIBLE
            || this.loadSourcesBtn == null || loadSourcesGen != mediaGen) return;
        this.loadSourcesBtn.setVisibility(View.VISIBLE);
        if (this.epPanel == null && (this.errorOverlay == null || this.errorOverlay.getVisibility() != View.VISIBLE)) {
            this.loadSourcesBtn.requestFocus();
        }
    };
    private View prevBtn, nextBtn, epsBtn;
    private View pausedMark; // TV: the big pause sign in the middle while stopped
    private int episode;
    private int[] epNums = new int[0];
    private String[] epTitles = new String[0];
    /** Labels of the subtitles the app added (downloaded); the rest are the video's own. */
    private final java.util.Set<String> addedLabels = new java.util.HashSet<>();
    private String[] epImages = new String[0];
    private boolean[] epFillers = new boolean[0];
    private FrameLayout rootView;
    private View epPanel; // the episode list sliding in from the right
    private final java.util.Map<String, android.graphics.Bitmap> thumbs = new java.util.concurrent.ConcurrentHashMap<>();
    private final java.util.concurrent.ExecutorService thumbExec = java.util.concurrent.Executors.newFixedThreadPool(3);
    private boolean prefetchSent;
    /** When the last "player:progress" went to the app (the watched mark needs it while the episode plays). */
    private long lastProgressMs;

    private FrameLayout buildLoading() {
        FrameLayout f = new FrameLayout(this);
        f.setBackgroundColor(Color.BLACK);
        f.setClickable(true);
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER);
        loadTitle = new TextView(this);
        loadTitle.setTextColor(Color.WHITE);
        loadTitle.setTextSize(24);
        loadTitle.setTypeface(null, android.graphics.Typeface.BOLD);
        loadTitle.setGravity(Gravity.CENTER);
        loadSub = new TextView(this);
        loadSub.setTextColor(0xCCFFFFFF);
        loadSub.setTextSize(15);
        loadSub.setGravity(Gravity.CENTER);
        android.widget.ProgressBar pb = new android.widget.ProgressBar(this);
        pb.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(Color.WHITE));
        loadMsg = new TextView(this);
        loadMsg.setTextColor(0xCCFFFFFF);
        loadMsg.setTextSize(14);
        loadMsg.setGravity(Gravity.CENTER);
        col.addView(loadTitle);
        col.addView(loadSub);
        LinearLayout.LayoutParams pl = new LinearLayout.LayoutParams(dp(36), dp(36));
        pl.setMargins(0, dp(18), 0, dp(8));
        col.addView(pb, pl);
        col.addView(loadMsg);
        loadSourcesBtn = overlayBtn("Kaynaklar", false, v -> {
            showFlash("Kaynaklar aranıyor…", 2500);
            send("player:sourceList", "0");
        });
        loadSourcesBtn.setVisibility(View.GONE);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(-2, isTv ? tvPx(68) : -2);
        slp.setMargins(0, isTv ? tvPx(28) : dp(20), 0, 0);
        col.addView(loadSourcesBtn, slp);
        col.setClipChildren(false);
        col.setClipToPadding(false);
        f.addView(col, new FrameLayout.LayoutParams(-1, -2, Gravity.CENTER));
        View x = icon(R.drawable.ic_back, 48, v -> finishWithResult());
        if (tv()) x.setVisibility(View.GONE); // the remote's Back key does this
        FrameLayout.LayoutParams xl = new FrameLayout.LayoutParams(dp(48), dp(48), Gravity.TOP | Gravity.START);
        xl.setMargins(dp(12), dp(10), 0, 0);
        f.addView(x, xl);
        f.setVisibility(View.GONE);
        return f;
    }

    /** Focusable pill button for the loading and error overlays (TV D-pad + phone touch). */
    private TextView overlayBtn(String label, boolean primary, View.OnClickListener l) {
        TextView b = new TextView(this);
        b.setText(label);
        b.setGravity(Gravity.CENTER);
        b.setSingleLine(true);
        b.setFocusable(true);
        b.setClickable(true);
        b.setOnClickListener(l);
        if (isTv) {
            b.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(24));
            b.setTypeface(null, android.graphics.Typeface.BOLD);
            b.setTextColor(tvInk(0xFFF3F3F6));
            b.setMinHeight(tvPx(68));
            b.setPadding(tvPx(30), 0, tvPx(30), 0);
            b.setBackground(tvPillBg(primary));
            tvFocusScale(b);
        } else {
            b.setTextSize(14);
            b.setTypeface(null, android.graphics.Typeface.BOLD);
            b.setTextColor(primary ? Color.BLACK : Color.WHITE);
            b.setPadding(dp(20), dp(11), dp(20), dp(11));
            android.graphics.drawable.StateListDrawable bg = new android.graphics.drawable.StateListDrawable();
            GradientDrawable focused = round(primary ? 0xFFFFCF66 : 0x40FFFFFF, 12);
            focused.setStroke(dp(2), Color.WHITE);
            bg.addState(new int[] { android.R.attr.state_focused }, focused);
            bg.addState(new int[] { android.R.attr.state_pressed }, round(primary ? 0xDDFFFFFF : 0x33FFFFFF, 12));
            bg.addState(new int[] {}, primary ? round(Color.WHITE, 12) : card(0x26FFFFFF, dp(12), dp(1), 0x40FFFFFF));
            b.setBackground(bg);
        }
        return b;
    }

    private static String errorReason(int ec) {
        if (ec == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT
            || ec == PlaybackException.ERROR_CODE_TIMEOUT) {
            return "Bağlantının süresi doldu";
        }
        if (ec >= 2000 && ec < 3000) return "Bağlantı koptu";
        if (ec >= 3000 && ec < 6000) return "Bu cihazda çözülemedi";
        return "Oynatma başlatılamadı";
    }

    private FrameLayout buildErrorCard() {
        FrameLayout f = new FrameLayout(this);
        f.setBackgroundColor(0xE608080B);
        f.setClickable(true);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_HORIZONTAL);
        box.setBackground(card(0xF514141A, isTv ? tvPx(24) : dp(16), isTv ? tvPx(2) : dp(1), 0x26FFFFFF));
        int padH = isTv ? tvPx(44) : dp(24);
        int padV = isTv ? tvPx(36) : dp(22);
        box.setPadding(padH, padV, padH, padV);

        TextView title = new TextView(this);
        title.setText("Bu kaynak oynatılamadı");
        title.setTextColor(Color.WHITE);
        if (isTv) title.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(34));
        else title.setTextSize(20);
        title.setTypeface(null, android.graphics.Typeface.BOLD);
        title.setGravity(Gravity.CENTER);
        box.addView(title);

        errorReasonView = new TextView(this);
        errorReasonView.setTextColor(0xCCFFFFFF);
        if (isTv) errorReasonView.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(24));
        else errorReasonView.setTextSize(14);
        errorReasonView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(-2, -2);
        rlp.setMargins(0, isTv ? tvPx(10) : dp(6), 0, isTv ? tvPx(28) : dp(18));
        box.addView(errorReasonView, rlp);

        LinearLayout btnRow = new LinearLayout(this);
        btnRow.setOrientation(LinearLayout.HORIZONTAL);
        btnRow.setGravity(Gravity.CENTER);
        btnRow.setClipChildren(false);
        btnRow.setClipToPadding(false);
        errorRetryBtn = overlayBtn("Tekrar dene", true, v -> {
            hideErrorCard();
            if (player != null) {
                if (!firstFrame) status(null, null, "Yükleniyor…");
                else setBuffering(true);
                long at = Math.max(0, player.getCurrentPosition());
                player.seekTo(at);
                player.prepare();
                player.play();
            }
        });
        errorSourcesBtn = overlayBtn("Başka kaynak seç", false, v -> {
            showFlash("Kaynaklar aranıyor…", 2500);
            send("player:sourceList", "0");
        });
        LinearLayout.LayoutParams bl1 = new LinearLayout.LayoutParams(-2, isTv ? tvPx(68) : -2);
        bl1.setMargins(0, 0, isTv ? tvPx(20) : dp(12), 0);
        btnRow.addView(errorRetryBtn, bl1);
        btnRow.addView(errorSourcesBtn, new LinearLayout.LayoutParams(-2, isTv ? tvPx(68) : -2));
        box.addView(btnRow);

        errorToggleBtn = new TextView(this);
        errorToggleBtn.setText("Teknik ayrıntılar ▾");
        errorToggleBtn.setTextColor(0x99FFFFFF);
        if (isTv) errorToggleBtn.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(20));
        else errorToggleBtn.setTextSize(12.5f);
        errorToggleBtn.setPadding(isTv ? tvPx(18) : dp(12), isTv ? tvPx(10) : dp(6), isTv ? tvPx(18) : dp(12), isTv ? tvPx(10) : dp(6));
        errorToggleBtn.setBackground(focusFrame());
        errorToggleBtn.setFocusable(true);
        errorToggleBtn.setClickable(true);
        errorToggleBtn.setOnClickListener(v -> {
            boolean show = errorDetailView.getVisibility() != View.VISIBLE;
            errorDetailView.setVisibility(show ? View.VISIBLE : View.GONE);
            errorToggleBtn.setText(show ? "Teknik ayrıntılar ▴" : "Teknik ayrıntılar ▾");
        });
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(-2, -2);
        tlp.setMargins(0, isTv ? tvPx(22) : dp(14), 0, 0);
        box.addView(errorToggleBtn, tlp);

        errorDetailView = new TextView(this);
        errorDetailView.setTextColor(0xB3FFFFFF);
        if (isTv) errorDetailView.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(18));
        else errorDetailView.setTextSize(12);
        errorDetailView.setTypeface(android.graphics.Typeface.MONOSPACE);
        errorDetailView.setGravity(Gravity.CENTER);
        errorDetailView.setVisibility(View.GONE);
        LinearLayout.LayoutParams dlp = new LinearLayout.LayoutParams(-2, -2);
        dlp.setMargins(0, isTv ? tvPx(8) : dp(6), 0, 0);
        box.addView(errorDetailView, dlp);

        box.setClipChildren(false);
        box.setClipToPadding(false);
        int screenW = getResources().getDisplayMetrics().widthPixels;
        int cardW = isTv ? Math.min(tvPx(780), screenW - tvPx(160)) : Math.min(dp(440), screenW - dp(48));
        f.addView(box, new FrameLayout.LayoutParams(cardW, -2, Gravity.CENTER));

        View x = icon(R.drawable.ic_back, 48, v -> finishWithResult());
        if (isTv) x.setVisibility(View.GONE);
        else x.setFocusable(false);
        FrameLayout.LayoutParams xl = new FrameLayout.LayoutParams(dp(48), dp(48), Gravity.TOP | Gravity.START);
        xl.setMargins(dp(12), dp(10), 0, 0);
        f.addView(x, xl);

        f.setVisibility(View.GONE);
        return f;
    }

    private void showErrorCard(PlaybackException error) {
        resetLoadSourcesBtn();
        loading.setVisibility(View.GONE);
        controls.setVisibility(View.GONE);
        ui.removeCallbacks(hide);
        if (locked) {
            locked = false;
            if (lockOverlay != null) lockOverlay.setVisibility(View.GONE);
        }
        errorReasonView.setText(errorReason(error.errorCode));
        errorDetailView.setText(error.getErrorCodeName());
        errorDetailView.setVisibility(View.GONE);
        errorToggleBtn.setText("Teknik ayrıntılar ▾");
        errorOverlay.setVisibility(View.VISIBLE);
        errorRetryBtn.post(() -> {
            if (errorOverlay != null && errorOverlay.getVisibility() == View.VISIBLE && epPanel == null) {
                errorRetryBtn.requestFocus();
            }
        });
    }

    private void hideErrorCard() {
        if (errorOverlay != null) errorOverlay.setVisibility(View.GONE);
    }

    private void resetLoadSourcesBtn() {
        ui.removeCallbacks(showLoadSources);
        loadSourcesGen = -1;
        if (loadSourcesBtn != null) loadSourcesBtn.setVisibility(View.GONE);
    }

    /** The waiting screen between episodes / sources (landscape, inside the player). */
    /** A status that only matters while the video has not started (an automatic source switch in progress). */
    void statusIfStarting(String title, String sub, String msg) {
        if (!firstFrame) status(title, sub, msg);
    }

    void status(String title, String sub, String msg) {
        hideErrorCard();
        if (title != null) loadTitle.setText(title);
        if (sub != null) loadSub.setText(sub);
        loadMsg.setText(msg != null ? msg : "Yükleniyor…");
        loading.setVisibility(View.VISIBLE);
        controls.setVisibility(View.GONE);
        if (loadSourcesGen != mediaGen) {
            loadSourcesGen = mediaGen;
            if (loadSourcesBtn != null) loadSourcesBtn.setVisibility(View.GONE);
            ui.removeCallbacks(showLoadSources);
            ui.postDelayed(showLoadSources, 8000);
        }
    }

    private void setBuffering(boolean on) {
        if (bufSpin != null) bufSpin.setVisibility(on ? View.VISIBLE : View.GONE);
        // Hide the center Play/Pause button on phones while buffering so the spinner never overlaps the triangle
        if (playBtn != null && !isTv) playBtn.setVisibility(on ? View.INVISIBLE : View.VISIBLE);
    }

    private void handleTracks(Tracks t) {
        // Wait until the video container's own tracks are parsed (not just the local external subtitle files)
        // so embedded dialogue/Turkish tracks are visible before ref-scan or Töz picks a track.
        boolean containerReady = player.getPlaybackState() == Player.STATE_READY;
        if (!containerReady) {
            for (Tracks.Group g : t.getGroups()) if (g.getType() == C.TRACK_TYPE_VIDEO) { containerReady = true; break; }
        }
        if (!containerReady || userPickedSub) return;
        if (embeddedMainSub(t, true)) return;
        // When main-language subtitles were downloaded and the MKV has an embedded
        // dialogue subtitle, briefly read the embedded cues (~2-4 s) to align all candidates in ~3 ms.
        if (!refScanDone && !refScanning && !syncing && !autoSyncDone && !mainSubRejected && !tozLive && hasExternalMainSub()) {
            if (startNextRefTrack(t)) return;
        }
        if (!hasExternalMainSub()) tryAutomaticTranslation(t);
    }

    private boolean tryAutomaticTranslation(Tracks tracks) {
        if (!"tur".equals(mainSubLang) || (!tozAuto && !autoTranslateAllowed)
            || tozTried || tozLive || userPickedSub) return false;
        int[] ai = aiTrack(tracks);
        if (ai == null) return false;
        tozTried = true;
        startToz(tracks.getGroups().get(ai[0]).getMediaTrackGroup(), ai[1]);
        return true;
    }

    /** TV: the deferred subtitle / Töz work starts a few seconds after the picture is up. */
    private void afterTvFirstFrame() {
        ui.postDelayed(handleDeferredTracks, 3000);
        if (tozAuto || autoTranslateAllowed) ui.postDelayed(warmTozLater, 6000);
    }

    private void warmToz() {
        try {
            if (tozDir == null) tozDir = PlayerPlugin.unpackToz(this);
            tozWarm(tozDir.getAbsolutePath());
        } catch (Throwable ignored) {}
    }

    private int playbackRequest;
    private boolean renderedMediaFrame;
    private long subtitleSeekPosition = C.TIME_UNSET;

    private void resumeSubtitleCues() {
        subtitleSeekPosition = C.TIME_UNSET;
        if (cueRenderer != null) cuesNow = cueRenderer.currentCues();
        refreshCues();
    }
    private Intent lateSubtitles;
    private String mainSubLang = "tur";
    private boolean mainSubRejected;

    static void mergeMetadata(Intent target, Intent update) {
        if (update.hasExtra("segStart")) {
            target.putExtra("segStart", update.getDoubleArrayExtra("segStart"));
            target.putExtra("segEnd", update.getDoubleArrayExtra("segEnd"));
            target.putExtra("segKind", update.getStringArrayExtra("segKind"));
        }
        if (update.hasExtra("subUris")) {
            for (String key : new String[] {"subUris", "subLangs", "subLabels", "subMimes"}) {
                target.putExtra(key, update.getStringArrayExtra(key));
            }
            target.putExtra("subLang", update.getStringExtra("subLang"));
            target.putExtra("tozAuto", update.getBooleanExtra("tozAuto", false));
        }
    }

    void updateMetadata(Intent update) {
        if (playbackRequest != update.getIntExtra("request", 0) || isFinishing()) return;
        if (update.hasExtra("segStart")) {
            segStart = update.getDoubleArrayExtra("segStart");
            segEnd = update.getDoubleArrayExtra("segEnd");
            segKind = update.getStringArrayExtra("segKind");
            segBar.invalidate();
        }
        if (update.hasExtra("subUris")) {
            lateSubtitles = update;
            applyLateSubtitles();
        }
    }

    private void applyLateSubtitles() {
        if (lateSubtitles == null || !renderedMediaFrame || paused || destroyed || isFinishing()) return;
        if (userPickedSub) {
            lateSubtitles = null;
            return;
        }
        // CueRenderer gets side-loaded tracks from Media3. A new MediaItem is needed to expose them.
        Intent update = lateSubtitles;
        update.putExtra("position", player.getCurrentPosition());
        update.putExtra("segStart", segStart);
        update.putExtra("segEnd", segEnd);
        update.putExtra("segKind", segKind);
        boolean playing = player.getPlayWhenReady();
        startMedia(update, playing);
    }

    /** A new episode or source: same player, new video, subtitles and OP/ED times. */
    void startMedia(Intent in) {
        startMedia(in, true);
    }

    private void startMedia(Intent in, boolean playWhenReady) {
        playbackRequest = in.getIntExtra("request", 0);
        renderedMediaFrame = false;
        subtitleSeekPosition = C.TIME_UNSET;
        refreshCues();
        lateSubtitles = null;
        mediaGen++; // results and retries of the previous episode/source are dropped from now on
        mediaBytes = 0;
        lastMediaByteAt = 0;
        unsupportedSent = false;
        startupSwitchReason = null;
        startupSwitchRequested = false;
        startupIoRetries = 0;
        hideErrorCard();
        resetLoadSourcesBtn();
        cancelSubtitleSync();
        alignedSubLabel = null;
        pendingTapSide = seekTapSide = 0;
        ui.removeCallbacks(fadeSubNotice);
        subNotice.animate().cancel();
        subNotice.setVisibility(View.GONE);
        if (ioRetry != null) { ui.removeCallbacks(ioRetry); ioRetry = null; }
        mediaStartedAt = SystemClock.elapsedRealtime();
        String url = in.getStringExtra("url");
        Uri uri = url == null ? Uri.EMPTY : Uri.parse(url);
        String path = uri.getPath();
        torrentMediaUri = "http".equals(uri.getScheme()) && "127.0.0.1".equals(uri.getHost())
            && path != null && path.startsWith("/t/") ? uri : null;
        timing("startMedia scheme=" + uri.getScheme() + " host=" + uri.getHost());
        skipBtn.setVisibility(View.GONE);
        ui.removeCallbacks(warmTozLater);
        ui.removeCallbacks(handleDeferredTracks);
        deferredTracks = null;
        if (isTv) firstFrame = false;
        midRetries = 0;
        mediaUrl = url;
        // Ayarlar → Dil ve altyazı → "Altyazıyı sesle otomatik eşitle" (on unless turned off)
        autoSyncEnabled = in.getBooleanExtra("autoSync", true);
        autoSyncDone = !autoSyncEnabled;
        autoSyncRetries = 0;
        tozLogCount = 0;
        refScanning = false;
        refScanDone = false;
        refClockStarted = false;
        midVerifyDone = false;
        refPickedIdx = -1;
        refFirstShiftMs = 0;
        refStartGen = 0;
        refTriedTracks.clear();
        userPickedSub = false;
        mainSubRejected = false;
        syncTried.clear();
        String title = in.getStringExtra("title");
        String subtitle = in.getStringExtra("subtitle");
        long position = in.getLongExtra("position", 0);
        autoSkipOp = in.getBooleanExtra("autoSkipOp", false);
        autoSkipEd = in.getBooleanExtra("autoSkipEd", false);
        autoNext = in.getBooleanExtra("autoNext", true);
        tozAuto = in.getBooleanExtra("tozAuto", false);
        autoTranslateAllowed = in.getBooleanExtra("autoTranslate", tozAuto);
        hasNext = in.getBooleanExtra("hasNext", false);
        hasPrev = in.getBooleanExtra("hasPrev", false);
        int prevEp = episode;
        episode = in.getIntExtra("episode", 0);
        armWatchdog(torrentMediaUri != null ? TORRENT_STARTUP_GRACE_MS : 15_000);
        if (in.getIntArrayExtra("epNums") != null) {
            epNums = in.getIntArrayExtra("epNums");
            epTitles = in.getStringArrayExtra("epTitles");
            epImages = in.getStringArrayExtra("epImages") != null ? in.getStringArrayExtra("epImages") : new String[0];
            epFillers = in.getBooleanArrayExtra("epFillers") != null ? in.getBooleanArrayExtra("epFillers") : new boolean[0];
        }
        segStart = in.getDoubleArrayExtra("segStart") != null ? in.getDoubleArrayExtra("segStart") : new double[0];
        segEnd = in.getDoubleArrayExtra("segEnd") != null ? in.getDoubleArrayExtra("segEnd") : new double[0];
        segKind = in.getStringArrayExtra("segKind") != null ? in.getStringArrayExtra("segKind") : new String[0];
        skipped.clear();
        prefetchSent = false;
        action = "";
        // subtitles of the previous episode / source
        stopToz();
        tozTried = false;
        preRunning = false;
        tozCache.clear();
        aheadLines.clear();
        cuesNow = new ArrayList<>();
        enFile = null;
        enLabel = null;
        t1.setText(title);
        t2.setText(subtitle != null ? subtitle : "");
        t2.setVisibility(subtitle != null ? View.VISIBLE : View.GONE);
        // on a phone the gap keeps Play in the middle
        prevBtn.setVisibility(hasPrev ? View.VISIBLE : isTv ? View.GONE : View.INVISIBLE);
        nextBtn.setVisibility(hasNext ? View.VISIBLE : isTv ? View.GONE : View.INVISIBLE);
        epsBtn.setVisibility(epNums.length > 1 ? View.VISIBLE : View.GONE);

        TrackSelectionParameters.Builder tp = player.getTrackSelectionParameters().buildUpon().clearOverrides().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false);
        String audioLang = in.getStringExtra("audioLang");
        String subLang = in.getStringExtra("subLang");
        mainSubLang = subLang == null || subLang.trim().isEmpty() ? "tur" : iso3(subLang.trim());
        subLangs.clear();
        List<String> prefTextLangs = new ArrayList<>();
        if (subLang != null && !subLang.trim().isEmpty()) {
            prefTextLangs.add(subLang.trim());
            subLangs.add(iso3(subLang.trim()));
        }
        String sl = in.getStringExtra("prefSubLangs");
        if (sl != null) for (String l : sl.split(",")) {
            String lt = l.trim();
            if (lt.isEmpty()) continue;
            if (!prefTextLangs.contains(lt)) prefTextLangs.add(lt);
            subLangs.add(iso3(lt));
        }
        if (!prefTextLangs.contains("en")) prefTextLangs.add("en");
        subLangs.add("eng");
        allSubs = false;
        subDelayMs = 0;
        if (cueRenderer != null) cueRenderer.delayUs = 0;
        if (audioLang != null) tp.setPreferredAudioLanguage(audioLang);
        tp.setPreferredTextLanguages(prefTextLangs.toArray(new String[0])).setSelectUndeterminedTextLanguage(true);
        player.setTrackSelectionParameters(tp.build());

        List<MediaItem.SubtitleConfiguration> subs = new ArrayList<>();
        String[] uris = in.getStringArrayExtra("subUris");
        String[] langs = in.getStringArrayExtra("subLangs"), lbs = in.getStringArrayExtra("subLabels"), mimes = in.getStringArrayExtra("subMimes");
        extSubUris = uris != null ? uris : new String[0];
        extSubLangs = langs != null ? langs : new String[0];
        extSubLabels = lbs != null ? lbs : new String[0];
        addedLabels.clear();
        if (lbs != null) for (String l : lbs) if (l != null) addedLabels.add(l);
        if (uris != null) {
            String[] labels = lbs;
            for (int i = 0; i < uris.length; i++) {
                if (enFile == null && langs != null && langs[i] != null && langs[i].startsWith("en")) {
                    enFile = uris[i];
                    enLabel = labels != null ? labels[i] : null;
                }
                subs.add(new MediaItem.SubtitleConfiguration.Builder(Uri.parse(uris[i]))
                    .setMimeType(mimes != null && mimes[i] != null ? mimes[i] : MimeTypes.APPLICATION_SUBRIP)
                    .setLanguage(langs != null ? langs[i] : null)
                    .setLabel(labels != null ? labels[i] : null)
                    .setSelectionFlags(i == 0 ? C.SELECTION_FLAG_DEFAULT : 0)
                    .build());
            }
        }
        firstFrame = false;
        // no progress for the new video until the app has its position (the one before is sent on switch)
        lastProgressMs = android.os.SystemClock.elapsedRealtime();
        bufSpin.setVisibility(View.GONE);
        status(title, subtitle, "Yükleniyor…");
        // Release the previous episode's hardware MediaCodec cleanly before initializing the next stream (TVs often allow only 1 HW instance)
        player.stop();
        player.clearMediaItems();
        player.setMediaItem(new MediaItem.Builder().setUri(Uri.parse(url)).setSubtitleConfigurations(subs).build(), position);
        player.prepare();
        player.setPlayWhenReady(playWhenReady);
        if (!isTv && (tozAuto || autoTranslateAllowed)) submit(tozExec, this::warmToz);
    }

    /** Previous / next episode: the app finds it while this player shows the waiting screen. */
    private void goEp(int d) {
        playbackRequest = 0;
        lateSubtitles = null;
        sendProgress();
        player.pause();
        int n = episode + d;
        status(null, n > 0 ? n + ". bölüm" : null, "Yükleniyor…");
        send("player:episode", String.valueOf(d));
    }

    private void sendProgress() {
        long dur = player.getDuration();
        send("player:progress", "{\"position\":" + player.getCurrentPosition() + ",\"duration\":" + (dur == C.TIME_UNSET ? 0 : dur) + "}");
    }

    /**
     * Episodes: a dark panel from the right (like a streaming app) with each episode's picture, number and
     * name; the one playing is marked. Remote: up / down move, OK plays, Back closes. Touch: tap a row,
     * tap outside to close.
     */
    private void episodesDialog() {
        LinearLayout list = openPanel("Bölümler", t1 != null ? String.valueOf(t1.getText()) : null);
        View current = null;
        for (int i = 0; i < epNums.length; i++) {
            View row = episodeRow(i);
            list.addView(row);
            if (epNums[i] == episode) current = row;
        }
        focusPanel(current);
    }

    private android.widget.ScrollView panelScroll;
    private LinearLayout panelList;

    /**
     * A dark panel from the right like a streaming app's (episodes, audio and subtitles, speed, sources):
     * up / down move, OK picks, Back or a tap outside closes. Answers the list to fill.
     */
    private LinearLayout openPanel(String title, String sub) { return openPanel(title, sub, false); }

    private LinearLayout openPanel(String title, String sub, boolean wide) {
        if (epPanel != null) rootView.removeView(epPanel);
        backTo = null;
        controls.setVisibility(View.GONE);
        FrameLayout shade = new FrameLayout(this);
        shade.setBackgroundColor(0x99000000);
        shade.setOnClickListener(v -> closeEpisodes());
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackground(new GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, new int[] { 0xF0141418, 0xFA0E0E11 }));
        panel.setClickable(true);
        panel.setPadding(dp(isTv ? 28 : 18), dp(isTv ? 28 : 16), dp(isTv ? 28 : 18), 0);
        TextView h = new TextView(this);
        h.setText(title);
        h.setTextColor(Color.WHITE);
        h.setTextSize(isTv ? 22 : 19);
        h.setTypeface(null, android.graphics.Typeface.BOLD);
        panel.addView(h);
        TextView st = new TextView(this);
        st.setText(sub != null ? sub : "");
        st.setTextColor(0x99FFFFFF);
        st.setTextSize(13);
        st.setSingleLine(true);
        st.setEllipsize(android.text.TextUtils.TruncateAt.END);
        st.setPadding(0, dp(2), 0, dp(14));
        if (sub != null && !sub.isEmpty()) panel.addView(st);
        else h.setPadding(0, 0, 0, dp(14));
        android.widget.ScrollView sc = new android.widget.ScrollView(this);
        sc.setVerticalScrollBarEnabled(false);
        sc.setClipToPadding(false);
        sc.setPadding(0, 0, 0, dp(24));
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        list.setPadding(dp(4), dp(4), dp(4), dp(4)); // room for the focus frame at the edges
        list.setClipToPadding(false);
        sc.addView(list);
        panel.addView(sc, new LinearLayout.LayoutParams(-1, 0, 1));
        int screen = getResources().getDisplayMetrics().widthPixels;
        int w = wide ? Math.min(dp(isTv ? 720 : 640), (int) (screen * 0.8f)) : Math.min(dp(isTv ? 460 : 400), (int) (screen * 0.6f));
        shade.addView(panel, new FrameLayout.LayoutParams(w, -1, Gravity.END));
        epPanel = shade;
        panelScroll = sc;
        panelList = list;
        rootView.addView(shade, new FrameLayout.LayoutParams(-1, -1));
        panel.setTranslationX(w);
        panel.animate().translationX(0).setDuration(220).start();
        return list;
    }

    /** Start the remote on this row (the one in use), scrolled into view; else on the first one. */
    private void focusPanel(View row) {
        final android.widget.ScrollView sc = panelScroll;
        final LinearLayout list = panelList;
        sc.post(() -> {
            View r = row != null ? row : firstFocusable(list);
            if (r == null) return;
            // where the row is in the whole list (it may sit inside a column): scrolled only when it is out of sight
            int top = 0;
            for (View v = r; v != null && v != list; v = (View) v.getParent()) top += v.getTop();
            if (top + r.getHeight() > sc.getHeight() - dp(24)) sc.scrollTo(0, Math.max(0, top - dp(80)));
            r.requestFocus();
        });
    }

    private static View firstFocusable(View v) {
        if (v.getVisibility() != View.VISIBLE) return null;
        if (v.isFocusable()) return v;
        if (v instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) v;
            for (int i = 0; i < group.getChildCount(); i++) {
                View child = firstFocusable(group.getChildAt(i));
                if (child != null) return child;
            }
        }
        return null;
    }

    private static void collectFocusablePositions(View v, List<View> views, java.util.Map<View, int[]> positions) {
        if (v.getVisibility() != View.VISIBLE) return;
        // a ScrollView is focusable too, but only as the frame of its rows: skip it, like FocusFinder does
        if (v.isFocusable() && !(v instanceof android.widget.ScrollView) && v.getWidth() > 0 && v.getHeight() > 0) {
            int[] location = new int[2];
            v.getLocationOnScreen(location);
            positions.put(v, location);
            views.add(v);
        }
        if (v instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) v;
            for (int i = 0; i < group.getChildCount(); i++) {
                collectFocusablePositions(group.getChildAt(i), views, positions);
            }
        }
    }

    private static int compareReadingOrder(int[] a, int[] b) {
        int top = Integer.compare(a[1], b[1]);
        return top != 0 ? top : Integer.compare(a[0], b[0]);
    }

    private void focusPanelInReadingOrder(View cur, int dir) {
        List<View> views = new ArrayList<>();
        java.util.Map<View, int[]> positions = new java.util.HashMap<>();
        ViewGroup panel = (ViewGroup) epPanel;
        for (int i = 0; i < panel.getChildCount(); i++) {
            collectFocusablePositions(panel.getChildAt(i), views, positions);
        }
        views.sort((a, b) -> compareReadingOrder(positions.get(a), positions.get(b)));
        int[] current = new int[2];
        cur.getLocationOnScreen(current);
        boolean down = dir == View.FOCUS_DOWN;
        for (int i = down ? 0 : views.size() - 1; i >= 0 && i < views.size(); i += down ? 1 : -1) {
            View candidate = views.get(i);
            int order = compareReadingOrder(positions.get(candidate), current);
            if (down ? order > 0 : order < 0) {
                candidate.requestFocus();
                return;
            }
        }
    }

    /** A small section title inside a panel ("ALTYAZI", "SES"…). */
    private TextView panelHead(String text) {
        TextView t = new TextView(this);
        t.setText(text.toUpperCase(new Locale("tr")));
        t.setTextColor(0x80FFFFFF);
        t.setTextSize(11.5f);
        t.setLetterSpacing(0.08f);
        t.setTypeface(null, android.graphics.Typeface.BOLD);
        t.setPadding(dp(10), dp(14), 0, dp(6));
        return t;
    }

    /** A panel row: name, a hint under it, a tick when it is the one in use. tag = the name's TextView. */
    private LinearLayout panelRow(String label, String hint, boolean on, View.OnClickListener l) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(12), dp(isTv ? 11 : 10), dp(12), dp(isTv ? 11 : 10));
        android.graphics.drawable.StateListDrawable bg = new android.graphics.drawable.StateListDrawable();
        GradientDrawable f = round(0x26FFFFFF, 10);
        f.setStroke(dp(2), Color.WHITE);
        bg.addState(new int[] { android.R.attr.state_focused }, f);
        bg.addState(new int[] { android.R.attr.state_pressed }, round(0x1AFFFFFF, 10));
        bg.addState(new int[] {}, on ? round(0x14FFFFFF, 10) : new android.graphics.drawable.ColorDrawable(Color.TRANSPARENT));
        row.setBackground(bg);
        row.setFocusable(true);
        row.setClickable(true);
        LinearLayout text = new LinearLayout(this);
        text.setOrientation(LinearLayout.VERTICAL);
        TextView a = new TextView(this);
        a.setText(label);
        a.setTextColor(on ? 0xFFFBBF24 : Color.WHITE);
        a.setTextSize(isTv ? 15 : 14.5f);
        a.setTypeface(android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL));
        text.addView(a);
        if (hint != null && !hint.isEmpty()) {
            TextView b = new TextView(this);
            b.setText(hint);
            b.setTextColor(0x8CFFFFFF);
            b.setTextSize(12);
            b.setPadding(0, dp(2), 0, 0);
            text.addView(b);
        }
        row.addView(text, new LinearLayout.LayoutParams(0, -2, 1));
        if (on) {
            TextView tick = new TextView(this);
            tick.setText("✓");
            tick.setTextColor(0xFFFBBF24);
            tick.setTextSize(16);
            tick.setTypeface(null, android.graphics.Typeface.BOLD);
            row.addView(tick);
        }
        row.setTag(a);
        row.setOnClickListener(l);
        LinearLayout.LayoutParams rl = new LinearLayout.LayoutParams(-1, -2);
        rl.setMargins(0, 0, 0, dp(2));
        row.setLayoutParams(rl);
        return row;
    }

    private void closeEpisodes() {
        if (epPanel == null) return;
        rootView.removeView(epPanel);
        epPanel = null;
        backTo = null;
        if (errorOverlay != null && errorOverlay.getVisibility() == View.VISIBLE && errorRetryBtn != null) {
            errorRetryBtn.requestFocus();
        } else if (loading != null && loading.getVisibility() == View.VISIBLE && loadSourcesBtn != null && loadSourcesBtn.getVisibility() == View.VISIBLE) {
            loadSourcesBtn.requestFocus();
        }
    }

    /** Back in a panel: to the panel it was opened from (a choice list → "Altyazı görünümü" → audio and
     *  subtitles), else closed. */
    private Runnable backTo;
    private void panelBack() {
        Runnable r = backTo;
        if (r != null) r.run(); else closeEpisodes();
    }

    private View episodeRow(int i) {
        int n = epNums[i];
        boolean now = n == episode;
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(dp(8), dp(8), dp(10), dp(8));
        android.graphics.drawable.StateListDrawable bg = new android.graphics.drawable.StateListDrawable();
        GradientDrawable f = round(0x26FFFFFF, 12);
        f.setStroke(dp(2), Color.WHITE);
        bg.addState(new int[] { android.R.attr.state_focused }, f);
        bg.addState(new int[] { android.R.attr.state_pressed }, round(0x1AFFFFFF, 12));
        bg.addState(new int[] {}, now ? round(0x14FFFFFF, 12) : new android.graphics.drawable.ColorDrawable(Color.TRANSPARENT));
        row.setBackground(bg);
        row.setFocusable(true);
        row.setClickable(true);
        LinearLayout.LayoutParams rl = new LinearLayout.LayoutParams(-1, -2);
        rl.setMargins(0, 0, 0, dp(4));
        row.setLayoutParams(rl);

        FrameLayout pic = new FrameLayout(this);
        pic.setBackground(round(0xFF222228, 8));
        pic.setClipToOutline(true);
        android.widget.ImageView img = new android.widget.ImageView(this);
        img.setScaleType(android.widget.ImageView.ScaleType.CENTER_CROP);
        pic.addView(img, new FrameLayout.LayoutParams(-1, -1));
        TextView num = new TextView(this);
        num.setText(String.valueOf(n));
        num.setTextColor(Color.WHITE);
        num.setTextSize(11);
        num.setTypeface(null, android.graphics.Typeface.BOLD);
        num.setBackground(round(0xB3000000, 5));
        num.setPadding(dp(5), dp(1), dp(5), dp(1));
        FrameLayout.LayoutParams nl = new FrameLayout.LayoutParams(-2, -2, Gravity.START | Gravity.BOTTOM);
        nl.setMargins(dp(5), 0, 0, dp(5));
        pic.addView(num, nl);
        if (now) {
            android.widget.ImageView play = new android.widget.ImageView(this);
            play.setImageResource(R.drawable.ic_play);
            play.setBackground(round(0x80000000, 18));
            play.setPadding(dp(8), dp(8), dp(8), dp(8));
            pic.addView(play, new FrameLayout.LayoutParams(dp(36), dp(36), Gravity.CENTER));
        }
        row.addView(pic, new LinearLayout.LayoutParams(dp(isTv ? 136 : 120), dp(isTv ? 76 : 68)));
        String url = i < epImages.length ? epImages[i] : null;
        if (url != null && !url.isEmpty()) loadThumb(url, img);

        LinearLayout text = new LinearLayout(this);
        text.setOrientation(LinearLayout.VERTICAL);
        text.setPadding(dp(14), 0, 0, 0);
        TextView a = new TextView(this);
        a.setText(n + ". bölüm" + (i < epFillers.length && epFillers[i] ? "  · Filler" : ""));
        a.setTextColor(now ? 0xFFFBBF24 : Color.WHITE);
        a.setTextSize(14);
        a.setTypeface(null, android.graphics.Typeface.BOLD);
        text.addView(a);
        String t = epTitles != null && i < epTitles.length ? epTitles[i] : null;
        TextView b = new TextView(this);
        b.setText(now ? "Şimdi izleniyor" + (t != null && !t.isEmpty() ? " · " + t : "") : (t != null && !t.isEmpty() ? t : ""));
        b.setTextColor(0x99FFFFFF);
        b.setTextSize(12.5f);
        b.setMaxLines(2);
        b.setEllipsize(android.text.TextUtils.TruncateAt.END);
        b.setPadding(0, dp(2), 0, 0);
        if (b.getText().length() > 0) text.addView(b);
        row.addView(text, new LinearLayout.LayoutParams(0, -2, 1));

        row.setOnClickListener(v -> {
            closeEpisodes();
            if (n == episode) { poke(); return; }
            playbackRequest = 0;
            lateSubtitles = null;
            sendProgress();
            player.pause();
            status(null, n + ". bölüm", "Yükleniyor…");
            send("player:goto", String.valueOf(n));
        });
        return row;
    }

    /** An episode picture, downloaded small once and kept for the session. */
    private void loadThumb(String url, android.widget.ImageView into) {
        android.graphics.Bitmap have = thumbs.get(url);
        if (have != null) { into.setImageBitmap(have); return; }
        into.setTag(url);
        thumbExec.execute(() -> {
            try {
                java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(12000);
                byte[] data;
                try (java.io.InputStream in = c.getInputStream()) { data = readAll(in); }
                android.graphics.BitmapFactory.Options o = new android.graphics.BitmapFactory.Options();
                o.inJustDecodeBounds = true;
                android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length, o);
                o.inSampleSize = Math.max(1, o.outWidth / dp(160));
                o.inJustDecodeBounds = false;
                android.graphics.Bitmap bm = android.graphics.BitmapFactory.decodeByteArray(data, 0, data.length, o);
                if (bm == null) return;
                thumbs.put(url, bm);
                postUi(() -> { if (url.equals(into.getTag())) into.setImageBitmap(bm); });
            } catch (Exception ignored) { /* no picture: the grey box stays */ }
        });
    }

    private static byte[] readAll(java.io.InputStream in) throws java.io.IOException {
        java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        for (int r; (r = in.read(buf)) > 0; ) out.write(buf, 0, r);
        return out.toByteArray();
    }

    /** Sources of this episode, sent by the app ("player:sourceList" asked for them), as a panel. */
    void showSources(String[] labels, String[] hints, int current) {
        if (labels.length == 0) { showFlash("Bu bölüm için kaynak bulunamadı", 3000); return; }
        LinearLayout list = openPanel("Kaynaklar", labels.length + " kaynak · en iyisi üstte");
        View playingRow = null;
        for (int i = 0; i < labels.length; i++) {
            final int n = i;
            final boolean on = i == current;
            String hint = on ? (hints[i] == null || hints[i].isEmpty() ? "Oynatılıyor" : "Oynatılıyor · " + hints[i]) : hints[i];
            View row = panelRow(labels[i], hint, on, v -> {
                if (on) { closeEpisodes(); return; } // already playing: nothing to reload
                closeEpisodes();
                sendProgress(); // the new source continues from here
                player.pause();
                status(null, null, "Yükleniyor…");
                send("player:pickSource", String.valueOf(n));
            });
            if (on) playingRow = row;
            list.addView(row);
        }
        focusPanel(playingRow); // scrolled to and focused on the one playing
    }

    private GradientDrawable round(int color, int radiusDp) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(dp(radiusDp));
        return g;
    }

    private boolean isTv;
    // TV overlay (buildTvControls): pills and tags the rest of the player updates
    private TextView aiTag, srcTag, speedTag, playLabel;
    private android.widget.ImageView playIcon;
    private LinearLayout tvActRow;
    private int tvBlockPx; // height of the TV bottom block

    /** Pixels of the 1920x1080 mockup (05_oynatici) scaled to this screen. */
    private int tvPx(float px) {
        android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
        return Math.round(px * Math.min(dm.widthPixels, dm.heightPixels) / 1080f);
    }

    private static GradientDrawable card(int fill, float radius, int strokePx, int strokeColor) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(fill);
        g.setCornerRadius(radius);
        if (strokePx > 0) g.setStroke(strokePx, strokeColor);
        return g;
    }

    /** TV text colour: dark on the white focus, the given colour otherwise. */
    private android.content.res.ColorStateList tvInk(int normal) {
        return new android.content.res.ColorStateList(new int[][] { { android.R.attr.state_focused }, {} }, new int[] { 0xFF08080B, normal });
    }

    private TextView tvLabel(String text, int normal, int px, boolean bold) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(px));
        t.setTextColor(tvInk(normal));
        if (bold) t.setTypeface(null, android.graphics.Typeface.BOLD);
        t.setSingleLine(true);
        t.setDuplicateParentStateEnabled(true);
        return t;
    }

    /** Dark glass pill; white with a thick accent ring while the remote is on it. */
    private android.graphics.drawable.Drawable tvPillBg(boolean primary) {
        android.graphics.drawable.StateListDrawable d = new android.graphics.drawable.StateListDrawable();
        float r = tvPx(20);
        d.addState(new int[] { android.R.attr.state_focused }, card(0xFFF3F3F6, r, tvPx(4), 0xFFE2557F));
        d.addState(new int[] {}, card(primary ? 0xF5272731 : 0xE01D1D25, r, tvPx(2), primary ? 0x3DF3F3F6 : 0x1FF3F3F6));
        return d;
    }

    /** The slight grow on focus that goes with the ring. */
    private void tvFocusScale(View v) {
        v.setOnFocusChangeListener((fv, hf) -> fv.animate().scaleX(hf ? 1.05f : 1f).scaleY(hf ? 1.05f : 1f).setDuration(120).start());
    }

    /** A big TV button (76 px tall): optional icon, optional label; the caller may add a tag. */
    private LinearLayout tvPill(int res, String label, boolean primary, View.OnClickListener l) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        int side = tvPx(label == null ? 22 : 28);
        row.setPadding(side, 0, side, 0);
        if (res != 0) {
            android.widget.ImageView i = new android.widget.ImageView(this);
            i.setImageResource(res);
            i.setImageTintList(tvInk(0xFFF3F3F6));
            i.setDuplicateParentStateEnabled(true);
            row.addView(i, new LinearLayout.LayoutParams(tvPx(28), tvPx(28)));
        }
        if (label != null) {
            TextView t = tvLabel(label, 0xFFF3F3F6, 26, true);
            if (res != 0) t.setPadding(tvPx(14), 0, 0, 0);
            row.addView(t);
        }
        row.setBackground(tvPillBg(primary));
        row.setFocusable(true);
        row.setOnClickListener(v -> { l.onClick(v); poke(); });
        tvFocusScale(row);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, tvPx(76));
        lp.setMargins(0, 0, tvPx(16), 0);
        row.setLayoutParams(lp);
        return row;
    }

    /** Small tag inside a pill: the AI state, the source quality, the speed. */
    private TextView tvTag(String text, boolean ai) {
        TextView t = tvLabel(text, ai ? 0xFFF08AA8 : 0xFFC9CCD6, 22, true);
        t.setGravity(Gravity.CENTER);
        t.setPadding(tvPx(12), tvPx(4), tvPx(12), tvPx(4));
        android.graphics.drawable.StateListDrawable d = new android.graphics.drawable.StateListDrawable();
        d.addState(new int[] { android.R.attr.state_focused }, card(ai ? 0x40E2557F : 0x1A08080B, tvPx(10), 0, 0));
        d.addState(new int[] {}, card(ai ? 0x38E2557F : 0x1AF3F3F6, tvPx(10), 0, 0));
        t.setBackground(d);
        t.setLayoutParams(tagMargin());
        return t;
    }

    private LinearLayout.LayoutParams tagMargin() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, -2);
        lp.setMargins(tvPx(14), 0, 0, 0);
        return lp;
    }

    private static String speedLabel(float s) {
        return (s == (int) s ? String.format(Locale.US, "%.1f", s) : String.valueOf(s)) + "x";
    }

    /** Seek track: 12 px thick, sakura fill, buffered part lighter. */
    private android.graphics.drawable.Drawable tvSeekTrack() {
        int inset = tvPx(14);
        GradientDrawable base = card(0x1FF3F3F6, tvPx(6), 0, 0);
        GradientDrawable buf = card(0x4DF3F3F6, tvPx(6), 0, 0);
        GradientDrawable fill = new GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, new int[] { 0xFFE2557F, 0xFFF08AA8 });
        fill.setCornerRadius(tvPx(6));
        android.graphics.drawable.LayerDrawable ld = new android.graphics.drawable.LayerDrawable(new android.graphics.drawable.Drawable[] {
            new android.graphics.drawable.InsetDrawable(base, 0, inset, 0, inset),
            new android.graphics.drawable.InsetDrawable(buf, 0, inset, 0, inset),
            new android.graphics.drawable.ClipDrawable(new android.graphics.drawable.InsetDrawable(fill, 0, inset, 0, inset), Gravity.START, android.graphics.drawable.ClipDrawable.HORIZONTAL) });
        ld.setId(0, android.R.id.background);
        ld.setId(1, android.R.id.secondaryProgress);
        ld.setId(2, android.R.id.progress);
        return ld;
    }

    private android.graphics.drawable.Drawable tvSeekThumb() {
        GradientDrawable th = new GradientDrawable();
        th.setShape(GradientDrawable.OVAL);
        th.setColor(0xFFF3F3F6);
        th.setStroke(tvPx(4), 0xFFE2557F);
        th.setSize(tvPx(26), tvPx(26));
        return th;
    }

    /**
     * TV overlay (design 05_oynatici): the Anisaki seal and name top left, status chips top right; at the bottom the
     * title, a thick seek bar with the times, and a row of big pills: prev / play / next, episodes, sound and subtitles
     * (AI tag), and on the right sources (quality tag) and speed (speed tag). The skip button sits above this block.
     * Phone controls stay in buildControls.
     */
    private View buildTvControls() {
        FrameLayout c = new FrameLayout(this);
        c.setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
            new int[] { 0xB808080B, 0x0008080B, 0x0008080B, 0xC208080B, 0xF508080B }));
        int m = tvPx(96);

        LinearLayout top = new LinearLayout(this);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setPadding(m, tvPx(56), m, 0);
        LinearLayout brand = new LinearLayout(this);
        brand.setGravity(Gravity.CENTER_VERTICAL);
        brand.setPadding(tvPx(12), tvPx(10), tvPx(22), tvPx(10));
        brand.setBackground(card(0xB80D0D12, tvPx(18), tvPx(1), 0x1FF3F3F6));
        TextView seal = new TextView(this);
        seal.setText("咲");
        seal.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(22));
        seal.setTypeface(null, android.graphics.Typeface.BOLD);
        seal.setTextColor(0xFF08080B);
        seal.setGravity(Gravity.CENTER);
        GradientDrawable sealBg = new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[] { 0xFFE2557F, 0xFFF08AA8 });
        sealBg.setCornerRadius(tvPx(12));
        seal.setBackground(sealBg);
        brand.addView(seal, new LinearLayout.LayoutParams(tvPx(40), tvPx(40)));
        TextView brandName = new TextView(this);
        brandName.setText("Anisaki");
        brandName.setTextColor(0xFFF3F3F6);
        brandName.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(26));
        brandName.setTypeface(null, android.graphics.Typeface.BOLD);
        brandName.setPadding(tvPx(14), 0, 0, 0);
        brand.addView(brandName);
        top.addView(brand);
        top.addView(new View(this), new LinearLayout.LayoutParams(0, 1, 1f));
        LinearLayout.LayoutParams chipLp = new LinearLayout.LayoutParams(-2, -2);
        chipLp.setMargins(tvPx(16), 0, 0, 0);
        tozState = new TextView(this);
        tozState.setTextColor(0xFFF3F3F6);
        tozState.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(22));
        tozState.setTypeface(null, android.graphics.Typeface.BOLD);
        tozState.setBackground(card(0x33E2557F, tvPx(16), tvPx(2), 0x94F08AA8));
        tozState.setPadding(tvPx(22), tvPx(10), tvPx(22), tvPx(10));
        tozState.setVisibility(View.GONE);
        top.addView(tozState, chipLp);
        qualityText = new TextView(this);
        qualityText.setTextColor(0xFFC9CCD6);
        qualityText.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(22));
        qualityText.setTypeface(null, android.graphics.Typeface.BOLD);
        qualityText.setBackground(card(0xF20D0D12, tvPx(16), tvPx(2), 0x24F3F3F6));
        qualityText.setPadding(tvPx(22), tvPx(10), tvPx(22), tvPx(10));
        qualityText.setVisibility(View.GONE); // shown once the video size is known
        top.addView(qualityText, chipLp);
        c.addView(top, new FrameLayout.LayoutParams(-1, -2, Gravity.TOP));

        android.widget.ImageView mark = new android.widget.ImageView(this);
        mark.setImageResource(R.drawable.ic_play);
        mark.setBackground(round(0x66000000, 60));
        mark.setPadding(dp(20), dp(20), dp(20), dp(20));
        mark.setVisibility(View.GONE);
        mark.setTranslationY(-dp(90)); // above the subtitle line
        pausedMark = mark;
        c.addView(mark, new FrameLayout.LayoutParams(dp(88), dp(88), Gravity.CENTER));

        LinearLayout bottom = new LinearLayout(this);
        bottom.setOrientation(LinearLayout.VERTICAL);
        bottom.setPadding(m, 0, m, tvPx(64));
        bottom.setClipToPadding(false);
        bottom.setClipChildren(false);
        LinearLayout titleRow = new LinearLayout(this);
        titleRow.setGravity(Gravity.BOTTOM);
        t1 = new TextView(this);
        t1.setTextColor(0xFFF3F3F6);
        t1.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(40));
        t1.setTypeface(null, android.graphics.Typeface.BOLD);
        t1.setSingleLine(true);
        t1.setEllipsize(android.text.TextUtils.TruncateAt.END);
        titleRow.addView(t1, new LinearLayout.LayoutParams(-2, -2));
        t2 = new TextView(this);
        t2.setTextColor(0xFF9A9AA8);
        t2.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(26));
        t2.setSingleLine(true);
        t2.setEllipsize(android.text.TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams t2Lp = new LinearLayout.LayoutParams(0, -2, 1f);
        t2Lp.setMargins(tvPx(20), 0, 0, 0);
        titleRow.addView(t2, t2Lp);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(-1, -2);
        titleLp.setMargins(0, 0, 0, tvPx(22));
        bottom.addView(titleRow, titleLp);

        FrameLayout seekWrap = new FrameLayout(this);
        segBar = new SegmentBar(this);
        FrameLayout.LayoutParams segLp = new FrameLayout.LayoutParams(-1, tvPx(12), Gravity.CENTER_VERTICAL);
        segLp.setMargins(tvPx(13), 0, tvPx(13), 0);
        seek = new SeekBar(this);
        seekWrap.addView(seek, new FrameLayout.LayoutParams(-1, tvPx(40), Gravity.CENTER_VERTICAL));
        seekWrap.addView(segBar, segLp);
        bottom.addView(seekWrap, new LinearLayout.LayoutParams(-1, tvPx(40)));

        LinearLayout timeRow = new LinearLayout(this);
        timeRow.setGravity(Gravity.CENTER_VERTICAL);
        posText = new TextView(this);
        posText.setTextColor(0xFFF3F3F6);
        posText.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(26));
        posText.setTypeface(null, android.graphics.Typeface.BOLD);
        timeRow.addView(posText);
        timeRow.addView(new View(this), new LinearLayout.LayoutParams(0, 1, 1f));
        durText = new TextView(this);
        durText.setTextColor(0xFF9A9AA8);
        durText.setTextSize(TypedValue.COMPLEX_UNIT_PX, tvPx(26));
        durText.setTypeface(null, android.graphics.Typeface.BOLD);
        timeRow.addView(durText);
        LinearLayout.LayoutParams timeLp = new LinearLayout.LayoutParams(-1, -2);
        timeLp.setMargins(0, tvPx(10), 0, tvPx(26));
        bottom.addView(timeRow, timeLp);

        LinearLayout actRow = new LinearLayout(this);
        actRow.setGravity(Gravity.CENTER_VERTICAL);
        tvActRow = actRow;
        LinearLayout leftGrp = new LinearLayout(this);
        leftGrp.setGravity(Gravity.CENTER_VERTICAL);
        prevBtn = tvPill(R.drawable.ic_prev, null, false, v -> goEp(-1));
        leftGrp.addView(prevBtn);
        LinearLayout play = tvPill(R.drawable.ic_pause, "Duraklat", true, v -> togglePlay());
        playBtn = play;
        playIcon = (android.widget.ImageView) play.getChildAt(0);
        playLabel = (TextView) play.getChildAt(1);
        leftGrp.addView(play);
        nextBtn = tvPill(R.drawable.ic_next, null, false, v -> goEp(1));
        leftGrp.addView(nextBtn);
        epsBtn = tvPill(R.drawable.ic_list, "Bölümler", false, v -> episodesDialog());
        leftGrp.addView(epsBtn);
        LinearLayout subs = tvPill(R.drawable.ic_subs, "Ses ve altyazı", false, v -> tracksDialog());
        aiTag = tvTag("AI çeviri", true);
        aiTag.setVisibility(View.GONE); // while the AI translation runs (setTozState)
        subs.addView(aiTag);
        leftGrp.addView(subs);
        actRow.addView(leftGrp);
        actRow.addView(new View(this), new LinearLayout.LayoutParams(0, 1, 1f));
        LinearLayout rightGrp = new LinearLayout(this);
        rightGrp.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout src = tvPill(R.drawable.ic_cloud, "Kaynaklar", false, v -> { showFlash("Kaynaklar aranıyor…", 2500); send("player:sourceList", "0"); });
        srcTag = tvTag("", false);
        srcTag.setVisibility(View.GONE); // the quality, once the video size is known
        src.addView(srcTag);
        rightGrp.addView(src);
        LinearLayout spd = tvPill(R.drawable.ic_speed, "Hız", false, v -> speedDialog());
        speedTag = tvTag("1.0x", false);
        spd.addView(speedTag);
        rightGrp.addView(spd);
        actRow.addView(rightGrp);
        bottom.addView(actRow, new LinearLayout.LayoutParams(-1, -2));
        // the skip button floats just above this block, whatever its height
        bottom.addOnLayoutChangeListener((lv, ll, lt, lr, lb, lol, lot, lor, lob) -> {
            tvBlockPx = lb - lt;
            if (skipBtn != null && skipBtn.getLayoutParams() instanceof FrameLayout.LayoutParams) {
                FrameLayout.LayoutParams sk = (FrameLayout.LayoutParams) skipBtn.getLayoutParams();
                int want = tvBlockPx + tvPx(24);
                if (sk.bottomMargin != want) { sk.bottomMargin = want; skipBtn.setLayoutParams(sk); }
            }
        });
        c.addView(bottom, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        setupSeek();
        return c;
    }

    private View buildControls() {
        isTv = tv();
        if (isTv) return buildTvControls();
        FrameLayout c = new FrameLayout(this);
        c.setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, new int[] { 0xCC000000, 0x33000000, 0x33000000, 0xDD000000 }));
        c.setOnClickListener(v -> c.setVisibility(View.GONE));

        // top: back · title · aspect · quality · lock
        LinearLayout top = new LinearLayout(this);
        top.setGravity(Gravity.CENTER_VERTICAL);
        top.setPadding(dp(12), dp(10), dp(16), 0);
        top.addView(icon(R.drawable.ic_back, 48, v -> finishWithResult()));
        LinearLayout titles = new LinearLayout(this);
        titles.setOrientation(LinearLayout.VERTICAL);
        titles.setPadding(dp(6), 0, dp(6), 0);
        t1 = new TextView(this);
        t1.setTextColor(Color.WHITE);
        t1.setTextSize(17);
        t1.setTypeface(null, android.graphics.Typeface.BOLD);
        t1.setSingleLine(true);
        t1.setEllipsize(android.text.TextUtils.TruncateAt.END);
        titles.addView(t1);
        t2 = new TextView(this);
        t2.setTextColor(0xCCFFFFFF);
        t2.setTextSize(13);
        t2.setSingleLine(true);
        t2.setEllipsize(android.text.TextUtils.TruncateAt.END);
        titles.addView(t2);
        top.addView(titles, new LinearLayout.LayoutParams(0, -2, 1));
        top.addView(icon(R.drawable.ic_aspect, 48, v -> cycleAspect()));
        qualityText = new TextView(this);
        qualityText.setTextColor(Color.WHITE);
        qualityText.setTextSize(12);
        qualityText.setTypeface(null, android.graphics.Typeface.BOLD);
        GradientDrawable qb = round(Color.TRANSPARENT, 6);
        qb.setStroke(dp(1.5f), Color.WHITE);
        qualityText.setBackground(qb);
        qualityText.setPadding(dp(7), dp(2), dp(7), dp(2));
        qualityText.setVisibility(View.GONE); // shown once the video size is known
        LinearLayout.LayoutParams ql = new LinearLayout.LayoutParams(-2, -2);
        ql.setMargins(dp(6), 0, dp(6), 0);
        top.addView(qualityText, ql);
        tozState = new TextView(this);
        tozState.setTextColor(Color.BLACK);
        tozState.setTextSize(12);
        tozState.setTypeface(null, android.graphics.Typeface.BOLD);
        tozState.setBackground(round(Color.WHITE, 6));
        tozState.setPadding(dp(7), dp(2), dp(7), dp(2));
        tozState.setVisibility(View.GONE);
        top.addView(tozState, ql);
        // (the lock is in the bottom row, with the other buttons)
        c.addView(top, new FrameLayout.LayoutParams(-1, -2, Gravity.TOP));

        // center: -10 · play · +10
        LinearLayout mid = new LinearLayout(this);
        mid.setGravity(Gravity.CENTER);
        prevBtn = icon(R.drawable.ic_prev, 52, v -> goEp(-1));
        nextBtn = icon(R.drawable.ic_next, 52, v -> goEp(1));
        LinearLayout.LayoutParams el = new LinearLayout.LayoutParams(dp(52), dp(52));
        el.setMargins(0, 0, dp(36), 0);
        mid.addView(prevBtn, el);
        mid.addView(icon(R.drawable.ic_replay, 64, v -> seekBy(-10000)));
        playBtn = icon(R.drawable.ic_pause, 84, v -> togglePlay());
        LinearLayout.LayoutParams pl = new LinearLayout.LayoutParams(dp(84), dp(84));
        pl.setMargins(dp(48), 0, dp(48), 0);
        mid.addView(playBtn, pl);
        mid.addView(icon(R.drawable.ic_forward, 64, v -> seekBy(10000)));
        LinearLayout.LayoutParams er = new LinearLayout.LayoutParams(dp(52), dp(52));
        er.setMargins(dp(36), 0, 0, 0);
        mid.addView(nextBtn, er);
        c.addView(mid, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER));

        // bottom: times + bar (OP/ED marked) · actions
        LinearLayout bottom = new LinearLayout(this);
        bottom.setOrientation(LinearLayout.VERTICAL);
        bottom.setPadding(dp(20), 0, dp(20), dp(10));
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        posText = new TextView(this);
        posText.setTextColor(Color.WHITE);
        posText.setTextSize(14);
        bar.addView(posText);
        FrameLayout seekWrap = new FrameLayout(this);
        segBar = new SegmentBar(this);
        FrameLayout.LayoutParams sl = new FrameLayout.LayoutParams(-1, dp(4), Gravity.CENTER_VERTICAL);
        sl.setMargins(dp(16), 0, dp(16), 0);
        seek = new SeekBar(this);
        setupSeek();
        seekWrap.addView(seek, new FrameLayout.LayoutParams(-1, -2, Gravity.CENTER_VERTICAL));
        seekWrap.addView(segBar, sl);
        bar.addView(seekWrap, new LinearLayout.LayoutParams(0, -2, 1));
        durText = new TextView(this);
        durText.setTextColor(Color.WHITE);
        durText.setTextSize(14);
        bar.addView(durText);
        bottom.addView(bar);
        return buildActions(c, bottom);
    }

    private void setupSeek() {
        seek.setMax(1000);
        seek.setKeyProgressIncrement(5); // one press of the remote: half a percent (about 7 s of an episode)
        seek.setBackground(focusFrame());
        if (isTv) {
            seek.setProgressDrawable(tvSeekTrack());
            seek.setThumb(tvSeekThumb());
            seek.setPadding(tvPx(13), 0, tvPx(13), 0);
        } else {
            seek.setProgressTintList(android.content.res.ColorStateList.valueOf(Color.WHITE));
            seek.setThumbTintList(android.content.res.ColorStateList.valueOf(Color.WHITE));
            seek.setProgressBackgroundTintList(android.content.res.ColorStateList.valueOf(0x44FFFFFF));
        }
        seek.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar s, int p, boolean user) {
                if (user) posText.setText(time(p * player.getDuration() / 1000));
                // moved with the remote's arrows (no finger on it): go there now
                if (user && !dragging) player.seekTo(p * player.getDuration() / 1000);
            }
            @Override public void onStartTrackingTouch(SeekBar s) { dragging = true; ui.removeCallbacks(hide); }
            @Override public void onStopTrackingTouch(SeekBar s) {
                dragging = false;
                player.seekTo(s.getProgress() * player.getDuration() / 1000);
                poke();
            }
        });
    }

    private View buildActions(FrameLayout c, LinearLayout bottom) {
        // A phone streaming app's bottom row: the buttons spread evenly across, the lock among them.
        LinearLayout acts = new LinearLayout(this);
        acts.setGravity(Gravity.CENTER_VERTICAL);
        epsBtn = action(R.drawable.ic_list, "Bölümler", v -> episodesDialog());
        View[] row = {
            action(R.drawable.ic_speed, "Hız", v -> speedDialog()),
            epsBtn,
            action(R.drawable.ic_subs, "Ses ve altyazı", v -> tracksDialog()),
            action(R.drawable.ic_cloud, "Kaynaklar", v -> { showFlash("Kaynaklar aranıyor…", 2500); send("player:sourceList", "0"); }),
            action(R.drawable.ic_lock, "Kilitle", v -> { locked = true; controls.setVisibility(View.GONE); lockOverlay.setVisibility(View.VISIBLE); }),
        };
        for (View b : row) {
            ((LinearLayout) b).setGravity(Gravity.CENTER);
            acts.addView(b, new LinearLayout.LayoutParams(0, -2, 1));
        }
        // next / previous episode sit beside Play
        bottom.addView(acts);
        c.addView(bottom, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        c.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
            if (skipBtn == null) return;
            int lift = c.isShown() ? Math.max(0, bottom.getHeight() + dp(8) - dp(64)) : 0;
            if (skipBtn.getTranslationY() != -lift) skipBtn.setTranslationY(-lift);
        });
        return c;
    }

    /** OP / ED / recap segments over the seek bar track. */
    private class SegmentBar extends View {
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
        SegmentBar(Context ctx) { super(ctx); p.setColor(0xFFFBBF24); }
        @Override protected void onDraw(Canvas cv) {
            long dur = player != null ? player.getDuration() : 0;
            if (dur <= 0) return;
            for (int i = 0; i < segStart.length; i++) {
                float a = (float) (segStart[i] * 1000 / dur) * getWidth();
                float b = (float) (segEnd[i] * 1000 / dur) * getWidth();
                cv.drawRect(a, 0, b, getHeight(), p);
            }
        }
    }

    private int currentSegment(double t) {
        for (int i = 0; i < segStart.length; i++) if (t >= segStart[i] && t < segEnd[i] - 2) return i;
        return -1;
    }

    private boolean lastControlsUp;
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (player != null) {
                long pos = player.getCurrentPosition(), dur = player.getDuration();
                if (subtitleSeekPosition != C.TIME_UNSET && renderedMediaFrame
                        && player.isPlaying() && pos > subtitleSeekPosition) {
                    // Some decoders keep their output across an in-buffer seek.
                    resumeSubtitleCues();
                }
                boolean up = controls.getVisibility() == View.VISIBLE;
                if (up && dur > 0 && !dragging) {
                    seek.setProgress((int) (pos * 1000 / dur));
                    seek.setSecondaryProgress((int) (player.getBufferedPosition() * 1000 / dur));
                    posText.setText(time(pos));
                    durText.setText(time(dur));
                    segBar.invalidate();
                }
                // Only touch SubtitleView layout when controls visibility actually changes (avoids 2.5x/s relayouts).
                if (up != lastControlsUp) {
                    lastControlsUp = up;
                    if (subtitleView != null) {
                        subtitleView.setBottomPaddingFraction(subBottom(up));
                        refreshCues();
                    }
                }
                // Report progress while playing so the watched mark can update before the player closes.
                long nowMs = android.os.SystemClock.elapsedRealtime();
                if (player.isPlaying() && dur > 0 && nowMs - lastProgressMs >= 10_000) {
                    lastProgressMs = nowMs;
                    sendProgress();
                }
                // two and a half minutes before the end: the app finds the next episode's source now, so
                // the switch at the end doesn't wait for the search
                // subtitles matched to the sound once per video, after the first seconds of playback
                // Nuvio-style instant reference scan (2-6 s): ONLY read cues AFTER ExoPlayer has switched CueRenderer
                // onto the embedded track (trackGen != refStartGen and trackLabel not in addedLabels), never the
                // external Turkish subtitle that was initially selected!
                if (refScanning && cueRenderer != null) {
                    boolean onEmbedded = cueRenderer.trackGen != refStartGen
                        && (cueRenderer.trackLabel == null || !addedLabels.contains(cueRenderer.trackLabel));
                    if (onEmbedded && !refClockStarted && player.isPlaying()) {
                        refClockStarted = true;
                        refScanStartMs = android.os.SystemClock.elapsedRealtime();
                    }
                    long elapsed = android.os.SystemClock.elapsedRealtime() - refScanStartMs;
                    int cnt = onEmbedded ? cueRenderer.cueCount() : 0;
                    double span = onEmbedded ? cueRenderer.cueSpanSec() : 0;
                    if (onEmbedded && ((cnt >= 16 && span >= 20.0) || (refClockStarted && elapsed >= 6500 && cnt >= 10 && span >= 15.0))) {
                        refScanning = false;
                        refScanDone = true;
                        autoSyncDone = true;
                        refreshCues();
                        finishRefScan(cueRenderer.now - pos * 1000);
                    } else if ((refClockStarted && elapsed >= 8500) || (!refClockStarted && elapsed >= 18000)) {
                        refScanning = false;
                        if (startNextRefTrack(player.getCurrentTracks())) {
                            // Try next embedded dialogue track if this one was sparse/empty (e.g. unlabeled signs)
                        } else {
                            refScanDone = true;
                            refreshCues();
                            selectFirstExternalMainSub();
                        }
                    }
                }
                // Mid-episode consistency check (Android/TV): if startup picked an external Turkish sub and the viewer
                // reaches >= 4 min with 25 s of audio, verify it hasn't drifted or mismatched mid-episode.
                if (autoSyncDone && !refScanning && !midVerifyDone && !userPickedSub && !tozLive && refPickedIdx >= 0 && pos >= 240_000 && audioTap != null && audioTap.seconds() >= 25) {
                    runMidConsistencyCheck(cueRenderer != null ? cueRenderer.now - pos * 1000 : 0);
                }
                // Silero VAD sync for Turkish candidates without a reference, or for the active subtitle.
                double needSec = syncAudioMinimum();
                boolean tozSourceReady = tozLive && cueRenderer != null && cueRenderer.hasStreamOffset
                    && cueRenderer.trackGen != tozSourcePreviousGen;
                if (autoSyncEnabled && !syncing && !refScanning && !autoSyncDone && dur > 0 && player.isPlaying() && audioTap != null && audioTap.seconds() >= needSec
                    && cueRenderer != null && cueRenderer.hasStreamOffset && (cueRenderer.cueCount() > 0
                        || (!userPickedSub && !mainSubRejected && hasExternalMainSub() && !embeddedMainSub(player.getCurrentTracks(), false)))
                    && (!tozLive || tozSourceReady)) {
                    autoSyncDone = true;
                    runAutoSync(true);
                } else if (tozSourceReady && autoSyncEnabled && autoSyncDone && !syncing && !midVerifyDone && pos >= 240_000
                    && audioTap != null && audioTap.seconds() >= needSec) {
                    midVerifyDone = true;
                    runAutoSync(true);
                }
                if (hasNext && !prefetchSent && dur > 0 && dur - pos < 150000 && pos > 30000) {
                    prefetchSent = true;
                    send("player:prefetch", "1");
                }
                int s = currentSegment(pos / 1000.0);
                if (s >= 0) {
                    String kind = segKind[s];
                    // OP and ED are skipped on their own switches (set in the app)
                    boolean auto = (kind.equals("op") && autoSkipOp) || (kind.equals("ed") && autoSkipEd);
                    if (auto && !skipped.contains(s)) {
                        skipped.add(s);
                        player.seekTo((long) (segEnd[s] * 1000));
                        showFlash(kind.equals("op") ? "Opening atlandı" : kind.equals("ed") ? "Ending atlandı" : "Atlandı", 1500);
                    } else if (!auto) {
                        final int idx = s;
                        skipBtn.setText(kind.equals("op") ? "Openingi atla  ▸▸" : kind.equals("ed") ? "Endingi atla  ▸▸" : kind.equals("recap") ? "Özeti atla  ▸▸" : "Atla  ▸▸");
                        skipBtn.setOnClickListener(v -> player.seekTo((long) (segEnd[idx] * 1000)));
                        skipBtn.setVisibility(locked ? View.GONE : View.VISIBLE);
                    }
                } else skipBtn.setVisibility(View.GONE);
            }
            ui.postDelayed(this, 400);
        }
    };

    private final Runnable hide = () -> { if (player != null && player.isPlaying() && !dragging) { controls.setVisibility(View.GONE); subPos(); } };

    /** Subtitles above the controls while they are up (right away, also while paused). */
    private void subPos() {
        if (view != null && subtitleView != null) subtitleView.setBottomPaddingFraction(subBottom(controls.getVisibility() == View.VISIBLE));
        if (isTv && liveSub != null) liveSub.setTranslationY(controls.getVisibility() == View.VISIBLE ? -(tvBlockPx + tvPx(16) - dp(28)) : 0);
    }

    private void poke() {
        if (locked) return;
        controls.setVisibility(View.VISIBLE);
        subPos();
        maybeShowTvHint();
        ui.removeCallbacks(hide);
        ui.postDelayed(hide, isTv ? 8000 : 4000); // a remote is slower than a finger
    }

    private void maybeShowTvHint() {
        if (!isTv || tvHintChecked || tvHint == null) return;
        if ((loading != null && loading.getVisibility() == View.VISIBLE)
            || (errorOverlay != null && errorOverlay.getVisibility() == View.VISIBLE)) return;
        tvHintChecked = true;
        android.content.SharedPreferences sp = getSharedPreferences("player", MODE_PRIVATE);
        if (sp.getBoolean("tvHintShown", false)) return;
        sp.edit().putBoolean("tvHintShown", true).apply();
        tvHint.setVisibility(View.VISIBLE);
        ui.removeCallbacks(hideTvHint);
        ui.postDelayed(hideTvHint, 4000);
    }

    private static final long SEEK_TAP_WINDOW_MS = 700;
    private int pendingTapSide, seekTapSide, seekTapCount;
    private long pendingTapAt, seekTapAt, seekTapOrigin;

    private void seekTap(int side, long now, boolean continuing) {
        if (!continuing) {
            seekTapOrigin = player.getCurrentPosition();
            seekTapCount = 1; // The first tap is confirmed by the second.
        }
        seekTapSide = side;
        seekTapAt = now;
        long delta = side * ++seekTapCount * 10_000L;
        long target = Math.max(0, seekTapOrigin + delta);
        long duration = player.getDuration();
        player.seekTo(duration > 0 ? Math.min(target, duration) : target);
        showFlash(String.format(Locale.ROOT, "%+d sn", delta / 1000), SEEK_TAP_WINDOW_MS);
    }

    private androidx.media3.ui.SubtitleView subtitleView;
    private TextView subNotice;
    private final Runnable fadeSubNotice = () -> subNotice.animate().alpha(0f).setDuration(200)
        .withEndAction(() -> subNotice.setVisibility(View.GONE)).start();

    private void showSubNotice(String message) {
        ui.removeCallbacks(fadeSubNotice);
        subNotice.animate().cancel();
        if (subNotice.getVisibility() != View.VISIBLE) subNotice.setAlpha(0f);
        subNotice.setText(message);
        subNotice.setVisibility(View.VISIBLE);
        subNotice.animate().alpha(1f).setDuration(150).start();
        ui.postDelayed(fadeSubNotice, 1800);
    }

    private void showSynced() {
        showSubNotice(String.format(Locale.ROOT, "Altyazı senkronlandı · %+.1f sn", subDelayMs / 1000.0));
    }

    private void seekBy(long ms) {
        player.seekTo(Math.max(0, player.getCurrentPosition() + ms));
        showFlash((ms > 0 ? "+" : "−") + Math.abs(ms / 1000) + " sn", 700);
    }

    private void showFlash(String text, long ms) {
        flash.setText(text);
        flash.setVisibility(View.VISIBLE);
        ui.removeCallbacks(hideFlash);
        ui.postDelayed(hideFlash, ms);
    }

    private final Runnable hideFlash = () -> flash.setVisibility(View.GONE);

    private void cycleAspect() {
        setAspect((aspect + 1) % 3);
        String[] names = { "Sığdır", "Yakınlaştır", "Doldur" };
        showFlash(names[aspect], 900);
    }

    private void setAspect(int mode) {
        if (aspect == mode) return;
        aspect = mode;
        int[] modes = { AspectRatioFrameLayout.RESIZE_MODE_FIT, AspectRatioFrameLayout.RESIZE_MODE_ZOOM, AspectRatioFrameLayout.RESIZE_MODE_FILL };
        view.setResizeMode(modes[aspect]);
    }

    private void speedDialog() {
        final float[] v = { 0.5f, 0.75f, 1f, 1.25f, 1.5f, 1.75f, 2f };
        String[] names = { "0.5x", "0.75x", "Normal", "1.25x", "1.5x", "1.75x", "2x" };
        LinearLayout list = openPanel("Oynatma hızı", null);
        View cur = null;
        for (int i = 0; i < v.length; i++) {
            final float sp = v[i];
            boolean on = Math.abs(sp - player.getPlaybackParameters().speed) < 0.01;
            View r = panelRow(names[i], null, on, x -> { player.setPlaybackParameters(new PlaybackParameters(sp)); closeEpisodes(); });
            list.addView(r);
            if (on) cur = r;
        }
        focusPanel(cur);
    }

    /* ------------------------------ subtitle look ------------------------------ */
    // Saved on the device; the file's own style can be kept instead (ASS colours and fonts).
    private static final String[] SIZE_NAMES = { "Küçük", "Orta", "Büyük", "Çok büyük" };
    private static final float[] SIZES = { 0.042f, 0.052f, 0.064f, 0.078f };
    private static final String[] COLOR_NAMES = { "Beyaz", "Sarı" };
    private static final int[] COLORS = { Color.WHITE, 0xFFFDE047 };
    private static final String[] BG_NAMES = { "Kenar çizgisi", "Gölge", "Yarı saydam kutu" };
    private static final String[] POS_NAMES = { "En altta", "Biraz yukarıda" };
    private static final float[] POS = { 0.06f, 0.13f };

    private android.content.SharedPreferences subPrefs() { return getSharedPreferences("subs", MODE_PRIVATE); }

    private void applySubStyle() {
        androidx.media3.ui.SubtitleView sv = subtitleView;
        if (sv == null) return;
        android.content.SharedPreferences sp = subPrefs();
        boolean own = sp.getBoolean("own", false);
        sv.setApplyEmbeddedStyles(own);
        sv.setApplyEmbeddedFontSizes(own);
        int bg = sp.getInt("bg", 0);
        int fg = COLORS[Math.min(sp.getInt("color", 0), COLORS.length - 1)];
        sv.setStyle(new androidx.media3.ui.CaptionStyleCompat(fg, isTv ? 0xB808080B : bg == 2 ? 0xA6000000 : Color.TRANSPARENT, Color.TRANSPARENT,
            bg == 0 ? androidx.media3.ui.CaptionStyleCompat.EDGE_TYPE_OUTLINE : bg == 1 ? androidx.media3.ui.CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW : androidx.media3.ui.CaptionStyleCompat.EDGE_TYPE_NONE,
            Color.BLACK, android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)));
        sv.setFractionalTextSize(SIZES[Math.min(sp.getInt("size", 1), SIZES.length - 1)] * (isTv ? 0.9f : 1f));
    }

    /** Bottom gap under the subtitles: the chosen one, more while the controls are up. */
    private float subBottom(boolean controlsUp) {
        float base = POS[Math.min(subPrefs().getInt("pos", 0), POS.length - 1)];
        return controlsUp ? Math.max(base, isTv ? 0.32f : 0.24f) : base;
    }

    private static String langName(String l) {
        if (l == null || l.equals("und")) return "Bilinmeyen dil";
        Locale loc = Locale.forLanguageTag(l);
        String n = loc.getDisplayLanguage(new Locale("tr"));
        return n.isEmpty() ? l : n.substring(0, 1).toUpperCase(new Locale("tr")) + n.substring(1);
    }

    /** A column of a two-column panel (Ses | Altyazı), with its title. */
    private LinearLayout column(LinearLayout row, String title) {
        LinearLayout c = new LinearLayout(this);
        c.setOrientation(LinearLayout.VERTICAL);
        c.addView(panelHead(title));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1);
        lp.setMargins(dp(4), 0, dp(4), 0);
        row.addView(c, lp);
        return c;
    }

    /**
     * Audio and subtitles side by side, like a streaming app: the audio tracks on the left; on the right the
     * subtitles (off, one "Türkçe · AI çeviri" made from the best English one, the video's own and the
     * app's) and "Altyazı görünümü", which opens its own panel.
     */
    private void tracksDialog() {
        Tracks tracks = player.getCurrentTracks();
        LinearLayout list = openPanel("Ses ve altyazı", null, true);
        LinearLayout cols = new LinearLayout(this);
        list.addView(cols, new LinearLayout.LayoutParams(-1, -2));
        LinearLayout audioCol = column(cols, "Ses");
        LinearLayout subCol = column(cols, "Altyazı");
        View cur = null;

        for (Tracks.Group g : tracks.getGroups()) {
            if (g.getType() != C.TRACK_TYPE_AUDIO) continue;
            for (int i = 0; i < g.length; i++) {
                Format f = g.getTrackFormat(i);
                final TrackGroup tg = g.getMediaTrackGroup();
                final int idx = i;
                String ch = f.channelCount > 2 ? (f.channelCount == 6 ? "5.1" : f.channelCount + " kanal") : f.channelCount == 2 ? "Stereo" : null;
                String hint = f.label != null && !f.label.isEmpty() ? f.label + (ch != null ? " · " + ch : "") : ch;
                String an = f.language == null || f.language.equals("und") ? "Orijinal ses" : langName(f.language);
                audioCol.addView(panelRow(an, hint, g.isTrackSelected(i), v -> {
                    closeEpisodes();
                    player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon().setOverrideForType(new TrackSelectionOverride(tg, idx)).build());
                }));
            }
        }

        View timing = panelRow("Zamanlama  ›", delayText(subDelayMs), false, v -> delayDialog(null));
        subCol.addView(timing);
        View look = panelRow("Altyazı görünümü  ›", lookSummary(), false, v -> lookDialog(null));
        LinearLayout.LayoutParams ll = new LinearLayout.LayoutParams(-1, -2);
        ll.setMargins(0, 0, 0, dp(10));
        subCol.addView(look, ll);

        boolean anyText = false;
        for (Tracks.Group g : tracks.getGroups()) if (g.getType() == C.TRACK_TYPE_TEXT && g.isSelected()) anyText = true;
        View off = panelRow("Kapalı", null, !anyText, v -> {
            closeEpisodes();
            stopToz();
            userPickedSub = true;
            refScanning = false;
            resetSubtitleSync();
            player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build());
        });
        subCol.addView(off);
        if (!anyText) cur = off;
        int[] ai = aiTrack(tracks);
        if (ai != null) {
            final TrackGroup tg = tracks.getGroups().get(ai[0]).getMediaTrackGroup();
            final int idx = ai[1];
            View r = panelRow("Türkçe · AI çeviri", "İngilizceden, bu cihazda", tozLive, v -> {
                closeEpisodes();
                userPickedSub = true;
                resetSubtitleSync();
                startToz(tg, idx);
            });
            subCol.addView(r);
            if (tozLive) cur = r;
        }
        java.util.Set<String> names = new java.util.HashSet<>();
        int hidden = 0;
        for (Tracks.Group g : tracks.getGroups()) {
            if (g.getType() != C.TRACK_TYPE_TEXT) continue;
            for (int i = 0; i < g.length; i++) {
                Format f = g.getTrackFormat(i);
                final TrackGroup tg = g.getMediaTrackGroup();
                final int idx = i;
                // Only the viewer's languages (and English, and tracks with no language) unless "Diğer
                // diller" was opened: a multi-sub release listed ten languages nobody asked for.
                String l3 = iso3(f.language);
                if (!allSubs && !l3.isEmpty() && !subLangs.isEmpty() && !subLangs.contains(l3) && !(g.isTrackSelected(i) && !tozLive)) {
                    hidden++;
                    continue;
                }
                String lang = langName(f.language);
                String name = f.label != null && !f.label.isEmpty() ? f.label : lang;
                String hint = f.label != null && !f.label.isEmpty() && !f.label.toLowerCase(new Locale("tr")).contains(lang.toLowerCase(new Locale("tr"))) ? lang : null;
                if (!names.add(name + "|" + hint)) name = name + " (" + (i + 1) + ")";
                boolean on = g.isTrackSelected(i) && !tozLive;
                View r = panelRow(name, hint, on, v -> {
                    closeEpisodes();
                    if (on && !refScanning) { userPickedSub = true; return; }
                    stopToz();
                    userPickedSub = true;
                    refScanning = false;
                    resetSubtitleSync();
                    player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                        .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false).setOverrideForType(new TrackSelectionOverride(tg, idx)).build());
                });
                subCol.addView(r);
                if (on) cur = r;
            }
        }
        if (hidden > 0) {
            View more = panelRow("Diğer diller (" + hidden + ")  ›", null, false, v -> { allSubs = true; tracksDialog(); });
            subCol.addView(more);
        }
        focusPanel(cur);
    }

    private String lookSummary() {
        android.content.SharedPreferences sp = subPrefs();
        if (sp.getBoolean("own", false)) return "Dosyanın kendi stili";
        return SIZE_NAMES[Math.min(sp.getInt("size", 1), SIZE_NAMES.length - 1)] + " · " + COLOR_NAMES[Math.min(sp.getInt("color", 0), COLOR_NAMES.length - 1)]
            + " · " + BG_NAMES[Math.min(sp.getInt("bg", 0), BG_NAMES.length - 1)].toLowerCase(new Locale("tr"));
    }

    /** "Altyazı görünümü": each setting shows its value and opens the list of choices. */
    private void lookDialog(String focusKey) {
        LinearLayout list = openPanel("Altyazı görünümü", "Değişiklik altyazıda hemen görünür");
        backTo = this::tracksDialog;
        android.content.SharedPreferences sp = subPrefs();
        String[] own = { "Kapalı", "Açık" };
        String[][] all = { SIZE_NAMES, COLOR_NAMES, BG_NAMES, POS_NAMES, own };
        String[] keys = { "size", "color", "bg", "pos", "own" };
        String[] titles = { "Boyut", "Renk", "Arka plan", "Konum", "Dosyanın kendi stili" };
        int[] defs = { 1, 0, 0, 0, 0 };
        View cur = null;
        for (int k = 0; k < keys.length; k++) {
            final int kk = k;
            int val = keys[k].equals("own") ? (sp.getBoolean("own", false) ? 1 : 0) : Math.min(sp.getInt(keys[k], defs[k]), all[k].length - 1);
            View r = panelRow(titles[k], all[k][val], false, v -> choicePanel(titles[kk], keys[kk], all[kk], defs[kk]));
            list.addView(r);
            if (keys[k].equals(focusKey)) cur = r;
        }
        focusPanel(cur);
    }

    /** The choices of one look setting; the pick is applied and saved, and Back / a pick returns. */
    private void choicePanel(String title, String key, String[] values, int def) {
        LinearLayout list = openPanel(title, null);
        backTo = () -> lookDialog(key);
        android.content.SharedPreferences sp = subPrefs();
        int val = key.equals("own") ? (sp.getBoolean("own", false) ? 1 : 0) : Math.min(sp.getInt(key, def), values.length - 1);
        View cur = null;
        for (int i = 0; i < values.length; i++) {
            final int n = i;
            View r = panelRow(values[i], null, i == val, v -> {
                if (key.equals("own")) sp.edit().putBoolean("own", n == 1).apply();
                else sp.edit().putInt(key, n).apply();
                applySubStyle();
                refreshCues();
                lookDialog(key);
            });
            list.addView(r);
            if (i == val) cur = r;
        }
        focusPanel(cur);
    }

    /** The English track the AI translates: the video's own first (its timing fits this exact file),
     *  else the subtitle the app downloaded. {group index, track index} or null. */
    private int[] aiTrack(Tracks tracks) {
        int[] fromFile = null, fromApp = null;
        for (int gi = 0; gi < tracks.getGroups().size(); gi++) {
            Tracks.Group g = tracks.getGroups().get(gi);
            if (g.getType() != C.TRACK_TYPE_TEXT) continue;
            for (int i = 0; i < g.length; i++) {
                if (!g.isTrackSupported(i)) continue;
                Format f = g.getTrackFormat(i);
                if (!englishLike(f)) continue;
                boolean added = f.label != null && addedLabels.contains(f.label);
                if (added) { if (fromApp == null) fromApp = new int[] { gi, i }; }
                else if (fromFile == null) fromFile = new int[] { gi, i };
            }
        }
        return fromFile != null ? fromFile : fromApp;
    }

    private static boolean isNonDialogue(Format f) {
        if ((f.selectionFlags & C.SELECTION_FLAG_FORCED) != 0) return true;
        String lb = f.label != null ? f.label.toLowerCase(Locale.ROOT) : "";
        return lb.contains("sign") || lb.contains("song") || lb.contains("lyric") || lb.contains("karaoke")
            || lb.contains("forced") || lb.contains("commentary") || lb.contains("otomatik")
            || lb.matches(".*\\bs\\s*[&/]\\s*s\\b.*");
    }

    /** English, or a track whose language the file doesn't say (nearly always English); not signs / songs / S&S. */
    private static boolean englishLike(Format f) {
        if (isNonDialogue(f)) return false;
        String l = f.language;
        return l == null || l.startsWith("en") || l.equals("und") || l.equals("unk");
    }

    private void startToz(TrackGroup tg, int idx) {
        if (tozLive) return;
        Format f = tg.getFormat(idx);
        boolean sameTrack = false;
        for (Tracks.Group g : player.getCurrentTracks().getGroups()) {
            if (tg.equals(g.getMediaTrackGroup()) && g.isTrackSelected(idx)) { sameTrack = true; break; }
        }
        sameTrack = sameTrack && cueRenderer != null && cueRenderer.hasStreamOffset
            && java.util.Objects.equals(f.label, cueRenderer.trackLabel)
            && java.util.Objects.equals(f.language, cueRenderer.trackLang);
        tozGen++;
        refScanning = false;
        autoSyncDone = !autoSyncEnabled;
        autoSyncRetries = 0;
        midVerifyDone = false;
        tozSourcePreviousGen = sameTrack || cueRenderer == null ? -1 : cueRenderer.trackGen;
        // If switching away from another track (e.g. a rejected Turkish subtitle), wipe old lines so Turkish
        // cues are never queued into English->Turkish Töz before ExoPlayer finishes switching streams.
        if (!sameTrack) {
            subDelayMs = 0;
            if (cueRenderer != null) cueRenderer.delayUs = 0;
            aheadLines.clear();
            lineQueue.clear();
            queued.clear();
            urgentQueued.clear();
            cuesNow = new ArrayList<>();
        }
        player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false).setOverrideForType(new TrackSelectionOverride(tg, idx)).build());
        tozLive = true;
        boolean external = enFile != null && f.label != null && f.label.equals(enLabel);
        android.util.Log.i("AnisakiToz", "startToz external=" + external + " sameTrack=" + sameTrack);
        if (external) startPretranslate();
        else setTozState("AI · canlı");
        if (sameTrack) {
            // Only reuse aheadLines when CueRenderer is already streaming this exact English track
            long now = cueRenderer != null ? cueRenderer.now : 0;
            for (Object[] it : aheadLines) if ((long) it[1] >= now - 2_000_000) queueLine((String) it[0], (long) it[1]);
        }
        refreshCues();
        showSubNotice("Türkçe altyazı: AI çeviri");
    }

    private void setTozState(String t) {
        tozState.setText(t);
        tozState.setVisibility(t == null ? View.GONE : View.VISIBLE);
        if (aiTag != null) aiTag.setVisibility(t == null ? View.GONE : View.VISIBLE);
    }

    /** Same text whatever the source: ASS tags gone, line breaks and runs of spaces as one space. */
    private static String norm(String t) {
        return t.replaceAll("\\{[^}]*\\}", "").replace("\\N", " ").replace("\\n", " ").replace("\\h", " ").replaceAll("\\s+", " ").trim();
    }

    private String tozLine(String en) throws Exception {
        if (tozDir == null) tozDir = PlayerPlugin.unpackToz(this);
        return tozTranslate(tozDir.getAbsolutePath(), en);
    }

    /** The English subtitle file, line by line, nearest to the viewer first; live lines go between these. */
    private void startPretranslate() {
        if (preRunning) return;
        preRunning = true;
        final int gen = tozGen;
        final long posMs = player.getCurrentPosition();
        submit(tozExec, () -> {
            if (!tozLive || !preRunning || gen != tozGen) return;
            final List<long[]> order = new ArrayList<>();
            final List<String> texts = new ArrayList<>();
            try (java.io.BufferedReader rd = new java.io.BufferedReader(new java.io.InputStreamReader(getContentResolver().openInputStream(Uri.parse(enFile)), "UTF-8"))) {
                String l;
                java.util.Set<String> seen = new java.util.HashSet<>();
                while ((l = rd.readLine()) != null) {
                    if (!l.startsWith("Dialogue:")) continue;
                    String[] p = l.substring(9).split(",", 10);
                    if (p.length < 10) continue;
                    String t = norm(p[9]);
                    if (t.isEmpty() || !seen.add(t)) continue;
                    String[] hms = p[1].trim().split(":");
                    long ms = (long) ((Integer.parseInt(hms[0]) * 3600 + Integer.parseInt(hms[1]) * 60 + Double.parseDouble(hms[2])) * 1000);
                    order.add(new long[] { ms, texts.size() });
                    texts.add(t);
                }
            } catch (Exception e) {
                postUi(() -> setTozState("AI · canlı"));
                return;
            }
            // from a little before the viewer on, then what was before
            java.util.Collections.sort(order, (a, b) -> {
                boolean aa = a[0] >= posMs - 10000, bb = b[0] >= posMs - 10000;
                if (aa != bb) return aa ? -1 : 1;
                return Long.compare(a[0], b[0]);
            });
            preTotal = texts.size();
            preDone = 0;
            final java.util.Iterator<long[]> it = order.iterator();
            Runnable step = new Runnable() {
                @Override public void run() {
                    if (!tozLive || !preRunning || gen != tozGen) return;
                    // Always prioritize on-screen / near-upcoming cues over background whole-file pretranslation
                    if (!lineQueue.isEmpty()) {
                        translateNext();
                        if (tozLive && preRunning && gen == tozGen) submit(tozExec, this);
                        return;
                    }
                    if (!it.hasNext()) { postUi(() -> { if (gen == tozGen) setTozState("AI · hazır"); }); return; }
                    String en = texts.get((int) it.next()[1]);
                    if (!tozCache.containsKey(en)) {
                        String tr = null;
                        try { tr = tozLine(en); } catch (Throwable e) { /* keep going */ }
                        final String out = tr == null || tr.isEmpty() ? null : tr;
                        if (out != null) postUi(() -> { if (gen == tozGen) { tozCache.put(en, out); refreshCues(); } });
                    }
                    preDone++;
                    final int pct = preTotal > 0 ? preDone * 100 / preTotal : 100;
                    postUi(() -> { if (gen == tozGen) setTozState("AI · %" + pct); });
                    if (tozLive && preRunning && gen == tozGen) submit(tozExec, this); // one line at a time
                }
            };
            postUi(() -> setTozState("AI · %0"));
            submit(tozExec, step);
        });
    }

    private void stopToz() {
        tozGen++;
        preRunning = false;
        setTozState(null);
        tozLive = false;
        lineQueue.clear();
        queued.clear();
        urgentQueued.clear();
        refreshCues();
    }

    /** Place phone cues at the bottom of the visible viewport. */
    private androidx.media3.common.text.Cue place(androidx.media3.common.text.Cue q) {
        if (tv()) {
            if (subPrefs().getBoolean("own", false)) return q;
            boolean bottom = q.line == androidx.media3.common.text.Cue.DIMEN_UNSET
                || (q.lineType == androidx.media3.common.text.Cue.LINE_TYPE_FRACTION && q.line >= 0.6f)
                || (q.lineType == androidx.media3.common.text.Cue.LINE_TYPE_NUMBER && q.line < 0);
            if (!bottom) return q;
        }
        if (q.bitmap != null) {
            return q.buildUpon()
                .setLine(1f - subBottom(lastControlsUp), androidx.media3.common.text.Cue.LINE_TYPE_FRACTION)
                .setLineAnchor(androidx.media3.common.text.Cue.ANCHOR_TYPE_END)
                .setPosition(0.5f)
                .setPositionAnchor(androidx.media3.common.text.Cue.ANCHOR_TYPE_MIDDLE)
                .build();
        }
        return q.buildUpon()
            .setLine(androidx.media3.common.text.Cue.DIMEN_UNSET, androidx.media3.common.text.Cue.TYPE_UNSET)
            .setLineAnchor(androidx.media3.common.text.Cue.TYPE_UNSET)
            .setPosition(androidx.media3.common.text.Cue.DIMEN_UNSET)
            .setPositionAnchor(androidx.media3.common.text.Cue.TYPE_UNSET)
            .build();
    }

    /* ------------------------- subtitles: shown and read ahead ------------------------- */
    private CueRenderer cueRenderer;
    private AudioTap audioTap;
    private String mediaUrl;
    private boolean autoSyncEnabled;
    private boolean autoSyncDone;
    private int tozSourcePreviousGen;
    private boolean userPickedSub;
    private volatile boolean syncing;
    /** Subtitle tracks the automatic sync found not to fit this video (it moves on to another one) */
    private final java.util.Set<String> syncTried = new java.util.HashSet<>();
    private final java.util.concurrent.ExecutorService syncExec = bgExecutor("anisaki-sync", android.os.Process.THREAD_PRIORITY_DEFAULT + 4);

    private java.util.concurrent.Future<?> syncJob;
    private int syncGeneration;
    private String alignedSubLabel;

    private void cancelSubtitleSync() {
        syncGeneration++;
        if (syncJob != null) syncJob.cancel(true);
        syncJob = null;
        syncing = false;
    }

    private void resetSubtitleSync() {
        cancelSubtitleSync();
        alignedSubLabel = null;
        autoSyncDone = !autoSyncEnabled;
        autoSyncRetries = 0;
        midVerifyDone = false;
        refPickedIdx = -1;
        subDelayMs = 0;
        if (cueRenderer != null) cueRenderer.delayUs = 0;
    }

    private boolean textOn() {
        for (Tracks.Group g : player.getCurrentTracks().getGroups()) if (g.getType() == C.TRACK_TYPE_TEXT && g.isSelected()) return true;
        return false;
    }

    private static boolean isNonDialogueStyle(String style) {
        if (style == null || style.isEmpty()) return false;
        String s = style.trim().toLowerCase(Locale.ROOT);
        return s.contains("sign") || s.contains("song") || s.contains("lyric") || s.contains("karaoke")
            || s.contains("title") || s.contains("credit") || s.contains("staff") || s.contains("note")
            || s.contains("caption") || s.contains("eyecatch") || s.equals("op") || s.equals("ed")
            || s.startsWith("op_") || s.startsWith("ed_") || s.startsWith("op ") || s.startsWith("ed ")
            || s.endsWith("_op") || s.endsWith("_ed") || s.contains("opening") || s.contains("ending");
    }

    /** Parse [startSec, endSec] dialogue cue timestamps from a local ASS subtitle file (filtering signs/songs). */
    private List<double[]> parseAssCues(String uri) {
        List<double[]> dlg = new ArrayList<>();
        List<double[]> all = new ArrayList<>();
        try (java.io.BufferedReader rd = new java.io.BufferedReader(new java.io.InputStreamReader(getContentResolver().openInputStream(Uri.parse(uri)), "UTF-8"))) {
            String l;
            while ((l = rd.readLine()) != null) {
                if (!l.startsWith("Dialogue:")) continue;
                String[] p = l.substring(9).split(",", 10);
                if (p.length < 10) continue;
                String raw = p[9];
                if (norm(raw).isEmpty()) continue;
                String[] s1 = p[1].trim().split(":"), s2 = p[2].trim().split(":");
                if (s1.length < 3 || s2.length < 3) continue;
                double a = Integer.parseInt(s1[0]) * 3600 + Integer.parseInt(s1[1]) * 60 + Double.parseDouble(s1[2]);
                double b = Integer.parseInt(s2[0]) * 3600 + Integer.parseInt(s2[1]) * 60 + Double.parseDouble(s2[2]);
                if (!Double.isFinite(a) || !Double.isFinite(b) || a < 0 || b <= a || b - a >= 20.0) continue;
                double[] pair = new double[] { a, b };
                all.add(pair);
                if (!isNonDialogueStyle(p[3]) && !raw.contains("\\pos(") && !raw.contains("\\move(")) dlg.add(pair);
            }
        } catch (java.io.IOException | NumberFormatException ignored) {
            return java.util.Collections.emptyList();
        }
        return dlg.size() >= 15 ? dlg : all;
    }

    /** Sanity check: reject truncated or wrong-runtime subtitles (e.g. movie sub on a 24-min episode). */
    private static boolean subDurationOk(List<double[]> cues, long durMs) {
        if (cues == null || cues.size() < 12) return false;
        double first = Double.POSITIVE_INFINITY, last = 0;
        for (double[] c : cues) {
            first = Math.min(first, c[0]);
            last = Math.max(last, c[1]);
        }
        if (durMs <= 0) return last - first >= 30;
        double durSec = durMs / 1000.0;
        return last - first >= durSec * 0.40 && last <= durSec + Math.max(30, durSec * 0.15);
    }

    private boolean selectFirstExternalMainSub() {
        for (int i = 0; i < extSubLangs.length; i++) {
            if (isMainSubLanguage(extSubLangs[i])) {
                if (selectTrackByLabel(i < extSubLabels.length ? extSubLabels[i] : null)) return true;
            }
        }
        return false;
    }

    private static boolean betterAlignment(AutoSync.Result candidate, AutoSync.Result current) {
        int confidence = Double.compare(candidate.confidence, current.confidence);
        if (confidence != 0) return confidence > 0;
        int shift = Double.compare(Math.abs(candidate.shift), Math.abs(current.shift));
        return shift != 0 ? shift < 0 : candidate.score > current.score;
    }

    private boolean applyMainSubAlignment(int idx, AutoSync.Result result) {
        if (idx < 0 || idx >= extSubLabels.length || !selectTrackByLabel(extSubLabels[idx])) return false;
        alignedSubLabel = extSubLabels[idx];
        refPickedIdx = idx;
        refFirstShiftMs = Math.round(result.shift * 1000);
        subDelayMs = refFirstShiftMs;
        if (cueRenderer != null) cueRenderer.delayUs = subDelayMs * 1000;
        return true;
    }

    private void selectSubtitleFallback() {
        mainSubRejected = true;
        Tracks tracks = player.getCurrentTracks();
        if (tryAutomaticTranslation(tracks)) return;
        for (String lang : subLangs) {
            if (mainSubLang.equals(lang)) continue;
            for (Tracks.Group group : tracks.getGroups()) {
                if (group.getType() != C.TRACK_TYPE_TEXT) continue;
                for (int i = 0; i < group.length; i++) {
                    Format format = group.getTrackFormat(i);
                    if (group.isTrackSupported(i) && !isNonDialogue(format)
                        && lang.equals(iso3(format.language))) {
                        selectTextTrack(group, i);
                        return;
                    }
                }
            }
        }
        player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build());
    }

    private boolean isMainSubLanguage(String lang) {
        return lang != null && mainSubLang.equals(iso3(lang));
    }

    private boolean hasExternalMainSub() {
        for (String lg : extSubLangs) if (isMainSubLanguage(lg)) return true;
        return false;
    }

    private boolean embeddedMainSub(Tracks tracks, boolean select) {
        for (Tracks.Group g : tracks.getGroups()) {
            if (g.getType() != C.TRACK_TYPE_TEXT) continue;
            for (int i = 0; i < g.length; i++) {
                if (!g.isTrackSupported(i)) continue;
                Format f = g.getTrackFormat(i);
                if (isNonDialogue(f)) continue;
                boolean added = f.label != null && addedLabels.contains(f.label);
                if (added || !isMainSubLanguage(f.language)) continue;
                if (select && !g.isTrackSelected(i)) selectTextTrack(g, i);
                return true;
            }
        }
        return false;
    }

    /** Next untried embedded dialogue track used as Nuvio-style golden timing reference (English first, else any). */
    private int[] embeddedRefTrack(Tracks tracks) {
        int[] any = null;
        for (int gi = 0; gi < tracks.getGroups().size(); gi++) {
            Tracks.Group g = tracks.getGroups().get(gi);
            if (g.getType() != C.TRACK_TYPE_TEXT) continue;
            for (int i = 0; i < g.length; i++) {
                if (!g.isTrackSupported(i)) continue;
                String key = g.getMediaTrackGroup().id + "/" + i;
                if (refTriedTracks.contains(key)) continue;
                Format f = g.getTrackFormat(i);
                if (f.label != null && addedLabels.contains(f.label)) continue;
                if (isNonDialogue(f)) continue;
                if (englishLike(f)) return new int[] { gi, i };
                if (any == null) any = new int[] { gi, i };
            }
        }
        return any;
    }

    private boolean startNextRefTrack(Tracks t) {
        if (player == null || t == null) return false;
        int[] ref = embeddedRefTrack(t);
        if (ref == null) return false;
        TrackGroup tg = t.getGroups().get(ref[0]).getMediaTrackGroup();
        refTriedTracks.add(tg.id + "/" + ref[1]);
        boolean alreadyOnRef = t.getGroups().get(ref[0]).isTrackSelected(ref[1])
            && cueRenderer != null && cueRenderer.hasStreamOffset
            && (cueRenderer.trackLabel == null || !addedLabels.contains(cueRenderer.trackLabel));
        refStartGen = alreadyOnRef ? -1 : (cueRenderer != null ? cueRenderer.trackGen : 0);
        refScanning = true;
        refClockStarted = false;
        refScanStartMs = android.os.SystemClock.elapsedRealtime();
        android.util.Log.i("AnisakiSync", "ref-scan start track=" + ref[1] + " startGen=" + refStartGen);
        player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .setOverrideForType(new TrackSelectionOverride(tg, ref[1])).build());
        refreshCues();
        return true;
    }

    /** Compare all downloaded Turkish ASS candidates against buffered embedded cues (~3 ms, zero ONNX). */
    private void finishRefScan(long off) {
        if (syncing || cueRenderer == null || mediaUrl == null || player == null) return;
        final CueRenderer cr = cueRenderer;
        final int gen = tozGen;
        final String url = mediaUrl;
        final int mg = mediaGen;
        final long durMs = player.getDuration();
        final List<Integer> trExtIdx = new ArrayList<>();
        for (int i = 0; i < extSubUris.length; i++) {
            String lg = i < extSubLangs.length ? extSubLangs[i] : null;
            if (isMainSubLanguage(lg)) trExtIdx.add(i);
        }
        // The copy of the buffered embedded cues and the reference map run on the sync executor; only the
        // decisions and the track switch (ExoPlayer) go back to the main thread.
        syncing = true;
        final String[] uris = extSubUris;
        final String[] labels = extSubLabels;
        final int job = syncGeneration;
        final int syncTrack = cueRenderer.trackGen;
        syncJob = syncExec.submit(() -> {
            final List<double[]> refCues = cr.cueTimes(off, true);
            final Object[] mapObj = AutoSync.cuesToMap(refCues);
            if (mapObj == null) {
                android.util.Log.i("AnisakiSync", "ref-scan sparse cues=" + refCues.size() + " -> trying next ref or VAD");
                postUi(() -> {
                    if (job != syncGeneration || syncTrack != cueRenderer.trackGen || mg != mediaGen) return;
                    syncing = false;
                    if (player == null || gen != tozGen || userPickedSub) return;
                    if (startNextRefTrack(player.getCurrentTracks())) {
                        refScanDone = false;
                        return;
                    }
                    autoSyncDone = false; // fall back to AudioTap VAD
                    selectFirstExternalMainSub();
                });
                return;
            }
            if (trExtIdx.isEmpty()) { postUi(() -> { if (job == syncGeneration && syncTrack == cueRenderer.trackGen && mg == mediaGen) syncing = false; }); return; }
            final double from = (double) mapObj[0];
            final float[] refMap = (float[]) mapObj[1];
            int bestI = -1;
            AutoSync.Result bestR = null;
            boolean bestFit = false;
            for (int idx : trExtIdx) {
                if (Thread.currentThread().isInterrupted()) return;
                try {
                    List<double[]> cues = parseAssCues(uris[idx]);
                    if (!subDurationOk(cues, durMs)) continue;
                    if (bestI < 0) bestI = idx;
                    AutoSync.Result r = AutoSync.align(refMap, from, cues, 0, 30);
                    boolean ok = r.fitsRef();
                    android.util.Log.i("AnisakiSync", "ref-cand#" + idx + " fit=" + ok + " shift=" + r.shift + " conf=" + r.confidence + " score=" + r.score + " z=" + r.z + " cues=" + r.cues + " refCues=" + refCues.size());
                    if (bestR == null || (ok && !bestFit) || (ok == bestFit && betterAlignment(r, bestR))) {
                        bestR = r;
                        bestI = idx;
                        bestFit = ok;
                    }
                } catch (Throwable e) {
                    android.util.Log.i("AnisakiSync", "ref-cand#" + idx + " skipped");
                }
            }
            final int pick = bestI;
            final AutoSync.Result pickR = bestR;
            final boolean fit = bestFit;
            postUi(() -> {
                if (job != syncGeneration || syncTrack != cueRenderer.trackGen || mg != mediaGen) return;
                syncing = false;
                if (player == null || gen != tozGen || !url.equals(mediaUrl) || userPickedSub) return;
                if (fit && applyMainSubAlignment(pick, pickR)) {
                    showSynced();
                } else {
                    autoSyncDone = false; // Try audio when the embedded reference did not yield a usable track.
                }
            });
        });
    }

    /**
     * Mid-episode consistency check (Android/TV): if the subtitle picked at startup drifted or was from a
     * different cut/episode mid-way through, silently switch to a candidate that stays consistent here.
     */
    private void runMidConsistencyCheck(long off) {
        if (syncing || audioTap == null || mediaUrl == null || player == null) return;
        if (audioTap.seconds() < 25) return; // not enough sound yet (the same test AudioTap.last makes)
        midVerifyDone = true;
        final AudioTap tap = audioTap;
        final String url = mediaUrl;
        final int mg = mediaGen;
        final long durMs = player.getDuration();
        final int currentPick = refPickedIdx;
        final List<Integer> trExtIdx = new ArrayList<>();
        for (int i = 0; i < extSubUris.length; i++) {
            String lg = i < extSubLangs.length ? extSubLangs[i] : null;
            if (isMainSubLanguage(lg)) trExtIdx.add(i);
        }
        if (trExtIdx.isEmpty()) return;
        syncing = true;
        final String[] uris = extSubUris;
        final int job = syncGeneration;
        final int syncTrack = cueRenderer.trackGen;
        syncJob = syncExec.submit(() -> {
            // the last minute of sound is copied here, off the main thread
            final Object[] heard = tap.last(60, 25);
            if (heard == null) { postUi(() -> { if (job == syncGeneration && syncTrack == cueRenderer.trackGen && mg == mediaGen) syncing = false; }); return; }
            final double from = ((long) heard[0] - off) / 1e6;
            int bestI = -1;
            AutoSync.Result bestR = null;
            AutoSync.Result curR = null;
            boolean bestFit = false;
            boolean currentFit = false;
            try {
                float[] sp = AutoSync.speech(this, (float[]) heard[1]);
                for (int idx : trExtIdx) {
                    if (Thread.currentThread().isInterrupted()) return;
                    try {
                        List<double[]> cues = parseAssCues(uris[idx]);
                        if (!subDurationOk(cues, durMs)) continue;
                        if (bestI < 0) bestI = idx;
                        AutoSync.Result r = AutoSync.align(sp, from, cues, 0, 30);
                        boolean ok = r.fits();
                        if (idx == currentPick) {
                            curR = r;
                            currentFit = ok;
                        }
                        if (bestR == null || (ok && !bestFit) || (ok == bestFit && betterAlignment(r, bestR))) {
                            bestR = r;
                            bestI = idx;
                            bestFit = ok;
                        }
                    } catch (Throwable ignored) {}
                }
            } catch (Throwable ignored) {}
            final int pick = bestI;
            final AutoSync.Result pickR = bestR;
            final AutoSync.Result cur = curR;
            final boolean fit = bestFit;
            final boolean curFit = currentFit;
            postUi(() -> {
                if (job != syncGeneration || syncTrack != cueRenderer.trackGen || mg != mediaGen) return;
                syncing = false;
                if (player == null || !url.equals(mediaUrl) || userPickedSub || tozLive) return;
                // Current subtitle still fits with consistent shift (<= 0.7 s drift): nothing to change
                if (curFit && Math.abs(cur.shift * 1000 - refFirstShiftMs) <= 700) return;
                if (fit && applyMainSubAlignment(pick, pickR)) {
                    showSynced();
                } else {
                    selectSubtitleFallback();
                }
            });
        });
    }

    private void selectTextTrack(Tracks.Group group, int index) {
        player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false)
            .setOverrideForType(new TrackSelectionOverride(group.getMediaTrackGroup(), index)).build());
    }

    private boolean selectTrackByLabel(String label) {
        if (label == null || player == null) return false;
        Tracks tracks = player.getCurrentTracks();
        for (Tracks.Group g : tracks.getGroups()) {
            if (g.getType() != C.TRACK_TYPE_TEXT) continue;
            for (int i = 0; i < g.length; i++) {
                if (g.isTrackSupported(i) && label.equals(g.getTrackFormat(i).label)) {
                    selectTextTrack(g, i);
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Subtitles matched to the sound (same flow as PC MpvPlayer):
     * - On auto startup (~25 s), compares ALL downloaded external Turkish subtitle candidates against one
     *   Silero VAD scan, picks the best fit + applies its shift ("Uygun altyazı bulundu · senkron edildi"),
     *   and uses the highest-scoring Turkish subtitle when no candidate passes the fit checks.
     * - Manual sync from "Zamanlama" aligns the currently active subtitle around the current position.
     */
    private static final int SYNC_SHORT_SEC = 20;
    private static final int SYNC_RETRY_SEC = 65;

    private int syncAudioMinimum() {
        return autoSyncRetries == 0 ? SYNC_SHORT_SEC : autoSyncRetries == 1 ? 25 : SYNC_RETRY_SEC;
    }

    private void runAutoSync(boolean auto) {
        if (syncing || cueRenderer == null || mediaUrl == null || player == null) return;
        if (auto && !autoSyncEnabled) return;
        if (!auto && !textOn()) { showSubNotice("Önce bir altyazı seç"); return; }
        if (!auto) autoSyncDone = true;
        syncing = true;
        long pos = player.getCurrentPosition();
        final long off = cueRenderer.now - pos * 1000; // the renderers' clock − video time
        final boolean shortPass = !auto || autoSyncRetries == 0;
        final int attempt = autoSyncRetries;
        final double minSec = auto ? syncAudioMinimum() : SYNC_SHORT_SEC;
        final AudioTap tap = audioTap;
        // Not enough sound yet. The copy of the last minutes of sound is made on the sync executor, not here.
        if (tap == null || tap.seconds() < minSec) {
            syncing = false;
            if (!auto) {
                int left = tap == null ? (int) minSec : Math.max(1, (int) Math.ceil(minSec - tap.seconds()));
                showSubNotice("Eşitlemek için " + left + " sn daha izle");
            }
            return;
        }
        final double before = subDelayMs / 1000.0;
        final int gen = tozGen;
        final String url = mediaUrl;
        final int mg = mediaGen;
        final long durMs = player.getDuration();
        final CueRenderer cr = cueRenderer;
        // Collect downloaded external Turkish subtitle candidates for PC-style multi-candidate auto scan
        final List<Integer> trExtIdx = new ArrayList<>();
        boolean embeddedMain = embeddedMainSub(player.getCurrentTracks(), false);
        if (auto && alignedSubLabel == null && !userPickedSub && !mainSubRejected && !tozLive && !embeddedMain) {
            for (int i = 0; i < extSubUris.length; i++) {
                String lg = i < extSubLangs.length ? extSubLangs[i] : null;
                if (isMainSubLanguage(lg)) trExtIdx.add(i);
            }
        }
        final boolean hasText = textOn();
        if (trExtIdx.isEmpty() && !hasText) { syncing = false; return; }
        final String[] uris = extSubUris;
        final String[] labels = extSubLabels;
        final int job = syncGeneration;
        final int syncTrack = cueRenderer.trackGen;
        syncJob = syncExec.submit(() -> {
            long started = SystemClock.elapsedRealtime();
            // Already-decoded PCM from the playback sink.
            final Object[] heard = tap.last(shortPass ? SYNC_SHORT_SEC : 180, minSec);
            android.util.Log.i("AnisakiTiming", "sync capture +" + (SystemClock.elapsedRealtime() - started)
                + "ms buffered=" + tap.seconds() + "s candidates=" + Math.max(1, trExtIdx.size()));
            if (heard == null) { postUi(() -> { if (job == syncGeneration && syncTrack == cueRenderer.trackGen && mg == mediaGen) syncing = false; }); return; }
            final double from = ((long) heard[0] - off) / 1e6;
            if (!trExtIdx.isEmpty()) {
                int bestI = -1;
                AutoSync.Result bestR = null;
                boolean bestFit = false;
                String err = null;
                try {
                    float[] sp = AutoSync.speech(this, (float[]) heard[1]);
                    for (int idx : trExtIdx) {
                        if (Thread.currentThread().isInterrupted()) return;
                        long parseStarted = SystemClock.elapsedRealtime();
                        List<double[]> cues = parseAssCues(uris[idx]);
                        android.util.Log.i("AnisakiTiming", "sync candidate " + idx + " parse +"
                            + (SystemClock.elapsedRealtime() - parseStarted) + "ms");
                        if (!subDurationOk(cues, durMs)) continue;
                        if (bestI < 0) bestI = idx;
                        try {
                            AutoSync.Result r = AutoSync.align(sp, from, cues, 0, 30);
                            boolean ok = shortPass ? r.strongAudioMatch() : r.fits();
                            android.util.Log.i("AnisakiSync", "vad-cand#" + idx + " fit=" + ok + " shift=" + r.shift + " conf=" + r.confidence + " score=" + r.score + " z=" + r.z + " cues=" + r.cues);
                            if (bestR == null || (ok && !bestFit) || (ok == bestFit && betterAlignment(r, bestR))) {
                                bestR = r;
                                bestI = idx;
                                bestFit = ok;
                            }
                        } catch (Throwable ignored) {}
                    }
                } catch (Throwable e) {
                    err = e.getMessage();
                }
                final int pick = bestI;
                final AutoSync.Result pickR = bestR;
                final boolean fit = bestFit;
                final String error = err;
                postUi(() -> {
                    if (job != syncGeneration || syncTrack != cueRenderer.trackGen || mg != mediaGen) return;
                    syncing = false;
                    if (player == null || gen != tozGen || !url.equals(mediaUrl) || userPickedSub) return;
                    if (error != null) android.util.Log.w("AnisakiSync", "scan failed");
                    if (fit && applyMainSubAlignment(pick, pickR)) {
                        showSynced();
                        return;
                    }
                    if (attempt < 2 && error == null) {
                        autoSyncRetries = attempt + 1;
                        autoSyncDone = false;
                    } else {
                        selectSubtitleFallback();
                    }
                });
                return;
            }
            AutoSync.Result r = null;
            try {
                float[] sp = AutoSync.speech(this, (float[]) heard[1]);
                List<double[]> cues = cr.cueTimes(off);
                try {
                    r = AutoSync.align(sp, from, cues, before, 30);
                } catch (Exception e) {
                    if (auto || e instanceof InterruptedException) throw e;
                }
                if (!auto && (r == null || !r.strongAudioMatch() || !r.usable())) {
                    long captureStarted = SystemClock.elapsedRealtime();
                    Object[] longer = tap.last(180, SYNC_SHORT_SEC + 1);
                    android.util.Log.i("AnisakiTiming", "sync extended capture +"
                        + (SystemClock.elapsedRealtime() - captureStarted) + "ms");
                    if (longer != null) {
                        float[] extended = AutoSync.speech(this, (float[]) longer[1]);
                        r = AutoSync.align(extended, ((long) longer[0] - off) / 1e6, cues, before, 30);
                    }
                }
            } catch (Throwable e) {
                // Report the outcome below without logging the exception payload.
            }
            final AutoSync.Result res = r;
            postUi(() -> {
                if (job != syncGeneration || syncTrack != cueRenderer.trackGen || mg != mediaGen) return;
                syncing = false;
                android.util.Log.i("AnisakiSync", res == null ? "scan failed" : "shift=" + res.shift + " conf=" + res.confidence + " score=" + res.score + " z=" + res.z + " cues=" + res.cues + " auto=" + auto);
                if (player == null || gen != tozGen || !url.equals(mediaUrl)) return;
                if (res == null) {
                    if (!auto) showSubNotice("Altyazı senkronlanamadı");
                    else if (attempt < 2) { autoSyncRetries = attempt + 1; autoSyncDone = false; }
                    return;
                }
                if (auto && shortPass && (!res.strongAudioMatch() || !res.usable())) {
                    autoSyncRetries = attempt + 1;
                    autoSyncDone = false;
                    return;
                }
                if (res.usable()) {
                    subDelayMs = Math.round((before + res.shift) * 1000);
                    if (cueRenderer != null) cueRenderer.delayUs = subDelayMs * 1000;
                    showSynced();
                } else if (!auto && Math.abs(res.shift) < 0.25 && res.score >= 0.08) {
                    showSynced();
                } else if (auto && !userPickedSub && subDelayMs == 0 && !res.fits() && res.score < 0.08 && res.z < 3.0 && trySubSwap()) {
                    autoSyncDone = false;
                } else if (!auto) {
                    showSubNotice("Ses ile altyazı eşleşmedi");
                }
            });
        });
    }

    /** Selects another subtitle in the same language that the sync hasn't tried (up to three). */
    private boolean trySubSwap() {
        if (syncTried.size() >= 3) return false;
        Tracks tracks = player.getCurrentTracks();
        String lang = null;
        for (Tracks.Group g : tracks.getGroups()) {
            if (g.getType() != C.TRACK_TYPE_TEXT) continue;
            for (int i = 0; i < g.length; i++) if (g.isTrackSelected(i)) {
                Format f = g.getTrackFormat(i);
                lang = iso3(f.language);
                syncTried.add(g.getMediaTrackGroup().id + "/" + i);
            }
        }
        if (lang == null || tozLive) return false;
        for (Tracks.Group g : tracks.getGroups()) {
            if (g.getType() != C.TRACK_TYPE_TEXT) continue;
            for (int i = 0; i < g.length; i++) {
                String key = g.getMediaTrackGroup().id + "/" + i;
                if (syncTried.contains(key) || !lang.equals(iso3(g.getTrackFormat(i).language))) continue;
                syncTried.add(key);
                subDelayMs = 0;
                if (cueRenderer != null) cueRenderer.delayUs = 0;
                player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                    .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, false).setOverrideForType(new TrackSelectionOverride(g.getMediaTrackGroup(), i)).build());
                return true;
            }
        }
        return false;
    }
    /** "Zamanlama": how much later (ms; negative = earlier) the subtitles show, for this video */
    private long subDelayMs;

    private static String delayText(long ms) {
        if (ms == 0) return "Videoyla aynı";
        return String.format(new Locale("tr"), "%+.1f sn", ms / 1000.0).replace('.', ',') + (ms > 0 ? " (geç)" : " (erken)");
    }

    /** Subtitle timing: steps of 0.1 and 0.5 s; the change shows at once and Back returns. */
    private void delayDialog(String focusKey) {
        LinearLayout list = openPanel("Altyazı zamanlaması", delayText(subDelayMs));
        backTo = this::tracksDialog;
        String[] labels = { "0,5 sn geç göster", "0,1 sn geç göster", "0,1 sn erken göster", "0,5 sn erken göster", "Sıfırla" };
        long[] steps = { 500, 100, -100, -500, 0 };
        View cur = null;
        View auto = panelRow("Otomatik eşitle", "Videonun sesine göre, buranın çevresinden", false, v -> { closeEpisodes(); runAutoSync(false); });
        list.addView(auto);
        if ("auto".equals(focusKey)) cur = auto;
        for (int i = 0; i < labels.length; i++) {
            final long st = steps[i];
            final String key = String.valueOf(i);
            View r = panelRow(labels[i], i == 0 ? "Altyazı konuşmadan önce geliyorsa" : i == 3 ? "Altyazı konuşmadan sonra geliyorsa" : null, false, v -> {
                subDelayMs = st == 0 ? 0 : subDelayMs + st;
                if (cueRenderer != null) cueRenderer.delayUs = subDelayMs * 1000;
                delayDialog(key);
            });
            list.addView(r);
            if (key.equals(focusKey)) cur = r;
        }
        focusPanel(cur);
    }
    private List<androidx.media3.common.text.Cue> cuesNow = new ArrayList<>();
    /** Lines met ahead of time (text, start), for when the AI translation is switched on later. */
    private final List<Object[]> aheadLines = new java.util.concurrent.CopyOnWriteArrayList<>();
    /** Lines waiting for the AI, the one on screen first, then the soonest. */
    private final java.util.concurrent.PriorityBlockingQueue<Object[]> lineQueue =
        new java.util.concurrent.PriorityBlockingQueue<>(64, (x, y) -> Long.compare((long) x[1], (long) y[1]));
    private final java.util.Set<String> queued = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private final java.util.Set<String> urgentQueued = java.util.concurrent.ConcurrentHashMap.newKeySet();

    private boolean isActiveTrackTurkish() {
        if (cueRenderer == null) return false;
        String lg = cueRenderer.trackLang;
        if (isMainSubLanguage(lg)) return true;
        String lb = cueRenderer.trackLabel;
        return lb != null && lb.startsWith("Türkçe");
    }

    private final CueRenderer.Listener cueListener = new CueRenderer.Listener() {
        @Override public void ahead(androidx.media3.extractor.text.CuesWithTiming c) {
            boolean skipToz = isActiveTrackTurkish();
            for (androidx.media3.common.text.Cue q : c.cues) {
                if (q.text == null) continue;
                String en = norm(q.text.toString());
                if (en.isEmpty()) continue;
                aheadLines.add(new Object[] { en, c.startTimeUs });
                if (tozLive && !skipToz) queueLine(en, c.startTimeUs);
            }
        }
        @Override public void show(List<androidx.media3.common.text.Cue> cues) {
            cuesNow = cues;
            refreshCues();
        }
        @Override public void trackChanged() {
            aheadLines.clear();
            int generation = cueRenderer.trackGen;
            postUi(() -> {
                if (generation != cueRenderer.trackGen || refScanning) return;
                // A candidate chosen by sync carries its measured delay into the new stream.
                if (alignedSubLabel != null && alignedSubLabel.equals(cueRenderer.trackLabel)) {
                    cancelSubtitleSync();
                    autoSyncDone = true;
                    autoSyncRetries = 0;
                } else {
                    resetSubtitleSync();
                }
            });
        }
    };

    /** Into the AI's queue (once per line); one worker step per line, taking the most urgent line then. */
    private void queueLine(String en, long startUs) {
        if (tozCache.containsKey(en) || !queued.add(en)) return;
        lineQueue.add(new Object[] { en, startUs });
        submit(tozExec, this::translateNext);
    }

    private void translateNext() {
        Object[] it;
        long now = cueRenderer != null ? cueRenderer.now : 0;
        // Drop lines already 2 s in the past so TV CPU isn't wasted on vanished subtitles; on-screen lines use MIN.
        while ((it = lineQueue.poll()) != null && (long) it[1] != Long.MIN_VALUE && (long) it[1] < now - 2_000_000) queued.remove((String) it[0]);
        if (it == null || !tozLive) return;
        String en = (String) it[0];
        long startUs = (long) it[1];
        queued.remove(en);
        urgentQueued.remove(en);
        if (tozCache.containsKey(en)) return;
        long t0 = android.os.SystemClock.elapsedRealtime();
        String tr = null;
        try { tr = tozLine(en); } catch (Throwable e) { android.util.Log.w("AnisakiToz", "tozLine failed"); }
        if (tr == null || tr.isEmpty()) {
            android.util.Log.w("AnisakiToz", "empty translation");
            return;
        }
        long durMs = android.os.SystemClock.elapsedRealtime() - t0;
        long doneNow = cueRenderer != null ? cueRenderer.now : 0;
        long leadMs = startUs == Long.MIN_VALUE ? -9999 : (startUs - doneNow) / 1000;
        if (tozLogCount < 20 || durMs > 1000 || leadMs < 0) {
            tozLogCount++;
            android.util.Log.i("AnisakiToz", "ok (" + durMs + "ms, lead=" + leadMs + "ms)");
        }
        final String out = tr;
        postUi(() -> { tozCache.put(en, out); refreshCues(); });
    }

    /**
     * The lines on screen into the subtitle view: as they are, or (AI on) each one in Turkish, kept where the
     * file places it. A line not translated yet is asked for first and shows when ready, never in English.
     */
    private void showSubtitleCues(List<androidx.media3.common.text.Cue> cues) {
        if (tv() || cues.size() < 2) {
            subtitleView.setCues(cues);
            return;
        }
        // Cues forced to the same bottom position need a shared text layout.
        List<androidx.media3.common.text.Cue> visible = new ArrayList<>();
        android.text.SpannableStringBuilder lines = new android.text.SpannableStringBuilder();
        for (androidx.media3.common.text.Cue cue : cues) {
            if (cue.text == null) {
                visible.add(cue);
            } else if (cue.text.length() > 0) {
                if (lines.length() > 0) lines.append('\n');
                lines.append(cue.text);
            }
        }
        if (lines.length() > 0) visible.add(new androidx.media3.common.text.Cue.Builder().setText(lines).build());
        subtitleView.setCues(visible);
    }

    private void refreshCues() {
        androidx.media3.ui.SubtitleView sv = view != null ? subtitleView : null;
        if (sv == null) return;
        if (refScanning || !renderedMediaFrame || subtitleSeekPosition != C.TIME_UNSET
                || player == null || player.getPlaybackState() == Player.STATE_BUFFERING) {
            sv.setCues(java.util.Collections.emptyList());
            return;
        }
        if (!tozLive) {
            List<androidx.media3.common.text.Cue> l = new ArrayList<>();
            for (androidx.media3.common.text.Cue q : cuesNow) l.add(place(q));
            showSubtitleCues(l);
            return;
        }
        if (isActiveTrackTurkish()) {
            sv.setCues(java.util.Collections.emptyList());
            return;
        }
        List<androidx.media3.common.text.Cue> l = new ArrayList<>();
        for (androidx.media3.common.text.Cue q : cuesNow) {
            if (q.text == null) { l.add(place(q)); continue; }
            q = place(q);
            String en = norm(q.text.toString());
            if (en.isEmpty()) continue;
            String tr = tozCache.get(en);
            if (tr != null) l.add(q.buildUpon().setText(tr).build());
            else if (urgentQueued.add(en)) {
                // Promote currently visible on-screen line to highest priority once (even if queued earlier
                // by ahead()), so speeding up to 2x never leaves on-screen subtitles stuck behind a backlog.
                queued.add(en);
                lineQueue.add(new Object[] { en, Long.MIN_VALUE });
                submit(tozExec, this::translateNext);
            }
        }
        showSubtitleCues(l);
    }

    void finishWithResult() {
        Intent r = new Intent();
        if (player != null) {
            r.putExtra("position", player.getCurrentPosition());
            r.putExtra("duration", player.getDuration() == C.TIME_UNSET ? 0 : player.getDuration());
        }
        r.putExtra("action", action);
        setResult(RESULT_OK, r);
        finish();
    }

    private void handleBack() {
        if (epPanel != null) { panelBack(); return; }
        if (locked) { lockOverlay.setVisibility(View.VISIBLE); return; }
        finishWithResult();
    }

    @Override public void onBackPressed() {
        handleBack();
    }

    private void togglePlay() {
        if (player.getPlayerError() != null) {
            long p = player.getCurrentPosition();
            player.seekTo(p);
            player.prepare();
        }
        if (player.isPlaying()) player.pause(); else player.play();
    }

    @Override protected void onPause() {
        super.onPause();
        paused = true;
        // No startup recovery or reconnect while the page is in the background; onResume re-arms what is still needed
        ui.removeCallbacks(startupWatchdog);
        if (ioRetry != null) ui.removeCallbacks(ioRetry);
        if (player != null) {
            resumeAfterPause = player.isPlaying() || player.getPlayWhenReady();
            player.pause();
        }
    }

    @Override protected void onResume() {
        super.onResume();
        paused = false;
        if (!firstFrame && player != null && watchdogAt > 0 && !isFinishing()) {
            long left = watchdogAt - SystemClock.elapsedRealtime();
            ui.removeCallbacks(startupWatchdog);
            ui.postDelayed(startupWatchdog, Math.max(1_000, left));
        }
        if (ioRetry != null) {
            resumeAfterPause = false;
            ui.postDelayed(ioRetry, 1000); // the pending reconnect seeks, prepares and plays by itself
        } else if (resumeAfterPause && player != null) {
            resumeAfterPause = false;
            if (player.getPlayerError() != null) player.prepare();
            player.play();
        }
        applyLateSubtitles();
    }

    @Override public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
            thumbs.clear();
            tozCache.clear();
            aheadLines.clear();
        }
    }

    @Override protected void onDestroy() {
        destroyed = true;
        if (current == this) current = null;
        pending = null;
        keepPage = false;
        tozExec.shutdownNow();
        syncExec.shutdownNow();
        thumbExec.shutdownNow();
        ui.removeCallbacksAndMessages(null);
        if (player != null) player.release();
        player = null;
        super.onDestroy();
    }
}
