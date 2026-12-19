package ua.cimeika.cipoint;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.app.KeyguardManager;
import android.graphics.Rect;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.ArrayDeque;
import android.provider.Settings;
import android.view.accessibility.AccessibilityEvent;

/** Optional. Reads the foreground screen and scrolls only on an explicit point swipe. */
public final class CiScreenSense extends AccessibilityService {
    private static volatile CiScreenSense connected;
    private static volatile String foreground = "";
    private static volatile String snippet = "";

    static boolean enabled(Context context) {
        if (context == null) return false;
        try {
            String setting = Settings.Secure.getString(
                    context.getContentResolver(),
                    Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
            );
            if (setting == null || setting.isEmpty()) return false;
            return setting.contains(context.getPackageName() + "/ua.cimeika.cipoint.CiScreenSense");
        } catch (Exception ignored) {
            return false;
        }
    }

    static String foreground() {
        return foreground == null ? "" : foreground;
    }

    static String snippet() {
        return snippet == null ? "" : snippet;
    }

    @Override protected void onServiceConnected() {
        super.onServiceConnected();
        connected = this;
    }

    @Override public boolean onUnbind(android.content.Intent intent) {
        if (connected == this) connected = null;
        return super.onUnbind(intent);
    }

    @Override public void onDestroy() {
        if (connected == this) connected = null;
        super.onDestroy();
    }

