package ua.cimeika.cipoint;

import android.animation.ValueAnimator;
import android.content.Context;
import android.view.animation.LinearInterpolator;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;

/** Unfolded Ci: glass cells over the current screen. A tap only lights a cell. */
final class CiHoneycombView extends View {
    interface Listener {
        void onSelect(int index);
        void onConfirm();
        void onCancel();
        void onFold(String reason);
    }

    private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint stroke = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path hex = new Path();
    private final RectF[] cells = new RectF[6];
    private final RectF panel = new RectF();
    private final RectF confirm = new RectF();
    private final RectF cancel = new RectF();
    private final ValueAnimator motion = ValueAnimator.ofFloat(0f, 1f);
    private float progress = 1f;
    private boolean opening;
    private boolean tap;
    private float downX;
    private float downY;
    private final float[] downSpan = new float[1];

    private CiHoneycomb.Board board;
    private float anchorX;
    private float anchorY;
    private Listener listener;

    CiHoneycombView(Context context) {
        super(context);
        motion.setInterpolator(new LinearInterpolator());
        motion.addUpdateListener(animation -> {
            progress = animation.getAnimatedFraction();
            invalidate();
        });
        setClickable(true);
        setFocusable(true);
        setFocusableInTouchMode(true);
        stroke.setStyle(Paint.Style.STROKE);
        text.setColor(CiHoneycomb.INK);
        for (int i = 0; i < cells.length; i++) cells[i] = new RectF();
    }

    void setListener(Listener listener) {
        this.listener = listener;
    }

    void setBoard(CiHoneycomb.Board board, float anchorX, float anchorY) {
        boolean rotated = this.board != null && board != null && this.board.rotation != board.rotation;
        boolean picked = board != null && board.selected >= 0 && board != this.board;
        this.board = board;
        this.anchorX = anchorX;
        this.anchorY = anchorY;
        if (rotated || picked) playMotion(rotated);
        invalidate();
    }

    private void playMotion(boolean reveal) {
        motion.cancel();
        opening = reveal;
        progress = 1f;
        if (ValueAnimator.areAnimatorsEnabled()) {
            motion.setDuration(reveal ? 520 : 440);
            motion.start();
        }
        invalidate();
    }

    @Override
    protected void onVisibilityChanged(View changedView, int visibility) {
        super.onVisibilityChanged(changedView, visibility);
        if (motion == null) return;
        if (visibility == VISIBLE) playMotion(true);
        else motion.cancel();
    }

    @Override
    protected void onDetachedFromWindow() {
        motion.cancel();
        super.onDetachedFromWindow();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        canvas.drawColor(0xCC08090D);
        if (board == null) return;
        layoutCells();
        drawPanel(canvas);
        drawOrbit(canvas);
        for (int i = 0; i < board.ring.length; i++) {
            // Keep touch targets fixed while the glass facets settle.
            float scale = 1f;
            if (opening && progress < 1f) {
                float t = Math.max(0f, Math.min(1f, (progress - i * 0.08f) / 0.60f));
                scale += (1f - t) * (1f - t) * (0.92f * t - 0.32f);
            } else if (i == board.selected && progress < 1f) {
                scale += 0.065f * (float) Math.sin(Math.PI * progress);
            }
            canvas.save();
            canvas.scale(scale, scale, cells[i].centerX(), cells[i].centerY());
            drawCell(canvas, i);
            canvas.restore();
        }
        drawClose(canvas);
    }

    private void drawOrbit(Canvas canvas) {
        float x = cells[0].centerX();
        float y = (cells[0].centerY() + cells[3].centerY()) / 2f;
        float radius = (y - cells[0].centerY()) * 0.29f;
        float turn = opening ? 90f * (1f - progress) * (1f - progress) : 0f;
        stroke.setStrokeWidth(dp(1.4f));
        for (int i = 0; i < cells.length; i++) {
            stroke.setColor(i == board.selected ? CiHoneycomb.GOLD : 0x8878A8FF);
            canvas.drawArc(x - radius, y - radius, x + radius, y + radius,
                    i * 60f - 110f - turn, 40f, false, stroke);
        }
        fill.setColor(board.selected < 0 ? CiHoneycomb.SKY : CiHoneycomb.GOLD);
        canvas.drawCircle(x, y, radius * 0.13f, fill);
        if (opening || board.selected < 0 || progress >= 1f) return;

        // A short comet travels from the hub to the selected facet.
        RectF target = cells[board.selected];
        for (int i = 0; i < 8; i++) {
            float t = progress * 1.35f - i * 0.045f;
            if (t < 0f || t > 1f) continue;
            float strength = 1f - i / 8f;
            fill.setAlpha((int) (255 * strength));
            canvas.drawCircle(x + (target.centerX() - x) * t * 0.64f,
                    y + (target.centerY() - y) * t * 0.64f, dp(3) * strength, fill);
        }
    }

