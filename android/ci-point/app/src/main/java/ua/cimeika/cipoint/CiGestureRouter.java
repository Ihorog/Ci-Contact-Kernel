package ua.cimeika.cipoint;

final class CiGestureRouter {
    static final int SWIPE_MIN_DP = 24;
    static final int DRAG_SLOP_DP = 18;

    enum Command {
        MATERIALIZE_CONTEXT,
        ACTIVATE_ACTION,
        DISMISS_CONTEXT,
        BROWSE_NEWER,
        BROWSE_OLDER,
        BRANCH_CONTEXT,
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
     * One distance threshold separates a tap from a swipe. A hold that stays
     * put only toggles the clock; movement after that hold is a drag.
     * Duration is not a second gate, so a slow swipe is not dropped.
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

    boolean dispatchesContact(Decision decision) {
        return decision != null
                && ("tap".equals(decision.kind)
                || "swipe".equals(decision.kind)
                || "circular".equals(decision.kind));
    }

    static String dockSide(int x, int width, int pointSize, int edgeInset, int trigger) {
        if (x <= edgeInset + trigger) return "left";
        if (x >= width - pointSize - edgeInset - trigger) return "right";
        return "";
    }

    Command routeOverlaySwipe(String direction, boolean haloVisible) {
        if ("up".equals(direction)) return Command.ACTIVATE_ACTION;
        if ("down".equals(direction)) return Command.MATERIALIZE_CONTEXT;
        if ("left".equals(direction)) return Command.BROWSE_NEWER;
        if ("right".equals(direction)) return Command.BROWSE_OLDER;
        return Command.RESERVED;
    }

    Command routeCardSwipe(String direction) {
        if ("up".equals(direction)) return Command.BROWSE_NEWER;
        if ("down".equals(direction)) return Command.BROWSE_OLDER;
        if ("right".equals(direction)) return Command.DISMISS_CONTEXT;
        if ("left".equals(direction)) return Command.BRANCH_CONTEXT;
        return Command.RESERVED;
    }
}
