package ua.cimeika.cipoint;

import android.animation.ValueAnimator;
import android.content.Context;
import android.view.animation.LinearInterpolator;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.Shader;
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
    private final CiBoardLayout layout = new CiBoardLayout();
    private final RectF close = new RectF();
    private final RadialGradient blue = glass(0xff3578ab, 0xff071527, 0xff154473);
    private final RadialGradient gold = glass(0xffffe7ae, 0xffffbe53, 0xffcd7615);

    private static RadialGradient glass(int light, int middle, int rim) {
        return new RadialGradient(-0.28f, -0.46f, 1.52f,
                new int[]{light, middle, rim}, new float[]{0f, 0.62f, 1f}, Shader.TileMode.CLAMP);
    }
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
        canvas.drawColor(0xBB030B18);
        if (board == null) return;
        layoutCells();
        if (!layout.compact || board.selected >= 0) drawPanel(canvas);
        if (layout.compact && board.selected >= 0) return;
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
        float x = dp(layout.cx), y = dp(layout.cy), r = dp(layout.size);
        canvas.save();
        canvas.translate(x, y);
        canvas.rotate(-18);
        stroke.setStrokeWidth(dp(1));
        for (int i = 0; i < 3; i++) {
            float rx = r * (3f + i * 0.36f), ry = r * (2.22f - i * 0.35f);
            stroke.setColor(i == 0 ? 0xb388dfff : i == 1 ? 0x6078bfff : 0x80ffc267);
            canvas.drawOval(-rx, -ry, rx, ry, stroke);
            double a = 0.77 + i * 1.05 + (opening ? progress - 1f : 0f) * 3.4;
            float sx = rx * (float) Math.cos(a), sy = ry * (float) Math.sin(a);
            fill.setColor(i == 2 ? 0x44ffbf49 : 0x449addff);
            canvas.drawCircle(sx, sy, dp(5), fill);
            fill.setColor(0xfff2fbff);
            canvas.drawCircle(sx, sy, dp(1.8f), fill);
        }
        canvas.restore();
        fill.setColor(0xffffcb65);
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
        float d = dp(1);
        layout.arrange(getWidth() / d, getHeight() / d, anchorX / d, anchorY / d);
        float x = dp(layout.cx), y = dp(layout.cy), r = dp(layout.size);
        panel.set(dp(layout.panelX), dp(layout.panelY), dp(layout.panelX + layout.panelWidth),
                dp(layout.panelY + CiBoardLayout.PANEL_HEIGHT));
        float cr = Math.max(dp(24), r * 0.76f);
        close.set(x - cr, y - cr, x + cr, y + cr);
        for (int i = 0; i < cells.length; i++) {
            float px = x + r * CiBoardLayout.offsetX(i);
            float py = y + r * CiBoardLayout.offsetY(i);
            cells[i].set(px - r, py - r, px + r, py + r);
        }
    }

    private void drawPanel(Canvas canvas) {
        round(canvas, panel, 0xf5071526, 0x8880cfff, dp(1));
        float left = panel.left + dp(14), top = panel.top + dp(25);
        float width = panel.width() - dp(28);
        CiHoneycomb.Cell cell = board.selected < 0 ? null : board.ring[board.selected];
        text.setTextAlign(Paint.Align.LEFT);
        text.setColor(0xffffcb75);
        text.setTextSize(dp(13));
        canvas.drawText(cell == null ? "Зараз" : cell.domain, left, top, text);
        text.setColor(CiHoneycomb.INK);
        text.setTextSize(dp(15));
        canvas.drawText(fit(cell == null ? board.nowLine : cell.label, width), left, top + dp(26), text);
        text.setColor(0xffa5d6fc);
        text.setTextSize(dp(12));
        if (cell == null) {
            canvas.drawText(sourceLine(), left, top + dp(48), text);
            canvas.drawText("Торкніться сфери для вибору.", left, top + dp(80), text);
            canvas.drawText("Свайп по Сі змінює теми.", left, top + dp(99), text);
            return;
        }
        canvas.drawText(fit("Вибрано · очікує підтвердження", width), left, top + dp(47), text);
        float buttonTop = panel.top + dp(84);
        confirm.set(left, buttonTop, left + width * 0.54f, buttonTop + dp(48));
        cancel.set(confirm.right + dp(6), buttonTop, left + width, confirm.bottom);
        round(canvas, confirm, 0xffffc569, 0xffffd598, dp(1));
        text.setTextAlign(Paint.Align.CENTER);
        text.setTextSize(dp(width < dp(200) ? 11 : 13));
        text.setColor(CiHoneycomb.DARK);
        canvas.drawText("Підтвердити", confirm.centerX(), confirm.centerY() + dp(4), text);
        round(canvas, cancel, 0x00000000, CiHoneycomb.SKY, dp(1));
        text.setColor(CiHoneycomb.INK);
        canvas.drawText("Скасувати", cancel.centerX(), cancel.centerY() + dp(4), text);
    }

    private void drawCell(Canvas canvas, int index) {
        RectF rect = cells[index];
        boolean lit = index == board.selected;
        float r = rect.width() / 2f;
        if (r <= 0) return;
        int domain = board.ring[index].domainIndex;
        canvas.save();
        canvas.translate(rect.centerX(), rect.centerY());
        canvas.save();
        canvas.scale(r, r);
        fill.setColor(0xffffffff);
        fill.setShader(lit ? gold : blue);
        canvas.drawCircle(0, 0, 1f, fill);
        fill.setShader(null);
        canvas.restore();
        stroke.setColor(lit ? 0xffffe3a0 : 0xff74c9ff);
        stroke.setStrokeWidth(dp(lit ? 1.8f : 1));
        canvas.drawCircle(0, 0, r, stroke);
        if (lit && !opening && progress < 1f) {
            stroke.setAlpha((int) (175 * (1f - progress)));
            canvas.drawCircle(0, 0, r * (1f + 0.23f * progress), stroke);
        }
        stroke.setColor(0xccffffff);
        float rim = r * 0.90f;
        canvas.drawArc(-rim, -rim, rim, rim, 214f, 54f, false, stroke);
        int ink = lit ? 0xff2f1902 : 0xffeaf9ff;
        canvas.save();
        float scale = Math.min(dp(28), r * 0.74f) / 24f;
        canvas.translate(-12 * scale, -12 * scale - r * 0.19f);
        canvas.scale(scale, scale);
        stroke.setStrokeWidth(1.7f);
        stroke.setColor(ink);
        stroke.setStrokeCap(Paint.Cap.ROUND);
        stroke.setStrokeJoin(Paint.Join.ROUND);
        canvas.drawPath(CiGlyphs.ICONS[domain], stroke);
        canvas.restore();
        text.setTextAlign(Paint.Align.CENTER);
        text.setColor(ink);
        text.setTextSize(Math.min(dp(14), r * 0.32f));
        canvas.drawText(CiGlyphs.LABELS[domain], 0, r * 0.52f, text);
        canvas.restore();
    }

    private void drawClose(Canvas canvas) {
        float x = close.centerX(), y = close.centerY();
        fill.setColor(0xff081c34);
        canvas.drawOval(close, fill);
        stroke.setColor(0xff80caff);
        stroke.setStrokeWidth(dp(1));
        canvas.drawOval(close, stroke);
        text.setColor(CiHoneycomb.INK);
        text.setTextAlign(Paint.Align.CENTER);
        text.setTextSize(dp(24));
        canvas.drawText("×", x, y + dp(7), text);
        if (close.width() >= dp(64)) {
            text.setTextSize(dp(11));
            canvas.drawText("Згорнути", x, close.bottom + dp(14), text);
        }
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
            if (layout.compact && board != null && board.selected >= 0) {
                if (listener != null) listener.onFold("outside");
                return true;
            }
            for (int i = 0; i < cells.length; i++) {
                if (Math.hypot(x - cells[i].centerX(), y - cells[i].centerY()) <= cells[i].width() / 2f) {
                    if (listener != null) listener.onSelect(i);
                    return true;
                }
            }
            if (listener != null) listener.onFold(close.contains(x, y) ? "close" : "outside");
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