    private void layoutCells() {
        float pad = dp(16);
        panel.set(pad, pad + dp(20), getWidth() - pad, pad + dp(196));
        float askTop = getHeight() - dp(76);
        boolean wide = getWidth() > getHeight() && getWidth() >= dp(640);
        if (wide) panel.right = Math.max(dp(332), getWidth() * 0.43f);
        float left = wide ? panel.right + pad : pad;
        float safeTop = wide ? panel.top : panel.bottom + dp(16);
        float safeBottom = Math.max(safeTop + dp(120), askTop - dp(12));
        float span = Math.min(getWidth() - left - pad, safeBottom - safeTop);
        float radius = span * 0.33f;
        float rx = radius * 0.46f;
        float ry = rx;
        float cx = (left + getWidth() - pad) / 2f;
        float cy = (safeTop + safeBottom) / 2f;
        for (int i = 0; i < cells.length; i++) {
            double angle = Math.toRadians(-90 + i * 60);
            float x = cx + (float) Math.cos(angle) * radius;
            float y = cy + (float) Math.sin(angle) * radius;
            cells[i].set(x - rx, y - ry, x + rx, y + ry);
        }
    }

    private void drawPanel(Canvas canvas) {
        round(canvas, panel, 0xF214161C, CiHoneycomb.GOLD, dp(1.2f));
        text.setTextAlign(Paint.Align.LEFT);
        text.setColor(CiHoneycomb.GOLD);
        text.setTextSize(dp(13));
        float left = panel.left + dp(16);
        float top = panel.top + dp(28);
        if (board.selected < 0) {
            canvas.drawText("Зараз", left, top, text);
            text.setColor(CiHoneycomb.INK);
            text.setTextSize(dp(16));
            canvas.drawText(fit(board.nowLine, panel.width() - dp(32)), left, top + dp(28), text);
            text.setColor(CiHoneycomb.SKY);
            text.setTextSize(dp(12));
            canvas.drawText(fit(sourceLine(), panel.width() - dp(32)), left, top + dp(52), text);
            return;
        }
        CiHoneycomb.Cell cell = board.ring[board.selected];
        canvas.drawText(fit(cell.domain, panel.width() - dp(32)), left, top, text);
        text.setColor(CiHoneycomb.INK);
        text.setTextSize(dp(16));
        canvas.drawText(fit(cell.label, panel.width() - dp(32)), left, top + dp(26), text);
        text.setColor(CiHoneycomb.SKY);
        text.setTextSize(dp(12));
        String where = board.confirmed ? "Підтверджено · " + cell.where : cell.where;
        canvas.drawText(fit(where, panel.width() - dp(32)), left, top + dp(48), text);
        float buttonTop = panel.top + dp(108);
        confirm.set(left, buttonTop, left + dp(150), buttonTop + dp(40));
        cancel.set(confirm.right + dp(12), buttonTop, confirm.right + dp(132), buttonTop + dp(40));
        round(canvas, confirm, CiHoneycomb.GOLD, CiHoneycomb.GOLD, dp(1));
        text.setColor(CiHoneycomb.DARK);
        text.setTextSize(dp(14));
        text.setTextAlign(Paint.Align.CENTER);
        canvas.drawText("Підтвердити", confirm.centerX(), confirm.centerY() + dp(5), text);
        round(canvas, cancel, 0x00000000, CiHoneycomb.SKY, dp(1.2f));
        text.setColor(CiHoneycomb.INK);
        canvas.drawText("Скасувати", cancel.centerX(), cancel.centerY() + dp(5), text);
    }

    private void drawCell(Canvas canvas, int index) {
        RectF rect = cells[index];
        boolean lit = index == board.selected;
        hex.reset();
        float cx = rect.centerX();
        float cy = rect.centerY();
        float rx = rect.width() / 2f;
        float ry = rect.height() / 2f;
        for (int k = 0; k < 6; k++) {
            double angle = Math.toRadians(-90 + k * 60);
            float x = cx + (float) Math.cos(angle) * rx;
            float y = cy + (float) Math.sin(angle) * ry;
            if (k == 0) hex.moveTo(x, y);
            else hex.lineTo(x, y);
        }
        hex.close();
        fill.setStyle(Paint.Style.FILL);
        fill.setColor(lit ? 0xF2D7B46A : 0xCC12151C);
        canvas.drawPath(hex, fill);
        stroke.setStrokeWidth(dp(lit ? 2.4f : 1.2f));
        stroke.setColor(lit ? CiHoneycomb.GOLD : CiHoneycomb.SKY);
        canvas.drawPath(hex, stroke);
        if (lit && !opening && progress < 1f) {
            float halo = 1f + 0.24f * progress;
            canvas.save();
            canvas.scale(halo, halo, cx, cy);
            stroke.setAlpha((int) (180 * (1f - progress)));
            stroke.setStrokeWidth(dp(1.5f));
            canvas.drawPath(hex, stroke);
            canvas.restore();
        }
        text.setTextAlign(Paint.Align.CENTER);
        text.setColor(lit ? CiHoneycomb.DARK : CiHoneycomb.INK);
        text.setTextSize(dp(11));
        drawWrapped(canvas, board.ring[index].label, cx, cy, rect.width() * 0.72f);
    }

