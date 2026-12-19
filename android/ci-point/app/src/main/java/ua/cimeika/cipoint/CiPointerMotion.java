package ua.cimeika.cipoint;

/** Device-local, unit-testable mouse and joystick geometry. No input injection. */
final class CiPointerMotion {
    enum Mode {
        SCROLL, MOUSE, JOYSTICK;
        Mode next() {
            return this == SCROLL ? MOUSE : this == MOUSE ? JOYSTICK : SCROLL;
        }
    }

    /** Ownership lasts through UP/CANCEL even if the pointer is closed asynchronously. */
    static final class TouchSession {
        private enum Owner { NONE, NORMAL, POINTER, SWALLOW }
        private Owner owner = Owner.NONE;

        void begin(boolean pointerActive) { owner = pointerActive ? Owner.POINTER : Owner.NORMAL; }
        void swallow() { owner = Owner.SWALLOW; }
        void end() { owner = Owner.NONE; }
        boolean pointerOwned() { return owner == Owner.POINTER; }
        boolean swallowing() { return owner == Owner.SWALLOW; }
        boolean claimed() { return owner != Owner.NONE; }
    }

    float x;
    float y;

    CiPointerMotion(float x, float y) {
        this.x = x;
        this.y = y;
    }

    void mouse(float dx, float dy, float maxX, float maxY) {
        x = clamp(x + dx * 1.7f, maxX);
        y = clamp(y + dy * 1.7f, maxY);
    }

    void joystick(float dx, float dy, float dead, float radius, float maxStep,
                  float maxX, float maxY) {
        double length = Math.hypot(dx, dy);
        if (!(length > dead) || !(radius > dead) || maxStep <= 0) return;
        float strength = Math.min(1f, ((float) length - dead) / (radius - dead));
        x = clamp(x + (float) (dx / length) * strength * maxStep, maxX);
        y = clamp(y + (float) (dy / length) * strength * maxStep, maxY);
    }

    private static float clamp(float value, float max) {
        return Float.isFinite(value) ? Math.max(0f, Math.min(Math.max(0f, max), value)) : 0f;
    }

    static boolean packageAllowed(String pkg, String ownPackage) {
        if (pkg == null || pkg.isEmpty() || pkg.equals(ownPackage)) return false;
        String key = pkg.toLowerCase(java.util.Locale.ROOT);
        return !key.startsWith("com.android.systemui")
                && !key.startsWith("com.android.settings")
                && !key.startsWith("com.samsung.android.settings")
                && !key.startsWith("com.samsung.android.knox")
                && !key.startsWith("com.android.managedprovisioning")
                && !key.contains("permissioncontroller") && !key.contains("packageinstaller")
                && !key.contains("credential") && !key.contains("keyguard")
                && !key.contains("securitycenter");
    }

    static boolean isTap(boolean moved, long durationMs) {
        return !moved && durationMs >= 0L && durationMs < 420L;
    }
}
