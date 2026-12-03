package ua.cimeika.cipoint;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class CiVoiceController {
    interface Callback {
        void onListeningChanged(boolean listening);
        void onConversationEnded();
        void onTranscript(String text);
        void onResult(JSONObject result);
        void onError(String error);
    }

    private static final String PREFS = "ci_point";
    private static final String PREF_AI_ENDPOINT = "local_ai_endpoint";
    private static final String DEFAULT_AI_ENDPOINT = "http://192.168.1.38:8791/ci/intent";

    private final Context context;
    private final Callback callback;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private SpeechRecognizer recognizer;
    private TextToSpeech tts;
    private boolean listening;
    private volatile boolean conversationActive;
    private boolean preferOfflineActive;
    private boolean closed;
    private boolean ttsReady;
    private boolean resumeAfterSpeech;
    private int listenRequestId;
    private int busyRetries;
    private Runnable pendingRetry;

    CiVoiceController(Context context, Callback callback) {
        this.context = context.getApplicationContext();
        this.callback = callback;
        tts = new TextToSpeech(this.context, status -> {
            if (status != TextToSpeech.SUCCESS || tts == null || closed) return;
            tts.setLanguage(Locale.forLanguageTag("uk-UA"));
            tts.setSpeechRate(1.0f);
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String utteranceId) { }

                @Override public void onDone(String utteranceId) {
                    mainHandler.post(() -> {
                        if (closed || !conversationActive) return;
                        resumeAfterSpeech = false;
                        stopConversation();
                    });
                }

                @Override public void onError(String utteranceId) {
                    mainHandler.post(() -> {
                        if (closed || !conversationActive) return;
                        resumeAfterSpeech = false;
                        stopConversation();
                    });
                }
            });
            ttsReady = true;
        });
    }

    boolean isListening() {
        return listening;
    }

    boolean isConversationActive() {
        return conversationActive;
    }

    void toggle() {
        if (conversationActive) stopConversation();
        else startConversation();
    }

    void stop() {
        stopConversation();
    }

    private void startConversation() {
        if (closed) return;
        conversationActive = true;
        busyRetries = 0;
        startListening(true);
    }

    private void stopConversation() {
        boolean wasActive = conversationActive;
        conversationActive = false;
        resumeAfterSpeech = false;
        cancelPendingRetry();
        listenRequestId++;
        if (recognizer != null) {
            try { recognizer.cancel(); } catch (Exception ignored) { }
        }
        if (tts != null) {
            try { tts.stop(); } catch (Exception ignored) { }
        }
        setListening(false);
        if (wasActive && !closed) callback.onConversationEnded();
    }

    private void startListening(boolean preferOffline) {
        if (closed || !conversationActive) return;
        cancelPendingRetry();
        listenRequestId++;
        preferOfflineActive = preferOffline;
        if (!SpeechRecognizer.isRecognitionAvailable(context)) {
            stopConversation();
            callback.onError("speech_recognizer_unavailable");
            return;
        }
        ensureRecognizer();

        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(
                RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                RecognizerIntent.LANGUAGE_MODEL_FREE_FORM
        );
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "uk-UA");
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, "uk-UA");
        intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, preferOffline);
        intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false);
        try {
            recognizer.startListening(intent);
        } catch (SecurityException exc) {
            stopConversation();
            callback.onError("microphone_permission_required");
        } catch (Exception exc) {
            stopConversation();
            callback.onError("speech_start_error:" + exc.getClass().getSimpleName());
        }
    }

    private void ensureRecognizer() {
        if (recognizer != null) return;
        recognizer = SpeechRecognizer.createSpeechRecognizer(context);
        recognizer.setRecognitionListener(new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle params) {
                if (!closed && conversationActive) setListening(true);
            }

            @Override public void onBeginningOfSpeech() {
                if (!closed && conversationActive) setListening(true);
            }

            @Override public void onRmsChanged(float rmsdB) { }

            @Override public void onBufferReceived(byte[] buffer) { }

            @Override public void onEndOfSpeech() {
                setListening(false);
            }

            @Override public void onError(int error) {
                if (closed) return;
                setListening(false);
                if (!conversationActive) return;

                if ((error == SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED
                        || error == SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE)
                        && preferOfflineActive) {
                    try { recognizer.cancel(); } catch (Exception ignored) { }
                    scheduleRetry(false, 180L);
                    return;
                }

                if (error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY) {
                    if (++busyRetries <= 2) {
                        scheduleRetry(false, 220L * busyRetries);
                    } else {
                        stopConversation();
                        callback.onError("speech_busy");
                    }
                    return;
                }

                if (error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                        || error == SpeechRecognizer.ERROR_NO_MATCH) {
                    stopConversation();
                    callback.onError("speech_no_input");
                    return;
                }

                stopConversation();
                callback.onError("speech_error_" + error);
            }

            @Override public void onResults(Bundle results) {
                if (closed || !conversationActive) return;
                setListening(false);
                ArrayList<String> values =
                        results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                if (values == null || values.isEmpty()) {
                    stopConversation();
                    callback.onError("speech_no_input");
                    return;
                }
                String text = values.get(0).trim();
                if (text.isEmpty()) {
                    stopConversation();
                    callback.onError("speech_no_input");
                    return;
                }
                callback.onTranscript(text);
                if (text.matches("(?iu)^(котра (зараз )?година|який зараз час)[?!.]?$")) {
                    String time = android.text.format.DateFormat.getTimeFormat(context).format(new java.util.Date());
                    JSONObject result = new JSONObject();
                    try {
                        result.put("action", "answer");
                        result.put("answer", time);
                        result.put("projection", new JSONObject().put("state", "result").put("message", time));
                    } catch (org.json.JSONException exc) {
                        stopConversation();
                        callback.onError("time_result_error");
                        return;
                    }
                    callback.onResult(result);
                    speakAndResume(time);
                    return;
                }
                submit(text);
            }

            @Override public void onPartialResults(Bundle partialResults) { }

            @Override public void onEvent(int eventType, Bundle params) { }
        });
    }

    private void setListening(boolean next) {
        if (listening == next) return;
        listening = next;
        callback.onListeningChanged(next);
    }

    private void scheduleRetry(boolean preferOffline, long delayMs) {
        cancelPendingRetry();
        final int requestId = ++listenRequestId;
        pendingRetry = () -> {
            pendingRetry = null;
            if (closed || !conversationActive || requestId != listenRequestId) return;
            startListening(preferOffline);
        };
        mainHandler.postDelayed(pendingRetry, delayMs);
    }

    private void cancelPendingRetry() {
        if (pendingRetry == null) return;
        mainHandler.removeCallbacks(pendingRetry);
        pendingRetry = null;
    }

    private void submit(String text) {
        executor.execute(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("text", text);
                body.put("source", "ci-android-overlay");
                body.put("platform", "android");
                body.put("device", android.os.Build.MODEL);
                String keyId = CiDeviceIdentity.keyId();
                if (!keyId.isEmpty()) body.put("device_key_id", keyId);
                body.put("surface", "ci-point");
                body.put("locale", "uk-UA");
                body.put("conversation", true);
                body.put("verified_resources", CiVerifiedResources.snapshot());

                JSONObject result = null;
                Exception lastError = null;
                for (String endpoint : CiEndpointConfig.candidates(context, "/ci/intent")) {
                    try {
                        result = postJson(endpoint, body);
                        CiEndpointConfig.remember(context, endpoint);
                        break;
                    } catch (Exception exc) {
                        lastError = exc;
                    }
                }
                if (result == null) {
                    throw lastError != null ? lastError : new IllegalStateException("no_ci_endpoint");
                }
                if (closed || !conversationActive) return;
                if ("open_gpt".equals(result.optString("action")) && !text.trim().matches(
                        "(?iu)^(?:будь ласка[, ]+)?(?:відкрий|відкрити|запусти|покажи|open|launch)\\s+(?:чат(?:\\s+(?:із|з))?\\s+)?(?:gpt|chatgpt|чат|чатгпт|джипіті)[.!?]?$")) {
                    result = new JSONObject().put("action", "answer")
                            .put("answer", "Не вдалося виконати команду у Ci.");
                }
                callback.onResult(result);

                String spoken = spokenAnswer(result);
                mainHandler.post(() -> {
                    if (closed || !conversationActive) return;
                    speakAndResume(spoken);
                });
            } catch (Exception exc) {
                if (closed || !conversationActive) return;
                callback.onError("local_ai_error:" + exc.getClass().getSimpleName());
                mainHandler.post(() -> {
                    if (!closed && conversationActive) {
                        speakAndResume("Не маю зв'язку з Сі. Спробуй ще раз.");
                    }
                });
            }
        });
    }

    private String spokenAnswer(JSONObject result) {
        String answer = result.optString("answer", "").trim();
        if (!answer.isEmpty()) return answer;
        if (result.optBoolean("requires_confirmation", false)) {
            return "Потрібне твоє підтвердження.";
        }
        String action = result.optString("action", "answer");
        if ("open_gpt".equals(action)) return "Відкриваю GPT.";
        if ("previous".equals(action) || "previous_state".equals(action)) return "Назад.";
        if ("next".equals(action) || "next_stage".equals(action)) return "Далі.";
        if ("context_newer".equals(action)) return "Показую новіший контекст.";
        if ("context_older".equals(action)) return "Показую попередній контекст.";
        if ("collapse_current".equals(action)) return "Згортаю.";
        if ("collapse_all".equals(action)) return "Згортаю контекст.";
        if ("restore_context".equals(action) || "materialize_context".equals(action)) {
            return "Повертаю контекст.";
        }
        return "Готово.";
    }

    private void speakAndResume(String text) {
        if (!conversationActive || closed) return;
        String value = text == null ? "" : text.trim();
        if (value.isEmpty() || tts == null || !ttsReady) {
            stopConversation();
            return;
        }
        resumeAfterSpeech = false;
        try {
            tts.speak(
                    value,
                    TextToSpeech.QUEUE_FLUSH,
                    null,
                    "ci-result-" + System.currentTimeMillis()
            );
        } catch (Exception exc) {
            resumeAfterSpeech = false;
            stopConversation();
        }
    }

    private JSONObject postJson(String endpoint, JSONObject payload) throws Exception {
        HttpURLConnection connection =
                (HttpURLConnection) new URL(endpoint).openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(3500);
        connection.setReadTimeout(50000);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream output = connection.getOutputStream()) {
            output.write(bytes);
        }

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

    void close() {
        closed = true;
        stopConversation();
        if (recognizer != null) {
            recognizer.destroy();
            recognizer = null;
        }
        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
        executor.shutdownNow();
    }
}
