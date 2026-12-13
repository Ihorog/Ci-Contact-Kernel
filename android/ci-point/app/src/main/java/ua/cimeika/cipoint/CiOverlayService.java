package ua.cimeika.cipoint;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.animation.ValueAnimator;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.IBinder;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.speech.SpeechRecognizer;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.animation.OvershootInterpolator;
import android.widget.ImageView;

public final class CiOverlayService extends Service {
    private static final String ACTION_OWNER_RETURN = "ua.cimeika.cipoint.OWNER_RETURN";
    static final String ACTION_WEB_RETURN = "ua.cimeika.cipoint.WEB_RETURN";
    public static final String ACTION_SHOW = "ua.cimeika.cipoint.SHOW";
    public static final String ACTION_HIDE = "ua.cimeika.cipoint.HIDE";
    public static final String ACTION_INSTALL_UPDATE = "ua.cimeika.cipoint.INSTALL_UPDATE";
    public static final String ACTION_STOP = "ua.cimeika.cipoint.STOP";
    public static final String ACTION_CI_CLICK = "ua.cimeika.ci.action.CLICK";
    public static final String ACTION_CI_GESTURE = "ua.cimeika.ci.action.GESTURE";
    public static final String ACTION_CI_RESULT = "ua.cimeika.ci.action.RESULT";

    private static final String CHANNEL_ID = "ci_active_point";
    private static final int NOTIFICATION_ID = 7;
    private static final String ACTION_CLOUD_STATUS = "ua.cimeika.cipoint.CLOUD_STATUS";
    private boolean checkingCloud;
    private boolean cloudStopped;
    private static final String PREFS = "ci_point";
    private static final String PREF_X = "x";
    private static final String PREF_Y = "y";
    private static final String PREF_HIDDEN = "hidden";
    private static final String PREF_STATE = "state";
    private static final String PREF_DOCK_SIDE = "dock_side";
    private static final String PREF_DISABLED = "point_disabled";
    private static final long FOLD_IDLE_MS = 12_000L;
    private static final long LONG_PRESS_MS = 420L;
    private static final long TAP_COMMIT_MS = 480L;
    private static final int HIDDEN_VISIBLE_DP = 12;

    private WindowManager windowManager;
    private View activePoint;
    private ImageView ciLogo;
    private WindowManager.LayoutParams pointParams;
    private WindowManager.LayoutParams logoParams;

    private int pointSize;
    private int edgeInset;
    private Handler handler;
    private SharedPreferences prefs;
    private CiVoiceController voiceController;
    private CiResultProjection resultProjection;
    private CiContextProvider contextProvider;
    private CiOperationRegistry webRegistry;
    private CiContextHalo contextHalo;
    private CiWatchHalo watchHalo;
    private CiGestureRouter gestureRouter;
    private CiExternalAssistantAdapter externalAssistant;
    private CiUpdateManager updateManager;
    private org.json.JSONObject pendingUpdate;
    private org.json.JSONObject lastDisplayableResult;
    private org.json.JSONObject lastRuntimeBinding;
    private String confirmOperationId = "";
    private long contextGeneration;
    private long clickInFlight = -1;
    private CiContextCard clickTarget;

    // A generated suggestion or a remembered card is not an active operation.
    private CiContextCard activeTarget() {
        if (contextHalo == null || !contextHalo.isVisible()) return null;
        return clickTarget;
    }

    private void clickMessage(String message) {
        showResultProjection(CiContactPresentation.status(message));
    }

    private void showNoLink() {
        ciPhase = CiPhase.CONTEXT;
        setState(OverlayState.CONTEXT);
        showResultProjection(CiContactPresentation.status(CiContactPresentation.NO_LINK));
        android.util.Log.i("CiPointContact", "no-link");
    }

    private void resumeOwnerPoint(String operation, boolean approve) {
        if (!(contextProvider instanceof CiContextClient)) return;
        final long generation = ++runtimePresentationGeneration;
        ((CiContextClient) contextProvider).resumePoint(operation, approve, new CiContextProvider.Callback() {
            @Override public void onSuccess(org.json.JSONObject payload) { }
            @Override public void onError(String error) {
                if (generation == runtimePresentationGeneration) clickMessage("Результат власника недоступний");
            }
            @Override public void onRuntimeState(org.json.JSONObject binding) {
                if (generation == runtimePresentationGeneration) handleRuntimeBinding(binding);
            }
        });
    }

    private String approvalAtDown = "";
    private org.json.JSONObject updateAtDown;
    private org.json.JSONObject deferredBinding;
    private long deferredGeneration;

    private boolean visibleApproval() {
        return ciPhase == CiPhase.CONFIRM && resultProjection != null && resultProjection.isVisible()
                && lastRuntimeBinding != null && CiOverlayPhase.approvalMatches(confirmOperationId,
                lastRuntimeBinding.optString("local_operation_id"), lastRuntimeBinding.optString("state"));
    }

    private void clickContext() {
        if (visibleApproval() && confirmOperationId.equals(approvalAtDown)) {
            String operation = confirmOperationId;
            confirmChoice(lastRuntimeBinding.optString("intent"), () -> {
                if (!visibleApproval() || !operation.equals(confirmOperationId)) return;
                confirmOperationId = "";
                ciPhase = CiPhase.CONTEXT;
                clickMessage("Перевіряю стан дії…");
                resumeOwnerPoint(operation, true);
            });
            return;
        }
        if (hasFloatingContent()) {
            dismissContextHalo("logo");
            return;
        }
        if (folded) unfold();
        else fold("logo");
    }

    private void projectClick(org.json.JSONObject payload) {
        clearResultProjection();
        org.json.JSONArray cards = payload == null ? null : payload.optJSONArray("cards");
        if (payload != null && payload.optBoolean("fallback")) {
            if (lastDisplayableResult != null) {
                showResultProjection(labelOfflineResult(lastDisplayableResult, true));
                return;
            }
            if (cards != null) for (int i = 0; i < cards.length(); i++) {
                org.json.JSONObject item = cards.optJSONObject(i);
                if (item == null) continue;
                CiContextCard card = CiContextCard.from(item);
                if ("past".equals(card.state) && !card.intent.isEmpty()) {
                    clickMessage("Останнє · " + card.intent);
                    return;
                }
            }
            clickMessage("Офлайн · немає збереженої дії");
            return;
        }
        org.json.JSONArray actualCards = new org.json.JSONArray();
        if (cards != null) for (int i = 0; i < cards.length(); i++) {
            org.json.JSONObject item = cards.optJSONObject(i);
            if (item == null || item.optJSONObject("context") == null
                    || !"actual".equals(item.optJSONObject("context").optString("state"))) continue;
            actualCards.put(item);
        }
        if (actualCards.length() > 0) {
            org.json.JSONObject one = new org.json.JSONObject();
            try { one.put("cards", actualCards); }
            catch (org.json.JSONException ignored) { return; }
            showContextHalo(one);
            return;
        }
        clickMessage("Немає актуальної дії");
    }
    private long runtimePresentationGeneration;

    private enum OverlayState { PASSIVE, CONTEXT, MOVE, DOCKED, PULSE, HIDDEN }
    private enum CiPhase { PASSIVE, CONTEXT, CONFIRM, RESULT }
    private OverlayState overlayState = OverlayState.PASSIVE;
    private CiPhase ciPhase = CiPhase.PASSIVE;
    private String dockSide = "";
    private Runnable passiveBreath;

    private float downRawX;
    private float downRawY;
    private long downTime;
    private int startX;
    private int startY;
    private boolean dragging;
    private boolean longPressTriggered;
    private boolean clockVisible = true;
    private int tapCount;
    private Runnable pendingTapCommit;
    private boolean folded = true;
    private int honeycombRotation;
    private CiHoneycomb.Board honeycombBoard;
    private CiHoneycombView honeycombView;
    private WindowManager.LayoutParams honeycombParams;
    private Runnable foldIdle;
    private Runnable pendingLongPress;
    private float gestureCenterX;
    private float gestureCenterY;
    private double lastGestureAngle;
    private double accumulatedGestureAngle;
    private int gestureAngleSamples;

