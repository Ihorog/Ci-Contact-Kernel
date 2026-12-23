package ua.cimeika.cipoint;

final class CiOverlayPhase {
    private CiOverlayPhase() { }

    static boolean preserveConfirm(String gesture, String phase) {
        return "after_action".equals(gesture) && "CONFIRM".equals(phase);
    }

    static String afterDismiss() {
        return "PASSIVE";
    }

    // Even when the board was already folded, a visible context must close first.
    static boolean foldOnClick(boolean boardFolded, boolean hasContext) {
        return !boardFolded || hasContext;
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

    static String approvalPrompt(String intent) {
        return "Натисніть Ci, щоб підтвердити дію «" + intent + "»";
    }

    // This is a UI consent event for the existing point.approve protocol, not
    // a permission grant or a local execution path.
    static boolean singleClickApproves(
            int tapCount,
            boolean sameBinding,
            String operationAtDown,
            String currentOperation,
            String bindingState,
            String intentAtDown,
            String currentIntent,
            boolean fullPromptAtDown,
            boolean fullPromptNow) {
        return tapCount == 1 && sameBinding
                && approvalMatches(operationAtDown, currentOperation, bindingState)
                && intentAtDown != null && !intentAtDown.trim().isEmpty()
                && intentAtDown.equals(currentIntent)
                && fullPromptAtDown && fullPromptNow;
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
