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
        float radius = dp(118);
        float size = dp(78);
        float cx = anchorX;
        float cy = anchorY;
        if (cx < size * 2) cx = size * 2;
        if (cy < getHeight() * 0.42f) cy = getHeight() * 0.55f;
        if (cx > getWidth() - size) cx = getWidth() - size;
        for (int i = 0; i < cells.length; i++) {
            double angle = Math.toRadians(-90 + i * 60);
            float x = cx + (float) Math.cos(angle) * radius;
            float y = cy + (float) Math.sin(angle) * radius - dp(36);
            cells[i].set(x - size, y - size * 0.72f, x + size, y + size * 0.72f);
            insetInside(cells[i], dp(12));
        }
        float pad = dp(16);
        panel.set(pad, pad + dp(28), getWidth() - pad, pad + dp(168));
    }

    private void insetInside(RectF rect, float margin) {
        if (rect.left < margin) rect.offset(margin - rect.left, 0);
        if (rect.top < panel.bottom + dp(8)) rect.offset(0, panel.bottom + dp(8) - rect.top);
        if (rect.right > getWidth() - margin) rect.offset(getWidth() - margin - rect.right, 0);
        if (rect.bottom > getHeight() - dp(72)) rect.offset(0, getHeight() - dp(72) - rect.bottom);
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
        text.setTextSize(dp(12));
        String label = fit(board.ring[index].label, rect.width() - dp(18));
        canvas.drawText(label, cx, cy + dp(4), text);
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
