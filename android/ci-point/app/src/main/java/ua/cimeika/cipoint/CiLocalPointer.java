package ua.cimeika.cipoint;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.os.Handler;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.Toast;

/**
 * Local semantic pointer. The crosshair is a non-touchable overlay; explicit
 * clicks use the existing screen accessibility capability, not privileged
 * input injection, a service port, or a network request.
 */
final class CiLocalPointer {
    private final Context context;
    private final WindowManager manager;
    private final Handler handler;
    private final float density;
    private CiPointerMotion.Mode mode = CiPointerMotion.Mode.SCROLL;
    private CiPointerMotion position;
    private View marker;
    private WindowManager.LayoutParams params;
    private boolean pressed;
    private boolean moved;
    private float originX, originY, lastX, lastY, axisX, axisY;
    private long downAt;
    private long generation;
    private CiScreenSense.PointerTarget target;
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (!pressed || mode != CiPointerMotion.Mode.JOYSTICK || marker == null) return;
            if (!CiScreenSense.pointerReady(context)) { close(); return; }
            DisplayMetrics m = metrics();
            position.joystick(axisX, axisY, dp(8), dp(38), dp(14),
                    m.widthPixels - 1f, m.heightPixels - 1f);
            render();
            if (pressed && mode == CiPointerMotion.Mode.JOYSTICK) handler.postDelayed(this, 24L);
        }
    };

    CiLocalPointer(Context context, WindowManager manager, Handler handler) {
        this.context = context;
        this.manager = manager;
        this.handler = handler;
        density = context.getResources().getDisplayMetrics().density;
    }

    boolean active() { return mode != CiPointerMotion.Mode.SCROLL && marker != null; }

    void cycle() {
        cancelGesture();
        CiPointerMotion.Mode next = mode.next();
        if (next == CiPointerMotion.Mode.SCROLL) {
            close();
            announce("Ci · гортання");
            return;
        }
        if (!CiScreenSense.pointerReady(context)) {
            close();
            announce("Ci · чинна служба екрана недоступна");
            return;
        }
        if (marker == null) {
            DisplayMetrics m = metrics();
            position = new CiPointerMotion(m.widthPixels / 2f, m.heightPixels / 2f);
            marker = new View(context) {
                private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
                @Override protected void onDraw(Canvas c) {
                    float cx = getWidth() / 2f, cy = getHeight() / 2f;
                    float r = Math.min(cx, cy) * .70f;
                    paint.setStyle(Paint.Style.STROKE);
                    paint.setStrokeWidth(dp(3));
                    paint.setColor(Color.BLACK);
                    c.drawCircle(cx, cy, r, paint);
                    paint.setStrokeWidth(dp(1.5f));
                    paint.setColor(mode == CiPointerMotion.Mode.JOYSTICK ? 0xffffcc61 : 0xff7bd8ff);
                    c.drawCircle(cx, cy, r, paint);
                    c.drawLine(cx - r, cy, cx + r, cy, paint);
                    c.drawLine(cx, cy - r, cx, cy + r, paint);
                }
            };
            marker.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            int diameter = Math.round(dp(28));
            params = new WindowManager.LayoutParams(diameter, diameter,
                    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                            | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                            | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                            | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                    PixelFormat.TRANSLUCENT);
            params.gravity = Gravity.TOP | Gravity.LEFT;
            // Below Android's default obscuring threshold. Marker never receives input.
            params.alpha = .65f;
            params.x = Math.round(position.x - diameter / 2f);
            params.y = Math.round(position.y - diameter / 2f);
            try { manager.addView(marker, params); }
            catch (RuntimeException failure) { close(); return; }
        }
        mode = next;
        render();
        if (active()) announce(mode == CiPointerMotion.Mode.MOUSE ? "Ci · миша" : "Ci · джойстик");
    }

    boolean touch(MotionEvent e) {
        if (!active()) return false;
        if (!CiScreenSense.pointerReady(context)) { close(); return true; }
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                cancelGesture();
                pressed = true;
                moved = false;
                downAt = e.getEventTime();
                originX = lastX = e.getRawX();
                originY = lastY = e.getRawY();
                int[] point = screenPoint();
                if (point != null) target = CiScreenSense.pointerTarget(context, point[0], point[1]);
                if (mode == CiPointerMotion.Mode.JOYSTICK) handler.postDelayed(tick, 24L);
                return true;
            case MotionEvent.ACTION_MOVE:
                if (!pressed) return true;
                float x = e.getRawX(), y = e.getRawY();
                axisX = x - originX; axisY = y - originY;
                if (Math.hypot(axisX, axisY) >= dp(8)) {
                    moved = true;
                    discardTarget();
                }
                if (mode == CiPointerMotion.Mode.MOUSE && moved) {
                    DisplayMetrics m = metrics();
                    position.mouse(x - lastX, y - lastY, m.widthPixels - 1f, m.heightPixels - 1f);
                    render();
                }
                lastX = x; lastY = y;
                return true;
            case MotionEvent.ACTION_UP:
                boolean tap = pressed && CiPointerMotion.isTap(moved
                        || Math.hypot(e.getRawX() - originX, e.getRawY() - originY) >= dp(8),
                        e.getEventTime() - downAt);
                pressed = false;
                handler.removeCallbacks(tick);
                axisX = axisY = 0;
                CiScreenSense.PointerTarget selected = target;
                target = null;
                if (tap && selected != null) {
                    long expected = ++generation;
                    handler.post(() -> {
                        try {
                            if (active() && generation == expected)
                                logClick(CiScreenSense.activatePointer(context, selected));
                        } finally { selected.close(); }
                    });
                } else if (selected != null) selected.close();
                else if (tap) logClick(false);
                return true;
            case MotionEvent.ACTION_CANCEL:
                cancelGesture();
                return true;
            default:
                return true;
        }
    }

    void select() {
        if (!active()) return;
        cancelGesture();
        int[] point = screenPoint();
        if (point == null) return;
        CiScreenSense.PointerTarget selected = CiScreenSense.pointerTarget(context, point[0], point[1]);
        if (selected == null) { logClick(false); return; }
        try { logClick(CiScreenSense.activatePointer(context, selected)); }
        finally { selected.close(); }
    }

    private void logClick(boolean accepted) {
        android.util.Log.i("CiPointGesture", "pointer_click " + (accepted ? "accepted" : "unavailable"));
        if (!accepted) announce("Ci · немає доступного елемента");
    }

    void cancelGesture() {
        generation++;
        handler.removeCallbacks(tick);
        pressed = false;
        moved = false;
        axisX = axisY = 0;
        discardTarget();
    }

    void close() {
        cancelGesture();
        mode = CiPointerMotion.Mode.SCROLL;
        if (marker != null) {
            try { manager.removeView(marker); } catch (RuntimeException ignored) { }
        }
        marker = null;
        params = null;
        position = null;
    }

    private void discardTarget() {
        if (target == null) return;
        target.close();
        target = null;
    }

    private int[] screenPoint() {
        if (marker == null || !marker.isShown() || marker.getWidth() <= 0) return null;
        int[] xy = new int[2];
        marker.getLocationOnScreen(xy);
        xy[0] += marker.getWidth() / 2;
        xy[1] += marker.getHeight() / 2;
        return xy;
    }

    private DisplayMetrics metrics() {
        DisplayMetrics m = new DisplayMetrics();
        manager.getDefaultDisplay().getRealMetrics(m);
        return m;
    }

    private void render() {
        if (marker == null || params == null) return;
        params.x = Math.round(position.x - params.width / 2f);
        params.y = Math.round(position.y - params.height / 2f);
        try {
            manager.updateViewLayout(marker, params);
            marker.invalidate();
        } catch (RuntimeException failure) { close(); }
    }

    private float dp(float value) { return value * density; }
    private void announce(String label) {
        Toast.makeText(context, label, Toast.LENGTH_SHORT).show();
    }
}
