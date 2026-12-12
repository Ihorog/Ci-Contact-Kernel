package ua.cimeika.cipoint;

import android.content.Context;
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
        this.board = board;
        this.anchorX = anchorX;
        this.anchorY = anchorY;
        invalidate();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        canvas.drawColor(0xCC08090D);
        if (board == null) return;
        layoutCells();
        drawPanel(canvas);
        for (int i = 0; i < board.ring.length; i++) drawCell(canvas, i);
        drawAsk(canvas);
    }

    private void layoutCells() {
        float pad = dp(16);
        panel.set(pad, pad + dp(20), getWidth() - pad, pad + dp(196));
        float askTop = getHeight() - dp(76);
        float safeTop = panel.bottom + dp(16);
        float safeBottom = Math.max(safeTop + dp(120), askTop - dp(12));
        float span = Math.min(getWidth() - dp(32), safeBottom - safeTop);
        float radius = span * 0.33f;
        float rx = radius * 0.46f;
        float ry = rx;
        float cx = getWidth() / 2f;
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
        text.setTextAlign(Paint.Align.CENTER);
        text.setColor(lit ? CiHoneycomb.DARK : CiHoneycomb.INK);
        text.setTextSize(dp(11));
        drawWrapped(canvas, board.ring[index].label, cx, cy, rect.width() * 0.72f);
    }

    private void drawAsk(Canvas canvas) {
        RectF ask = new RectF(dp(16), getHeight() - dp(64), getWidth() - dp(16), getHeight() - dp(20));
        round(canvas, ask, 0xF214161C, CiHoneycomb.SKY, dp(1));
        text.setColor(CiHoneycomb.INK);
        text.setTextSize(dp(14));
        text.setTextAlign(Paint.Align.LEFT);
        canvas.drawText("Спитай що завгодно", ask.left + dp(16), ask.centerY() + dp(5), text);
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
