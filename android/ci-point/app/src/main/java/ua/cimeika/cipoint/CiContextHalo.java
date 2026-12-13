package ua.cimeika.cipoint;

import android.content.Context;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.WindowManager;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

final class CiContextHalo {
    interface Callback {
        void onCardTap(CiContextCard card);
        void onCardSwipe(CiContextCard card, String direction);
    }

    private static final int CARD_WIDTH_DP = 152;
    private static final int CARD_HEIGHT_DP = 78;
    private static final int GAP_DP = 10;
    private static final int EDGE_DP = 12;


    private final Context context;
    private final WindowManager windowManager;
    private final Callback callback;
    private final List<TextView> views = new ArrayList<>();
    private final List<WindowManager.LayoutParams> params = new ArrayList<>();
    private final List<CiContextCard> models = new ArrayList<>();

    private int anchorX;
    private int anchorY;
    private int pointSize;
    private int screenWidth;
    private int screenHeight;

    CiContextHalo(Context context, WindowManager windowManager, Callback callback) {
        this.context = context;
        this.windowManager = windowManager;
        this.callback = callback;
    }

    void show(JSONObject payload, int x, int y, int size, int width, int height) {
        clear();
        anchorX = x;
        anchorY = y;
        pointSize = size;
        screenWidth = width;
        screenHeight = height;
        JSONArray cards = payload != null ? payload.optJSONArray("cards") : null;
        if (cards == null) return;
        for (int i = 0; i < cards.length() && models.size() < 3; i++) {
            JSONObject raw = cards.optJSONObject(i);
            if (raw == null) continue;
            CiContextCard model = CiContextCard.from(raw);
            models.add(model);
            addCard(model, models.size() - 1);
        }
    }

    void reposition(int x, int y, int size, int width, int height) {
        anchorX = x;
        anchorY = y;
        pointSize = size;
        screenWidth = width;
        screenHeight = height;
        for (int i = 0; i < views.size(); i++) {
            WindowManager.LayoutParams p = params.get(i);
            place(p, i);
            try {
                windowManager.updateViewLayout(views.get(i), p);
            } catch (Exception ignored) { }
        }
    }

    boolean isVisible() {
        return !views.isEmpty();
    }

    void clear() {
        for (TextView view : views) {
            try {
                windowManager.removeView(view);
            } catch (Exception ignored) { }
        }
        views.clear();
        params.clear();
        models.clear();
    }

    private void addCard(CiContextCard model, int index) {
        TextView card = new TextView(context);
        card.setText(model.label);
        card.setTextColor(Color.WHITE);
        card.setTextSize(13f);
        card.setGravity(Gravity.CENTER);
        card.setMaxLines(2);
        card.setEllipsize(android.text.TextUtils.TruncateAt.END);
        card.setPadding(dp(24), dp(8), dp(24), dp(8));
        card.setContentDescription("Сі: " + model.label);
        card.setBackground(backgroundFor(model));
        card.setElevation(dp(14));
        card.setAlpha(0f);
        card.setScaleX(0.72f);
        card.setScaleY(0.72f);
        card.setTranslationX(dp(26));
        card.setRotationY(7f);
        attachTouch(card, model);

        WindowManager.LayoutParams p = new WindowManager.LayoutParams(
                dp(CARD_WIDTH_DP), dp(CARD_HEIGHT_DP),
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                        ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                        : WindowManager.LayoutParams.TYPE_PHONE,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT
        );
        p.gravity = Gravity.TOP | Gravity.START;
        place(p, index);
        views.add(card);
        params.add(p);
        windowManager.addView(card, p);

        long delay = 25L + index * 45L;
        card.animate().alpha(0.96f).scaleX(1f).scaleY(1f)
                .translationX(0f).rotationY(0f)
                .translationZ(dp(10 + index * 2))
                .setStartDelay(delay).setDuration(220L).start();
    }

    private Drawable backgroundFor(CiContextCard card) {
        android.graphics.drawable.GradientDrawable pill = new android.graphics.drawable.GradientDrawable();
        pill.setCornerRadius(dp(39));
        pill.setColor(0xf0091c30);
        pill.setStroke(dp(1), "predicted".equals(card.state) ? 0xffffca70 : 0xff87ceff);
        return pill;
    }

    private void attachTouch(TextView view, CiContextCard model) {
        final float[] down = new float[2];
        final long[] downAt = new long[1];
        view.setOnTouchListener((v, event) -> {
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                down[0] = event.getRawX();
                down[1] = event.getRawY();
                downAt[0] = System.currentTimeMillis();
                v.animate().scaleX(0.95f).scaleY(0.95f)
                        .translationZ(dp(4)).setDuration(70L).start();
                return true;
            }
            if (event.getActionMasked() == MotionEvent.ACTION_UP) {
                float dx = event.getRawX() - down[0];
                float dy = event.getRawY() - down[1];
                long dt = System.currentTimeMillis() - downAt[0];
                v.animate().scaleX(1f).scaleY(1f)
                        .translationZ(dp(12)).setDuration(120L).start();
                if (Math.hypot(dx, dy) >= dp(28) && dt <= 700L) {
                    String direction = Math.abs(dx) >= Math.abs(dy)
                            ? (dx >= 0 ? "right" : "left")
                            : (dy >= 0 ? "down" : "up");
                    callback.onCardSwipe(model, direction);
                } else {
                    callback.onCardTap(model);
                }
                return true;
            }
            if (event.getActionMasked() == MotionEvent.ACTION_CANCEL) {
                v.animate().scaleX(1f).scaleY(1f).setDuration(90L).start();
                return true;
            }
            return true;
        });
    }

    private void place(WindowManager.LayoutParams p, int index) {
        int cardWidth = dp(CARD_WIDTH_DP);
        int cardHeight = dp(CARD_HEIGHT_DP);
        int gap = dp(GAP_DP);
        int edge = dp(EDGE_DP);
        int step = cardHeight + gap;
        int top = Math.max(edge, (screenHeight - 3 * step + gap) / 2);
        p.x = anchorX + pointSize / 2 > screenWidth / 2 ? edge : screenWidth - edge - cardWidth;
        p.y = top + index * step;
    }

    private int dp(int value) {
        return Math.max(1, Math.round(value * context.getResources().getDisplayMetrics().density));
    }
}