    private void drawClose(Canvas canvas) {
        RectF ask = new RectF(dp(16), getHeight() - dp(64), getWidth() - dp(16), getHeight() - dp(20));
        round(canvas, ask, 0xF214161C, CiHoneycomb.SKY, dp(1));
        text.setColor(CiHoneycomb.INK);
        text.setTextSize(dp(14));
        text.setTextAlign(Paint.Align.LEFT);
        canvas.drawText("Згорнути  ×", ask.left + dp(16), ask.centerY() + dp(5), text);
    }

    private void round(Canvas canvas, RectF rect, int fillColor, int strokeColor, float width) {
        fill.setStyle(Paint.Style.FILL);
        fill.setColor(fillColor);
        canvas.drawRoundRect(rect, dp(16), dp(16), fill);
        stroke.setStrokeWidth(width);
        stroke.setColor(strokeColor);
        canvas.drawRoundRect(rect, dp(16), dp(16), stroke);
    }

    private String sourceLine() {
        if ("screen".equals(board.source)) return "З екрана · з дозволу";
        if ("history".equals(board.source)) return "З пам’яті точки";
        return "З годинника";
    }

    private void drawWrapped(Canvas canvas, String value, float cx, float cy, float maxWidth) {
        String raw = value == null ? "" : value.trim();
        if (raw.isEmpty()) return;
        String[] words = raw.split(" ");
        String first = words[0];
        String second = "";
        for (int i = 1; i < words.length; i++) {
            String trial = first.isEmpty() ? words[i] : first + " " + words[i];
            if (second.isEmpty() && text.measureText(trial) <= maxWidth) first = trial;
            else second = second.isEmpty() ? words[i] : second + " " + words[i];
        }
        if (!second.isEmpty() && text.measureText(second) > maxWidth) second = fit(second, maxWidth);
        if (text.measureText(first) > maxWidth) first = fit(first, maxWidth);
        float line = text.getTextSize() * 1.15f;
        if (second.isEmpty()) canvas.drawText(first, cx, cy + dp(4), text);
        else {
            canvas.drawText(first, cx, cy - line * 0.15f, text);
            canvas.drawText(second, cx, cy + line * 0.95f, text);
        }
    }

    private String fit(String value, float width) {
        String raw = value == null ? "" : value;
        if (text.measureText(raw) <= width) return raw;
        String ellipsis = "…";
        while (raw.length() > 1 && text.measureText(raw + ellipsis) > width) {
            raw = raw.substring(0, raw.length() - 1);
        }
        return raw + ellipsis;
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            tap = true;
            downX = event.getX();
            downY = event.getY();
        } else if (action == MotionEvent.ACTION_CANCEL || event.getPointerCount() > 1
                || Math.hypot(event.getX() - downX, event.getY() - downY) >
                android.view.ViewConfiguration.get(getContext()).getScaledTouchSlop()) {
            tap = false;
        }
        if (action == MotionEvent.ACTION_POINTER_DOWN && event.getPointerCount() >= 2) {
            downSpan[0] = span(event);
            return true;
        }
        if (action == MotionEvent.ACTION_MOVE && event.getPointerCount() >= 2) {
            if (downSpan[0] > 0 && span(event) < downSpan[0] * 0.72f && listener != null) {
                downSpan[0] = 0;
                listener.onFold("pinch");
            }
            return true;
        }
        if (tap && action == MotionEvent.ACTION_UP && downY >= getHeight() - dp(64)
                && event.getY() >= getHeight() - dp(64)) {
            tap = false;
            if (listener != null) listener.onFold("close");
            return true;
        }
        if (tap && action == MotionEvent.ACTION_UP && event.getPointerCount() == 1) {
            tap = false;
            float x = event.getX();
            float y = event.getY();
            if (board != null && board.selected >= 0 && confirm.contains(downX, downY) && confirm.contains(x, y)) {
                if (listener != null) listener.onConfirm();
                return true;
            }
            if (board != null && board.selected >= 0 && cancel.contains(x, y)) {
                if (listener != null) listener.onCancel();
                return true;
            }
            for (int i = 0; i < cells.length; i++) {
                if (cells[i].contains(x, y)) {
                    if (listener != null) listener.onSelect(i);
                    return true;
                }
            }
            if (listener != null) listener.onFold("outside");
        }
        return true;
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && listener != null) {
            listener.onFold("back");
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    private float span(MotionEvent event) {
        float dx = event.getX(0) - event.getX(1);
        float dy = event.getY(0) - event.getY(1);
        return (float) Math.hypot(dx, dy);
    }

    private float dp(float value) {
        return value * getResources().getDisplayMetrics().density;
    }
}
