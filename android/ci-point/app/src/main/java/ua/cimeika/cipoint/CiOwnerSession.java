package ua.cimeika.cipoint;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class CiOwnerSession {
    static final String CONTACT = "https://itrapcdvlhvyahbdvpdc.supabase.co/functions/v1/ci-link";
    private static final String AUTH = "https://itrapcdvlhvyahbdvpdc.supabase.co/auth/v1/token?grant_type=";
    private static final String KEY = "ci.owner.session.v1";
    private static final Object LOCK = new Object();
    private final SharedPreferences prefs;
    private final Transport transport;

    interface Transport {
        JSONObject post(String url, JSONObject body, String token) throws Exception;
    }

    static final class HttpError extends IOException {
        final int status;
        final boolean ownerMiss;
        HttpError(int status) { this(status, false); }
        HttpError(int status, boolean miss) {
            super("HTTP " + status);
            this.status = status;
            ownerMiss = status == 404 && miss;
        }
    }

    CiOwnerSession(Context context) {
        this(context, CiOwnerSession::post);
    }

    CiOwnerSession(Context context, Transport transport) {
        prefs = context.getSharedPreferences(KEY, Context.MODE_PRIVATE);
        this.transport = transport;
    }

    static boolean enabled() { return CONTACT.equals(BuildConfig.CI_CLOUD_SIGNAL_URL); }

    private static JSONObject post(String endpoint, JSONObject body, String token) throws Exception {
        if (CiEmailOtp.endpoint(endpoint))
            return send(new URL(endpoint), body, "", BuildConfig.CI_AUTH_PUBLIC_KEY);
        if (!endpoint.startsWith(AUTH) && !CONTACT.equals(endpoint)) throw new IOException("invalid_contact_origin");
        if (CONTACT.equals(endpoint) && !body.optString("mode").matches("point[.](read|contact|approve)"))
            throw new IOException("route_unavailable");
        return send(new URL(endpoint), body, token, BuildConfig.CI_AUTH_PUBLIC_KEY);
    }

    static JSONObject send(URL url, JSONObject body, String token, String apiKey) throws Exception {
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        try {
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(8000);
            c.setReadTimeout(12000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            if (body.has("operationId")) c.setRequestProperty("Idempotency-Key", body.getString("operationId"));
            c.setRequestProperty("Content-Type", "application/json");
            if (!apiKey.isEmpty()) c.setRequestProperty("apikey", apiKey);
            if (!token.isEmpty()) {
                c.setRequestProperty("Authorization", "Bearer " + token);
            }
            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            if (CiEmailOtp.endpoint(url.toString())) c.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = c.getOutputStream()) {
                out.write(payload);
            }
            int status = c.getResponseCode();
            if (status == 404 && CONTACT.equals(url.toString()) && "point.read".equals(body.optString("mode"))) {
                try (InputStream in = c.getErrorStream(); ByteArrayOutputStream error = new ByteArrayOutputStream()) {
                    if (in != null) {
                        int b;
                        while (error.size() < 1024 && (b = in.read()) != -1) error.write(b);
                        if (error.size() < 1024) {
                            JSONObject result = new JSONObject(error.toString("UTF-8"));
                            throw new HttpError(status, "operation_not_found".equals(result.optString("error")));
                        }
                    }
                } catch (org.json.JSONException ignored) { }
            }
            if (status < 200 || status >= 300) throw new HttpError(status);
            try (InputStream in = c.getInputStream(); ByteArrayOutputStream data = new ByteArrayOutputStream()) {
                byte[] bytes = new byte[4096];
                int count;
                while ((count = in.read(bytes)) != -1) {
                    if (data.size() + count > 131072) throw new IOException("response_too_large");
                    data.write(bytes, 0, count);
                }
                return new JSONObject(data.toString("UTF-8"));
            }
        } finally { c.disconnect(); }
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY)) return (SecretKey) store.getKey(KEY, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    private JSONObject load() throws Exception {
        String blob = prefs.getString("session", "");
        if (blob.isEmpty()) return new JSONObject();
        JSONObject box = new JSONObject(blob);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(box.getString("iv"), Base64.NO_WRAP)));
        byte[] data = cipher.doFinal(Base64.decode(box.getString("data"), Base64.NO_WRAP));
        return new JSONObject(new String(data, StandardCharsets.UTF_8));
    }

    private JSONObject save(JSONObject auth, String expected) throws Exception {
        String owner = auth.getJSONObject("user").getString("id");
        if (owner.isEmpty() || (!expected.isEmpty() && !expected.equals(owner))) throw new IOException("owner_mismatch");
        JSONObject session = new JSONObject().put("owner", owner)
                .put("access", auth.getString("access_token")).put("refresh", auth.getString("refresh_token"))
                .put("until", System.currentTimeMillis() / 1000 + auth.getLong("expires_in"));
        if (session.getString("access").isEmpty() || session.getString("refresh").isEmpty()) throw new IOException("invalid_session");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        byte[] data = cipher.doFinal(session.toString().getBytes(StandardCharsets.UTF_8));
        JSONObject box = new JSONObject().put("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .put("data", Base64.encodeToString(data, Base64.NO_WRAP));
        if (!prefs.edit().putString("session", box.toString()).commit()) throw new IOException("session_storage");
        return session;
    }

    CiEmailOtp recovery() {
        return new CiEmailOtp(new CiEmailOtp.State() {
            private static final String LATCH = "owner.otp.requested.v1";
            public boolean claimed() { return prefs.getBoolean(LATCH, false); }
            public boolean claim() { return prefs.edit().putBoolean(LATCH, true).commit(); }
            public void persist(JSONObject auth, String owner) throws Exception {
                synchronized (LOCK) {
                    String previous = load().optString("owner");
                    if (!previous.isEmpty() && !owner.equals(previous)) throw new IOException("owner_mismatch");
                    save(auth, owner);
                }
            }
        }, transport);
    }

    void signIn(String email, String password) throws Exception {
        synchronized (LOCK) {
            JSONObject auth = transport.post(AUTH + "password",
                    new JSONObject().put("email", email.trim()).put("password", password), "");
            save(auth, load().optString("owner"));
        }
    }

    String owner() {
        // Read a single immutable encrypted snapshot without waiting on network I/O.
        try { return load().optString("owner"); }
        catch (Exception e) { return ""; }
    }

    private JSONObject refresh(JSONObject session, String owner) throws Exception {
        JSONObject body = new JSONObject().put("refresh_token", session.getString("refresh"));
        return save(transport.post(AUTH + "refresh_token", body, ""), owner);
    }

    JSONObject request(String owner, String mode, String operation, String intent) throws Exception {
        synchronized (LOCK) {
            JSONObject session = load();
            if (owner.isEmpty() || !owner.equals(session.optString("owner"))) throw new IOException("owner_required");
            JSONObject body = new JSONObject().put("mode", mode).put("operationId", operation);
            if (intent != null) body.put("point", new JSONObject().put("intent", intent));
            if (session.getLong("until") <= System.currentTimeMillis() / 1000 + 30) session = refresh(session, owner);
            JSONObject reply;
            try {
                reply = transport.post(CONTACT, body, session.getString("access"));
            } catch (HttpError e) {
                if (e.status != 401) throw e;
                session = refresh(session, owner);
                reply = transport.post(CONTACT, body, session.getString("access"));
            }
            JSONObject core = reply.getJSONObject("core");
            if (!operation.equals(reply.getString("operationId"))
                    || !operation.equals(core.getJSONObject("task").getString("signalId"))) throw new IOException("operation_mismatch");
            return core;
        }
    }

    JSONObject receipt(String owner, String operation, String hash, boolean read) throws Exception {
        synchronized (LOCK) {
            JSONObject session = load();
            if (!enabled() || owner.isEmpty() || !owner.equals(session.optString("owner"))) throw new IOException("owner_required");
            JSONObject body = new JSONObject().put("mode", read ? "point.receipt.read" : "point.receipt")
                    .put("operationId", operation).put("evidenceHash", hash);
            if (session.getLong("until") <= System.currentTimeMillis() / 1000 + 30) session = refresh(session, owner);
            JSONObject reply;
            try { reply = transport.post(CONTACT, body, session.getString("access")); }
            catch (HttpError e) {
                if (e.status != 401) throw e;
                session = refresh(session, owner);
                reply = transport.post(CONTACT, body, session.getString("access"));
            }
            JSONObject core = reply.getJSONObject("core");
            JSONObject task = core.getJSONObject("task");
            if (!operation.equals(reply.getString("operationId")) || !operation.equals(task.getString("signalId"))
                    || !operation.equals(task.getString("idempotencyKey"))
                    || !hash.equals(task.getJSONObject("payload").getString("evidenceHash"))
                    || !core.optBoolean("durableStorage", false) || !"authorized-runtime".equals(core.optString("storageScope"))
                    || !"point-owner".equals(core.optString("receiptScope"))
                    || !task.getString("id").matches("receipt-ci-op-[0-9a-f-]{36}"))
                throw new IOException("receipt_mismatch");
            return core;
        }
    }
}
