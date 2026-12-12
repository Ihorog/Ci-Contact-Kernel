package ua.cimeika.cipoint;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.provider.Settings;
import android.view.accessibility.AccessibilityEvent;

/** Optional. Reads the foreground screen only after the owner turns the service on. */
public final class CiScreenSense extends AccessibilityService {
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
