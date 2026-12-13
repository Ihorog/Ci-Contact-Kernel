package ua.cimeika.cipoint;

import org.json.JSONArray;
import org.json.JSONObject;

final class CiContactPresentation {
    static final String NO_LINK = "немає зв'язку";
    static final String NOT_DONE = "дію не виконано";

    private CiContactPresentation() { }

    static boolean asksForStatus(String text) {
        if (text == null) return false;
        String normalized = text.trim().toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ");
        return normalized.matches("(?:(?:@?ci|сі|си)[,!.]? )?(?:[шщ]о в нас|статус|стан (?:сі|ci))[?!.]*");
    }

    static JSONObject cloudStatus(JSONObject response) throws Exception {
        JSONObject data = response.getJSONObject("result");
        if (!"ci_status".equals(response.getString("tool"))
                || !Boolean.FALSE.equals(response.get("isError"))
                || !"ok".equals(data.getString("status"))
                || !"cloudflare-workers".equals(data.getString("runtime"))
                || !Boolean.TRUE.equals(data.get("workerActive"))) {
            throw new IllegalStateException("unverified_status");
        }
        String timestamp = data.getString("timestamp");
        String time = java.time.format.DateTimeFormatter.ofPattern("HH:mm:ss", java.util.Locale.ROOT)
                .withZone(java.time.ZoneOffset.UTC).format(java.time.Instant.parse(timestamp));
        return new JSONObject()
                .put("answer", "Сі на зв’язку. Час відповіді сервера " + time + " UTC.")
                .put("evidence", new JSONObject().put("verified", true)
                        .put("tool", "ci_status").put("timestamp", timestamp));
    }

    static JSONObject status(String message) {
        JSONObject result = new JSONObject();
        try {
            result.put("contact_status", message == null ? "" : message);
            result.put("presented_as_answer", false);
        } catch (Exception ignored) { }
        return result;
    }

    static boolean presentedAsAnswer(JSONObject result) {
        if (result == null) return false;
        if (!result.optString("contact_status", "").trim().isEmpty()) return false;
        if (!result.optString("answer", "").trim().isEmpty()) return true;
        JSONObject projection = result.optJSONObject("projection");
        if (projection == null) return false;
        if (!projection.optString("message", "").trim().isEmpty()) return true;
        JSONArray items = projection.optJSONArray("items");
        return items != null && items.length() > 0;
    }

    /** A local status or an unverified phrase is not spoken as Ci's answer. */
    static boolean speakableAnswer(JSONObject result) {
        if (!presentedAsAnswer(result)) return false;
        JSONObject evidence = result.optJSONObject("evidence");
        return evidence != null && evidence.optBoolean("verified", false);
    }
}
