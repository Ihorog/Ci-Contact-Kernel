package ua.cimeika.cipoint;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class CiPointGestureTest {
    private final CiGestureRouter router = new CiGestureRouter();
    private static final float SWIPE_MIN = 63f;

    @Test public void tapHoldDragAndEverySwipeAreDistinct() {
        assertEquals("tap", classify(0f, 0f, false, false).kind);
        assertEquals("tap", classify(20f, 0f, false, false).kind);
        assertEquals("tap", classify(SWIPE_MIN - 1f, 0f, false, false).kind);

        CiGestureRouter.Decision right = classify(SWIPE_MIN, 0f, false, false);
        assertEquals("swipe", right.kind);
        assertEquals("right", right.direction);

        assertEquals("left", classify(-80f, 4f, false, false).direction);
        assertEquals("up", classify(3f, -80f, false, false).direction);
        assertEquals("down", classify(-3f, 80f, false, false).direction);

        CiGestureRouter.Decision hold = router.classify(0f, 0f, 0f, SWIPE_MIN, true, false, false, false);
        assertEquals("hold", hold.kind);
        assertFalse(router.dispatchesContact(hold));

        CiGestureRouter.Decision drag = router.classify(40f, 10f, 42f, SWIPE_MIN, true, true, false, false);
        assertEquals("drag", drag.kind);
        assertFalse(router.dispatchesContact(drag));
        assertTrue(router.dispatchesContact(right));
    }

    @Test public void slowSwipeIsNotDroppedBetweenTapAndSwipe() {
        CiGestureRouter.Decision slow = router.classify(-SWIPE_MIN, 0f, SWIPE_MIN, SWIPE_MIN, false, false, false, false);
        assertEquals("swipe", slow.kind);
        assertEquals("left", slow.direction);
    }

    @Test public void overlaySwipeRoutesStayPutIncludingRight() {
        assertEquals(CiGestureRouter.Command.BROWSE_NEWER, router.routeOverlaySwipe("left", false));
        assertEquals(CiGestureRouter.Command.ACTIVATE_ACTION, router.routeOverlaySwipe("up", false));
        assertEquals(CiGestureRouter.Command.MATERIALIZE_CONTEXT, router.routeOverlaySwipe("down", true));
        assertEquals(CiGestureRouter.Command.BROWSE_OLDER, router.routeOverlaySwipe("right", false));
        assertEquals(CiGestureRouter.Command.BROWSE_OLDER, router.routeOverlaySwipe("right", true));
    }

    @Test public void dragDocksOnlyAtTheScreenEdge() {
        assertEquals("left", CiGestureRouter.dockSide(60, 1000, 72, 18, 42));
        assertEquals("right", CiGestureRouter.dockSide(868, 1000, 72, 18, 42));
        assertEquals("", CiGestureRouter.dockSide(500, 1000, 72, 18, 42));
    }

    @Test public void phaseFollowsTheVisibleOperation() {
        assertTrue(CiOverlayPhase.preserveConfirm("after_action", "CONFIRM"));
        assertFalse(CiOverlayPhase.preserveConfirm("materialize_context", "CONFIRM"));
        assertEquals("PASSIVE", CiOverlayPhase.afterDismiss());
        assertTrue(CiOverlayPhase.approvalMatches("ci-op-a", "ci-op-a", "WAITING_APPROVAL"));
        assertFalse(CiOverlayPhase.approvalMatches("ci-op-b", "ci-op-a", "WAITING_APPROVAL"));
        assertFalse(CiOverlayPhase.approvalMatches("ci-op-a", "ci-op-a", "COMPLETED"));
        assertFalse(CiOverlayPhase.acceptsRuntimeReadback("DOCKED"));
        assertFalse(CiOverlayPhase.acceptsRuntimeReadback("HIDDEN"));
        assertFalse(CiOverlayPhase.acceptsRuntimeReadback("MOVE"));
        assertTrue(CiOverlayPhase.acceptsRuntimeReadback("PASSIVE"));
        assertEquals("undock-then-resume", CiOverlayPhase.ownerReturnPlan("HIDDEN"));
        assertEquals("undock-then-resume", CiOverlayPhase.ownerReturnPlan("DOCKED"));
        assertEquals("resume", CiOverlayPhase.ownerReturnPlan("PASSIVE"));
    }

    private CiGestureRouter.Decision classify(float dx, float dy, boolean held, boolean dragged) {
        float distance = (float) Math.hypot(dx, dy);
        return router.classify(dx, dy, distance, SWIPE_MIN, held, dragged, false, false);
    }
}
