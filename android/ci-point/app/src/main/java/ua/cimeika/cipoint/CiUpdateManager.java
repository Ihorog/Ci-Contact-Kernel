package ua.cimeika.cipoint;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class CiUpdateManager {
    interface Callback {
        void onUpdateReady(JSONObject update);
        void onUpdateState(String state, JSONObject evidence);
    }

    private static final String PREFS = "ci_point_update";
    private static final String PREF_READY = "ready_json";
    private static final String LATEST_RELEASE =
            "https://api.github.com/repos/Ihorog/Ci-Contact-Kernel/releases/latest";
    private static final Object DOWNLOAD_LOCK = new Object();

    private final Context context;
    private final Callback callback;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final SharedPreferences prefs;
    private volatile boolean closed;
    private volatile boolean ready;
    private final SharedPreferences.OnSharedPreferenceChangeListener readyListener =
            (preferences, key) -> { if (PREF_READY.equals(key) && !closed) restoreReady(); };

    CiUpdateManager(Context context, Callback callback) {
        this.context = context.getApplicationContext();
        this.callback = callback;
        this.prefs = this.context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    void start() {
        prefs.registerOnSharedPreferenceChangeListener(readyListener);
        restoreReady();
        CiUpdateScheduler.schedule(context);
        checkNow();
    }

    private void restoreReady() {
        executor.execute(() -> {
            JSONObject cached = readyUpdate();
            ready = cached != null;
            if (cached != null && !closed) deliverReady(cached);
        });
    }

    void checkNow() {
        checkNow(null);
    }

    void checkNow(Runnable done) {
        if (closed) {
            if (done != null) done.run();
            return;
        }
        executor.execute(() -> {
            try {
                JSONObject release = getJson(LATEST_RELEASE);
                JSONObject update = resolveUpdate(release);
                if (update == null) return;
                synchronized (DOWNLOAD_LOCK) {
                    if (!closed) publishDownload(update);
                }
            } catch (Exception exc) {
                deliverState("update_check_failed", evidence("error", exc.getClass().getSimpleName()));
            } finally {
                if (done != null) done.run();
            }
        });
    }

    private void publishDownload(JSONObject update) throws Exception {
        File apk = downloadAndVerify(update);
        if (closed) return;
        update.put("local_path", apk.getAbsolutePath());
        update.put("state", "update_ready");
        if (!prefs.edit().putString(PREF_READY, update.toString()).commit()) {
            throw new IllegalStateException("update_storage_failed");
        }
    }

    boolean hasReadyUpdate() {
        return ready;
    }

    JSONObject readyUpdate() {
        String raw = prefs.getString(PREF_READY, "");
        if (raw == null || raw.trim().isEmpty()) return null;
        try {
            JSONObject update = new JSONObject(raw);
            if (compareVersions(BuildConfig.VERSION_NAME, update.optString("version", "0")) >= 0) return null;
            File apk = new File(update.optString("local_path", ""));
            if (!apk.isFile()) return null;
            if (!verifyDigest(apk, update.optString("sha256", ""))) return null;
            return update;
        } catch (Exception ignored) {
            return null;
        }
    }

    boolean installReady() {
        if (closed || !prefs.contains(PREF_READY)) return false;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !context.getPackageManager().canRequestPackageInstalls()) {
            Intent gate = new Intent(context, CiInstallPermissionActivity.class);
            gate.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(gate);
            deliverState("install_permission_required", new JSONObject());
            return false;
        }

        executor.execute(() -> {
            JSONObject update = readyUpdate();
            if (update == null) {
                ready = false;
                deliverState("installer_failed", evidence("error", "verification_failed"));
                return;
            }
            mainHandler.post(() -> { if (!closed) installVerified(update); });
        });
        return true;
    }

    private void installVerified(JSONObject update) {
        try {
            File apk = new File(update.getString("local_path"));
            Uri uri = FileProvider.getUriForFile(
                    context,
                    context.getPackageName() + ".updates",
                    apk
            );
            Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE);
            install.setData(uri);
            install.addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK
                            | Intent.FLAG_GRANT_READ_URI_PERMISSION
            );
            install.putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true);
            install.putExtra(Intent.EXTRA_RETURN_RESULT, false);
            context.startActivity(install);
            deliverState("installer_opened", update);
        } catch (Exception exc) {
            deliverState("installer_failed", evidence("error", exc.getClass().getSimpleName()));
        }
    }

    void acknowledgeInstalledVersion() {
        executor.execute(() -> {
            JSONObject update;
            try { update = new JSONObject(prefs.getString(PREF_READY, "")); }
            catch (Exception invalid) { return; }
            if (compareVersions(BuildConfig.VERSION_NAME, update.optString("version", "0")) >= 0) {
                prefs.edit().remove(PREF_READY).apply();
                ready = false;
                deliverState("update_installed", update);
            }
        });
    }

    void close() {
        closed = true;
        prefs.unregisterOnSharedPreferenceChangeListener(readyListener);
        executor.shutdownNow();
    }

    private JSONObject resolveUpdate(JSONObject release) throws Exception {
        String tag = release.optString("tag_name", "");
        String version = tag.startsWith("ci-point-v")
                ? tag.substring("ci-point-v".length())
                : "";
        if (!version.matches("[0-9]+[.][0-9]+[.][0-9]+") || compareVersions(version, BuildConfig.VERSION_NAME) <= 0) {
            return null;
        }

        JSONArray assets = release.optJSONArray("assets");
        if (assets == null) return null;
        JSONObject asset = null;
        for (int i = 0; i < assets.length(); i++) {
            JSONObject candidate = assets.optJSONObject(i);
            if (candidate == null) continue;
            String name = candidate.optString("name", "");
            if (name.equals("Ci-Point-v" + version + ".apk")) {
                asset = candidate;
                break;
            }
        }
        if (asset == null) return null;

        String digest = asset.optString("digest", "");
        String sha256 = digest.startsWith("sha256:") ? digest.substring(7) : "";
        if (!sha256.matches("[0-9a-f]{64}")) return null;

        JSONObject out = new JSONObject();
        out.put("version", version);
        out.put("version_code", parseVersionCode(version));
        out.put("sha256", sha256);
        out.put("download_url", asset.getString("browser_download_url"));
        out.put("release_url", release.optString("html_url", ""));
        out.put("release_id", release.optLong("id", 0L));
        return out;
    }

    private File downloadAndVerify(JSONObject update) throws Exception {
        String version = update.getString("version");
        File dir = new File(context.getCacheDir(), "ci-updates");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IllegalStateException("update_dir_unavailable");
        }
        File apk = new File(dir, "Ci-Point-v" + version + "-" + update.getString("sha256") + ".apk");
        if (apk.isFile() && verifyDigest(apk, update.getString("sha256"))) {
            return apk;
        }

        HttpURLConnection connection = (HttpURLConnection)
                new URL(update.getString("download_url")).openConnection();
        connection.setConnectTimeout(7000);
        connection.setReadTimeout(30000);
        connection.setRequestProperty("User-Agent", "Ci-Point/" + BuildConfig.VERSION_NAME);
        connection.setInstanceFollowRedirects(true);
        int status = connection.getResponseCode();
        if (status < 200 || status >= 300) {
            throw new IllegalStateException("download_http_" + status);
        }
        try (InputStream input = connection.getInputStream();
             FileOutputStream output = new FileOutputStream(apk, false)) {
            byte[] buffer = new byte[16384];
            for (int read = input.read(buffer); read >= 0; read = input.read(buffer)) {
                if (read > 0) output.write(buffer, 0, read);
            }
            output.getFD().sync();
        }
        if (!verifyDigest(apk, update.getString("sha256"))) {
            apk.delete();
            throw new IllegalStateException("sha256_mismatch");
        }
        return apk;
    }

    private boolean verifyDigest(File file, String expected) {
        if (file == null || expected == null || expected.isEmpty()) return false;
        try (InputStream input = new java.io.FileInputStream(file)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[16384];
            for (int read = input.read(buffer); read >= 0; read = input.read(buffer)) {
                if (read > 0) digest.update(buffer, 0, read);
            }
            StringBuilder actual = new StringBuilder();
            for (byte b : digest.digest()) {
                actual.append(String.format(Locale.ROOT, "%02x", b & 0xff));
            }
            return expected.equalsIgnoreCase(actual.toString());
        } catch (Exception ignored) {
            return false;
        }
    }

    private JSONObject getJson(String endpoint) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(endpoint).openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(10000);
        connection.setRequestProperty("Accept", "application/vnd.github+json");
        connection.setRequestProperty("User-Agent", "Ci-Point/" + BuildConfig.VERSION_NAME);
        int status = connection.getResponseCode();
        if (status < 200 || status >= 300) {
            throw new IllegalStateException("release_http_" + status);
        }
        StringBuilder raw = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
            for (String line = reader.readLine(); line != null; line = reader.readLine()) {
                raw.append(line);
            }
        }
        return new JSONObject(raw.toString());
    }

    private void deliverReady(JSONObject update) {
        mainHandler.post(() -> {
            if (!closed && callback != null) callback.onUpdateReady(update);
        });
    }

    private void deliverState(String state, JSONObject evidence) {
        mainHandler.post(() -> {
            if (!closed && callback != null) callback.onUpdateState(state, evidence);
        });
    }

    private JSONObject evidence(String key, String value) {
        JSONObject out = new JSONObject();
        try {
            out.put(key, value);
        } catch (Exception ignored) { }
        return out;
    }

    static int compareVersions(String left, String right) {
        String[] a = left == null ? new String[0] : left.split("\\.");
        String[] b = right == null ? new String[0] : right.split("\\.");
        int size = Math.max(a.length, b.length);
        for (int i = 0; i < size; i++) {
            int av = i < a.length ? parsePart(a[i]) : 0;
            int bv = i < b.length ? parsePart(b[i]) : 0;
            if (av != bv) return Integer.compare(av, bv);
        }
        return 0;
    }

    private static int parsePart(String value) {
        try {
            String digits = value == null ? "" : value.replaceAll("[^0-9].*$", "");
            return digits.isEmpty() ? 0 : Integer.parseInt(digits);
        } catch (Exception ignored) {
            return 0;
        }
    }

    private static int parseVersionCode(String version) {
        String[] parts = version == null ? new String[0] : version.split("\\.");
        int major = parts.length > 0 ? parsePart(parts[0]) : 0;
        int minor = parts.length > 1 ? parsePart(parts[1]) : 0;
        int patch = parts.length > 2 ? parsePart(parts[2]) : 0;
        return major * 10000 + minor * 100 + patch;
    }
}
