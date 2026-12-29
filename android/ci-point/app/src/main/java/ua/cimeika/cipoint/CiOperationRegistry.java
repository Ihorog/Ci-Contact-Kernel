package ua.cimeika.cipoint;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

final class CiOperationRegistry extends SQLiteOpenHelper {
    private static final String DB_NAME = "ci_operation_registry.db";
    private static final int DB_VERSION = 5;
    private static final String TABLE = "operation_log";
    private static final int MAX_LOCAL_JSON = 16_384;

    CiOperationRegistry(Context context) {
        this(context, DB_NAME);
    }

    CiOperationRegistry(Context context, String databaseName) {
        super(context.getApplicationContext(), databaseName, null, DB_VERSION);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
                "CREATE TABLE " + TABLE + " (" +
                        "operation_id TEXT PRIMARY KEY," +
                        "point_owner TEXT, point_intent TEXT, receipt_owner TEXT, receipt_hash TEXT, receipt_runtime_id TEXT, receipt_ack_json TEXT," +
                        "created_at_ms INTEGER NOT NULL," +
                        "updated_at_ms INTEGER NOT NULL," +
                        "kind TEXT NOT NULL," +
                        "context_json TEXT NOT NULL," +
                        "context_hash TEXT NOT NULL," +
                        "authorization TEXT NOT NULL," +
                        "status TEXT NOT NULL," +
                        "execution_plane TEXT NOT NULL," +
                        "evidence_json TEXT NOT NULL," +
                        "cloud_sync TEXT NOT NULL," +
                        "runtime_operation_id TEXT NOT NULL DEFAULT ''," +
                        "runtime_state TEXT NOT NULL DEFAULT ''," +
                        "runtime_verified INTEGER NOT NULL DEFAULT 0," +
                        "runtime_payload_json TEXT NOT NULL DEFAULT '{}'," +
                        "web_state TEXT NOT NULL DEFAULT '', web_json TEXT" +
                        ")"
        );
        db.execSQL(
                "CREATE INDEX operation_log_created_idx ON " +
                        TABLE + "(created_at_ms DESC)"
        );
        db.execSQL(
                "CREATE INDEX operation_log_sync_idx ON " +
                        TABLE + "(cloud_sync, updated_at_ms)"
        );
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) {
            db.execSQL(
                    "ALTER TABLE " + TABLE +
                            " ADD COLUMN runtime_operation_id TEXT NOT NULL DEFAULT ''"
            );
            db.execSQL(
                    "ALTER TABLE " + TABLE +
                            " ADD COLUMN runtime_state TEXT NOT NULL DEFAULT ''"
            );
            db.execSQL(
                    "ALTER TABLE " + TABLE +
                            " ADD COLUMN runtime_verified INTEGER NOT NULL DEFAULT 0"
            );
            db.execSQL(
                    "ALTER TABLE " + TABLE +
                            " ADD COLUMN runtime_payload_json TEXT NOT NULL DEFAULT '{}'"
            );
        }
        if (oldVersion < 3) {
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN web_state TEXT NOT NULL DEFAULT ''");
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN web_json TEXT");
        }
        if (oldVersion < 4) {
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN point_owner TEXT");
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN point_intent TEXT");
        }
        if (oldVersion < 5) {
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN receipt_owner TEXT");
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN receipt_hash TEXT");
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN receipt_runtime_id TEXT");
            db.execSQL("ALTER TABLE " + TABLE + " ADD COLUMN receipt_ack_json TEXT");
        }
    }

    String begin(String path, JSONObject body) {
        return begin(path, body, "", "");
    }

    String begin(String path, JSONObject body, String owner, String intent) {
        return begin(path, body, owner, intent, "");
    }

    String begin(String path, JSONObject body, String owner, String intent, String receiptOwner) {
        long now = System.currentTimeMillis();
        String id = "ci-op-" + UUID.randomUUID();
        JSONObject safeBody = body == null ? new JSONObject() : body;
        String raw = safeBody.toString();
        String bounded = boundedJson(safeBody);

        ContentValues values = new ContentValues();
        values.put("operation_id", id);
        if (!owner.isEmpty() && !intent.isEmpty()) {
            values.put("point_owner", owner);
            values.put("point_intent", intent);
        } else if (owner.isEmpty() && !receiptOwner.isEmpty()) {
            // Only rows created while signed in get a receipt owner. Never backfill historical rows.
            values.put("receipt_owner", receiptOwner);
        }
        values.put("created_at_ms", now);
        values.put("updated_at_ms", now);
        values.put("kind", kind(path));
        values.put("context_json", bounded);
        values.put("context_hash", sha256(raw));
        values.put("authorization", "human_signal");
        values.put("status", "accepted");
        values.put("execution_plane", "pending");
        values.put("evidence_json", "{}");
        values.put("cloud_sync", "pending");
        getWritableDatabase().insertOrThrow(TABLE, null, values);
        prune();
        return id;
    }

    void finish(
            String operationId,
            boolean ok,
            String executionPlane,
            JSONObject payload) {
        if (operationId == null || operationId.isEmpty()) return;
        ContentValues values = new ContentValues();
        values.put("updated_at_ms", System.currentTimeMillis());
        values.put("status", ok ? "resolved" : "failed");
        values.put(
                "execution_plane",
                executionPlane == null ? "unknown" : executionPlane
        );
        values.put(
                "evidence_json",
                boundedJson(payload == null ? new JSONObject() : payload)
        );
        getWritableDatabase().update(
                TABLE,
                values,
                "operation_id=?",
                new String[]{operationId}
        );
    }

    JSONObject cloudEnvelope(String operationId, String deviceKeyId) {
        JSONObject out = new JSONObject();
        Cursor cursor = getReadableDatabase().query(
                TABLE,
                new String[]{
                        "operation_id", "created_at_ms", "updated_at_ms",
                        "kind", "context_hash", "authorization", "status",
                        "execution_plane", "evidence_json", "cloud_sync",
                        "runtime_operation_id", "runtime_state", "runtime_verified"
                },
                "operation_id=?",
                new String[]{operationId},
                null,
                null,
                null,
                "1"
        );
        try {
            if (!cursor.moveToFirst()) return out;
            out.put("operation_id", cursor.getString(0));
            out.put("created_at_ms", cursor.getLong(1));
            out.put("updated_at_ms", cursor.getLong(2));
            out.put("kind", cursor.getString(3));
            out.put("context_hash", cursor.getString(4));
            out.put("authorization", cursor.getString(5));
            out.put("status", cursor.getString(6));
            out.put("execution_plane", cursor.getString(7));
            out.put("evidence_hash", sha256(cursor.getString(8)));
            out.put("cloud_sync", cursor.getString(9));
            out.put("runtime_operation_id", cursor.getString(10));
            out.put("runtime_state", cursor.getString(11));
            out.put("runtime_verified", cursor.getInt(12) == 1);
            out.put("device_key_id", deviceKeyId == null ? "" : deviceKeyId);
            out.put("contract", "ci-intent-authorization-registry/v1");
        } catch (Exception ignored) {
            return new JSONObject();
        } finally {
            cursor.close();
        }
        return out;
    }

    List<String> pendingCloudSync(int limit, String excludeOperationId) {
        List<String> out = new ArrayList<>();
        int safeLimit = Math.max(1, Math.min(limit, 16));
        Cursor cursor = getReadableDatabase().query(
                TABLE,
                new String[]{"operation_id"},
                "point_owner IS NULL AND status IN ('resolved','failed') AND cloud_sync IN ('pending','deferred')" +
                        (excludeOperationId == null || excludeOperationId.isEmpty()
                                ? ""
                                : " AND operation_id<>?"),
                excludeOperationId == null || excludeOperationId.isEmpty()
                        ? null
                        : new String[]{excludeOperationId},
                null,
                null,
                "updated_at_ms ASC",
                Integer.toString(safeLimit)
        );
        try {
            while (cursor.moveToNext()) out.add(cursor.getString(0));
        } finally {
            cursor.close();
        }
        return out;
    }

    boolean beginCloudDispatch(String operationId) {
        if (operationId == null || operationId.isEmpty()) return false;
        ContentValues values = new ContentValues();
        values.put("cloud_sync", "inflight");
        values.put("updated_at_ms", System.currentTimeMillis());
        return getWritableDatabase().update(TABLE, values,
                "operation_id=? AND cloud_sync IN ('pending','deferred')",
                new String[]{operationId}) == 1;
    }

    void deferReceipt(String id) {
        ContentValues values = new ContentValues();
        values.put("cloud_sync", "deferred");
        values.put("updated_at_ms", System.currentTimeMillis());
        getWritableDatabase().update(TABLE, values,
                "operation_id=? AND point_owner IS NULL AND cloud_sync='inflight'", new String[]{id});
    }

    void finishCloudDispatch(String operationId, boolean ok) {
        ContentValues values = new ContentValues();
        values.put("cloud_sync", ok ? "synced" : "uncertain");
        values.put("updated_at_ms", System.currentTimeMillis());
        getWritableDatabase().update(TABLE, values,
                "operation_id=? AND cloud_sync='inflight'", new String[]{operationId});
    }

    List<String> pendingOwnerReceipts(int limit, String owner) {
        List<String> out = new ArrayList<>();
        if (owner.isEmpty()) return out;
        long stale = System.currentTimeMillis() - 120000;
        try (Cursor c = getReadableDatabase().query(TABLE, new String[]{"operation_id"},
                "receipt_owner=? AND point_owner IS NULL AND status IN ('resolved','failed') AND (cloud_sync IN ('pending','deferred') OR (cloud_sync='inflight' AND updated_at_ms<?))",
                new String[]{owner, Long.toString(stale)}, null, null, "updated_at_ms ASC", Integer.toString(Math.max(1, Math.min(limit, 8))))) {
            while (c.moveToNext()) out.add(c.getString(0));
        }
        return out;
    }

    String claimOwnerReceipt(String id, String owner) {
        if (owner.isEmpty()) return "";
        SQLiteDatabase db = getWritableDatabase();
        long now = System.currentTimeMillis();
        db.beginTransaction();
        try {
            String hash;
            try (Cursor c = db.query(TABLE, new String[]{"receipt_hash","evidence_json"},
                    "operation_id=? AND receipt_owner=? AND point_owner IS NULL AND status IN ('resolved','failed') AND (cloud_sync IN ('pending','deferred') OR (cloud_sync='inflight' AND updated_at_ms<?))",
                    new String[]{id,owner,Long.toString(now-120000)},null,null,null)) {
                if (!c.moveToFirst()) return "";
                hash = c.isNull(0) ? sha256(c.getString(1)) : c.getString(0);
            }
            ContentValues v = new ContentValues();
            v.put("receipt_hash",hash); v.put("cloud_sync","inflight"); v.put("updated_at_ms",now);
            if (db.update(TABLE,v,"operation_id=? AND receipt_owner=?",new String[]{id,owner})!=1) return "";
            db.setTransactionSuccessful();
            return hash;
        } finally { db.endTransaction(); }
    }

    void deferOwnerReceipt(String id, String owner, boolean conflict) {
        ContentValues v = new ContentValues();
        v.put("cloud_sync",conflict?"conflict":"deferred");v.put("updated_at_ms",System.currentTimeMillis());
        getWritableDatabase().update(TABLE,v,"operation_id=? AND receipt_owner=? AND cloud_sync='inflight'",new String[]{id,owner});
    }

    boolean finishOwnerReceipt(String id, String owner, String hash, JSONObject core) {
        // Single atomic local commit; receipt verification is not device execution verification.
        JSONObject task=core.optJSONObject("task");
        JSONObject data=task==null?null:task.optJSONObject("payload");
        if (task==null || data==null || !core.optBoolean("durableStorage",false)
                || !"authorized-runtime".equals(core.optString("storageScope"))
                || !"point-owner".equals(core.optString("receiptScope"))
                || !id.equals(task.optString("signalId")) || !id.equals(task.optString("idempotencyKey"))
                || !hash.equals(data.optString("evidenceHash"))
                || !task.optString("id").matches("receipt-ci-op-[0-9a-f-]{36}")) return false;
        ContentValues v=new ContentValues();
        v.put("cloud_sync","synced"); v.put("updated_at_ms",System.currentTimeMillis());
        v.put("receipt_runtime_id",task.optString("id")); v.put("receipt_ack_json",core.toString());
        // Do not overwrite the actual operation's execution/verification state.
        return getWritableDatabase().update(TABLE,v,"operation_id=? AND receipt_owner=? AND receipt_hash=? AND cloud_sync='inflight'",
                new String[]{id,owner,hash})==1;
    }

    String pointIntent(String id, String owner) {
        try (Cursor c = getReadableDatabase().query(TABLE, new String[]{"point_intent"},
                "operation_id=? AND point_owner=?", new String[]{id, owner}, null, null, null)) {
            return c.moveToFirst() ? c.getString(0) : "";
        }
    }

    List<String> unfinishedPoints(String owner) {
        List<String> ids = new ArrayList<>();
        try (Cursor c = getReadableDatabase().query(TABLE, new String[]{"operation_id"},
                "point_owner=? AND cloud_sync<>'conflict' AND (cloud_sync='pending' OR " +
                "runtime_state IN ('RUNNING','QUEUED','PROCESSING','WAITING_APPROVAL'))",
                new String[]{owner}, null, null, "updated_at_ms ASC, rowid ASC", "8")) {
            while (c.moveToNext()) ids.add(c.getString(0));
        }
        return ids;
    }

    String latestPoint(String owner) {
        try (Cursor c = getReadableDatabase().query(TABLE, new String[]{"operation_id"},
                "point_owner=? AND cloud_sync<>'conflict'", new String[]{owner}, null, null,
                "CASE WHEN cloud_sync='pending' THEN 0 WHEN runtime_state='WAITING_APPROVAL' THEN 1 ELSE 2 END, " +
                "created_at_ms DESC, rowid DESC", "1")) {
            return c.moveToFirst() ? c.getString(0) : "";
        }
    }

    JSONObject bindRuntime(String operationId, JSONObject runtimeResponse) {
        JSONObject binding = parseRuntimeBinding(runtimeResponse);
        if (operationId == null || operationId.isEmpty()
                || binding.optString("operation_id", "").isEmpty()
                || binding.optString("state", "").isEmpty()) {
            return binding;
        }

        try {
            binding.put("local_operation_id", operationId);
        } catch (Exception ignored) { }

        String incomingId = binding.optString("operation_id", "");

        try { binding.put("payload", runtimeResponse == null ? new JSONObject() : runtimeResponse); }
        catch (Exception ignored) { }
        ContentValues values = new ContentValues();
        values.put("updated_at_ms", System.currentTimeMillis());
        values.put(
                "runtime_operation_id",
                binding.optString("operation_id", "")
        );
        values.put(
                "runtime_state",
                binding.optString("state", "")
        );
        values.put(
                "runtime_verified",
                binding.optBoolean("verified", false) ? 1 : 0
        );
        values.put(
                "runtime_payload_json",
                runtimeResponse.toString()
        );
        SQLiteDatabase db = getWritableDatabase();
        int changed = db.update(
                TABLE,
                values,
                "operation_id=? AND cloud_sync<>'conflict' AND (runtime_operation_id='' OR runtime_operation_id=?)" +
                " AND (runtime_state NOT IN ('COMPLETED','FAILED','VERIFICATION_FAILED','BLOCKED') OR runtime_state=?)" +
                " AND (runtime_verified=0 OR ?='1')" +
                " AND (runtime_state<>'WAITING_APPROVAL' OR ? NOT IN ('QUEUED','RUNNING','PROCESSING'))",
                new String[]{operationId, incomingId, binding.optString("state"),
                        binding.optBoolean("verified") ? "1" : "0", binding.optString("state")}
        );
        if (changed == 0) {
            JSONObject saved = runtimeBinding(operationId);
            if (incomingId.equals(saved.optString("operation_id")) && !hasRuntimeConflict(operationId)) return saved;
            ContentValues conflict = new ContentValues();
            conflict.put("cloud_sync", "conflict");
            db.update(TABLE, conflict,
                    "operation_id=? AND runtime_operation_id<>'' AND runtime_operation_id<>?",
                    new String[]{operationId, incomingId});
            return new JSONObject();
        }
        return binding;
    }

    void markPointRead(String id, String owner, String runtimeId) {
        ContentValues values = new ContentValues();
        values.put("cloud_sync", "synced");
        getWritableDatabase().update(TABLE, values,
                "operation_id=? AND point_owner=? AND runtime_operation_id=? AND cloud_sync<>'conflict'",
                new String[]{id, owner, runtimeId});
    }

    boolean hasRuntimeConflict(String operationId) {
        try (Cursor cursor = getReadableDatabase().query(TABLE, new String[]{"cloud_sync"},
                "operation_id=?", new String[]{operationId}, null, null, null, "1")) {
            return cursor.moveToFirst() && "conflict".equals(cursor.getString(0));
        }
    }

    JSONObject runtimeBinding(String operationId) {
        JSONObject out = new JSONObject();
        if (operationId == null || operationId.isEmpty()) return out;
        Cursor cursor = getReadableDatabase().query(
                TABLE,
                new String[]{
                        "runtime_operation_id", "runtime_state",
                        "runtime_verified", "runtime_payload_json"
                },
                "operation_id=?",
                new String[]{operationId},
                null,
                null,
                null,
                "1"
        );
        try {
            if (!cursor.moveToFirst()) return out;
            out.put("local_operation_id", operationId);
            out.put("operation_id", cursor.getString(0));
            out.put("state", cursor.getString(1));
            out.put("verified", cursor.getInt(2) == 1);
            out.put("payload", parseObject(cursor.getString(3)));
        } catch (Exception ignored) {
            return new JSONObject();
        } finally {
            cursor.close();
        }
        return out;
    }

    private JSONObject parseRuntimeBinding(JSONObject runtimeResponse) {
        JSONObject out = new JSONObject();
        if (runtimeResponse == null) return out;
        try {
            JSONObject task = runtimeResponse.optJSONObject("task");
            JSONObject source = task != null ? task : runtimeResponse;

            String runtimeId = source.optString("operation_id", "").trim();
            if (runtimeId.isEmpty()) runtimeId = source.optString("id", "").trim();
            if (runtimeId.isEmpty()) {
                runtimeId = runtimeResponse.optString("operation_id", "").trim();
            }

            String state = source.optString("state", "").trim();
            if (state.isEmpty()) state = source.optString("status", "").trim();

            boolean verified = false;
            JSONObject verification = source.optJSONObject("verification");
            if (verification != null) {
                verified = "verified".equalsIgnoreCase(
                        verification.optString("status", "")
                );
            }

            if (runtimeId.isEmpty() || state.isEmpty()) return new JSONObject();
            out.put("operation_id", runtimeId);
            out.put("state", state);
            out.put("verified", verified);
            out.put("local_operation_id", "");
            out.put("payload", runtimeResponse);
        } catch (Exception ignored) { }
        return out;
    }


    JSONArray recentHistory(int limit, String excludeOperationId) {
        JSONArray out = new JSONArray();
        int safeLimit = Math.max(1, Math.min(limit, 64));
        boolean hasExclude =
                excludeOperationId != null && !excludeOperationId.isEmpty();
        String selection = "status='resolved'" +
                (hasExclude ? " AND operation_id<>?" : "");
        String[] args = hasExclude
                ? new String[]{excludeOperationId}
                : null;
        Cursor cursor = getReadableDatabase().query(
                TABLE,
                new String[]{
                        "operation_id", "created_at_ms", "kind",
                        "context_json", "status", "execution_plane",
                        "evidence_json", "runtime_operation_id", "runtime_state",
                        "runtime_verified"
                },
                selection,
                args,
                null,
                null,
                "created_at_ms DESC",
                Integer.toString(safeLimit)
        );
        try {
            while (cursor.moveToNext()) {
                JSONObject row = new JSONObject();
                try {
                    row.put("operation_id", cursor.getString(0));
                    row.put("created_at_ms", cursor.getLong(1));
                    row.put("kind", cursor.getString(2));
                    row.put("context", parseObject(cursor.getString(3)));
                    row.put("status", cursor.getString(4));
                    row.put("execution_plane", cursor.getString(5));
                    row.put("evidence", parseObject(cursor.getString(6)));
                    row.put("runtime_operation_id", cursor.getString(7));
                    row.put("runtime_state", cursor.getString(8));
                    row.put("runtime_verified", cursor.getInt(9) == 1);
                    out.put(row);
                } catch (Exception ignored) { }
            }
        } finally {
            cursor.close();
        }
        return out;
    }

    JSONObject status() {
        JSONObject out = new JSONObject();
        SQLiteDatabase db = getReadableDatabase();
        long total = scalar(db, "SELECT COUNT(*) FROM " + TABLE);
        long pending = scalar(
                db,
                "SELECT COUNT(*) FROM " + TABLE +
                        " WHERE cloud_sync IN ('pending','deferred')"
        );
        long resolved = scalar(
                db,
                "SELECT COUNT(*) FROM " + TABLE + " WHERE status='resolved'"
        );
        long runtimeBound = scalar(
                db,
                "SELECT COUNT(*) FROM " + TABLE +
                        " WHERE runtime_operation_id<>''"
        );
        try {
            out.put("contract", "ci-intent-authorization-registry/v2");
            out.put("local_durable", true);
            out.put("total", total);
            out.put("resolved", resolved);
            out.put("cloud_pending", pending);
            out.put("receipt_eligible_pending", scalar(db, "SELECT COUNT(*) FROM " + TABLE +
                    " WHERE receipt_owner IS NOT NULL AND point_owner IS NULL AND cloud_sync IN ('pending','deferred','inflight') AND status IN ('resolved','failed')"));
            out.put("receipt_local_only", scalar(db, "SELECT COUNT(*) FROM " + TABLE +
                    " WHERE receipt_owner IS NULL AND point_owner IS NULL AND status IN ('resolved','failed')"));
            out.put("runtime_bound", runtimeBound);
            out.put("cloud_uncertain", scalar(db, "SELECT COUNT(*) FROM " + TABLE +
                    " WHERE cloud_sync IN ('inflight','uncertain','conflict')"));
        } catch (Exception ignored) { }
        return out;
    }

    private JSONObject parseObject(String raw) {
        if (raw == null || raw.trim().isEmpty()) return new JSONObject();
        try {
            return new JSONObject(raw);
        } catch (Exception ignored) {
            return new JSONObject();
        }
    }

    private long scalar(SQLiteDatabase db, String sql) {
        try (Cursor cursor = db.rawQuery(sql, null)) {
            return cursor.moveToFirst() ? cursor.getLong(0) : 0L;
        }
    }

    boolean prepareWeb(String id, JSONObject result) {
        if (id.isEmpty() || !CiWebAction.needed(result)) return false;
        String json = result.toString();
        if (json.length() > 262144) return false;
        ContentValues values = new ContentValues();
        values.put("web_state", "pending");
        values.put("web_json", json);
        return getWritableDatabase().update(TABLE, values,
                "operation_id=? AND kind='action' AND status='resolved' AND web_state=''" +
                " AND NOT EXISTS (SELECT 1 FROM " + TABLE + " WHERE web_state IN ('pending','ready'))",
                new String[]{id}) == 1;
    }

    String webId(String state) {
        try (Cursor c = getReadableDatabase().query(TABLE, new String[]{"operation_id"},
                "web_state=?", new String[]{state}, null, null, null, "1")) {
            return c.moveToFirst() ? c.getString(0) : "";
        }
    }

    JSONObject webData(String id, String state) {
        try (Cursor c = getReadableDatabase().query(TABLE, new String[]{"web_json"},
                "operation_id=? AND web_state=?", new String[]{id, state}, null, null, null)) {
            return c.moveToFirst() ? new JSONObject(c.getString(0)) : null;
        } catch (org.json.JSONException e) { return null; }
    }

    boolean finishWeb(String id, JSONObject reply) {
        JSONObject saved = webData(id, "pending");
        if (saved == null) return false;
        try {
            JSONObject result = CiWebAction.resolve(id, saved, reply);
            if (result == null) return false;
            ContentValues values = new ContentValues();
            values.put("web_state", "ready");
            values.put("web_json", result.toString());
            return getWritableDatabase().update(TABLE, values, "operation_id=? AND web_state='pending'",
                    new String[]{id}) == 1;
        } catch (org.json.JSONException e) { return false; }
    }

    void closeWeb(String id, String state, String next) {
        ContentValues values = new ContentValues();
        values.put("web_state", next);
        if ("cancelled".equals(next)) values.putNull("web_json");
        getWritableDatabase().update(TABLE, values, "operation_id=? AND web_state=?",
                new String[]{id, state});
    }

    private void prune() {
        getWritableDatabase().execSQL(
                "DELETE FROM " + TABLE +
                        " WHERE web_state NOT IN ('pending','ready')" +
                        " AND cloud_sync='synced' AND (runtime_state IN ('FAILED','VERIFICATION_FAILED','BLOCKED','COMPLETED')" +
                        " OR (point_owner IS NULL AND status IN ('resolved','failed') AND runtime_state='QUEUED'))" +
                        " AND operation_id IN (" +
                        "SELECT operation_id FROM " + TABLE +
                        " ORDER BY created_at_ms DESC LIMIT -1 OFFSET 512)"
        );
    }

    private String kind(String path) {
        if (path == null) return "unknown";
        if (path.endsWith("/context")) return "context";
        if (path.endsWith("/action")) return "action";
        if (path.endsWith("/intent")) return "intent";
        return "operation";
    }

    private String boundedJson(JSONObject value) {
        JSONObject safe = value == null ? new JSONObject() : value;
        String raw = safe.toString();
        if (raw.length() <= MAX_LOCAL_JSON) return raw;

        JSONObject compact = new JSONObject();
        try {
            compact.put("truncated", true);
            compact.put("content_hash", sha256(raw));
            copyString(safe, compact, "source", 256);
            copyString(safe, compact, "platform", 64);
            copyString(safe, compact, "device", 256);
            copyString(safe, compact, "surface", 128);
            copyString(safe, compact, "locale", 32);
            copyString(safe, compact, "gesture", 128);
            copyString(safe, compact, "direction", 32);
            copyString(safe, compact, "operation_id", 128);

            JSONObject context = safe.optJSONObject("context");
            if (context != null) compact.put("context", compactContext(context));

            JSONObject card = safe.optJSONObject("card");
            if (card != null) compact.put("card", compactCard(card));

            JSONObject evidence = safe.optJSONObject("evidence");
            if (evidence != null) compact.put("evidence", compactEvidence(evidence));

            compact.put(
                    "preview",
                    raw.substring(0, Math.min(2048, raw.length()))
            );
        } catch (Exception ignored) { }
        return compact.toString();
    }

    private JSONObject compactContext(JSONObject source) {
        JSONObject out = new JSONObject();
        try {
            copyString(source, out, "intent", 2048);
            copyString(source, out, "overlay_state", 64);
            copyString(source, out, "dock_side", 32);
            if (source.has("timestamp")) {
                out.put("timestamp", source.optLong("timestamp", 0L));
            }
            JSONObject last = source.optJSONObject("last_result");
            if (last != null) {
                JSONObject compactLast = new JSONObject();
                copyString(last, compactLast, "answer", 2048);
                copyString(last, compactLast, "query", 2048);
                copyString(last, compactLast, "action", 128);
                out.put("last_result", compactLast);
            }
        } catch (Exception ignored) { }
        return out;
    }

    private JSONObject compactCard(JSONObject source) {
        JSONObject out = new JSONObject();
        try {
            copyString(source, out, "id", 256);
            copyString(source, out, "label", 1024);
            JSONObject context = source.optJSONObject("context");
            if (context != null) {
                JSONObject compactContext = new JSONObject();
                copyString(context, compactContext, "intent", 2048);
                copyString(context, compactContext, "state", 64);
                if (context.has("relevance")) {
                    compactContext.put(
                            "relevance",
                            context.optDouble("relevance", 0d)
                    );
                }
                out.put("context", compactContext);
            }
        } catch (Exception ignored) { }
        return out;
    }

    private JSONObject compactEvidence(JSONObject source) {
        JSONObject out = new JSONObject();
        try {
            copyString(source, out, "state", 128);
            copyString(source, out, "source", 256);
            copyString(source, out, "execution_plane", 128);
            if (source.has("verified")) {
                out.put("verified", source.optBoolean("verified", false));
            }
        } catch (Exception ignored) { }
        return out;
    }

    private void copyString(
            JSONObject source,
            JSONObject target,
            String key,
            int maxLength) {
        if (source == null || target == null || !source.has(key)) return;
        String value = source.optString(key, "");
        if (value.length() > maxLength) {
            value = value.substring(0, maxLength);
        }
        try {
            target.put(key, value);
        } catch (Exception ignored) { }
    }

    private String sha256(String value) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest((value == null ? "" : value)
                            .getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder();
            for (byte b : digest) {
                out.append(String.format(
                        java.util.Locale.ROOT,
                        "%02x",
                        b & 0xff
                ));
            }
            return out.toString();
        } catch (Exception ignored) {
            return "";
        }
    }
}
