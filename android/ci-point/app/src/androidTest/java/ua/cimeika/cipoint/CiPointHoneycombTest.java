package ua.cimeika.cipoint;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.view.View;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.io.FileOutputStream;
import java.util.HashSet;
import java.util.Set;

@RunWith(AndroidJUnit4.class)
public final class CiPointHoneycombTest {
    @Test public void eachSwipeRotatesADifferentFacetAndTapDoesNotExecute() {
        assertFalse(CiHoneycomb.tapExecutes());
        assertFalse(CiScreenSense.enabled(InstrumentationRegistry.getInstrumentation().getTargetContext()));
        String[] directions = {"left", "right", "up", "down"};
        Set<String> facets = new HashSet<>();
        Set<Integer> firstDomains = new HashSet<>();
        CiGestureRouter router = new CiGestureRouter();
        for (String direction : directions) {
            String gesture = CiGestureRouter.contextGesture(router.routeOverlaySwipe(direction, false));
            String facet = CiLocalContextEngine.facet(gesture);
            facets.add(facet);
            CiHoneycomb.Board board = CiHoneycomb.present(
                    CiHoneycomb.rotate(0, direction), -1, false, "субота · 21:52 · вечір", "", "clock");
            firstDomains.add(board.ring[0].domainIndex);
            assertEquals("clock", board.source);
        }
        assertEquals(4, facets.size());
        assertEquals(4, firstDomains.size());
        assertEquals("parts", CiLocalContextEngine.facet("context_parts"));
        assertEquals("next", CiLocalContextEngine.facet("context_next"));
        assertEquals("established", CiLocalContextEngine.facet("context_established"));
        assertEquals("potential", CiLocalContextEngine.facet("context_potential"));
        assertNotEquals(
                CiLocalContextEngine.facet("context_parts"),
                CiLocalContextEngine.facet("context_established"));

        CiHoneycomb.Board folded = CiHoneycomb.present(0, -1, false, "субота · 21:52 · вечір", "рецепт", "clock");
        CiHoneycomb.Board selected = CiHoneycomb.select(folded, 0);
        assertFalse(selected.confirmed);
        assertEquals("Їжа й рецепти", selected.ring[0].domain);
        CiHoneycomb.Board executed = CiHoneycomb.confirm(selected);
        assertTrue(executed.confirmed);
        assertEquals(selected.ring[0].label, executed.ring[selected.selected].label);
    }

    @Test public void rendersFoldedUnfoldedAndSwipedHoneycomb() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File dir = context.getExternalFilesDir(null);
        assertTrue(dir != null && (dir.isDirectory() || dir.mkdirs()));
        write(new File(dir, "ci-folded.png"), folded(context));
        CiHoneycomb.Board selected = CiHoneycomb.select(CiHoneycomb.present(
                0, -1, false, "субота, 12 грудня · 21:52 · вечір", "рецепт", "clock"), 0);
        write(new File(dir, "ci-unfolded.png"), unfolded(context, selected));
        CiHoneycomb.Board turned = CiHoneycomb.present(
                CiHoneycomb.rotate(0, "left"), -1, false,
                "субота, 12 грудня · 21:52 · вечір", "рецепт", "clock");
        assertNotEquals(selected.ring[0].domain, turned.ring[0].domain);
        write(new File(dir, "ci-swiped.png"), unfolded(context, turned));
        assertTrue(new File(dir, "ci-folded.png").length() > 1000);
        assertTrue(new File(dir, "ci-unfolded.png").length() > 1000);
        assertTrue(new File(dir, "ci-swiped.png").length() > 1000);
    }

    private static Bitmap folded(Context context) {
        Bitmap bitmap = Bitmap.createBitmap(1080, 1920, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        canvas.drawColor(Color.parseColor("#F6F1E7"));
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setColor(CiHoneycomb.GOLD);
        canvas.drawCircle(820, 1650, 78, paint);
        paint.setColor(CiHoneycomb.DARK);
        paint.setTextAlign(Paint.Align.CENTER);
        paint.setTextSize(42);
        canvas.drawText("Ci", 820, 1666, paint);
        return bitmap;
    }

    private static Bitmap unfolded(Context context, CiHoneycomb.Board board) {
        CiHoneycombView view = new CiHoneycombView(context);
        int width = 1080;
        int height = 1920;
        view.measure(
                View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY));
        view.layout(0, 0, width, height);
        view.setBoard(board, 820, 1500);
        Bitmap bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        view.draw(new Canvas(bitmap));
        return bitmap;
    }

    private static void write(File file, Bitmap bitmap) throws Exception {
        try (FileOutputStream output = new FileOutputStream(file)) {
            assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output));
        }
    }
}