    @Override
    public void onCreate() {
        super.onCreate();

        createNotificationChannel();
        startForeground(NOTIFICATION_ID, buildNotification());

        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        handler = new Handler(Looper.getMainLooper());
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        resultProjection = new CiResultProjection(this, windowManager);
        contextProvider = new CiContextClient(this);
        webRegistry = new CiOperationRegistry(this);
        gestureRouter = new CiGestureRouter();
        externalAssistant = new ChatGptAndroidAdapter(this);
        updateManager = new CiUpdateManager(this, new CiUpdateManager.Callback() {
            @Override public void onUpdateReady(org.json.JSONObject update) {
                handler.post(() -> handleUpdateReady(update));
            }

            @Override public void onUpdateState(
                    String state,
                    org.json.JSONObject evidence) {
                handler.post(() -> emitUpdateEvidence(state, evidence));
            }
        });
        // A side-by-side test package cannot receive production APK updates.
        if ("ua.cimeika.ci".equals(getPackageName())) {
            updateManager.acknowledgeInstalledVersion();
            updateManager.start();
        }
        contextHalo = new CiContextHalo(this, windowManager, new CiContextHalo.Callback() {
            @Override public void onCardTap(CiContextCard card) { handler.post(() -> handleContextCardTap(card)); }
            @Override public void onCardSwipe(CiContextCard card, String direction) { handler.post(() -> handleContextCardSwipe(card, direction)); }
        });
        watchHalo = new CiWatchHalo(this, windowManager);
        voiceController = new CiVoiceController(this, new CiVoiceController.Callback() {
            @Override public void onListeningChanged(boolean listening) { handler.post(() -> handleVoiceListening(listening)); }
            @Override public void onConversationEnded() { handler.post(() -> handleVoiceConversationEnded()); }
            @Override public void onTranscript(String text) { handler.post(() -> handleVoiceTranscript(text)); }
            @Override public void onResult(org.json.JSONObject result) { handler.post(() -> handleVoiceResult(result)); }
            @Override public void onError(String error) { handler.post(() -> handleVoiceError(error)); }
        });
        pointSize = dp(72);
        edgeInset = dp(18);

        dockSide = prefs.getString(PREF_DOCK_SIDE, "");
        if (Settings.canDrawOverlays(this) && (prefs == null || !prefs.getBoolean(PREF_DISABLED, false))) {
            attachCi();
            final long generation = runtimePresentationGeneration;
            ((CiContextClient) contextProvider).restorePoint(binding -> {
                if (generation == runtimePresentationGeneration) handleRuntimeBinding(binding);
            });
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (windowManager == null) {
            return START_NOT_STICKY;
        }
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            if (prefs != null) prefs.edit().putBoolean(PREF_DISABLED, true).apply();
            fold("stop");
            detachCiViews();
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (prefs != null && prefs.getBoolean(PREF_DISABLED, false) && !ACTION_SHOW.equals(action)) {
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_CLOUD_STATUS.equals(action)) {
            if (!BuildConfig.CI_SYNTHETIC_TEST && !checkingCloud && handler != null) {
                checkingCloud = true;
                updateCloudNotification("Перевіряю Ci Cloud…");
                Handler main = handler;
                new Thread(() -> {
                    boolean ok;
                    try {
                        ok = CiCloudStatus.check();
                    } catch (Exception unavailable) {
                        ok = false;
                    }
                    String result = ok ? "Ci Cloud відповідає" : "Зв’язок із Ci Cloud не підтверджено";
                    main.post(() -> {
                        checkingCloud = false;
                        if (!cloudStopped && !prefs.getBoolean(PREF_DISABLED, false)) {
                            updateCloudNotification(result);
                        }
                    });
                }, "CiCloudStatus").start();
            }
            return START_STICKY;
        }
        if (ACTION_SHOW.equals(action) && prefs != null) {
            prefs.edit().putBoolean(PREF_DISABLED, false).apply();
        }
        if (ACTION_HIDE.equals(action)) {
            hideCi();
            return START_STICKY;
        }
        if (activePoint == null && Settings.canDrawOverlays(this)) {
            attachCi();
        }
        if (ACTION_INSTALL_UPDATE.equals(action)) {
            if (updateManager != null) updateManager.installReady();
            return START_STICKY;
        }
        if (ACTION_OWNER_RETURN.equals(action)) {
            resumeOwnerReturn();
            return START_STICKY;
        }
        String ready = webRegistry.webId("ready");
        if (!ready.isEmpty() && (!ACTION_WEB_RETURN.equals(action)
                || ready.equals(intent.getStringExtra(CiWebActionActivity.ID)))) presentWebReturn(ready);
        if (ACTION_SHOW.equals(action) && prefs != null) {
            prefs.edit().putBoolean(PREF_HIDDEN, false).apply();
            if (overlayState == OverlayState.HIDDEN) revealFromHidden(false);
            else showLogo();
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        cloudStopped = true;
        cancelFoldIdle();
        if (inputDialog != null) inputDialog.dismiss();
        cancelLongPress();
        cancelPassiveBreath();
        cancelPendingTapActivation();
        if (voiceController != null) voiceController.close();
        voiceController = null;
        invalidateContextRequests();
        if (webRegistry != null) webRegistry.close();
        if (contextProvider != null) contextProvider.close();
        contextProvider = null;
        gestureRouter = null;
        externalAssistant = null;
        if (updateManager != null) updateManager.close();
        updateManager = null;
        pendingUpdate = null;
        clearContextHalo();
        contextHalo = null;
        clearWatchHalo();
        watchHalo = null;
        clearResultProjection();
        resultProjection = null;
        detachCiViews();
        super.onDestroy();
    }

    private void attachCi() {
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        int preferredX = Math.round(metrics.widthPixels * 0.72f) - pointSize / 2;
        int preferredY = Math.round(metrics.heightPixels * 0.62f) - pointSize / 2;
        int savedX = prefs != null ? prefs.getInt(PREF_X, preferredX) : preferredX;
        int savedY = prefs != null ? prefs.getInt(PREF_Y, preferredY) : preferredY;
        boolean hidden = prefs != null && prefs.getBoolean(PREF_HIDDEN, false);
        overlayState = hidden ? OverlayState.HIDDEN : stableStateFromPrefs();
        int x = overlayState == OverlayState.HIDDEN ? hiddenX(metrics.widthPixels)
                : (overlayState == OverlayState.DOCKED ? dockX(metrics.widthPixels) : clampX(savedX, metrics.widthPixels));
        int y = clampY(savedY, metrics.heightPixels);

        // Keep the logo touch window above the board for its entire lifetime.
        // Reattaching the point mid-gesture can cancel the next input sequence.
        ensureHoneycomb();
        activePoint = new View(this);
        activePoint.setBackgroundColor(android.graphics.Color.TRANSPARENT);
        activePoint.setContentDescription("Сі — активна точка");
        activePoint.setOnTouchListener(this::onPointTouch);

        pointParams = overlayParams(pointSize, pointSize, x, y,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS);
        windowManager.addView(activePoint, pointParams);

        ciLogo = new ImageView(this);
        ciLogo.setImageResource(R.drawable.ci_logo);
        ciLogo.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        ciLogo.setBackgroundColor(android.graphics.Color.TRANSPARENT);
        ciLogo.setAlpha(0.96f);
        ciLogo.setElevation(dp(16));
        ciLogo.setTranslationZ(dp(8));

        logoParams = overlayParams(pointSize, pointSize, x, y,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS);
        windowManager.addView(ciLogo, logoParams);
        applyStateVisual(false);
        if (overlayState != OverlayState.HIDDEN) {
            showWatchHalo();
        }
    }

    private WindowManager.LayoutParams overlayParams(int width, int height, int x, int y, int flags) {
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                width,
                height,
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                        ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                        : WindowManager.LayoutParams.TYPE_PHONE,
                flags,
                PixelFormat.TRANSLUCENT
        );
        params.gravity = Gravity.TOP | Gravity.START;
        params.x = x;
        params.y = y;
        return params;
    }

    private boolean onPointTouch(View view, MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                if (inputDialog != null && inputDialog.isShowing()) inputDialog.dismiss();
                if (pendingTapCommit != null) handler.removeCallbacks(pendingTapCommit);
                approvalAtDown = visibleApproval() ? confirmOperationId : "";
                updateAtDown = pendingUpdate;
                downRawX = event.getRawX();
                downRawY = event.getRawY();
                downTime = System.currentTimeMillis();
                startX = pointParams.x;
                startY = pointParams.y;
                dragging = false;
                longPressTriggered = false;
                gestureCenterX = pointParams.x + pointSize / 2f;
                gestureCenterY = pointParams.y + pointSize / 2f;
                lastGestureAngle = Math.atan2(event.getRawY() - gestureCenterY, event.getRawX() - gestureCenterX);
                accumulatedGestureAngle = 0d;
                gestureAngleSamples = 0;
                pendingLongPress = () -> longPressTriggered = true;
                handler.postDelayed(pendingLongPress, LONG_PRESS_MS);
                return true;

            case MotionEvent.ACTION_MOVE:
                float moveDx = event.getRawX() - downRawX;
                float moveDy = event.getRawY() - downRawY;
                double moveDistance = Math.hypot(moveDx, moveDy);
                float dragSlop = dp(CiGestureRouter.DRAG_SLOP_DP);
                if (overlayState == OverlayState.MOVE
                        || (longPressTriggered && moveDistance >= dragSlop)) {
                    if (overlayState != OverlayState.MOVE) {
                        cancelPendingTapActivation();
                        setState(OverlayState.MOVE);
                    }
                    dragging = true;
                    moveCi(startX + Math.round(moveDx), startY + Math.round(moveDy));
                } else {
                    updateCircularGesture(event.getRawX(), event.getRawY());
                    if (moveDistance >= dragSlop) {
                        cancelLongPress();
                        cancelPendingTapActivation();
                    }
                }
                return true;

            case MotionEvent.ACTION_UP:
                cancelLongPress();
                finishPointGesture(event);
                return true;

            case MotionEvent.ACTION_CANCEL:
                cancelPendingTapActivation();
                cancelLongPress();
                if (overlayState == OverlayState.MOVE || dragging) finishMove();
                return true;

            default:
                return true;
        }
    }

    private void finishPointGesture(MotionEvent event) {
        float dx = event.getRawX() - downRawX;
        float dy = event.getRawY() - downRawY;
        long duration = System.currentTimeMillis() - downTime;
        float distance = (float) Math.hypot(dx, dy);
        boolean circular = isCircularGesture() && duration <= 1800L;
        CiGestureRouter.Decision decision = gestureRouter == null
                ? new CiGestureRouter.Decision("tap", "")
                : gestureRouter.classify(
                        dx,
                        dy,
                        distance,
                        dp(CiGestureRouter.SWIPE_MIN_DP),
                        longPressTriggered,
                        dragging || overlayState == OverlayState.MOVE,
                        circular,
                        accumulatedGestureAngle > 0d);
        longPressTriggered = false;
        if (!"tap".equals(decision.kind)) cancelPendingTapActivation();
        if ("drag".equals(decision.kind)) {
            finishMove();
            return;
        }
        if ("hold".equals(decision.kind)) {
            startConversation();
            return;
        }
        if ("circular".equals(decision.kind)) {
            android.util.Log.i("CiPointGesture", decision.trace());
            animateCircularGesture(accumulatedGestureAngle > 0d);
            return;
        }
        if ("swipe".equals(decision.kind)) {
            animateSwipe(dx, dy, duration);
            return;
        }
        handleTap();
    }

    private void resumeOwnerReturn() {
        Runnable resume = () -> resumeOwnerPoint("", false);
        String plan = CiOverlayPhase.ownerReturnPlan(overlayState.name());
        if ("undock-then-resume".equals(plan)) {
            if (overlayState == OverlayState.HIDDEN) revealUndocked(resume);
            else undock(false, resume);
            return;
        }
        if ("settle-then-resume".equals(plan)) {
            finishMove();
            if (handler != null) handler.post(resume);
            else resume.run();
            return;
        }
        resume.run();
    }

    private void revealUndocked(Runnable after) {
        if (pointParams == null) {
            if (after != null) after.run();
            return;
        }
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        if (prefs != null) prefs.edit().putBoolean(PREF_HIDDEN, false).apply();
        int targetX = "left".equals(dockSide)
                ? edgeInset
                : metrics.widthPixels - pointSize - edgeInset;
        int targetY = clampY(pointParams.y, metrics.heightPixels);
        animateWindowTo(targetX, targetY, true, () -> {
            savePosition();
            setState(OverlayState.PASSIVE);
            if (after != null) after.run();
        });
    }

    private void beginLiveContact(String utterance) {
        beginLiveContact(utterance, false);
    }

