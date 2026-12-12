package ua.cimeika.cipoint;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The page chooses a local item or supplies requested text. Execution evidence stays on device. */
final class CiWebAction {
    private CiWebAction() { }

    static boolean matches(String localId, JSONObject card, JSONObject result) {
        if (localId.isEmpty() || result == null) return false;
        String selected = result.optString("selected_card_id");
        if (!selected.isEmpty() && !selected.equals(card.optString("id"))) return false;
        JSONObject evidence = result.optJSONObject("evidence");
        String sourceId = evidence == null ? "" : evidence.optString("operation_id");
        return !sourceId.startsWith("ci-op-") || localId.equals(sourceId);
    }

    static boolean needed(JSONObject result) {
        if (result == null || result.optBoolean("requires_confirmation")) return false;
        JSONObject projection = result.optJSONObject("projection");
        if (projection == null) return false;
        JSONArray items = projection.optJSONArray("items");
        return "web".equals(projection.optString("surface"))
                || ("answer".equals(result.optString("action", "answer")) && items != null && items.length() > 3);
    }

    static JSONObject model(String id, JSONObject result) throws JSONException {
        JSONObject projection = result.getJSONObject("projection");
        JSONArray items = projection.optJSONArray("items");
        JSONArray labels = new JSONArray();
        if (items != null) {
            for (int i = 0; i < items.length(); i++) {
                String label = CiResultProjection.labelOf(items.opt(i));
                labels.put(label.isEmpty() ? "Елемент " + (i + 1) : label);
            }
        }
        return new JSONObject().put("type", "ci.point.open.v1").put("operation_id", id)
                .put("title", result.optString("query", "Поточна дія Ci"))
                .put("message", projection.optString("message", result.optString("answer")))
                .put("labels", labels)
                .put("text_input", "text".equals(projection.optString("input")));
    }

    static JSONObject resolve(String id, JSONObject saved, JSONObject reply) throws JSONException {
        if (!"ci.point.return.v1".equals(reply.optString("type"))
                || !id.equals(reply.optString("operation_id"))) return null;
        JSONObject projection = saved.getJSONObject("projection");
        JSONArray items = projection.optJSONArray("items");
        JSONObject choice = new JSONObject().put("operation_id", id);
        if (items != null && items.length() > 0) {
            Object index = reply.opt("index");
            if (!(index instanceof Integer) || (int) index < 0 || (int) index >= items.length()
                    || reply.has("text")) return null;
            Object selected = items.get((int) index);
            choice.put("index", index).put("item", selected);
            projection.put("items", new JSONArray().put(selected));
        } else if ("text".equals(projection.optString("input"))) {
            if (!(reply.opt("text") instanceof String) || reply.has("index")) return null;
            String value = reply.getString("text").trim();
            if (value.isEmpty() || value.length() > 2048) return null;
            choice.put("user_input", value);
            projection.put("message", value);
        } else if (reply.has("text") || reply.has("index")) {
            return null;
        }
        return saved.put("local_operation_id", id).put("web_return", choice);
    }
}
