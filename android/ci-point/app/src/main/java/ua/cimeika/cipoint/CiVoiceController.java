package ua.cimeika.cipoint;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;

import java.util.ArrayList;

final class CiVoiceController {
    interface Callback {
        void onListeningChanged(boolean listening);
        void onConversationEnded();
        void onTranscript(String text);
        void onResult(org.json.JSONObject result);
        void onError(String error);
    }

    private final Context context;
    private final Callback callback;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private SpeechRecognizer recognizer;
    private boolean listening;
    private volatile boolean conversationActive;
    private boolean preferOfflineActive;
    private int busyRetries;
    private boolean closed;
    private int listenRequestId;
    private Runnable pendingRetry;

    CiVoiceController(Context context, Callback callback) {
        this.context = context.getApplicationContext();
        this.callback = callback;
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
        silence();
        busyRetries = 0;
        conversationActive = true;
        startListening(true);
    }

    private void stopConversation() {
        boolean wasActive = conversationActive;
        conversationActive = false;
        cancelPendingRetry();
        listenRequestId++;
        if (recognizer != null) {
            try { recognizer.cancel(); } catch (Exception ignored) { }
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
            ensureRecognizer();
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

                if (error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY && busyRetries++ < 2) {
                    scheduleRetry(false, 220L);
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
                stopConversation();
            }

            @Override public void onPartialResults(Bundle partialResults) { }

            @Override public void onEvent(int eventType, Bundle params) { }
        });
    }

    private void setListening(boolean next) {
        if (listening == next) return;
        listening = next;
        callback.onListeningChanged(next);
        if (!next) speakPending();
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

    private TextToSpeech speaker;
    private boolean speakerReady;
    private String pendingSpeech;
    private int speechId;

    void speakVerified(org.json.JSONObject result) {
        sayStatus(CiContactPresentation.verifiedSpeech(result));
    }

    void silence() {
        pendingSpeech = null;
        speechId++;
        if (speakerReady) speaker.stop();
    }

    void sayStatus(String message) {
        if (closed || message.isEmpty()) return;
        pendingSpeech = message;
        if (speaker != null) {
            speakPending();
            return;
        }
        try {
            speaker = new TextToSpeech(context, status -> mainHandler.post(() -> {
                if (closed) return;
                if (status != TextToSpeech.SUCCESS || speaker == null
                        || speaker.setLanguage(java.util.Locale.forLanguageTag("uk-UA")) < 0) {
                    speechFailed();
                    return;
                }
                speaker.setOnUtteranceProgressListener(new android.speech.tts.UtteranceProgressListener() {
                    @Override public void onStart(String id) { }
                    @Override public void onDone(String id) { }
                    @Override public void onError(String id) {
                        mainHandler.post(() -> {
                            if (!closed && ("ci-" + speechId).equals(id)) speechFailed();
                        });
                    }
                });
                speakerReady = true;
                speakPending();
            }));
        } catch (RuntimeException unavailable) {
            speechFailed();
        }
    }

    private void speechFailed() {
        silence();
        speakerReady = false;
        if (speaker != null) speaker.shutdown();
        speaker = null;
        callback.onError("tts_unavailable");
    }

    private void speakPending() {
        if (closed || !speakerReady || listening || pendingSpeech == null) return;
        String message = pendingSpeech;
        pendingSpeech = null;
        int limit = TextToSpeech.getMaxSpeechInputLength();
        if (message.length() > limit) message = message.substring(0, limit - 1) + "…";
        if (speaker.speak(message, TextToSpeech.QUEUE_FLUSH, null, "ci-" + (++speechId))
                == TextToSpeech.ERROR) speechFailed();
    }

    void close() {
        if (speaker != null) speaker.shutdown();
        closed = true;
        stopConversation();
        if (recognizer != null) {
            recognizer.destroy();
            recognizer = null;
        }
    }
}