    private void beginLiveContact(String utterance, boolean spoken) {
        confirmOperationId = "";
        ciPhase = CiPhase.CONTEXT;
        if (!(contextProvider instanceof CiContextClient)) {
            showNoLink();
            return;
        }
        final String text = utterance == null ? "" : utterance.trim();
        android.util.Log.i("CiPointContact", text.isEmpty() ? "tap-contact" : "voice-contact");
        final long generation = ++runtimePresentationGeneration;
        ((CiContextClient) contextProvider).contact(text, currentContextState(), new CiContextProvider.Callback() {
            @Override public void onSuccess(org.json.JSONObject payload) {
                if (generation != runtimePresentationGeneration) return;
                org.json.JSONObject result = payload == null ? null : payload.optJSONObject("result");
                if (result == null || !isDisplayableResult(result)) {
                    showNoLink();
                    if (spoken) voiceController.sayStatus("Не вдалося отримати відповідь.");
                    return;
                }
                showResultProjection(payload.optBoolean("offline") ? labelOfflineResult(result, false) : result);
                if (!payload.optBoolean("offline") && CiContactPresentation.speakableAnswer(result)) {
                    voiceController.speakVerified(result);
                } else if (spoken) {
                    voiceController.sayStatus("Відповідь на екрані. Підтвердження немає.");
                }
            }

            @Override public void onError(String error) {
                if (generation != runtimePresentationGeneration) return;
                if ("no_live_contact".equals(error) || spoken) {
                    showNoLink();
                    if (spoken) voiceController.sayStatus("Немає зв’язку із сервісом голосових відповідей.");
                }
                else handleVoiceError(error);
            }

            @Override public void onRuntimeState(org.json.JSONObject binding) {
                if (generation != runtimePresentationGeneration) return;
                handleRuntimeBinding(binding);
                if (spoken && visibleApproval()) voiceController.sayStatus("Перегляньте дію на екрані.");
                if (spoken && !binding.optBoolean("verified") && ciPhase == CiPhase.CONTEXT
                        && hasFloatingContent()) voiceController.sayStatus("Дію не підтверджено.");
                if (binding.optBoolean("verified") && ciPhase == CiPhase.RESULT
                        && lastDisplayableResult != null && binding.optString("local_operation_id")
                        .equals(lastDisplayableResult.optString("local_operation_id"))) {
                    voiceController.speakVerified(lastDisplayableResult);
                }
            }
        });
    }

    private void cancelLongPress() {
        if (pendingLongPress != null && handler != null) {
            handler.removeCallbacks(pendingLongPress);
            pendingLongPress = null;
        }
    }

    private void cancelPendingTapActivation() {
        if (pendingTapCommit != null && handler != null) {
            handler.removeCallbacks(pendingTapCommit);
        }
        pendingTapCommit = null;
        tapCount = 0;
    }

    private void handleTap() {
        tapCount++;
        if (pendingTapCommit != null && handler != null) handler.removeCallbacks(pendingTapCommit);
        pendingTapCommit = () -> {
            int count = tapCount;
            tapCount = 0;
            pendingTapCommit = null;
            commitTaps(count);
        };
        handler.postDelayed(pendingTapCommit, TAP_COMMIT_MS);
    }

    private boolean hasFloatingContent() {
        return (contextHalo != null && contextHalo.isVisible())
                || (resultProjection != null && resultProjection.isVisible());
    }

    private void closePanels(String reason) {
        fold(reason);
        dismissContextHalo(reason);
    }

    private void commitTaps(int count) {
        if (count >= 2) {
            stopVoiceContact();
            closePanels("multi_tap");
        }
        if (count >= 3) {
            openCimeika();
            return;
        }
        if (count == 2) {
            toggleClock();
            android.util.Log.i("CiPointGesture", "tap clock");
            return;
        }
        if (overlayState == OverlayState.HIDDEN) {
            android.util.Log.i("CiPointGesture", "tap none");
            revealFromHidden(false);
            return;
        }
        if (overlayState == OverlayState.DOCKED) {
            android.util.Log.i("CiPointGesture", "tap none");
            undock(false);
            return;
        }
        if (pendingUpdate != null && updateManager != null && updateManager.hasReadyUpdate()
                && pendingUpdate == updateAtDown && approvalAtDown.isEmpty()
                && ciPhase != CiPhase.CONFIRM && activeTarget() == null) {
            android.util.Log.i("CiPointGesture", "tap update");
            org.json.JSONObject selected = pendingUpdate;
            confirmChoice("Встановити Ci " + selected.optString("version") + "?", () -> {
                if (pendingUpdate == selected && !visibleApproval()) updateManager.installReady();
            });
            return;
        }
        clickContext();
    }

