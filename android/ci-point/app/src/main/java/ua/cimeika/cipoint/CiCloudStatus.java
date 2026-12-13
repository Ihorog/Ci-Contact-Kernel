package ua.cimeika.cipoint;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** Stateless public Worker check. No owner context, credentials or task data. */
final class CiCloudStatus {
    private static final String URL_CLOUD = "https://ciplus.cimeika.com.ua/mcp/ci";

    static boolean check() throws Exception {
        HttpsURLConnection c = (HttpsURLConnection) new URL(URL_CLOUD).openConnection();
        try {
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setConnectTimeout(6000);
            c.setReadTimeout(8000);
            c.setRequestMethod("POST");
            c.setRequestProperty("Accept", "application/json, text/event-stream");
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("User-Agent", "Ci-Point/CloudStatus");
            c.setRequestProperty("Cookie", "");
            c.setDoOutput(true);
            byte[] request = new JSONObject().put("jsonrpc", "2.0").put("id", 1)
                    .put("method", "tools/call").put("params", new JSONObject()
                            .put("name", "ci_status").put("arguments", new JSONObject()))
                    .toString().getBytes(StandardCharsets.UTF_8);
            c.setFixedLengthStreamingMode(request.length);
            try (OutputStream out = c.getOutputStream()) { out.write(request); }
            if (c.getResponseCode() != 200) return false;
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) {
                byte[] buffer = new byte[2048];
                int n;
                while ((n = in.read(buffer)) != -1) {
                    if (body.size() + n > 32768) return false;
                    body.write(buffer, 0, n);
                }
            }
            return valid(new String(body.toByteArray(), StandardCharsets.UTF_8));
        } finally {
            c.disconnect();
        }
    }

    static boolean valid(String body) {
        try {
            JSONObject rpc = new JSONObject(body);
            if (!"2.0".equals(rpc.opt("jsonrpc")) || !Integer.valueOf(1).equals(rpc.opt("id"))
                    || rpc.has("error")) return false;
            JSONObject result = rpc.getJSONObject("result");
            JSONObject status = result.getJSONObject("structuredContent");
            return Boolean.FALSE.equals(result.opt("isError"))
                    && "ok".equals(status.opt("status"))
                    && "cloudflare-workers".equals(status.opt("runtime"))
                    && Boolean.TRUE.equals(status.opt("workerActive"));
        } catch (org.json.JSONException invalid) {
            return false;
        }
    }
}
