package ua.cimeika.cipoint;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class CiContextClient implements CiContextProvider {
    private static final String PREFS = "ci_point";
    private static final String PREF_CONTEXT_CACHE = "context_cache_json";
    private static final String PREF_CONTEXT_CACHE_AT = "context_cache_at";

    private final Context context;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final ExecutorService cloudExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService receiptExecutor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final CiOperationRegistry operationRegistry;
    private final CiOwnerSession session;
    private final CiLocalContextEngine localContextEngine;
    private volatile boolean closed;

    CiContextClient(Context context) {
        this(context, new CiOwnerSession(context), new CiOperationRegistry(context));
    }

    CiContextClient(Context context, CiOwnerSession session, CiOperationRegistry registry) {
        this.context = context.getApplicationContext();
        this.session = session;
        this.operationRegistry = registry;
        this.localContextEngine = new CiLocalContextEngine(this.operationRegistry);
        if (BuildConfig.CI_SYNTHETIC_TEST) scheduleReceipts(0);
    }

    private final Runnable syncReceipts = () -> {
        if (!closed) receiptExecutor.execute(this::sendReceipts);
    };

    private void scheduleReceipts(long delay) {
        mainHandler.removeCallbacks(syncReceipts);
        // Only the loopback fixture accepts receipts until the B3 service is deployed.
        if (BuildConfig.CI_SYNTHETIC_TEST) mainHandler.postDelayed(syncReceipts, delay);
    }

    private void sendSyntheticReceipts() {
        if (closed || !BuildConfig.CI_SYNTHETIC_TEST || !"http://127.0.0.1:18791/ci/signal".equals(BuildConfig.CI_CLOUD_SIGNAL_URL)) return;
        for (String id : operationRegistry.pendingCloudSync(8, "")) {
            if (closed || !operationRegistry.beginCloudDispatch(id)) continue;
            try {
                // A receipt contains no context, user text or executable request.
                JSONObject row = operationRegistry.cloudEnvelope(id, "");
                JSONObject signal = new JSONObject().put("signalId", id).put("idempotencyKey", id)
                        .put("source", "ci-point").put("type", "event")
                        .put("evidenceHash", row.getString("evidence_hash"));
                JSONObject reply = postJson(BuildConfig.CI_CLOUD_SIGNAL_URL, signal, id);
                JSONObject task = reply.getJSONObject("task");
                if (!id.equals(task.getString("signalId")) || !id.equals(task.getString("idempotencyKey")))
                    throw new IllegalStateException("receipt_mismatch");
                JSONObject binding = operationRegistry.bindRuntime(id, reply);
                operationRegistry.finishCloudDispatch(id, !binding.optString("operation_id").isEmpty());
            } catch (Exception unavailable) {
                // Only these idempotent, non-executing receipts can be retried.
                operationRegistry.deferReceipt(id);
            }
        }
        if (!closed) scheduleReceipts(60000);
    }

    private void sendReceipts() {
        if (BuildConfig.CI_SYNTHETIC_TEST) { sendSyntheticReceipts(); return; }
        if (closed || !CiOwnerSession.enabled()) return;
        String owner = session.owner();
        if (!owner.isEmpty()) for (String id : operationRegistry.pendingOwnerReceipts(8, owner)) {
            if (closed || !owner.equals(session.owner())) break;
            try {
                String hash = operationRegistry.claimOwnerReceipt(id, owner);
                if (hash.isEmpty()) continue;
                JSONObject core;
                try { core = session.receipt(owner, id, hash, true); }
                catch (CiOwnerSession.HttpError e) {
                    if (e.status != 404) throw e;
                    JSONObject accepted = session.receipt(owner, id, hash, false);
                    core = session.receipt(owner, id, hash, true);
                    if (!accepted.getJSONObject("task").getString("id").equals(core.getJSONObject("task").getString("id")))
                        throw new IllegalStateException("receipt_readback_id_mismatch");
                }
                if (!operationRegistry.finishOwnerReceipt(id, owner, hash, core)) throw new IllegalStateException("receipt_readback_mismatch");
            } catch (CiOwnerSession.HttpError e) {
                operationRegistry.deferOwnerReceipt(id, owner, e.status == 409);
                if (e.status == 401 || e.status == 403 || e.status == 429 || e.status >= 500) break;
            } catch (Exception unavailable) {
                operationRegistry.deferOwnerReceipt(id, owner, false);
                break;
            }
        }
        if (!closed) scheduleReceipts(60000);
    }

    private volatile Callback currentPoint;
    private volatile String currentPointId = "";

    private final Runnable reconcile = () -> {
        if (!closed) cloudExecutor.execute(this::refreshPoints);
    };

    private void refreshPoints() {
        if (closed) return;
        String owner = session.owner();
        if (!owner.isEmpty()) {
            for (String id : operationRegistry.unfinishedPoints(owner)) {
                if (closed) return;
                String intent = operationRegistry.pointIntent(id, owner);
                try {
                    pointResult(owner, id, intent, "point.read", null);
                } catch (CiOwnerSession.HttpError missing) {
                    if (missing.status != 404 || !operationRegistry.runtimeBinding(id).optString("operation_id").isEmpty()) continue;
                    // The owner-scoped transaction deduplicates this exact pair. Never replay approval.
                    try { pointResult(owner, id, intent, "point.contact", null); }
                    catch (Exception unavailable) { break; }
                } catch (Exception unavailable) { break; }
            }
        }
        if (!closed) mainHandler.postDelayed(reconcile, 60000);
    }

    void restorePoint(java.util.function.Consumer<JSONObject> present) {
        if (!CiOwnerSession.enabled()) return;
        mainHandler.postDelayed(reconcile, 15000);
        cloudExecutor.execute(() -> {
            String owner = session.owner();
            if (owner.isEmpty()) return;
            String id = operationRegistry.latestPoint(owner);
            if (id.isEmpty()) return;
            String intent = operationRegistry.pointIntent(id, owner);
            if (intent.isEmpty()) return;
            currentPointId = id;
            currentPoint = new Callback() {
                @Override public void onSuccess(JSONObject payload) { }
                @Override public void onError(String error) { }
                @Override public void onRuntimeState(JSONObject value) { present.accept(value); }
            };
            try {
                // Restart is read-only. Never resubmit consent or an uncertain action.
                JSONObject core = session.request(owner, "point.read", id, null);
                JSONObject binding = operationRegistry.bindRuntime(id, core);
                if (binding.optString("operation_id").isEmpty()) return;
                operationRegistry.markPointRead(id, owner, binding.getString("operation_id"));
                binding.put("intent", intent);
                mainHandler.post(() -> { if (!closed) present.accept(binding); });
            } catch (Exception unavailable) {
                JSONObject cached = operationRegistry.runtimeBinding(id);
                if ("COMPLETED".equals(cached.optString("state")) && cached.optBoolean("verified")) {
                    try { cached.put("cached", true); } catch (Exception ignored) { return; }
                    mainHandler.post(() -> { if (!closed) present.accept(cached); });
                }
            }
        });
    }

    @Override
    public void requestContext(
            String gesture,
            String direction,
            JSONObject state,
            Callback callback) {
        JSONObject body = basePayload(state);
        try {
            body.put("gesture", gesture == null ? "materialize_context" : gesture);
            body.put("direction", direction == null ? "" : direction);
        } catch (Exception ignored) { }
        submit("/ci/context", body, callback);
    }

    @Override
    public void execute(
            CiContextCard card,
            JSONObject state,
            Callback callback) {
        JSONObject body = basePayload(state);
        try {
            body.put("card", card.toJson());
        } catch (Exception ignored) { }
        submit("/ci/action", body, callback);
    }

    private JSONObject basePayload(JSONObject state) {
        JSONObject body = new JSONObject();
        try {
            body.put("source", "ci-android-overlay");
            body.put("platform", "android");
            body.put("device", android.os.Build.MODEL);
            body.put("surface", "ci-point");
            body.put("locale", "uk-UA");
            String keyId = CiDeviceIdentity.keyId();
            if (!keyId.isEmpty()) body.put("device_key_id", keyId);
            body.put("context", state == null ? new JSONObject() : state);
            body.put("operation_registry", operationRegistry.status());
            body.put("live_contact", new JSONObject()
                    .put("last_base", CiEndpointConfig.lastLiveBase(context))
                    .put("last_seen_at_ms", CiEndpointConfig.lastLiveAt(context)));
        } catch (Exception ignored) { }
        return body;
    }

    private void submit(String path, JSONObject body, Callback callback) {
        if (closed) return;
        executor.execute(() -> {
            String operationId = "";
            try {
                JSONObject card = body.optJSONObject("card");
                CiContextCard selected = card == null ? null : CiContextCard.from(card);
                boolean contact = selected != null && "resolve_intent".equals(selected.action);
                String signedInOwner = CiOwnerSession.enabled() ? session.owner() : "";
                String owner = contact ? signedInOwner : "";
                String intent = contact ? (selected.intent.isEmpty() ? selected.label : selected.intent) : "";
                operationId = operationRegistry.begin(path, body, owner, intent, signedInOwner);
                body.put("operation_id", operationId);
                if (selected != null && "request_web_input".equals(selected.action)) {
                    String answer = stateInput(body);
                    if (answer.isEmpty() || selected.requiresConfirmation) {
                        operationRegistry.finish(operationId, false, "device", new JSONObject());
                        deliverError(callback, "input_required");
                        return;
                    }
                    body.put("web_return", new JSONObject().put("operation_id", operationId).put("user_input", answer));
                }
                if (!owner.isEmpty()) {
                    // A signed-in contact has one execution route. Resume always uses this ID.
                    final String id = operationId;
                    cloudExecutor.execute(() -> {
                        try { pointResult(owner, id, intent, "point.contact", callback); }
                        catch (Exception e) {
                            JSONObject local = localActionFallback(body);
                            if (local != null) deliverSuccess(callback, local);
                            else deliverError(callback, "owner_operation_unavailable");
                        }
                    });
                    return;
                }
                if (BuildConfig.CI_SYNTHETIC_TEST && "/ci/action".equals(path)) {
                    android.util.Log.i("CiPointSynthetic", "dispatch " + operationId);
                }
            } catch (Exception e) {
                deliverError(callback, "operation_registry_unavailable");
                return;
            }

            try {
                body.put("verified_resources", CiVerifiedResources.snapshot());
                JSONObject payload = null;
                String resolvedEndpoint = "";
                Exception lastError = null;
                for (String endpoint : CiEndpointConfig.candidates(context, path)) {
                    try {
                        payload = postJson(endpoint, body);
                        resolvedEndpoint = endpoint;
                        CiEndpointConfig.remember(context, endpoint);
                        break;
                    } catch (Exception exc) {
                        lastError = exc;
                    }
                }
                if (payload == null) {
                    throw lastError != null ? lastError : new IllegalStateException("no_ci_endpoint");
                }
                if (closed) return;
                if ("/ci/context".equals(path)) cacheContext(payload);
                operationRegistry.finish(
                        operationId,
                        true,
                        executionPlane(resolvedEndpoint),
                        payload
                );
                if ("/ci/action".equals(path)) {
                    JSONObject response = payload.optJSONObject("result");
                    JSONObject card = body.optJSONObject("card");
                    if (card != null && CiWebAction.matches(operationId, card, response)) {
                        payload.put("local_operation_id", operationId);
                        if (response.optString("query").trim().isEmpty()) {
                            response.put("query", CiContextCard.from(card).intent);
                        }
                    } else {
                        payload.remove("local_operation_id");
                    }
                }
                deliverSuccess(callback, payload);
            } catch (Exception exc) {
                if (closed) return;
                JSONObject fallback = "/ci/action".equals(path)
                        ? localActionFallback(body)
                        : localContextFallback(body);
                if (fallback != null) {
                    operationRegistry.finish(
                            operationId,
                            true,
                            "device_offline",
                            fallback
                    );
                    deliverSuccess(callback, fallback);
                } else {
                    JSONObject evidence = new JSONObject();
                    try {
                        evidence.put("state", "failed");
                        evidence.put("error", exc.getClass().getSimpleName());
                    } catch (Exception ignored) { }
                    operationRegistry.finish(
                            operationId,
                            false,
                            "device_offline",
                            evidence
                    );
                    deliverError(
                            callback,
                            "context_runtime_error:" + exc.getClass().getSimpleName()
                    );
                }
            } finally {
                if (!closed && BuildConfig.CI_SYNTHETIC_TEST) scheduleReceipts(0);
            }
        });
    }

    private String stateInput(JSONObject body) {
        JSONObject state = body.optJSONObject("context");
        return state == null ? "" : state.optString("user_input").trim();
    }

    private String executionPlane(String endpoint) {
        if (endpoint == null) return "unknown";
        String value = endpoint.toLowerCase(java.util.Locale.ROOT);
        if (value.startsWith("http://192.168.")
                || value.startsWith("http://10.")
                || value.startsWith("http://172.")) {
            return "local_node";
        }
        if (value.startsWith("https://")) return "remote_node";
        return "unknown";
    }

    void contact(String utterance, JSONObject state, Callback callback) {
        if (closed) return;
        executor.execute(() -> {
            String operationId = "";
            try {
                String text = utterance == null ? "" : utterance.trim();
                JSONObject body = basePayload(state);
                body.put("gesture", text.isEmpty() ? "tap" : "voice");
                body.put("text", text);
                String owner = CiOwnerSession.enabled() ? session.owner() : "";
                String intent = text.isEmpty() ? "контакт" : text;
                operationId = operationRegistry.begin(
                        "/ci/contact",
                        body,
                        owner,
                        owner.isEmpty() ? "" : intent);
                body.put("operation_id", operationId);
                if (!owner.isEmpty()) {
                    final String id = operationId;
                    cloudExecutor.execute(() -> {
                        try { pointResult(owner, id, intent, "point.contact", callback); }
                        catch (Exception unavailable) {
                            // Preserve the owner row for readback even when dispatch was ambiguous.
                            deliverError(callback, "owner_operation_unavailable");
                        }
                    });
                    return;
                }
                if (!text.isEmpty()) {
                    for (String endpoint : CiEndpointConfig.candidates(context, "/ci/intent")) {
                        try {
                            JSONObject result = postJson(endpoint, body, operationId);
                            if (!result.optBoolean("ok")) continue;
                            operationRegistry.finish(operationId, true, executionPlane(endpoint), result);
                            deliverSuccess(callback, new JSONObject().put("result", result));
                            return;
                        } catch (Exception unavailable) { /* Local read-only intent resolution. */ }
                    }
                }
                failNoLink(operationId);
                deliverError(callback, "no_live_contact");
            } catch (Exception exc) {
                if (!operationId.isEmpty()) failNoLink(operationId);
                deliverError(callback, "no_live_contact");
            }
        });
    }

    private void failNoLink(String operationId) {
        JSONObject evidence = new JSONObject();
        try {
            evidence.put("state", "no_live_contact");
            evidence.put("verified", false);
            evidence.put("presented_as_answer", false);
        } catch (Exception ignored) { }
        operationRegistry.finish(operationId, false, "no_live_contact", evidence);
    }

    void resumePoint(String requestedId, boolean approve, Callback callback) {
        if (closed || !CiOwnerSession.enabled()) return;
        cloudExecutor.execute(() -> {
            String owner = session.owner();
            String id = requestedId.isEmpty() ? operationRegistry.latestPoint(owner) : requestedId;
            String intent = operationRegistry.pointIntent(id, owner);
            if (intent.isEmpty()) { deliverError(callback, "no_owner_operation"); return; }
            try {
                pointResult(owner, id, intent, approve ? "point.approve" : "point.read", callback);
            } catch (CiOwnerSession.HttpError e) {
                if (e.status == 404 && !approve
                        && operationRegistry.runtimeBinding(id).optString("operation_id").isEmpty()) {
                    try { pointResult(owner, id, intent, "point.contact", callback); return; }
                    catch (Exception ignored) { }
                }
                deliverError(callback, "owner_operation_unavailable");
            } catch (Exception e) {
                deliverError(callback, "owner_operation_unavailable");
            }
        });
    }

    private void pointResult(String owner, String id, String intent, String mode, Callback callback) throws Exception {
        if (operationRegistry.hasRuntimeConflict(id)) throw new IllegalStateException("operation_conflict");
        if (callback != null) {
            currentPointId = id;
            currentPoint = callback;
        }
        JSONObject core = session.request(owner, mode, id, mode.equals("point.contact") ? intent : null);
        JSONObject binding = operationRegistry.bindRuntime(id, core);
        if (binding.optString("operation_id").isEmpty()) throw new IllegalStateException("binding_failed");
        if (mode.equals("point.contact")) {
            // Read back the committed row using the same owner and original ID.
            core = session.request(owner, "point.read", id, null);
            binding = operationRegistry.bindRuntime(id, core);
            if (binding.optString("operation_id").isEmpty()) throw new IllegalStateException("readback_failed");
        }
        if ("COMPLETED".equals(binding.optString("state")) && binding.optBoolean("verified")) {
            operationRegistry.finish(id, true, "owner_cloud", core);
        }
        operationRegistry.markPointRead(id, owner, binding.getString("operation_id"));
        binding.put("intent", intent);
        deliverRuntimeState(callback != null ? callback : (id.equals(currentPointId) ? currentPoint : null), binding);
    }

    private void deliverSuccess(Callback callback, JSONObject payload) {
        mainHandler.post(() -> {
            if (!closed) callback.onSuccess(payload);
        });
    }

    private void deliverError(Callback callback, String error) {
        mainHandler.post(() -> {
            if (!closed) callback.onError(error);
        });
    }

    private void deliverRuntimeState(Callback callback, JSONObject binding) {
        if (callback == null || binding == null) return;
        mainHandler.post(() -> {
            if (!closed) callback.onRuntimeState(binding);
        });
    }

    private void cacheContext(JSONObject payload) {
        JSONArray cards = payload != null ? payload.optJSONArray("cards") : null;
        if (cards == null || cards.length() == 0) return;
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(PREF_CONTEXT_CACHE, payload.toString())
                .putLong(PREF_CONTEXT_CACHE_AT, System.currentTimeMillis())
                .apply();
    }

    private JSONObject cachedContext() {
        SharedPreferences prefs =
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = prefs.getString(PREF_CONTEXT_CACHE, "");
        if (raw == null || raw.trim().isEmpty()) return null;
        try {
            JSONObject payload = new JSONObject(raw);
            JSONArray cards = payload.optJSONArray("cards");
            if (cards == null || cards.length() == 0) return null;
            for (int i = 0; i < cards.length(); i++) {
                JSONObject card = cards.optJSONObject(i);
                if (card == null) continue;
                JSONObject cardContext = card.optJSONObject("context");
                if (cardContext != null && "actual".equals(cardContext.optString("state"))) {
                    cardContext.put("state", "past");
                    String label = card.optString("label", "").trim();
                    if (!label.isEmpty() && !label.startsWith("Останнє:")) {
                        card.put("label", "Останнє: " + label);
                    }
                }
            }
            payload.put("fallback", true);
            payload.put("source", "ci-context-cache");
            long cachedAt = prefs.getLong(PREF_CONTEXT_CACHE_AT, 0L);
            if (cachedAt > 0L) {
                payload.put(
                        "cache_age_ms",
                        Math.max(0L, System.currentTimeMillis() - cachedAt)
                );
            }
            return payload;
        } catch (Exception ignored) {
            return null;
        }
    }

    private JSONObject localContextFallback(JSONObject body) {
        String gesture = body.optString("gesture", "materialize_context");
        JSONObject state = body.optJSONObject("context");
        if (state == null) state = new JSONObject();

        JSONObject historyPayload = localContextEngine.materialize(
                gesture,
                state,
                body.optString("operation_id", "")
        );
        if (historyPayload.optInt("history_depth", 0) > 0) {
            return historyPayload;
        }

        if ("materialize_context".equals(gesture)
                || "swipe_left".equals(gesture)
                || "after_action".equals(gesture)) {
            JSONObject cached = cachedContext();
            if (cached != null) return cached;
        }

        return historyPayload;
    }

    private JSONObject localActionFallback(JSONObject body) {
        JSONObject card = body.optJSONObject("card");
        if (card == null) return null;
        JSONObject routing = card.optJSONObject("routing");
        JSONObject execution = card.optJSONObject("execution");
        JSONObject cardContext = card.optJSONObject("context");
        if (routing == null) routing = new JSONObject();
        if (execution == null) execution = new JSONObject();
        if (cardContext == null) cardContext = new JSONObject();

        String action = routing.optString("action", "resolve_intent");
        boolean confirmation = execution.optBoolean(
                "requiresConfirmation",
                false
        );
        String intent = cardContext.optString(
                "intent",
                card.optString("label", "Контекст")
        ).trim();
        String state = cardContext.optString("state", "actual");

        boolean localContextAction =
                "resolve_intent".equals(action)
                        || "restore_context".equals(action)
                        || "previous_state".equals(action)
                        || "context_newer".equals(action)
                        || "next_stage".equals(action);

        JSONObject result = new JSONObject();
        try {
            if (localContextAction) {
                result.put("action", "answer");
                result.put(
                        "answer",
                        intent.isEmpty() ? "Поточний локальний контекст" : intent
                );
            } else {
                result.put("action", action);
                result.put("answer", "");
            }
            result.put("query", intent);
            result.put("requires_confirmation", confirmation);
            result.put("processor", "ci-local-context-engine");
            result.put("selected_card_id", card.optString("id", ""));
            result.put("context_state", state);

            boolean fromHistory = "past".equals(state);
            result.put(
                    "evidence",
                    new JSONObject()
                            .put(
                                    "state",
                                    fromHistory
                                            ? "local_history_replayed"
                                            : "local_context_resolved"
                            )
                            .put("verified", false)
                            .put("recorded_history", fromHistory)
                            .put("source", "ci-operation-registry")
                            .put("execution_plane", "device_offline")
            );
        } catch (Exception ignored) { }

        JSONObject nextBody = new JSONObject();
        try {
            nextBody.put("gesture", "after_action");
            nextBody.put("context", body.optJSONObject("context"));
        } catch (Exception ignored) { }
        JSONObject nextPayload = localContextFallback(nextBody);

        JSONObject payload = new JSONObject();
        try {
            payload.put("ok", true);
            payload.put("fallback", true);
            payload.put("offline", true);
            payload.put("result", result);
            payload.put(
                    "next_cards",
                    nextPayload.optJSONArray("cards")
            );
            payload.put("protocol", "ci-local-context-v2");
        } catch (Exception ignored) { }
        return payload;
    }

    private String currentLabel(JSONObject state) {
        JSONObject last = state.optJSONObject("last_result");
        if (last != null) {
            String answer = last.optString("answer", "").trim();
            if (!answer.isEmpty()) return answer;
            String query = last.optString("query", "").trim();
            if (!query.isEmpty()) return query;
        }
        return "Продовжити поточний контекст";
    }

    private JSONObject makeCard(
            String label,
            String intent,
            String state,
            String action) {
        JSONObject card = new JSONObject();
        try {
            card.put(
                    "id",
                    "local-" + action + "-" + System.currentTimeMillis()
            );
            card.put("label", label);
            card.put(
                    "context",
                    new JSONObject()
                            .put("intent", intent)
                            .put("state", state)
                            .put("relevance", "actual".equals(state) ? 0.9 : 0.6)
            );
            card.put(
                    "routing",
                    new JSONObject()
                            .put("taskType", "integration")
                            .put("capability", action)
                            .put("environment", "device")
                            .put("action", action)
            );
            card.put(
                    "execution",
                    new JSONObject()
                            .put("mode", "local")
                            .put("requiresConfirmation", false)
                            .put("status", "ready")
            );
            card.put(
                    "evolution",
                    new JSONObject()
                            .put("onSuccess", new JSONArray())
                            .put("onFailure", new JSONArray())
            );
        } catch (Exception ignored) { }
        return card;
    }

    private JSONObject postJson(String endpoint, JSONObject payload) throws Exception {
        return postJson(endpoint, payload, "");
    }

    private JSONObject postJson(
            String endpoint,
            JSONObject payload,
            String idempotencyKey) throws Exception {
        HttpURLConnection connection =
                (HttpURLConnection) new URL(endpoint).openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(3500);
        connection.setInstanceFollowRedirects(false);
        connection.setReadTimeout(endpoint.equals(BuildConfig.CI_CLOUD_SIGNAL_URL) ? 8000 : 50000);
        connection.setDoOutput(true);
        connection.setRequestProperty(
                "Content-Type",
                "application/json; charset=utf-8"
        );
        if (idempotencyKey != null && !idempotencyKey.trim().isEmpty()) {
            connection.setRequestProperty(
                    "Idempotency-Key",
                    idempotencyKey.trim()
            );
        }
        byte[] bytes =
                payload.toString().getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream output = connection.getOutputStream()) {
            output.write(bytes);
        }

        return readJsonResponse(connection);
    }

    private JSONObject getJson(String endpoint) throws Exception {
        HttpURLConnection connection =
                (HttpURLConnection) new URL(endpoint).openConnection();
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(3500);
        connection.setReadTimeout(10000);
        return readJsonResponse(connection);
    }

    private JSONObject readJsonResponse(
            HttpURLConnection connection) throws Exception {
        int status = connection.getResponseCode();
        InputStream stream = status >= 200 && status < 300
                ? connection.getInputStream()
                : connection.getErrorStream();
        if (stream == null) throw new IllegalStateException("http_" + status);

        StringBuilder raw = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            for (String line = reader.readLine(); line != null; line = reader.readLine()) {
                raw.append(line);
            }
        }
        if (status < 200 || status >= 300) {
            throw new IllegalStateException("http_" + status);
        }
        return new JSONObject(raw.toString());
    }

    @Override
    public void close() {
        closed = true;
        currentPoint = null;
        mainHandler.removeCallbacks(syncReceipts);
        executor.shutdownNow();
        receiptExecutor.shutdownNow();
        mainHandler.removeCallbacks(reconcile);
        cloudExecutor.shutdownNow();
        operationRegistry.close();
    }
}
