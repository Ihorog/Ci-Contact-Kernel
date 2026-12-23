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
        assertTrue(router.dispatchesContact(hold));

        CiGestureRouter.Decision drag = router.classify(40f, 10f, 42f, SWIPE_MIN, true, true, false, false);
        assertEquals("drag", drag.kind);
        assertFalse(router.dispatchesContact(drag));
        assertFalse(CiGestureRouter.swipeAuthorizes(router.routeOverlaySwipe(right.direction, false)));
    }

    @Test public void tapsFollowTheAcceptedCanon() {
        assertEquals("unfold", CiGestureRouter.tapMeaning(1));
        assertEquals("clock", CiGestureRouter.tapMeaning(2));
        assertEquals("cimeika", CiGestureRouter.tapMeaning(3));
        assertEquals("none", CiGestureRouter.tapMeaning(4));
        assertFalse(CiGestureRouter.authorizes(1, true));
        assertFalse(CiHoneycomb.tapExecutes());
    }

    @Test public void slowSwipeIsNotDroppedBetweenTapAndSwipe() {
        CiGestureRouter.Decision slow = router.classify(-SWIPE_MIN, 0f, SWIPE_MIN, SWIPE_MIN, false, false, false, false);
        assertEquals("swipe", slow.kind);
        assertEquals("left", slow.direction);
    }

    @Test public void contextCardSwipesNeverAuthorize() {
        assertEquals(CiGestureRouter.Command.CONTEXT_PARTS, router.routeOverlaySwipe("left", false));
        assertEquals(CiGestureRouter.Command.CONTEXT_ESTABLISHED, router.routeOverlaySwipe("up", true));
        assertEquals(CiGestureRouter.Command.CONTEXT_POTENTIAL, router.routeOverlaySwipe("down", false));
        assertEquals(CiGestureRouter.Command.CONTEXT_NEXT, router.routeOverlaySwipe("right", true));
        assertEquals("context_parts", CiGestureRouter.contextGesture(CiGestureRouter.Command.CONTEXT_PARTS));
        assertEquals("context_next", CiGestureRouter.contextGesture(CiGestureRouter.Command.CONTEXT_NEXT));
        assertEquals("context_established", CiGestureRouter.contextGesture(CiGestureRouter.Command.CONTEXT_ESTABLISHED));
        assertEquals("context_potential", CiGestureRouter.contextGesture(CiGestureRouter.Command.CONTEXT_POTENTIAL));
        for (CiGestureRouter.Command command : CiGestureRouter.Command.values()) {
            assertFalse(CiGestureRouter.swipeAuthorizes(command));
        }
        assertEquals(router.routeOverlaySwipe("left", false), router.routeCardSwipe("left"));
    }

    @Test public void pointSwipeScrollsViewportOppositeFinger() {
        assertEquals("down", CiGestureRouter.scrollDirection("up"));
        assertEquals("up", CiGestureRouter.scrollDirection("down"));
        assertEquals("right", CiGestureRouter.scrollDirection("left"));
        assertEquals("left", CiGestureRouter.scrollDirection("right"));
        assertEquals("", CiGestureRouter.scrollDirection(""));
        assertEquals("", CiGestureRouter.scrollDirection(null));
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

    @Test public void logoClosesContextEvenWhenBoardAlreadyFolded() {
        assertTrue(CiOverlayPhase.foldOnClick(true, true));
        assertTrue(CiOverlayPhase.foldOnClick(false, true));
        assertTrue(CiOverlayPhase.foldOnClick(false, false));
        assertFalse(CiOverlayPhase.foldOnClick(true, false));
    }

    @Test public void oneLogoClickRequiresSameCompleteVisibleApproval() {
        String intent = "Перевірити стан Сі";
        assertTrue(CiOverlayPhase.singleClickApproves(1, true, "a", "a",
                "WAITING_APPROVAL", intent, intent, true, true));
        assertFalse(CiOverlayPhase.singleClickApproves(2, true, "a", "a",
                "WAITING_APPROVAL", intent, intent, true, true));
        assertFalse(CiOverlayPhase.singleClickApproves(1, false, "a", "a",
                "WAITING_APPROVAL", intent, intent, true, true));
        assertFalse(CiOverlayPhase.singleClickApproves(1, true, "a", "b",
                "WAITING_APPROVAL", intent, intent, true, true));
        assertFalse(CiOverlayPhase.singleClickApproves(1, true, "a", "a",
                "COMPLETED", intent, intent, true, true));
        assertFalse(CiOverlayPhase.singleClickApproves(1, true, "a", "a",
                "WAITING_APPROVAL", intent, "Змінена дія", true, true));
        assertFalse(CiOverlayPhase.singleClickApproves(1, true, "a", "a",
                "WAITING_APPROVAL", intent, intent, false, true));
        assertFalse(CiOverlayPhase.singleClickApproves(1, true, "a", "a",
                "WAITING_APPROVAL", intent, intent, true, false));
        assertFalse(CiOverlayPhase.singleClickApproves(1, true, "", "",
                "WAITING_APPROVAL", intent, intent, true, true));
        assertFalse(CiOverlayPhase.singleClickApproves(1, true, "a", "a",
                "WAITING_APPROVAL", " ", " ", true, true));
    }

    @Test public void pointerModesAndGeometryAreBounded() {
        assertEquals(CiPointerMotion.Mode.MOUSE, CiPointerMotion.Mode.SCROLL.next());
        assertEquals(CiPointerMotion.Mode.JOYSTICK, CiPointerMotion.Mode.MOUSE.next());
        assertEquals(CiPointerMotion.Mode.SCROLL, CiPointerMotion.Mode.JOYSTICK.next());
        CiPointerMotion motion = new CiPointerMotion(50f, 50f);
        motion.mouse(10f, -20f, 100f, 100f);
        assertEquals(67f, motion.x, .01f);
        assertEquals(16f, motion.y, .01f);
        motion.mouse(100f, -100f, 100f, 100f);
        assertEquals(100f, motion.x, .01f);
        assertEquals(0f, motion.y, .01f);
        motion = new CiPointerMotion(50f, 50f);
        motion.joystick(3f, 4f, 8f, 38f, 14f, 100f, 100f);
        assertEquals(50f, motion.x, .01f);
        assertEquals(50f, motion.y, .01f);
        motion.joystick(38f, 0f, 8f, 38f, 14f, 100f, 100f);
        assertEquals(64f, motion.x, .01f);
        motion.joystick(-38f, 0f, 8f, 38f, 14f, 100f, 100f);
        assertEquals(50f, motion.x, .01f);
        assertTrue(CiPointerMotion.isTap(false, 100));
        assertFalse(CiPointerMotion.isTap(true, 100));
        assertFalse(CiPointerMotion.isTap(false, 420));
        assertFalse(CiPointerMotion.isTap(false, -1));
    }

    @Test public void pointerSessionNeverFallsThroughAfterCancellation() {
        CiPointerMotion.TouchSession session = new CiPointerMotion.TouchSession();
        assertFalse(session.claimed());
        session.begin(true);
        assertTrue(session.pointerOwned());
        // Loss of capability must consume the trailing UP, not make it a tap.
        session.swallow();
        assertTrue(session.swallowing());
        assertFalse(session.pointerOwned());
        session.end();
        assertFalse(session.claimed());
        session.begin(false);
        assertTrue(session.claimed());
        assertFalse(session.pointerOwned());
        session.swallow();
        assertTrue(session.swallowing());
        session.end();
        assertFalse(session.claimed());
    }

    @Test public void pointerCannotClickSensitiveSystemSurfaces() {
        String own = "ua.cimeika.ci";
        assertTrue(CiScreenSense.pointerPackageAllowed("com.termux", own));
        assertFalse(CiScreenSense.pointerPackageAllowed(own, own));
        assertFalse(CiScreenSense.pointerPackageAllowed("com.android.settings", own));
        assertFalse(CiScreenSense.pointerPackageAllowed("com.android.systemui", own));
        assertFalse(CiScreenSense.pointerPackageAllowed("com.google.android.permissioncontroller", own));
        assertFalse(CiScreenSense.pointerPackageAllowed("com.android.packageinstaller", own));
        assertFalse(CiScreenSense.pointerPackageAllowed("", own));
    }

    @Test public void oneClickApprovalMatrix() {
        int cases = 0;
        int accepted = 0;
        String originalIntent = "read test metadata";
        for (int taps = 0; taps <= 4; taps++)
            for (boolean same : new boolean[]{false, true})
                for (String id : new String[]{"a", "b", ""})
                    for (String state : new String[]{"WAITING_APPROVAL", "COMPLETED"})
                        for (String intent : new String[]{originalIntent, "different", ""})
                            for (boolean before : new boolean[]{false, true})
                                for (boolean after : new boolean[]{false, true}) {
                                    boolean expected = taps == 1 && same && "a".equals(id)
                                            && "WAITING_APPROVAL".equals(state)
                                            && originalIntent.equals(intent) && before && after;
                                    boolean actual = CiOverlayPhase.singleClickApproves(taps, same,
                                            "a", id, state, originalIntent, intent, before, after);
                                    assertEquals(expected, actual);
                                    cases++;
                                    if (actual) accepted++;
                                }
        assertEquals(720, cases);
        assertEquals(1, accepted);
    }

    private CiGestureRouter.Decision classify(float dx, float dy, boolean held, boolean dragged) {
        float distance = (float) Math.hypot(dx, dy);
        return router.classify(dx, dy, distance, SWIPE_MIN, held, dragged, false, false);
    }
}
