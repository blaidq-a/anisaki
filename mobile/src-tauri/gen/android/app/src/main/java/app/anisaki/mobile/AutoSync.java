package app.anisaki.mobile;

import android.content.Context;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.LongBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

/**
 * Automatic subtitle sync, the same way as the PC player (src/renderer/src/lib/autosync.ts):
 * 1. the last few minutes of sound the player played (AudioTap, 16 kHz mono),
 * 2. Silero VAD (small speech detector, any language) marks where people talk,
 * 3. the subtitle lines are slid over that speech map; the shift where line starts best meet speech wins.
 * Runs on a worker thread.
 */
final class AutoSync {
    static final int RATE = 16000;
    static final int FRAME = 512; // samples per Silero frame = 32 ms
    static final double FRAME_SEC = FRAME / (double) RATE;

    static final class Result {
        double shift, confidence, gain, score, z;
        int cues;
        /** One clear shift wins and the lines meet speech there (PC: checkSub — audio VAD) */
        boolean fits() {
            if ((confidence >= 0.35 && score >= 0.12) || (score >= 0.20 && z >= 4.0)) return true;
            // Short dense-dialogue clips (25 s) have wider peaks (lower conf / z~3.0-3.5) despite very high score.
            return score >= 0.42 && z >= 2.8 && Math.abs(shift) <= 8.0;
        }
        boolean strongAudioMatch() {
            return confidence >= 0.45 && score >= 0.20 && z >= 4.0;
        }
        /** Stricter threshold for clean cue-to-cue alignment against an embedded reference subtitle. */
        boolean fitsRef() {
            if (cues < 10) return false;
            if (Math.abs(shift) > 12.0) return score >= 0.32 && confidence >= 0.48 && z >= 4.5;
            return (confidence >= 0.40 && score >= 0.24 && z >= 3.8)
                || (score >= 0.35 && z >= 4.2)
                || (score >= 0.55 && z >= 2.8 && Math.abs(shift) <= 8.0);
        }
        /** Worth moving the subtitles to (PC: runAutoSync) */
        boolean usable() { return confidence >= 0.35 && !(Math.abs(shift) >= 0.2 && gain < 0.05); }
    }

    private static java.io.File modelFile;

    private static synchronized java.io.File unpackModel(Context c) throws Exception {
        if (modelFile != null && modelFile.exists() && modelFile.length() > 0) return modelFile;
        java.io.File out = new java.io.File(c.getCacheDir(), "silero_vad_v5.onnx");
        if (!out.exists() || out.length() == 0) {
            java.io.File tmp = new java.io.File(c.getCacheDir(), "silero_vad_v5.onnx.part");
            try (InputStream in = c.getAssets().open("silero_vad_v5.onnx");
                 java.io.FileOutputStream fos = new java.io.FileOutputStream(tmp)) {
                byte[] buf = new byte[65536];
                int r;
                while ((r = in.read(buf)) > 0) fos.write(buf, 0, r);
            }
            if (!tmp.renameTo(out)) out = tmp;
        }
        modelFile = out;
        return out;
    }

    /**
     * Nuvio-style lightweight reference timeline: converts an embedded subtitle's [start, end] cues into
     * the same 32 ms occupancy array that Silero VAD returns, so `align()` matches external subtitles in
     * a few milliseconds with zero audio decoding or ONNX inference. Returns { fromSec (Double), float[] }.
     */
    static Object[] cuesToMap(List<double[]> cues) {
        if (cues == null || cues.size() < 10) return null;
        double minT = Double.POSITIVE_INFINITY, maxT = Double.NEGATIVE_INFINITY, totalDur = 0;
        int valid = 0;
        for (double[] c : cues) {
            if (c[1] > c[0] && c[1] - c[0] < 20.0) {
                if (c[0] < minT) minT = c[0];
                if (c[1] > maxT) maxT = c[1];
                totalDur += c[1] - c[0];
                valid++;
            }
        }
        // Guard against untitled Signs & Songs tracks (sparse short cues) and tiny windows
        if (valid < 10 || totalDur < 15.0 || maxT - minT < 18.0) return null;
        double from = Math.max(0.0, minT - 2.0);
        double span = Math.min(420.0, maxT + 2.0 - from);
        int n = (int) Math.ceil(span / FRAME_SEC);
        if (n < 100) return null;
        float[] map = new float[n];
        for (double[] c : cues) {
            if (c[1] <= c[0] || c[1] - c[0] >= 20.0) continue;
            int a = Math.max(0, (int) Math.floor((c[0] - from) / FRAME_SEC));
            int b = Math.min(n, (int) Math.ceil((c[1] - from) / FRAME_SEC));
            for (int i = a; i < b; i++) map[i] = 1f;
        }
        return new Object[] { from, map };
    }

