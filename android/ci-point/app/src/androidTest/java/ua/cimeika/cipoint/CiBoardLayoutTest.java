package ua.cimeika.cipoint;

import static org.junit.Assert.assertTrue;
import org.junit.Test;

public final class CiBoardLayoutTest {
    @Test public void tabletControlsClearLogoAndStayInsideScreen() {
        CiBoardLayout b = new CiBoardLayout();
        for (int[] screen : new int[][]{{1280, 700}, {960, 540}, {800, 480}, {640, 350}, {600, 960}, {360, 740}}) {
            float w = screen[0], h = screen[1];
            for (float x = 40; x <= w - 40; x += 20) {
                for (float y = 40; y <= h - 40; y += 20) {
                    b.arrange(w, h, x, y);
                    String pos = w + "x" + h + " at " + x + "," + y;
                    assertTrue(pos, b.size >= 24);
                    assertTrue(pos, b.panelX >= 0 && b.panelX + b.panelWidth <= w);
                    assertTrue(pos, b.panelY >= 0 && b.panelY + CiBoardLayout.PANEL_HEIGHT <= h);
                    assertTrue(pos, x + 50 <= b.panelX || x - 50 >= b.panelX + b.panelWidth
                            || y + 50 <= b.panelY || y - 50 >= b.panelY + CiBoardLayout.PANEL_HEIGHT);
                    for (int i = 0; i < 6; i++) {
                        float px = b.cx + CiBoardLayout.offsetX(i) * b.size;
                        float py = b.cy + CiBoardLayout.offsetY(i) * b.size;
                        assertTrue(pos, Math.hypot(px - x, py - y) >= 50 + b.size);
                        assertTrue(pos, px >= b.size && px + b.size <= w && py >= b.size && py + b.size <= h);
                    }
                }
            }
        }
    }

    @Test public void adjacentButtonsHaveRoomForSelectionPulse() {
        for (int i = 0; i < 6; i++) {
            for (int j = i + 1; j < 6; j++) {
                assertTrue(Math.hypot(CiBoardLayout.offsetX(i) - CiBoardLayout.offsetX(j),
                        CiBoardLayout.offsetY(i) - CiBoardLayout.offsetY(j)) > 2.1);
            }
        }
    }
}