    /**
     * Use the existing accessibility capability only; no synthetic touch,
     * key injection, permission changes or network request. Fail closed when
     * there is no unambiguous visible scrolling target.
     */
    static boolean scrollCurrentPage(Context context, String direction) {
        CiScreenSense service = connected;
        if (service == null || !enabled(context)) return false;
        KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
        if (keyguard == null || keyguard.isKeyguardLocked()) return false;
        try {
            return service.scrollActiveWindow(direction);
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    // Identity, bounds and visible label are held only for the duration of
    // an explicit local click; no disk writes, broadcasts or network routing.
    static final class PointerTarget implements AutoCloseable {
        final AccessibilityNodeInfo node;
        final String pkg;
        final int windowId;
        final Rect bounds;
        final int x, y;
        final String label, description;
        private boolean closed;

        PointerTarget(AccessibilityNodeInfo node, String pkg, int windowId,
                      Rect bounds, int x, int y) {
            this.node = node;
            this.pkg = pkg;
            this.windowId = windowId;
            this.bounds = new Rect(bounds);
            this.x = x;
            this.y = y;
            label = String.valueOf(node.getText());
            description = String.valueOf(node.getContentDescription());
        }

        boolean same(PointerTarget other) {
            return !closed && other != null && !other.closed
                    && windowId == other.windowId && pkg.equals(other.pkg)
                    && node.equals(other.node) && bounds.equals(other.bounds)
                    && label.equals(other.label) && description.equals(other.description);
        }

        @Override public void close() {
            if (!closed) { closed = true; node.recycle(); }
        }
    }

    static boolean pointerReady(Context context) {
        if (connected == null || !enabled(context)) return false;
        KeyguardManager keyguard = context.getSystemService(KeyguardManager.class);
        return keyguard != null && !keyguard.isKeyguardLocked();
    }

    static PointerTarget pointerTarget(Context context, int x, int y) {
        CiScreenSense service = connected;
        if (service == null || !pointerReady(context)) return null;
        try { return service.findPointerTarget(x, y); }
        catch (RuntimeException ignored) { return null; }
    }

    static boolean activatePointer(Context context, PointerTarget before) {
        if (before == null || !pointerReady(context)) return false;
        CiScreenSense service = connected;
        if (service == null) return false;
        // A second independent lookup makes a replaced screen, changed
        // target, obscured item or ambiguous selection a no-op.
        try (PointerTarget now = service.findPointerTarget(before.x, before.y)) {
            if (!before.same(now) || !pointerReady(context)
                    || !now.node.refresh() || !now.node.isEnabled()
                    || !now.node.isVisibleToUser() || !now.node.isClickable() || now.node.isPassword()
                    || !hasClickAction(now.node) || !now.label.equals(String.valueOf(now.node.getText()))
                    || !now.description.equals(String.valueOf(now.node.getContentDescription()))) return false;
            Rect currentBounds = new Rect();
            now.node.getBoundsInScreen(currentBounds);
            if (!now.bounds.equals(currentBounds) || !currentBounds.contains(now.x, now.y)) return false;
            AccessibilityNodeInfo root = service.getRootInActiveWindow();
            if (root == null) return false;
            try {
                if (root.getWindowId() != now.windowId || root.getPackageName() == null
                        || !now.pkg.contentEquals(root.getPackageName())) return false;
                return now.node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            } finally { root.recycle(); }
        } catch (RuntimeException ignored) { return false; }
    }

    static boolean pointerPackageAllowed(String pkg, String ownPackage) {
        return CiPointerMotion.packageAllowed(pkg, ownPackage);
    }

    private static boolean hasClickAction(AccessibilityNodeInfo node) {
        for (AccessibilityNodeInfo.AccessibilityAction action : node.getActionList())
            if (action.getId() == AccessibilityNodeInfo.ACTION_CLICK) return true;
        return false;
    }

    private PointerTarget findPointerTarget(int x, int y) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return null;
        String pkg = root.getPackageName() == null ? "" : root.getPackageName().toString();
        int windowId = root.getWindowId();
        if (!pointerPackageAllowed(pkg, getPackageName())) {
            root.recycle();
            return null;
        }
        ArrayDeque<AccessibilityNodeInfo> queue = new ArrayDeque<>();
        queue.add(root);
        PointerTarget best = null;
        long bestArea = Long.MAX_VALUE;
        int visited = 0;
        boolean ambiguous = false;
        try {
            while (!queue.isEmpty()) {
                if (++visited > 512 || queue.size() > 512) return null;
                AccessibilityNodeInfo node = queue.removeFirst();
                try {
                    if (node.getWindowId() != windowId || !node.isVisibleToUser()
                            || node.getPackageName() == null || !pkg.contentEquals(node.getPackageName())) continue;
                    Rect rect = new Rect();
                    node.getBoundsInScreen(rect);
                    if (node.isEnabled() && node.isClickable() && !node.isPassword()
                            && rect.contains(x, y)
                            && hasClickAction(node)) {
                        long area = (long) rect.width() * rect.height();
                        if (area > 0 && area < bestArea) {
                            if (best != null) best.close();
                            best = new PointerTarget(AccessibilityNodeInfo.obtain(node), pkg, windowId, rect, x, y);
                            bestArea = area;
                            ambiguous = false;
                        } else if (area > 0 && area == bestArea) {
                            ambiguous = true;
                        }
                    }
                    if (queue.size() + node.getChildCount() > 512) return null;
                    for (int i = 0; i < node.getChildCount(); i++) {
                        AccessibilityNodeInfo child = node.getChild(i);
                        if (child != null) queue.addLast(child);
                    }
                } finally { node.recycle(); }
            }
            if (best == null || ambiguous) return null;
            PointerTarget found = best;
            best = null;
            return found;
        } finally {
            while (!queue.isEmpty()) queue.removeFirst().recycle();
            if (best != null) best.close();
        }
    }

    private boolean scrollActiveWindow(String direction) {
        int action;
        switch (direction) {
            case "up": action = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.getId(); break;
            case "down": action = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.getId(); break;
            case "left": action = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.getId(); break;
            case "right": action = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.getId(); break;
            default: return false;
        }
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return false;
        String pkg = root.getPackageName() == null ? "" : root.getPackageName().toString();
        int windowId = root.getWindowId();
        if (pkg.isEmpty() || pkg.equals(getPackageName()) || pkg.equals("com.android.systemui")
                || pkg.contains("permissioncontroller") || pkg.contains("packageinstaller")) {
            root.recycle();
            return false;
        }
        ArrayDeque<AccessibilityNodeInfo> queue = new ArrayDeque<>();
        queue.add(root);
        AccessibilityNodeInfo best = null;
        long bestArea = 0;
        int bestAction = 0;
        boolean ambiguous = false;
        int visited = 0;
        try {
            while (!queue.isEmpty()) {
                if (++visited > 512 || queue.size() > 512) return false;
                AccessibilityNodeInfo node = queue.removeFirst();
                boolean retain = false;
                try {
                    if (node.getWindowId() != windowId || !node.isVisibleToUser()) continue;
                    int nodeAction = scrollAction(node, action, direction);
                    if (node.isEnabled() && nodeAction != 0) {
                        Rect rect = new Rect();
                        node.getBoundsInScreen(rect);
                        long area = (long) Math.max(0, rect.width()) * Math.max(0, rect.height());
                        if (area > bestArea) {
                            if (best != null) best.recycle();
                            best = node;
                            retain = true;
                            bestAction = nodeAction;
                            bestArea = area;
                            ambiguous = false;
                        } else if (area > 0 && area == bestArea) {
                            ambiguous = true;
                        }
                    }
                    if (queue.size() + node.getChildCount() > 512) return false;
                    for (int i = 0; i < node.getChildCount(); i++) {
                        AccessibilityNodeInfo child = node.getChild(i);
                        if (child != null) queue.addLast(child);
                    }
                } finally {
                    if (!retain) node.recycle();
                }
            }
            if (best == null || ambiguous || !best.refresh() || !best.isVisibleToUser()
                    || !best.isEnabled() || scrollAction(best, action, direction) != bestAction) return false;
            AccessibilityNodeInfo active = getRootInActiveWindow();
            if (active == null) return false;
            try {
                if (active.getWindowId() != windowId || active.getPackageName() == null
                        || !pkg.contentEquals(active.getPackageName())) return false;
                return best.performAction(bestAction);
            } finally {
                active.recycle();
            }
        } finally {
            while (!queue.isEmpty()) queue.removeFirst().recycle();
            if (best != null) best.recycle();
        }
    }

    private static int scrollAction(AccessibilityNodeInfo node, int directional, String direction) {
        for (AccessibilityNodeInfo.AccessibilityAction action : node.getActionList()) {
            if (action.getId() == directional) return directional;
        }
        // Generic forward/backward has no guaranteed horizontal axis. Use it
        // only for known vertically scrolling platform containers.
        CharSequence cls = node.getClassName();
        if (cls == null || !(cls.toString().equals("android.widget.ScrollView")
                || cls.toString().equals("android.widget.ListView"))) return 0;
        int fallback = "down".equals(direction) ? AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                : "up".equals(direction) ? AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD : 0;
        return fallback != 0 && (node.getActions() & fallback) != 0 ? fallback : 0;
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) return;
        if (event.getPackageName() != null) foreground = event.getPackageName().toString();
        if (event.getText() != null && !event.getText().isEmpty() && event.getText().get(0) != null) {
            String value = event.getText().get(0).toString().trim();
            if (!value.isEmpty()) snippet = value.length() > 180 ? value.substring(0, 180) : value;
        }
    }

    @Override
    public void onInterrupt() { }
}
