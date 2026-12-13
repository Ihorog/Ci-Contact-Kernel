package ua.cimeika.cipoint;

/** Dimensions in dp. Choose the side with most room for six equally sized cells. */
final class CiBoardLayout {
    private static final float[] X = new float[6], Y = new float[6];
    static {
        double tilt = Math.toRadians(-18);
        for (int i = 0; i < 6; i++) {
            double a = Math.toRadians(-105 + i * 60);
            double u = 3 * Math.cos(a), v = 2.22 * Math.sin(a);
            X[i] = (float) (u * Math.cos(tilt) - v * Math.sin(tilt));
            Y[i] = (float) (u * Math.sin(tilt) + v * Math.cos(tilt));
        }
    }
    static float offsetX(int index) { return X[index]; }
    static float offsetY(int index) { return Y[index]; }

    float cx, cy, size, panelX, panelY, panelWidth;
    boolean compact;
    static final float PANEL_HEIGHT = 144;

    void arrange(float width, float height, float x, float y) {
        size = 0;
        compact = false;
        float gap = 88;
        for (int pass = 0; pass < 2 && size < 26; pass++, gap = 56) {
            consider(16, 36, x - gap, height - 36, true);
            consider(x + gap, 36, width - 16, height - 36, false);
            consider(16, 36, width - 16, y - gap, x > width / 2);
            consider(16, y + gap, width - 16, height - 36, x > width / 2);
        }
        // Compact windows swap the orbit for the confirmation panel on selection.
        if (size < 26) {
            compact = true;
            size = 0;
            consider(8, 28, x - 60, height - 28, true);
            consider(x + 60, 28, width - 8, height - 28, false);
            consider(8, 28, width - 8, y - 60, true);
            consider(8, y + 60, width - 8, height - 28, false);
        }
        if (size == 0) consider(8, 8, width - 8, height - 8, x > width / 2);
    }

    private void consider(float l, float t, float r, float b, boolean left) {
        float w = r - l, h = b - t;
        if (w < (compact ? 200 : 220) || h < PANEL_HEIGHT) return;
        if (compact) {
            float radius = Math.min(w / 8.2f, h / 6.9f);
            if (radius <= size) return;
            size = radius;
            cx = (l + r) / 2;
            cy = (t + b) / 2;
            panelWidth = Math.min(280, w);
            panelX = cx - panelWidth / 2;
            panelY = cy - PANEL_HEIGHT / 2;
            return;
        }
        float pw = Math.min(280, w);
        float across = Math.min((w - pw - 20) / 8.2f, h / 6.9f);
        float stacked = Math.min(w / 8.2f, (h - PANEL_HEIGHT - 16) / 6.9f);
        boolean row = across > stacked;
        float candidate = Math.min(64, Math.max(across, stacked));
        if (candidate <= size) return;
        size = candidate;
        panelWidth = pw;
        float mid = (l + r) / 2;
        if (row) {
            cx = mid + (left ? -1 : 1) * (pw + 20) / 2;
            cy = (t + b) / 2;
            panelX = left ? cx + size * 4.1f + 20 : cx - size * 4.1f - 20 - pw;
            panelY = cy - PANEL_HEIGHT / 2;
        } else {
            cx = mid;
            cy = (t + b - PANEL_HEIGHT - 16) / 2;
            panelX = mid - pw / 2;
            panelY = cy + size * 3.45f + 16;
        }
    }
}