    private void openCimeika() {
        android.util.Log.i("CiPointGesture", "tap cimeika");
        try {
            Intent space = new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(BuildConfig.CI_WEB_ORIGIN));
            space.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(space);
        } catch (Exception exc) {
            if (externalAssistant != null && !"failed".equals(externalAssistant.open())) return;
            showNoLink();
        }
    }

    private void startConversation() {
        closePanels("conversation");
        android.util.Log.i("CiPointGesture", "hold conversation");
        cancelPendingTapActivation();
        boolean micAllowed = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if (!micAllowed || !SpeechRecognizer.isRecognitionAvailable(this) || voiceController == null) {
            android.widget.Toast.makeText(this, micAllowed ? "Розпізнавання мовлення недоступне"
                    : "Дозвольте доступ до мікрофона в налаштуваннях Сі Cloud",
                    android.widget.Toast.LENGTH_LONG).show();
            showTypedContact();
            return;
        }
        voiceController.toggle();
    }

    private android.app.AlertDialog inputDialog;

    private void confirmChoice(String description, Runnable action) {
        if (inputDialog != null) inputDialog.dismiss();
        inputDialog = new android.app.AlertDialog.Builder(this)
                .setTitle("Ci").setMessage(description)
                .setPositiveButton("Підтвердити", (dialog, which) -> action.run())
                .setNegativeButton("Скасувати", null).create();
        inputDialog.getWindow().setType(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY);
        inputDialog.show();
    }

    private void showTypedContact() {
        showInput("Ci", this::beginLiveContact);
    }

    private void showInput(String title, java.util.function.Consumer<String> accept) {
        if (inputDialog != null) inputDialog.dismiss();
        android.widget.EditText input = new android.widget.EditText(this);
        input.setHint("Напишіть Ci");
        input.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(2048)});
        android.app.AlertDialog dialog = new android.app.AlertDialog.Builder(this)
                .setTitle(title).setView(input)
                .setPositiveButton("Надіслати", (d, which) -> {
                    String text = input.getText().toString().trim();
                    if (!text.isEmpty()) accept.accept(text);
                }).setNegativeButton("Скасувати", null).create();
        dialog.getWindow().setType(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY);
        dialog.getWindow().setGravity(Gravity.TOP);
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL);
        dialog.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        inputDialog = dialog;
        dialog.getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
        dialog.show();
        android.util.Log.i("CiPointGesture", "typed entry");
    }

    private void handleUpdateReady(org.json.JSONObject update) {
        if (update == null || update.length() == 0) return;
        pendingUpdate = update;

        Intent event = new Intent(ACTION_CI_RESULT);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v6");
        event.putExtra("phase", "update_ready");
        event.putExtra("version", update.optString("version", ""));
        event.putExtra("sha256", update.optString("sha256", ""));
        event.setPackage(getPackageName());
        sendBroadcast(event);

        if (ciLogo != null && overlayState == OverlayState.PASSIVE && ciPhase == CiPhase.PASSIVE) {
            ciLogo.animate().cancel();
            ciLogo.animate()
                    .scaleX(1.16f).scaleY(1.16f)
                    .alpha(1f).translationZ(dp(28))
                    .setDuration(180L)
                    .withEndAction(() -> ciLogo.animate()
                            .scaleX(1f).scaleY(1f)
                            .alpha(0.96f).translationZ(dp(8))
                            .setDuration(260L)
                            .start())
                    .start();
        }
    }

    private void emitUpdateEvidence(
            String state,
            org.json.JSONObject evidence) {
        Intent event = new Intent(ACTION_CI_RESULT);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v6");
        event.putExtra("phase", "update");
        event.putExtra("status", state == null ? "" : state);
        event.putExtra(
                "evidence",
                evidence == null ? "{}" : evidence.toString()
        );
        event.setPackage(getPackageName());
        sendBroadcast(event);

        if ("update_installed".equals(state)) {
            pendingUpdate = null;
            ciPhase = CiPhase.RESULT;
            pulseResult();
        }
    }

    private void toggleClock() {
        cancelPendingTapActivation();
        clockVisible = !clockVisible;
        if (watchHalo != null) {
            watchHalo.setClockVisible(clockVisible);
            if (!watchHalo.isVisible() && overlayState != OverlayState.HIDDEN) showWatchHalo();
        }
        if (BuildConfig.CI_SYNTHETIC_TEST) {
            android.util.Log.i("CiPointSynthetic", "clock-visible " + clockVisible);
        }
    }

    private void moveCi(int requestedX, int requestedY) {
        if (windowManager == null || activePoint == null || ciLogo == null) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        int x = clampX(requestedX, metrics.widthPixels);
        int y = clampY(requestedY, metrics.heightPixels);
        pointParams.x = x;
        pointParams.y = y;
        logoParams.x = x;
        logoParams.y = y;
        windowManager.updateViewLayout(activePoint, pointParams);
        windowManager.updateViewLayout(ciLogo, logoParams);
        repositionProjection(x, y);
        repositionContextHalo(x, y);
        repositionWatchHalo(x, y);
        if (!folded) placeHoneycomb();
    }

    private int clampX(int value, int width) {
        return Math.max(edgeInset, Math.min(value, width - pointSize - edgeInset));
    }

    private int clampY(int value, int height) {
        return Math.max(edgeInset, Math.min(value, height - pointSize - edgeInset));
    }

    private void savePosition() {
        if (prefs == null || pointParams == null) return;
        prefs.edit().putInt(PREF_X, pointParams.x).putInt(PREF_Y, pointParams.y).apply();
    }

    private void finishMove() {
        if (pointParams == null) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        String side = CiGestureRouter.dockSide(
                pointParams.x,
                metrics.widthPixels,
                pointSize,
                edgeInset,
                dp(42));
        android.util.Log.i("CiPointGesture", "drag " + (side.isEmpty() ? "free" : side));
        if (!side.isEmpty()) {
            dockTo(side);
        } else {
            savePosition();
            setState(OverlayState.PASSIVE);
            animateWindowTo(pointParams.x, pointParams.y, true, null);
        }
        dragging = false;
        longPressTriggered = false;
    }

    private void dockTo(String side) {
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        dockSide = side;
        if (prefs != null) prefs.edit().putString(PREF_DOCK_SIDE, side).putString(PREF_STATE, OverlayState.DOCKED.name()).apply();
        int targetX = "left".equals(side) ? -Math.round(pointSize * 0.42f) : metrics.widthPixels - Math.round(pointSize * 0.58f);
        int targetY = clampY(pointParams.y, metrics.heightPixels);
        animateWindowTo(targetX, targetY, true, () -> {
            savePosition();
            setState(OverlayState.DOCKED);
        });
    }

    private void undock(boolean invokeAfter) {
        undock(invokeAfter, null);
    }

    private void undock(boolean invokeAfter, Runnable after) {
        if (pointParams == null) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        int targetX = "left".equals(dockSide) ? edgeInset : metrics.widthPixels - pointSize - edgeInset;
        int targetY = clampY(pointParams.y, metrics.heightPixels);
        animateWindowTo(targetX, targetY, true, () -> {
            savePosition();
            setState(OverlayState.PASSIVE);
            if (invokeAfter) handler.postDelayed(this::performCiClick, 80L);
            if (after != null) after.run();
        });
    }

    private int dockX(int width) {
        if ("left".equals(dockSide)) return -Math.round(pointSize * 0.42f);
        if ("right".equals(dockSide)) return width - Math.round(pointSize * 0.58f);
        return clampX(prefs != null ? prefs.getInt(PREF_X, edgeInset) : edgeInset, width);
    }

    private int hiddenX(int width) {
        int visible = dp(HIDDEN_VISIBLE_DP);
        if ("left".equals(dockSide)) return -pointSize + visible;
        return width - visible;
    }

    private void revealFromHidden(boolean invokeAfter) {
        if (pointParams == null) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        if (prefs != null) prefs.edit().putBoolean(PREF_HIDDEN, false).apply();
        int targetX = dockX(metrics.widthPixels);
        int targetY = clampY(pointParams.y, metrics.heightPixels);
        animateWindowTo(targetX, targetY, true, () -> {
            setState(OverlayState.DOCKED);
            if (invokeAfter) handler.postDelayed(() -> undock(true), 80L);
        });
    }

    private void animateWindowTo(int targetX, int targetY, boolean spring, Runnable endAction) {
        if (pointParams == null || logoParams == null || activePoint == null || ciLogo == null) return;
        int fromX = pointParams.x;
        int fromY = pointParams.y;
        ValueAnimator animator = ValueAnimator.ofFloat(0f, 1f);
        animator.setDuration(spring ? 280L : 190L);
        if (spring) animator.setInterpolator(new OvershootInterpolator(0.72f));
        animator.addUpdateListener(a -> {
            float f = (float) a.getAnimatedValue();
            int x = Math.round(fromX + (targetX - fromX) * f);
            int y = Math.round(fromY + (targetY - fromY) * f);
            pointParams.x = x; pointParams.y = y;
            logoParams.x = x; logoParams.y = y;
            try {
                windowManager.updateViewLayout(activePoint, pointParams);
                windowManager.updateViewLayout(ciLogo, logoParams);
                repositionProjection(x, y);
                repositionContextHalo(x, y);
                repositionWatchHalo(x, y);
                if (!folded) placeHoneycomb();
            } catch (Exception ignored) { }
        });
        if (endAction != null) animator.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(android.animation.Animator animation) { endAction.run(); }
        });
        animator.start();
    }

    private OverlayState stableStateFromPrefs() {
        String saved = prefs != null ? prefs.getString(PREF_STATE, OverlayState.PASSIVE.name()) : OverlayState.PASSIVE.name();
        return OverlayState.DOCKED.name().equals(saved) ? OverlayState.DOCKED : OverlayState.PASSIVE;
    }

    private void setState(OverlayState next) {
        overlayState = next;
        if (deferredBinding != null && CiOverlayPhase.acceptsRuntimeReadback(next.name())) {
            org.json.JSONObject saved = deferredBinding;
            long generation = deferredGeneration;
            deferredBinding = null;
            handler.post(() -> {
                if (generation == runtimePresentationGeneration) handleRuntimeBinding(saved);
            });
        }
        if (prefs != null && (next == OverlayState.PASSIVE || next == OverlayState.DOCKED)) {
            prefs.edit().putString(PREF_STATE, next.name()).apply();
        }
        applyStateVisual(true);
        if (next != OverlayState.HIDDEN && next != OverlayState.CONTEXT && next != OverlayState.PULSE
                && watchHalo != null
                && !watchHalo.isVisible()
                && pointParams != null) {
            showWatchHalo();
        }
    }

    private void applyStateVisual(boolean animate) {
        if (ciLogo == null) return;
        cancelPassiveBreath();
        ciLogo.animate().cancel();
        ciLogo.setTranslationX(0f);
        ciLogo.setTranslationY(0f);
        long d = animate ? 150L : 0L;
        float scale = 1f, alpha = 0.96f, z = dp(8);
        if (overlayState == OverlayState.DOCKED) { scale = 0.94f; alpha = 0.80f; z = dp(5); }
        if (overlayState == OverlayState.HIDDEN) { scale = 0.82f; alpha = 0.34f; z = dp(2); }
        if (overlayState == OverlayState.MOVE) { scale = 1.08f; alpha = 1f; z = dp(18); }
        if (overlayState == OverlayState.CONTEXT || overlayState == OverlayState.PULSE) { scale = 1.06f; alpha = 1f; z = dp(20); }
        ciLogo.animate().alpha(alpha).scaleX(scale).scaleY(scale).rotationX(0f).rotationY(0f).translationZ(z).setDuration(d).start();
        if (overlayState == OverlayState.PASSIVE || overlayState == OverlayState.DOCKED) schedulePassiveBreath();
    }

    private void schedulePassiveBreath() {
        if (handler == null || ciLogo == null) return;
        cancelPassiveBreath();
        passiveBreath = () -> {
            if (ciLogo == null || (overlayState != OverlayState.PASSIVE && overlayState != OverlayState.DOCKED)) return;
            float base = overlayState == OverlayState.DOCKED ? 0.94f : 1f;
            float alpha = overlayState == OverlayState.DOCKED ? 0.80f : 0.96f;
            ciLogo.animate().scaleX(base + 0.018f).scaleY(base + 0.018f).alpha(Math.min(1f, alpha + 0.03f)).setDuration(1200)
                    .withEndAction(() -> ciLogo.animate().scaleX(base).scaleY(base).alpha(alpha).setDuration(1350)
                            .withEndAction(this::schedulePassiveBreath).start()).start();
        };
        handler.postDelayed(passiveBreath, 650L);
    }

    private void cancelPassiveBreath() {
        if (passiveBreath != null && handler != null) handler.removeCallbacks(passiveBreath);
        passiveBreath = null;
    }

    private void animateSwipe(float dx, float dy, long duration) {
        String direction = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? "right" : "left") : (dy >= 0 ? "down" : "up");
        cancelPendingTapActivation();
        if (hasFloatingContent()) dismissContextHalo(direction);
        if (overlayState == OverlayState.HIDDEN) {
            boolean inward = ("left".equals(dockSide) && "right".equals(direction))
                    || ("right".equals(dockSide) && "left".equals(direction));
            emitGesture(dx, dy, duration, direction);
            if (inward) revealFromHidden(false);
            return;
        }
        if (overlayState == OverlayState.DOCKED) {
            boolean outward = ("left".equals(dockSide) && "left".equals(direction))
                    || ("right".equals(dockSide) && "right".equals(direction));
            boolean inward = ("left".equals(dockSide) && "right".equals(direction))
                    || ("right".equals(dockSide) && "left".equals(direction));
            if (outward) { emitGesture(dx, dy, duration, direction); pulseThenHide(); return; }
            if (inward) { emitGesture(dx, dy, duration, direction); undock(false); return; }
        }

        boolean haloVisible = contextHalo != null && contextHalo.isVisible();
        CiGestureRouter.Command command = gestureRouter != null
                ? gestureRouter.routeOverlaySwipe(direction, haloVisible)
                : CiGestureRouter.Command.RESERVED;
        String semantic = semanticForSwipeCommand(command, direction);
        android.util.Log.i("CiPointGesture", "swipe " + direction + " " + semantic);
        rotateHoneycomb(direction, semantic);
        emitGesture(dx, dy, duration, direction, semantic);

        OverlayState returnState = stableStateFromPrefs();
        setState(OverlayState.PULSE);
        animateSwipeLogo(direction, returnState);
    }

    private void animateSwipeLogo(String direction, OverlayState returnState) {
        if (ciLogo == null) return;
        float distance = dp(("left".equals(direction) || "right".equals(direction)) ? 22 : 17);
        float tx = 0f, ty = 0f, rx = 0f, ry = 0f;
        if ("left".equals(direction)) { tx = -distance; ry = -11f; }
        if ("right".equals(direction)) { tx = distance; ry = 11f; }
        if ("up".equals(direction)) { ty = -distance; rx = 8f; }
        if ("down".equals(direction)) { ty = distance; rx = -8f; }
        final float ftx = tx, fty = ty, frx = rx, fry = ry;
        ciLogo.animate().cancel();
        ciLogo.animate()
                .translationX(ftx).translationY(fty)
                .rotationX(frx).rotationY(fry)
                .translationZ(dp(2)).scaleX(0.94f).scaleY(0.94f)
                .setDuration(105L)
                .withEndAction(() -> ciLogo.animate()
                        .translationX(ftx * 0.34f).translationY(fty * 0.34f)
                        .rotationX(frx * 0.30f).rotationY(fry * 0.30f)
                        .translationZ(dp(24)).scaleX(1.08f).scaleY(1.08f)
                        .setDuration(135L)
                        .withEndAction(() -> ciLogo.animate()
                                .translationX(0f).translationY(0f)
                                .rotationX(0f).rotationY(0f)
                                .translationZ(dp(8)).scaleX(1f).scaleY(1f)
                                .setDuration(210L)
                                .withEndAction(() -> {
                                    if (overlayState == OverlayState.PULSE) setState(returnState);
                                }).start())
                        .start())
                .start();
    }

    private void updateCircularGesture(float rawX, float rawY) {
        double radius = Math.hypot(rawX - gestureCenterX, rawY - gestureCenterY);
        if (radius < dp(10)) return;
        double angle = Math.atan2(rawY - gestureCenterY, rawX - gestureCenterX);
        double delta = angle - lastGestureAngle;
        while (delta > Math.PI) delta -= Math.PI * 2d;
        while (delta < -Math.PI) delta += Math.PI * 2d;
        if (Math.abs(delta) < 1.35d) {
            accumulatedGestureAngle += delta;
            gestureAngleSamples++;
        }
        lastGestureAngle = angle;
    }

    private boolean isCircularGesture() {
        return gestureAngleSamples >= 6 && Math.abs(accumulatedGestureAngle) >= 4.2d;
    }

    private void animateCircularGesture(boolean clockwise) {
        if (ciLogo == null) return;
        stopVoiceContact();
        String semantic = clockwise ? "next_stage" : "previous_state";
        setState(OverlayState.PULSE);
        float rotation = clockwise ? 180f : -180f;
        float midScale = clockwise ? 1.14f : 0.76f;
        ciLogo.animate().rotation(rotation).scaleX(midScale).scaleY(midScale)
                .alpha(clockwise ? 1f : 0.52f).translationZ(clockwise ? dp(26) : dp(2))
                .setDuration(230).withEndAction(() -> ciLogo.animate()
                        .rotation(0f).scaleX(1f).scaleY(1f).alpha(0.96f).translationZ(dp(8))
                        .setDuration(280).withEndAction(() -> setState(stableStateFromPrefs())).start()).start();
        emitSemanticGesture(semantic, clockwise ? "clockwise" : "counterclockwise");
        if (!folded) rotateHoneycomb(clockwise ? "right" : "left", semantic);
    }

    private void animateSemanticNudge(String direction, String semantic) {
        float distance = dp(15);
        float tx = 0f, ty = 0f, rx = 0f, ry = 0f;
        if ("left".equals(direction)) { tx = -distance; ry = -7f; }
        if ("right".equals(direction)) { tx = distance; ry = 7f; }
        if ("up".equals(direction)) { ty = -distance; rx = 7f; }
        if ("down".equals(direction)) { ty = distance; rx = -7f; }
        final float ftx = tx, fty = ty, frx = rx, fry = ry;
        setState(OverlayState.PULSE);
        if (ciLogo != null) ciLogo.animate().translationX(ftx).translationY(fty).rotationX(frx).rotationY(fry)
                .setDuration(110).withEndAction(() -> ciLogo.animate().translationX(0f).translationY(0f)
                        .rotationX(0f).rotationY(0f).setDuration(180)
                        .withEndAction(() -> setState(stableStateFromPrefs())).start()).start();
        emitSemanticGesture(semantic, direction);
    }

    private void emitSemanticGesture(String semantic, String direction) {
        Intent event = new Intent(ACTION_CI_GESTURE);
        event.putExtra("semantic", semantic);
        event.putExtra("direction", direction);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v3");
        sendBroadcast(event);
    }

    private void pulseThenHide() {
        if (ciLogo == null) { hideCi(); return; }
        setState(OverlayState.PULSE);
        float tx = "left".equals(dockSide) ? -dp(18) : dp(18);
        ciLogo.animate().translationX(tx).alpha(0.16f).scaleX(0.82f).scaleY(0.82f).setDuration(150)
                .withEndAction(this::hideCi).start();
    }

    private void performCiClick() {
        vibrate();
        invalidateContextRequests();
        clearContextHalo();
        clearResultProjection();
        setState(OverlayState.CONTEXT);
        if (ciLogo != null) {
            ciLogo.animate().alpha(0.48f).scaleX(0.90f).scaleY(0.90f).translationZ(dp(2)).setDuration(80)
                    .withEndAction(() -> ciLogo.animate().alpha(1f).scaleX(1.07f).scaleY(1.07f).translationZ(dp(20))
                            .setDuration(145).start()).start();
        }
        Intent event = new Intent(ACTION_CI_CLICK);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v5");
        event.putExtra("action", "voice-contact");
        sendBroadcast(event);
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            Intent onboarding = new Intent(this, MainActivity.class);
            onboarding.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(onboarding);
            handleVoiceError("microphone_permission_required");
            return;
        }
        if (voiceController == null) {
            handleVoiceError("voice_controller_unavailable");
            return;
        }
        voiceController.toggle();
    }

    private String semanticForSwipeCommand(CiGestureRouter.Command command, String direction) {
        if (command == null || command == CiGestureRouter.Command.RESERVED) {
            return defaultSemanticForDirection(direction);
        }
        return CiGestureRouter.contextGesture(command);
    }

    private String defaultSemanticForDirection(String direction) {
        return CiGestureRouter.contextGesture(
                new CiGestureRouter().routeOverlaySwipe(direction, false));
    }

    private void emitGesture(float dx, float dy, long duration, String direction) {
        emitGesture(dx, dy, duration, direction, defaultSemanticForDirection(direction));
    }

    private void emitGesture(float dx, float dy, long duration, String direction, String semantic) {
        Intent event = new Intent(ACTION_CI_GESTURE);
        event.putExtra("dx", dx);
        event.putExtra("dy", dy);
        event.putExtra("duration", duration);
        event.putExtra("direction", direction);
        event.putExtra("semantic", semantic);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-active-point");
        sendBroadcast(event);
    }

    private void requestContext(String gesture, String direction) {
        requestContext(gesture, direction, currentContextState());
    }

    private void requestContext(String gesture, String direction, org.json.JSONObject state) {
        if (contextProvider == null || pointParams == null) return;
        if (!"after_action".equals(gesture)) runtimePresentationGeneration++;
        final long runtimeGeneration = runtimePresentationGeneration;
        final long generation = ++contextGeneration;
        boolean keepConfirm = CiOverlayPhase.preserveConfirm(gesture, ciPhase.name());
        setState(OverlayState.CONTEXT);
        if (!keepConfirm) ciPhase = CiPhase.CONTEXT;
        boolean click = "tap".equals(gesture);
        if (click) clickInFlight = generation;
        contextProvider.requestContext(gesture, direction, state, new CiContextProvider.Callback() {
            @Override public void onSuccess(org.json.JSONObject payload) {
                if (generation != contextGeneration || overlayState == OverlayState.HIDDEN) return;
                if (click) {
                    clickInFlight = -1;
                    projectClick(payload);
                    if ((contextHalo != null && contextHalo.isVisible())
                            || (resultProjection != null && resultProjection.isVisible())) {
                        android.util.Log.i("CiPointClick", "context_projected");
                    }
                } else showContextHalo(payload);
            }
            @Override public void onError(String error) {
                if (generation != contextGeneration) return;
                if (click) {
                    clickInFlight = -1;
                    clickMessage("Контекст недоступний");
                } else handleVoiceError(error);
            }
            @Override public void onRuntimeState(org.json.JSONObject binding) {
                if ("after_action".equals(gesture)) return;
                if (runtimeGeneration != runtimePresentationGeneration) return;
                handleRuntimeBinding(binding);
            }
        });
    }

    private org.json.JSONObject currentContextState() {
        org.json.JSONObject state = new org.json.JSONObject();
        try {
            state.put("overlay_state", overlayState.name().toLowerCase(java.util.Locale.ROOT));
            state.put("dock_side", dockSide);
            state.put("halo_visible", contextHalo != null && contextHalo.isVisible());
            state.put("timestamp", System.currentTimeMillis());
            state.put(
                    "ci_phase",
                    ciPhase.name().toLowerCase(java.util.Locale.ROOT)
            );
            if (lastDisplayableResult != null) state.put("last_result", lastDisplayableResult);
            if (lastRuntimeBinding != null) {
                org.json.JSONObject runtime = new org.json.JSONObject();
                runtime.put("local_operation_id", lastRuntimeBinding.optString("local_operation_id", ""));
                runtime.put("operation_id", lastRuntimeBinding.optString("operation_id", ""));
                runtime.put("state", lastRuntimeBinding.optString("state", ""));
                runtime.put("verified", lastRuntimeBinding.optBoolean("verified", false));
                state.put("runtime_operation", runtime);
            }
        } catch (Exception ignored) { }
        return state;
    }

    private void showContextHalo(org.json.JSONObject payload) {
        if (contextHalo == null || pointParams == null || payload == null) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        clickTarget = null;
        org.json.JSONArray items = payload.optJSONArray("cards");
        if (!payload.optBoolean("fallback") && items != null) {
            int actualCount = 0;
            for (int i = 0; i < items.length(); i++) {
                org.json.JSONObject item = items.optJSONObject(i);
                org.json.JSONObject context = item == null ? null : item.optJSONObject("context");
                if (context != null && "actual".equals(context.optString("state"))) actualCount++;
            }
            for (int i = 0; i < Math.min(3, items.length()); i++) {
                org.json.JSONObject raw = items.optJSONObject(i);
                if (raw == null) continue;
                org.json.JSONObject ctx = raw.optJSONObject("context");
                org.json.JSONObject exec = raw.optJSONObject("execution");
                org.json.JSONObject route = raw.optJSONObject("routing");
                if (ctx == null || exec == null || route == null
                        || !"actual".equals(ctx.optString("state"))
                        || !"ready".equals(exec.optString("status"))
                        || !Boolean.FALSE.equals(exec.opt("requiresConfirmation"))
                        || !"local".equals(exec.optString("mode"))
                        || raw.optString("id").trim().isEmpty()
                        || route.optString("action").trim().isEmpty()) continue;
                if (clickTarget != null) { clickTarget = null; break; }
                clickTarget = CiContextCard.from(raw);
            }
            if (actualCount != 1) clickTarget = null;
        }
        fold("cards");
        clearResultProjection();
        contextHalo.show(payload, pointParams.x, pointParams.y, pointSize, metrics.widthPixels, metrics.heightPixels);
        if (BuildConfig.CI_SYNTHETIC_TEST && contextHalo.isVisible()
                && clickTarget != null && "synthetic-mp3-metadata".equals(clickTarget.id)) {
            android.util.Log.i("CiPointSynthetic", "prepared");
        }
        if (contextHalo.isVisible()) floatingContentShown();
        else setState(stableStateFromPrefs());
    }

    private void handleContextCardTap(CiContextCard card) {
        if (card == null) return;
        if (contextHalo == null || !contextHalo.isVisible() || visibleApproval()) return;
        clickTarget = card;
        android.util.Log.i("CiPointGesture", "context-select");
        final long generation = contextGeneration;
        confirmChoice(card.intent.isEmpty() ? card.label : card.intent, () -> {
            if (generation != contextGeneration || clickTarget != card || visibleApproval()) return;
            continueSelection(card);
        });
    }

    private void continueSelection(CiContextCard card) {
        if ("reset_context".equals(card.action) && !card.requiresConfirmation) {
            dismissContextHalo("action");
            return;
        }
        // Selection can request context, never authorize an external action.
        if (!"resolve_intent".equals(card.action) && !"restore_context".equals(card.action)
                && !"context_newer".equals(card.action) && !"next_stage".equals(card.action)
                && !"previous_state".equals(card.action) && !"request_web_input".equals(card.action)) return;
        if ("request_web_input".equals(card.action)) {
            if (card.requiresConfirmation) return;
            final long selected = contextGeneration;
            showInput(card.label, text -> {
                if (selected != contextGeneration || clickTarget != card) return;
                org.json.JSONObject state = currentContextState();
                try { state.put("user_input", text); }
                catch (org.json.JSONException invalid) { return; }
                requestSelectedContext(card, state);
            });
            return;
        }
        requestSelectedContext(card, currentContextState());
    }

    private void requestSelectedContext(CiContextCard card, org.json.JSONObject state) {
        final long generation = ++contextGeneration;
        final long runtime = ++runtimePresentationGeneration;
        clearContextHalo();
        contextProvider.execute(card, state, new CiContextProvider.Callback() {
            @Override public void onSuccess(org.json.JSONObject payload) {
                if (runtime == runtimePresentationGeneration && CiOverlayPhase.acceptsRuntimeReadback(overlayState.name()))
                    handleContextActionPayload(payload, generation);
            }
            @Override public void onError(String error) {
                if (runtime == runtimePresentationGeneration) showNoLink();
            }
            @Override public void onRuntimeState(org.json.JSONObject binding) {
                if (runtime == runtimePresentationGeneration) handleRuntimeBinding(binding);
            }
        });
    }

    private void handleContextCardSwipe(CiContextCard card, String direction) {
        if (contextHalo != null && contextHalo.isVisible()) dismissContextHalo(direction);
    }

    private void openWeb(String id) {
        try {
            startActivity(new Intent(this, CiWebActionActivity.class)
                    .putExtra(CiWebActionActivity.ID, id)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP
                            | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        } catch (android.content.ActivityNotFoundException | SecurityException e) {
            webRegistry.closeWeb(id, "pending", "cancelled");
            clickMessage("Не вдалося відкрити вебінтерфейс Ci.");
        }
    }

    private void presentWebReturn(String id) {
        org.json.JSONObject result = webRegistry.webData(id, "ready");
        if (result == null || pointParams == null || overlayState == OverlayState.HIDDEN) return;
        invalidateContextRequests();
        clearContextHalo();
        lastDisplayableResult = result;
        ciPhase = CiPhase.RESULT;
        showResultProjection(result);
        if (resultProjection.isVisible()) webRegistry.closeWeb(id, "ready", "shown");
    }

    private void handleContextActionPayload(org.json.JSONObject payload, long generation) {
        if (payload == null || generation != contextGeneration) return;
        org.json.JSONObject result = payload.optJSONObject("result");
        if (result != null) {
            if (isDisplayableResult(result)) lastDisplayableResult = result;
            if (payload.optBoolean("fallback") || payload.optBoolean("offline")) {
                ciPhase = CiPhase.CONTEXT;
                showResultProjection(labelOfflineResult(result, false));
                if (resultProjection.isVisible()) return;
                org.json.JSONArray followUp = payload.optJSONArray("next_cards");
                if (followUp != null && followUp.length() > 0) {
                    try { showContextHalo(new org.json.JSONObject().put("cards", followUp).put("fallback", true)); }
                    catch (org.json.JSONException ignored) { }
                }
                return;
            }
            String id = payload.optString("local_operation_id");
            if ((BuildConfig.CI_SYNTHETIC_TEST || "field".equals(BuildConfig.BUILD_TYPE))
                    && CiWebAction.needed(result) && webRegistry.prepareWeb(id, result)) {
                clearContextHalo();
                openWeb(id);
                return;
            }
            showResultProjection(result);
            String action = result.optString("action", "answer");
            String boundId = lastRuntimeBinding == null ? "" : lastRuntimeBinding.optString("local_operation_id");
            String boundState = lastRuntimeBinding == null ? "" : lastRuntimeBinding.optString("state");
            if (result.optBoolean("requires_confirmation", false)) {
                ciPhase = CiPhase.CONTEXT;
                emitExecutionEvidence(action, "confirmation_required", "not_executed", result);
            } else if (CiOverlayPhase.approvalMatches(confirmOperationId, boundId, boundState)) {
                ciPhase = CiPhase.CONFIRM;
            } else {
                ciPhase = CiPhase.RESULT;
                // Selecting a context never grants permission to launch an executor.
            }
        }
        if (generation != contextGeneration || resultProjection.isVisible()) return;
        org.json.JSONArray next = payload.optJSONArray("next_cards");
        if (next != null && next.length() > 0) {
            org.json.JSONObject halo = new org.json.JSONObject();
            try { halo.put("cards", next); } catch (Exception ignored) { }
            handler.postDelayed(() -> {
                if (generation == contextGeneration && overlayState != OverlayState.HIDDEN) {
                    showContextHalo(halo);
                }
            }, 180L);
        } else {
            handler.postDelayed(() -> {
                if (generation == contextGeneration && overlayState != OverlayState.HIDDEN) {
                    requestContext("after_action", "");
                }
            }, 220L);
        }
    }

    private void handleRuntimeBinding(org.json.JSONObject binding) {
        if (binding == null || binding.length() == 0) return;
        if (!CiOverlayPhase.acceptsRuntimeReadback(overlayState.name())) {
            deferredBinding = binding;
            deferredGeneration = runtimePresentationGeneration;
            return;
        }
        confirmOperationId = "";
        lastRuntimeBinding = binding;
        // An acknowledgement for this operation can arrive after its web selection.
        // Keep the selection visible while still allowing later approval or error states.
        if ("COMPLETED".equalsIgnoreCase(binding.optString("state")) && lastDisplayableResult != null
                && lastDisplayableResult.has("web_return") && binding.optString("local_operation_id")
                        .equals(lastDisplayableResult.optString("local_operation_id"))) return;

        String runtimeState = binding.optString("state", "")
                .trim()
                .toUpperCase(java.util.Locale.ROOT);
        boolean verified = binding.optBoolean("verified", false);

        Intent event = new Intent(ACTION_CI_RESULT);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v5");
        event.putExtra("phase", "runtime");
        event.putExtra(
                "operation_id",
                binding.optString("operation_id", "")
        );
        event.putExtra(
                "local_operation_id",
                binding.optString("local_operation_id", "")
        );
        event.putExtra("runtime_state", runtimeState);
        event.putExtra("verified", verified);
        event.setPackage(getPackageName());
        sendBroadcast(event);

        if ("WAITING_APPROVAL".equals(runtimeState)) {
            confirmOperationId = binding.optString("local_operation_id", "");
            String intent = binding.optString("intent").trim();
            if (intent.length() > 2048) {
                confirmOperationId = "";
                ciPhase = CiPhase.CONTEXT;
                clickMessage("Дія потребує короткого й однозначного опису");
                return;
            }
            if (intent.isEmpty()) {
                confirmOperationId = "";
                clickMessage("Не вдалося визначити дію");
                return;
            }
            clearContextHalo();
            clickMessage("Натисніть Ci, щоб переглянути й підтвердити дію «" + intent + "»");
            ciPhase = CiPhase.CONFIRM;
            setState(OverlayState.CONTEXT);
            if (watchHalo != null && watchHalo.isVisible()) {
                watchHalo.setVoiceState(CiWatchHalo.STATE_CONFIRM);
            }
            return;
        }

        if ("COMPLETED".equals(runtimeState)) {
            if (!verified) {
                ciPhase = CiPhase.CONTEXT;
                setState(OverlayState.CONTEXT);
                return;
            }
            org.json.JSONObject payload = binding.optJSONObject("payload");
            org.json.JSONObject task = payload != null
                    ? payload.optJSONObject("task")
                    : null;
            org.json.JSONObject result = task != null
                    ? task.optJSONObject("result")
                    : null;
            result = normalizeRuntimeResult(result);
            if (binding.optBoolean("cached") && result != null) result = labelOfflineResult(result, true);
            if (result != null && isDisplayableResult(result)) {
                try {
                    result.put("local_operation_id", binding.optString("local_operation_id"));
                    result.put("evidence", new org.json.JSONObject().put("verified", true)
                            .put("verification", task.optJSONObject("verification")));
                }
                catch (org.json.JSONException ignored) { return; }
                ciPhase = CiPhase.RESULT;
                lastDisplayableResult = result;
                showResultProjection(result);
                pulseResult();
            } else {
                ciPhase = CiPhase.CONTEXT;
                clickMessage("Результат поки недоступний");
            }
            return;
        }

        if ("FAILED".equals(runtimeState)
                || "VERIFICATION_FAILED".equals(runtimeState)
                || "UNKNOWN".equals(runtimeState)
                || "BLOCKED".equals(runtimeState)) {
            confirmOperationId = "";
            lastDisplayableResult = null;
            clearResultProjection();
            ciPhase = CiPhase.CONTEXT;
            showResultProjection(CiContactPresentation.status(CiContactPresentation.NOT_DONE));
            pulseError();
            return;
        }

        ciPhase = CiPhase.CONTEXT;
        setState(OverlayState.CONTEXT);
    }

    private void invalidateContextRequests() {
        contextGeneration++;
        runtimePresentationGeneration++;
    }

    private void floatingContentShown() {
        setState(OverlayState.CONTEXT);
        if (watchHalo != null) watchHalo.setClockVisible(false);
        cancelFoldIdle();
        foldIdle = () -> {
            if (hasFloatingContent() && !visibleApproval()) dismissContextHalo("idle");
        };
        handler.postDelayed(foldIdle, FOLD_IDLE_MS);
    }

    private void dismissContextHalo(String direction) {
        cancelFoldIdle();
        if (voiceController != null && !"idle".equals(direction)) voiceController.silence();
        if (watchHalo != null) watchHalo.setClockVisible(clockVisible);
        invalidateContextRequests();
        clearContextHalo();
        clearResultProjection();
        confirmOperationId = "";
        ciPhase = CiPhase.valueOf(CiOverlayPhase.afterDismiss());
        setState(stableStateFromPrefs());
        emitSemanticGesture("reset_context", direction == null ? "" : direction);
    }

    private void clearContextHalo() {
        clickTarget = null;
        if (contextHalo != null) contextHalo.clear();
    }

    private void repositionContextHalo(int x, int y) {
        if (contextHalo == null || !contextHalo.isVisible()) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        contextHalo.reposition(x, y, pointSize, metrics.widthPixels, metrics.heightPixels);
    }

    private void resetToZeroState() {
        stopVoiceContact();
        invalidateContextRequests();
        clearContextHalo();
        clearResultProjection();
        clearWatchHalo();
        lastDisplayableResult = null;
        lastRuntimeBinding = null;
        confirmOperationId = "";
        ciPhase = CiPhase.PASSIVE;
        setState(OverlayState.PASSIVE);
        emitSemanticGesture("zero_state", "double_tap");
    }

    private void stopVoiceContact() {
        if (voiceController != null && voiceController.isConversationActive()) {
            voiceController.stop();
        }
        if (watchHalo != null && watchHalo.isVisible()) {
            watchHalo.setVoiceState(CiWatchHalo.STATE_IDLE);
        }
    }

    private void handleVoiceConversationEnded() {
        if (watchHalo != null && watchHalo.isVisible()) {
            watchHalo.setVoiceState(CiWatchHalo.STATE_IDLE);
        }
        if (overlayState != OverlayState.HIDDEN
                && (contextHalo == null || !contextHalo.isVisible())
                && (resultProjection == null || !resultProjection.isVisible())) {
            ciPhase = CiPhase.valueOf(CiOverlayPhase.afterDismiss());
            setState(stableStateFromPrefs());
        }
    }

    private void handleVoiceListening(boolean listening) {
        showWatchHalo();
        if (watchHalo != null && watchHalo.isVisible()) {
            watchHalo.setVoiceState(listening
                    ? CiWatchHalo.STATE_LISTENING
                    : (voiceController != null && voiceController.isConversationActive()
                        ? CiWatchHalo.STATE_PROCESSING
                        : CiWatchHalo.STATE_IDLE));
        }
        setState(listening ? OverlayState.CONTEXT : OverlayState.PULSE);
        if (ciLogo == null) return;
        ciLogo.animate().cancel();
        if (listening) {
            ciLogo.animate().alpha(1f).scaleX(1.12f).scaleY(1.12f)
                    .translationZ(dp(26)).setDuration(160).start();
        } else {
            ciLogo.animate().alpha(0.96f).scaleX(1.04f).scaleY(1.04f)
                    .translationZ(dp(16)).setDuration(180).start();
        }
    }

    private void handleVoiceTranscript(String text) {
        if (watchHalo != null && watchHalo.isVisible()) {
            watchHalo.setVoiceState(CiWatchHalo.STATE_PROCESSING);
        }
        Intent event = new Intent(ACTION_CI_CLICK);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v3");
        event.putExtra("action", "voice-transcript");
        event.putExtra("text", text);
        event.setPackage(getPackageName());
        sendBroadcast(event);
        String local = CiContactPresentation.localReply(text, java.time.LocalDateTime.now());
        if (local != null) {
            clickMessage(local);
            voiceController.sayStatus(local);
            return;
        }
        beginLiveContact(text, true);
    }

    private void handleVoiceResult(org.json.JSONObject result) {
        if (!CiContactPresentation.speakableAnswer(result)) {
            showNoLink();
            return;
        }
        if (isDisplayableResult(result)) lastDisplayableResult = result;
        String action = result.optString("action", "answer");
        Intent event = new Intent(ACTION_CI_RESULT);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v4");
        event.putExtra("phase", "resolved");
        event.putExtra("action", action);
        event.putExtra("result", result.toString());
        event.setPackage(getPackageName());
        sendBroadcast(event);

        showResultProjection(result);
        if (result.optBoolean("requires_confirmation", false)) {
            ciPhase = CiPhase.CONTEXT;
            setState(OverlayState.CONTEXT);
            emitExecutionEvidence(action, "confirmation_required", "not_executed", result);
            return;
        }
        ciPhase = CiPhase.RESULT;
        executeResolvedAction(action, result);
    }

    private void executeResolvedAction(String action, org.json.JSONObject result) {
        if ("open_gpt".equals(action)) {
            String status = launchCiGpt();
            String detail = externalAssistant != null ? externalAssistant.id() : "external_assistant";
            emitExecutionEvidence(action, status, detail, result);
        } else if ("context_newer".equals(action)) {
            requestContext("context_newer", "up");
            emitExecutionEvidence(action, "resolved", "context_newer", result);
        } else if ("context_older".equals(action)) {
            requestContext("context_older", "down");
            emitExecutionEvidence(action, "resolved", "context_older", result);
        } else if ("next_stage".equals(action)) {
            requestContext("next_stage", "clockwise");
            emitExecutionEvidence(action, "resolved", "context_next_stage", result);
        } else if ("previous_state".equals(action)) {
            requestContext("previous_state", "counterclockwise");
            emitExecutionEvidence(action, "resolved", "context_previous_state", result);
        } else if ("materialize_context".equals(action)) {
            requestContext("materialize_context", "left");
            emitExecutionEvidence(action, "resolved", "context_materialized", result);
        } else if ("reset_context".equals(action) || "zero_state".equals(action)) {
            dismissContextHalo("action");
            emitExecutionEvidence(action, "verified", "context_dismissed", result);
        } else if ("previous".equals(action)) {
            animateSemanticNudge("right", "previous");
            emitExecutionEvidence(action, "verified", "overlay_previous", result);
        } else if ("next".equals(action)) {
            animateSemanticNudge("left", "next");
            emitExecutionEvidence(action, "verified", "overlay_next", result);
        } else if ("tools".equals(action)) {
            animateSemanticNudge("up", "tools");
            emitExecutionEvidence(action, "verified", "overlay_tools", result);
        } else if ("collapse_current".equals(action)) {
            clearResultProjection();
            animateSemanticNudge("down", "collapse_current");
            emitExecutionEvidence(action, "verified", "projection_collapsed", result);
        } else if ("collapse_all".equals(action)) {
            dismissContextHalo("collapse_all");
            emitExecutionEvidence(action, "verified", "context_collapsed", result);
        } else if ("restore_context".equals(action)) {
            if (lastDisplayableResult != null) showResultProjection(lastDisplayableResult);
            requestContext("materialize_context", "left");
            emitExecutionEvidence(action, "resolved", "context_restored", result);
        } else {
            pulseResult();
            org.json.JSONObject evidence = result.optJSONObject("evidence");
            emitExecutionEvidence(
                    action,
                    evidence != null && evidence.optBoolean("verified", false) ? "verified" : "resolved",
                    "local_result",
                    result
            );
        }
    }

    private void emitExecutionEvidence(String action, String status, String detail, org.json.JSONObject result) {
        Intent event = new Intent(ACTION_CI_RESULT);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v4");
        event.putExtra("phase", "execution");
        event.putExtra("action", action);
        event.putExtra("status", status);
        event.putExtra("detail", detail);
        event.putExtra("result", result != null ? result.toString() : "{}");
        event.setPackage(getPackageName());
        sendBroadcast(event);
    }

    private void showResultProjection(org.json.JSONObject result) {
        if (resultProjection == null || pointParams == null || result == null) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        fold("result");
        clearContextHalo();
        resultProjection.show(result, pointParams.x, pointParams.y, pointSize, metrics.widthPixels, metrics.heightPixels);
        if (resultProjection.isVisible()) floatingContentShown();
    }

    private boolean isDisplayableResult(org.json.JSONObject result) {
        if (result == null) return false;
        org.json.JSONObject projection = result.optJSONObject("projection");
        if (projection != null) {
            org.json.JSONArray items = projection.optJSONArray("items");
            if (items != null && items.length() > 0) return true;
            if (!projection.optString("message", "").trim().isEmpty()) return true;
        }
        return !result.optString("answer", "").trim().isEmpty();
    }

    static org.json.JSONObject normalizeRuntimeResult(org.json.JSONObject result) {
        if (result == null) return null;
        try {
            org.json.JSONObject copy = new org.json.JSONObject(result.toString());
            if (copy.optString("answer", "").trim().isEmpty()
                    && !copy.optString("message", "").trim().isEmpty()) {
                copy.put("answer", copy.optString("message"));
            }
            return copy;
        } catch (org.json.JSONException ignored) { return null; }
    }

    static org.json.JSONObject labelOfflineResult(org.json.JSONObject result, boolean cached) {
        try {
            org.json.JSONObject copy = result == null ? new org.json.JSONObject()
                    : new org.json.JSONObject(result.toString());
            org.json.JSONObject evidence = copy.optJSONObject("evidence");
            String status = evidence == null || !evidence.has("verified") ? "стан перевірки невідомий"
                    : evidence.optBoolean("verified", false) ? "раніше підтверджено" : "не підтверджено";
            copy.put("display_prefix", "Офлайн · " + (cached ? "попередній результат · " : "") + status);
            if (copy.optJSONObject("projection") == null && copy.optString("answer", "").trim().isEmpty()) {
                copy.put("answer", "Потрібен зв’язок із Ci");
            }
            return copy;
        } catch (org.json.JSONException ignored) { return new org.json.JSONObject(); }
    }

    private void clearResultProjection() {
        if (resultProjection != null) resultProjection.clear();
    }

    private void repositionProjection(int x, int y) {
        if (resultProjection == null || !resultProjection.isVisible()) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        resultProjection.reposition(x, y, pointSize, metrics.widthPixels, metrics.heightPixels);
    }

    private void handleVoiceError(String error) {
        if (cloudStopped) return;
        if (error != null && error.startsWith("tts_")) {
            android.widget.Toast.makeText(this, "Перевірте український голос у налаштуваннях синтезу мовлення Android",
                    android.widget.Toast.LENGTH_LONG).show();
            return;
        }
        if ("microphone_permission_required".equals(error)) {
            clickMessage("Дозвольте доступ до мікрофона в налаштуваннях Сі Cloud.");
        }
        if (error != null && error.startsWith("speech_")) {
            String hint = "speech_no_input".equals(error) ? "Не розчула. Затисніть точку й повторіть."
                    : "Перевірте розпізнавання мовлення та доступ до мікрофона.";
            clickMessage(hint);
            if (voiceController != null) voiceController.sayStatus(hint);
        }
        if (watchHalo != null && watchHalo.isVisible()) {
            watchHalo.setVoiceState(CiWatchHalo.STATE_ERROR);
        }
        Intent event = new Intent(ACTION_CI_RESULT);
        event.putExtra("timestamp", System.currentTimeMillis());
        event.putExtra("source", "ci-overlay-v3");
        event.putExtra("action", "error");
        event.putExtra("error", error);
        event.setPackage(getPackageName());
        sendBroadcast(event);
        pulseError();
    }

    private void pulseResult() {
        if (ciLogo == null) return;
        setState(OverlayState.PULSE);
        ciLogo.animate().scaleX(1.13f).scaleY(1.13f).alpha(1f).translationZ(dp(24))
                .setDuration(120).withEndAction(() -> ciLogo.animate()
                        .scaleX(1f).scaleY(1f).alpha(0.96f).translationZ(dp(8))
                        .setDuration(260).withEndAction(() -> setState(stableStateFromPrefs())).start()).start();
    }

    private void pulseError() {
        if (ciLogo == null) return;
        setState(OverlayState.PULSE);
        ciLogo.animate().rotation(-7f).setDuration(70).withEndAction(() -> ciLogo.animate()
                .rotation(7f).setDuration(90).withEndAction(() -> ciLogo.animate()
                        .rotation(0f).setDuration(90).withEndAction(() -> setState(stableStateFromPrefs())).start()).start()).start();
    }

    private void launchChatGpt() {
        launchCiGpt();
    }

    private String launchCiGpt() {
        if (externalAssistant == null) return "failed";
        return externalAssistant.open();
    }

    private void hideCi() {
        fold("hide");
        if (pointParams == null || ciLogo == null) return;
        stopVoiceContact();
        invalidateContextRequests();
        clearContextHalo();
        clearWatchHalo();
        clearResultProjection();
        if (prefs != null) prefs.edit().putBoolean(PREF_HIDDEN, true).apply();
        cancelLongPress();
        cancelPassiveBreath();
        cancelPendingTapActivation();
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        if (!"left".equals(dockSide) && !"right".equals(dockSide)) {
            dockSide = pointParams.x + pointSize / 2 < metrics.widthPixels / 2 ? "left" : "right";
            if (prefs != null) prefs.edit().putString(PREF_DOCK_SIDE, dockSide).apply();
        }
        int targetX = hiddenX(metrics.widthPixels);
        int targetY = clampY(pointParams.y, metrics.heightPixels);
        overlayState = OverlayState.HIDDEN;
        animateWindowTo(targetX, targetY, false, () -> applyStateVisual(true));
    }

    private void detachCiViews() {
        fold("detach");
        removeOverlay(honeycombView);
        honeycombView = null;
        honeycombParams = null;
        clearWatchHalo();
        clearResultProjection();
        removeOverlay(activePoint);
        removeOverlay(ciLogo);
        activePoint = null;
        ciLogo = null;
        pointParams = null;
        logoParams = null;
    }

    private void showLogo() {
        if (ciLogo == null) return;
        applyStateVisual(true);
        showWatchHalo();
    }

    private void showWatchHalo() {
        if (watchHalo == null || pointParams == null || overlayState == OverlayState.HIDDEN) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        watchHalo.show(
                pointParams.x,
                pointParams.y,
                pointSize,
                metrics.widthPixels,
                metrics.heightPixels
        );
    }

    private void repositionWatchHalo(int x, int y) {
        if (watchHalo == null || !watchHalo.isVisible()) return;
        DisplayMetrics metrics = new DisplayMetrics();
        windowManager.getDefaultDisplay().getRealMetrics(metrics);
        watchHalo.reposition(
                x,
                y,
                pointSize,
                metrics.widthPixels,
                metrics.heightPixels
        );
    }

    private void clearWatchHalo() {
        if (watchHalo != null) watchHalo.clear();
    }

    private void removeOverlay(View view) {
        if (view == null) return;
        try {
            windowManager.removeView(view);
        } catch (Exception ignored) {
        }
    }

    private void vibrate() {
        Vibrator vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
        if (vibrator == null || !vibrator.hasVibrator()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator.vibrate(VibrationEffect.createOneShot(24, VibrationEffect.DEFAULT_AMPLITUDE));
        } else {
            vibrator.vibrate(24);
        }
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Сі",
                    NotificationManager.IMPORTANCE_MIN
            );
            channel.setDescription("Активна точка Сі");
            channel.setShowBadge(false);
            NotificationManager manager = getSystemService(NotificationManager.class);
            manager.createNotificationChannel(channel);
        }
    }

    private Notification buildNotification() {
        return buildNotification(BuildConfig.CI_SYNTHETIC_TEST
                ? "Активна точка працює" : "Торкніться, щоб перевірити Ci Cloud");
    }

    private void updateCloudNotification(String text) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.notify(NOTIFICATION_ID, buildNotification(text));
    }

    private Notification buildNotification(String text) {
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
        int flags = android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT;
        if (!BuildConfig.CI_SYNTHETIC_TEST) {
            builder.setContentIntent(android.app.PendingIntent.getService(this, 5,
                    new Intent(this, CiOverlayService.class).setAction(ACTION_CLOUD_STATUS), flags));
        }
        builder.addAction(new Notification.Action.Builder(null, "Зупинити", android.app.PendingIntent.getService(this, 4,
                new Intent(this, CiOverlayService.class).setAction(ACTION_STOP), flags)).build());
        if (CiOwnerSession.enabled()) {
            builder.addAction(new Notification.Action.Builder(null, "Вхід власника", android.app.PendingIntent.getActivity(this, 0,
                    new Intent(this, CiSignInActivity.class), flags)).build());
            builder.addAction(new Notification.Action.Builder(null, "Повернути результат", android.app.PendingIntent.getService(this, 1,
                    new Intent(this, CiOverlayService.class).setAction(ACTION_OWNER_RETURN), flags)).build());
        }
        return builder
                .setContentTitle("Сі")
                .setContentText(text)
                .setShowWhen(true)
                .setOnlyAlertOnce(true)
                .setSmallIcon(R.drawable.ci_notification)
                .setOngoing(true)
                .build();
    }

    private void unfold() {
        invalidateContextRequests();
        if (watchHalo != null) watchHalo.setClockVisible(false);
        folded = false;
        android.util.Log.i("CiPointGesture", "tap unfold");
        android.util.Log.i("CiPointFold", "unfolded");
        honeycombBoard = currentBoard(-1, false);
        ensureHoneycomb();
        honeycombView.setVisibility(View.VISIBLE);
        placeHoneycomb();
        scheduleFoldIdle();
    }

    private void fold(String reason) {
        boolean wasOpen = !folded;
        if (wasOpen && watchHalo != null) watchHalo.setClockVisible(clockVisible);
        folded = true;
        cancelFoldIdle();
        if (honeycombView != null) honeycombView.setVisibility(View.GONE);
        if (wasOpen && reason != null && !"detach".equals(reason)) {
            android.util.Log.i("CiPointGesture", "logo".equals(reason) ? "tap fold" : reason + " fold");
            android.util.Log.i("CiPointFold", "folded " + reason);
        }
    }

    private CiHoneycomb.Board currentBoard(int selected, boolean confirmed) {
        java.util.Calendar calendar = java.util.Calendar.getInstance();
        String now = new java.text.SimpleDateFormat("EEEE, d MMMM · HH:mm", java.util.Locale.forLanguageTag("uk-UA"))
                .format(calendar.getTime()) + " · " + CiHoneycomb.period(calendar.get(java.util.Calendar.HOUR_OF_DAY));
        String hint = "";
        String source = "clock";
        if (CiScreenSense.enabled(this) && !CiScreenSense.snippet().isEmpty()) {
            hint = CiScreenSense.snippet();
            source = "screen";
        }
        return CiHoneycomb.present(honeycombRotation, selected, confirmed, now, hint, source);
    }

    private void ensureHoneycomb() {
        if (honeycombView != null || windowManager == null) return;
        honeycombView = new CiHoneycombView(this);
        honeycombView.setListener(new CiHoneycombView.Listener() {
            @Override public void onSelect(int index) {
                if (CiHoneycomb.tapExecutes()) return;
                honeycombBoard = CiHoneycomb.select(honeycombBoard == null ? currentBoard(-1, false) : honeycombBoard, index);
                android.util.Log.i("CiPointGesture", "cell " + honeycombBoard.ring[index].label);
                placeHoneycomb();
                scheduleFoldIdle();
            }
            @Override public void onConfirm() {
                if (honeycombBoard == null || honeycombBoard.selected < 0 || honeycombBoard.confirmed) return;
                honeycombBoard = CiHoneycomb.confirm(honeycombBoard);
                CiHoneycomb.Cell selected = honeycombBoard.ring[honeycombBoard.selected];
                android.util.Log.i("CiPointGesture", "confirm " + selected.label);
                fold("confirm");
                beginLiveContact(selected.domain + " · " + selected.label);
            }
            @Override public void onCancel() {
                honeycombBoard = currentBoard(-1, false);
                placeHoneycomb();
                scheduleFoldIdle();
            }
            @Override public void onFold(String reason) { fold(reason); }
        });
        honeycombParams = overlayParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                0,
                0,
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
        );
        honeycombView.setVisibility(View.GONE);
        windowManager.addView(honeycombView, honeycombParams);
    }

    private void placeHoneycomb() {
        if (honeycombView == null || pointParams == null) return;
        float ax = pointParams.x + pointSize / 2f;
        float ay = pointParams.y + pointSize / 2f;
        honeycombView.setBoard(honeycombBoard, ax, ay);
        honeycombView.requestFocus();
    }

    private void rotateHoneycomb(String direction, String semantic) {
        if (folded || honeycombView == null) return;
        honeycombRotation = CiHoneycomb.rotate(honeycombRotation, direction);
        String facet = CiLocalContextEngine.facet(semantic);
        android.util.Log.i("CiPointGesture", "rotate " + direction + " " + facet);
        honeycombBoard = currentBoard(-1, false);
        placeHoneycomb();
        scheduleFoldIdle();
    }

    private void scheduleFoldIdle() {
        cancelFoldIdle();
        foldIdle = () -> fold("idle");
        if (handler != null) handler.postDelayed(foldIdle, FOLD_IDLE_MS);
    }

    private void cancelFoldIdle() {
        if (foldIdle != null && handler != null) handler.removeCallbacks(foldIdle);
        foldIdle = null;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
