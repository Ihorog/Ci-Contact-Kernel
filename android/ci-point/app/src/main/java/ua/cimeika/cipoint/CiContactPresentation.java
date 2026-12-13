package ua.cimeika.cipoint;

import org.json.JSONArray;
import org.json.JSONObject;

final class CiContactPresentation {
    static final String NO_LINK = "немає зв'язку";
    static final String NOT_DONE = "дію не виконано";

    private CiContactPresentation() { }

    static String localReply(String utterance, java.time.LocalDateTime now) {
        java.util.Locale uk = java.util.Locale.forLanguageTag("uk-UA");
        String question = utterance.toLowerCase(uk).trim().replaceAll("[?!.]+$", "")
                .replaceFirst("^(сі|ci)[, ]+", "");
        switch (question) {
            case "привіт":
            case "вітаю":
            case "ти мене чуєш":
                return "Вітаю! Я вас чую.";
            case "котра година":
            case "яка година":
            case "скільки часу":
                return "Зараз " + now.format(java.time.format.DateTimeFormatter.ofPattern("HH:mm", uk));
            case "яка сьогодні дата":
            case "який сьогодні день":
            case "який сьогодні день тижня":
                return "Сьогодні " + now.format(java.time.format.DateTimeFormatter.ofPattern("EEEE, d MMMM", uk));
            default:
                return null;
        }
    }

    static String verifiedSpeech(JSONObject result) {
        if (!speakableAnswer(result) || result.has("display_prefix")
                || result.optBoolean("requires_confirmation")) return "";
        String answer = result.optString("answer").trim();
        JSONObject projection = result.optJSONObject("projection");
        if (answer.isEmpty() && projection != null) answer = projection.optString("message").trim();
        return answer;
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
