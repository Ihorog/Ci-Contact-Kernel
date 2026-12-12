package ua.cimeika.cipoint;

final class CiOverlayPhase {
    private CiOverlayPhase() { }

    static boolean preserveConfirm(String gesture, String phase) {
        return "after_action".equals(gesture) && "CONFIRM".equals(phase);
    }

    static String afterDismiss() {
        return "PASSIVE";
    }

    static boolean approvalMatches(
            String visibleOperationId,
            String bindingOperationId,
            String bindingState) {
        return visibleOperationId != null
                && !visibleOperationId.isEmpty()
                && visibleOperationId.equals(bindingOperationId)
                && "WAITING_APPROVAL".equals(bindingState);
    }

    static boolean acceptsRuntimeReadback(String overlayState) {
        return overlayState != null
                && !"HIDDEN".equals(overlayState)
                && !"DOCKED".equals(overlayState)
                && !"MOVE".equals(overlayState);
    }

    static String ownerReturnPlan(String overlayState) {
        if ("HIDDEN".equals(overlayState) || "DOCKED".equals(overlayState)) return "undock-then-resume";
        if ("MOVE".equals(overlayState)) return "settle-then-resume";
        return "resume";
    }
}