    /** Speech probability (0..1) for every 32 ms frame. */
    static float[] speech(Context c, float[] pcm) throws Exception {
        // Load from an unpacked file path instead of byte[]: on 32-bit ARM (armeabi-v7a TVs),
        // OrtSession.createSession(byte[]) can hit SIGBUS (BUS_ADRALN) on unaligned JNI buffers.
        long started = android.os.SystemClock.elapsedRealtime();
        java.io.File mf = unpackModel(c);
        OrtEnvironment env = OrtEnvironment.getEnvironment();
        try (OrtSession.SessionOptions o = new OrtSession.SessionOptions()) {
            o.setIntraOpNumThreads(1);
            // On 32-bit ARM (armeabi-v7a TVs), disable mmap and aggressive graph fusion so protobuf initializers
            // at unaligned file offsets don't trigger SIGBUS (BUS_ADRALN).
            if (!android.os.Process.is64Bit()) {
                o.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.NO_OPT);
                o.addConfigEntry("session.use_mmap", "0");
            }
            try (OrtSession s = env.createSession(mf.getAbsolutePath(), o);
                 OnnxTensor sr = OnnxTensor.createTensor(env, LongBuffer.wrap(new long[] { RATE }), new long[0])) {
                android.util.Log.i("AnisakiTiming", "sync VAD setup +"
                    + (android.os.SystemClock.elapsedRealtime() - started) + "ms");
                long inferenceStarted = android.os.SystemClock.elapsedRealtime();
                int frames = pcm.length / FRAME;
                float[] out = new float[frames];
                float[][][] state = new float[2][1][128];
                float[] ctx = new float[64];
                for (int f = 0; f < frames; f++) {
                    if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
                    float[] input = new float[64 + FRAME];
                    System.arraycopy(ctx, 0, input, 0, 64);
                    System.arraycopy(pcm, f * FRAME, input, 64, FRAME);
                    System.arraycopy(pcm, f * FRAME + FRAME - 64, ctx, 0, 64);
                    Map<String, OnnxTensor> in = new HashMap<>();
                    try (OnnxTensor x = OnnxTensor.createTensor(env, new float[][] { input });
                         OnnxTensor st = OnnxTensor.createTensor(env, state)) {
                        in.put("input", x);
                        in.put("state", st);
                        in.put("sr", sr);
                        try (OrtSession.Result r = s.run(in)) {
                            out[f] = ((float[][]) r.get("output").get().getValue())[0][0];
                            state = (float[][][]) r.get("stateN").get().getValue();
                        }
                    }
                }
                android.util.Log.i("AnisakiTiming", "sync VAD +" + (android.os.SystemClock.elapsedRealtime()
                    - inferenceStarted) + "ms audio=" + frames * FRAME_SEC + "s frames=" + frames);
                return out;
            }
        }
    }

    /**
     * Score every shift in ±range around the current delay (PC: align in autosync.ts).
     * + speech in the first 70 % of each line, − speech in the 0.4 s before it, − speech outside lines.
     */
    static Result align(float[] speech, double from, List<double[]> cues, double delay, double range) throws Exception {
        long started = android.os.SystemClock.elapsedRealtime();
        int n = speech.length;
        List<double[]> local = new ArrayList<>();
        for (double[] c : cues) if (c[1] + delay > from - range && c[0] + delay < from + n * FRAME_SEC + range) local.add(c);
        if (local.size() < 8) throw new Exception("Bu kısımda eşleştirmeye yetecek kadar altyazı satırı yok; konuşmanın bol olduğu bir yerde tekrar dene.");
        double[] prefix = new double[n + 1];
        for (int i = 0; i < n; i++) prefix[i + 1] = prefix[i] + speech[i];
        int pre = (int) Math.round(0.4 / FRAME_SEC), maxK = (int) Math.round(range / FRAME_SEC);
        double[] scores = new double[maxK * 2 + 1];
        Arrays.fill(scores, Double.NEGATIVE_INFINITY);
        for (int k = -maxK; k <= maxK; k++) {
            if (Thread.currentThread().isInterrupted()) throw new InterruptedException();
            double shift = delay + k * FRAME_SEC;
            double inside = 0, len = 0, before = 0, beforeLen = 0, covered = 0, coveredLen = 0;
            for (double[] c : local) {
                int a = (int) Math.floor((c[0] + shift - from) / FRAME_SEC);
                int e = (int) Math.ceil((c[1] + shift - from) / FRAME_SEC);
                int core = a + Math.max(1, (int) Math.round((e - a) * 0.7));
                int ca = Math.max(0, a), cb = Math.min(n, core);
                if (cb > ca) { inside += sum(prefix, n, ca, cb); len += cb - ca; }
                before += sum(prefix, n, a - pre, a);
                beforeLen += Math.max(0, Math.min(n, a) - Math.max(0, a - pre));
                covered += sum(prefix, n, a, e);
                coveredLen += Math.max(0, Math.min(n, e) - Math.max(0, a));
            }
            if (len < 60) continue;
            double outside = (prefix[n] - covered) / Math.max(1, n - coveredLen);
            scores[k + maxK] = inside / len - 0.5 * (beforeLen > 0 ? before / beforeLen : 0) - 0.5 * outside;
        }
        int best = maxK;
        for (int i = 0; i < scores.length; i++) if (scores[i] > scores[best]) best = i;
        if (Double.isInfinite(scores[best])) throw new Exception("Altyazı satırları bu kısımla örtüşmüyor.");
        int away = (int) Math.round(1.5 / FRAME_SEC);
        double second = Double.NEGATIVE_INFINITY;
        List<Double> finite = new ArrayList<>();
        for (int i = 0; i < scores.length; i++) {
            if (Double.isInfinite(scores[i])) continue;
            finite.add(scores[i]);
            if (Math.abs(i - best) > away && scores[i] > second) second = scores[i];
        }
        java.util.Collections.sort(finite);
        double median = finite.get(finite.size() / 2), peak = scores[best];
        Result r = new Result();
        r.confidence = peak > median ? Math.max(0, Math.min(1, (peak - Math.max(second, median)) / (peak - median))) : 0;
        double mean = 0;
        for (double v : finite) mean += v;
        mean /= finite.size();
        double sd = 0;
        for (double v : finite) sd += (v - mean) * (v - mean);
        sd = Math.sqrt(sd / finite.size());
        if (sd == 0) sd = 1e-9;
        r.z = (peak - mean) / sd;
        double atZero = scores[maxK];
        r.gain = Double.isInfinite(atZero) ? peak : peak - atZero;
        r.score = peak;
        r.cues = local.size();
        r.shift = Math.round((best - maxK) * FRAME_SEC * 100) / 100.0;
        android.util.Log.i("AnisakiTiming", "sync search +" + (android.os.SystemClock.elapsedRealtime()
            - started) + "ms offsets=" + scores.length + " cues=" + local.size() + " step=" + FRAME_SEC + "s");
        return r;
    }

    private static double sum(double[] prefix, int n, int a, int b) {
        a = Math.max(0, Math.min(n, a));
        b = Math.max(0, Math.min(n, b));
        return b > a ? prefix[b] - prefix[a] : 0;
    }
}
