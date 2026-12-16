package ua.cimeika.cipoint;

/**
 * Owner-accepted Ci Point gesture canon (manifest amendment 1.7, CI-DEP-009/010).
 * One tap unfolds or selects; in an already visible CONFIRM state it may
 * submit one bound owner approval, without directly executing. Two taps show or hide the
 * clock. Three taps open Cimeika, falling back to the Ci GPT link. Hold starts
 * voice. Point swipes scroll the current screen; swipes never authorize. Drag still docks.
 */
final class CiGestureRouter {
    static final int SWIPE_MIN_DP = 24;
    static final int DRAG_SLOP_DP = 18;

    enum Command {
        CONTEXT_PARTS,
        CONTEXT_NEXT,
        CONTEXT_ESTABLISHED,
        CONTEXT_POTENTIAL,
        RESERVED
    }

    static final class Decision {
        final String kind;
        final String direction;

        Decision(String kind, String direction) {
            this.kind = kind;
            this.direction = direction == null ? "" : direction;
        }

        String trace() {
            return direction.isEmpty() ? kind : kind + " " + direction;
        }
    }

    /**
     * One distance threshold separates a tap from a swipe. A stationary hold
     * starts a conversation; movement after that hold drags. Duration is not
     * a second gate, so a slow swipe is not dropped.
     */
    Decision classify(
            float dx,
            float dy,
            float distancePx,
            float swipeMinPx,
            boolean longPressFired,
            boolean dragged,
            boolean circular,
            boolean clockwise) {
        if (dragged) return new Decision("drag", "");
        if (longPressFired) return new Decision("hold", "");
        if (circular) return new Decision("circular", clockwise ? "clockwise" : "counterclockwise");
        if (distancePx >= swipeMinPx) {
            String direction = Math.abs(dx) >= Math.abs(dy)
                    ? (dx >= 0f ? "right" : "left")
                    : (dy >= 0f ? "down" : "up");
            return new Decision("swipe", direction);
        }
        return new Decision("tap", "");
    }

    /** Screen grows right/down; the viewport moves opposite the finger. */
    static String scrollDirection(String fingerDirection) {
        if ("up".equals(fingerDirection)) return "down";
        if ("down".equals(fingerDirection)) return "up";
        if ("left".equals(fingerDirection)) return "right";
        if ("right".equals(fingerDirection)) return "left";
        return "";
    }

    static String tapMeaning(int count) {
        if (count == 1) return "unfold";
        if (count == 2) return "clock";
        if (count >= 3) return "cimeika";
        return "none";
    }

    /** Generic gestures never grant authority. Visible approval is gated separately by CiOverlayPhase. */
    static boolean authorizes(int tapCount, boolean verifiedLinked) {
        return tapCount == 1 && verifiedLinked && CiHoneycomb.tapExecutes();
    }

    static boolean swipeAuthorizes(Command command) {
        return false;
    }

    boolean dispatchesContact(Decision decision) {
        return decision != null && "hold".equals(decision.kind);
    }

    static String dockSide(int x, int width, int pointSize, int edgeInset, int trigger) {
        if (x <= edgeInset + trigger) return "left";
        if (x >= width - pointSize - edgeInset - trigger) return "right";
        return "";
    }

    Command routeOverlaySwipe(String direction, boolean haloVisible) {
        if ("left".equals(direction)) return Command.CONTEXT_PARTS;
        if ("right".equals(direction)) return Command.CONTEXT_NEXT;
        if ("up".equals(direction)) return Command.CONTEXT_ESTABLISHED;
        if ("down".equals(direction)) return Command.CONTEXT_POTENTIAL;
        return Command.RESERVED;
    }

    static String contextGesture(Command command) {
        if (command == Command.CONTEXT_PARTS) return "context_parts";
        if (command == Command.CONTEXT_NEXT) return "context_next";
        if (command == Command.CONTEXT_ESTABLISHED) return "context_established";
        if (command == Command.CONTEXT_POTENTIAL) return "context_potential";
        return "context";
    }

    Command routeCardSwipe(String direction) {
        return routeOverlaySwipe(direction, true);
    }
}
