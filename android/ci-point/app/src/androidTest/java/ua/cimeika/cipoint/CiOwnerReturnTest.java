package ua.cimeika.cipoint;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.util.UUID;

@RunWith(AndroidJUnit4.class)
public final class CiOwnerReturnTest {
    @Test public void expiredSessionResumesSameLocalOperationWithRotatedToken() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String scope = UUID.randomUUID().toString();
        Context isolated = new ContextWrapper(app) {
            @Override public SharedPreferences getSharedPreferences(String name, int mode) {
                return app.getSharedPreferences(scope + name, mode);
            }
        };
        String database = scope + ".db";
        class Endpoint implements CiOwnerSession.Transport {
            int refreshed;
            String original;
            int inserts;
            boolean readExpired;
            JSONObject saved;
            @Override public JSONObject post(String url, JSONObject body, String token) throws Exception {
                if (url.endsWith("grant_type=password") || url.endsWith("grant_type=refresh_token")) {
                    assertEquals("", token);
                    if (url.endsWith("refresh_token")) {
                        assertEquals("first-refresh", body.getString("refresh_token"));
                        refreshed++;
                    }
                    return new JSONObject().put("user", new JSONObject().put("id", "owner"))
                            .put("expires_in", 3600).put("access_token", refreshed == 0 ? "first" : "second")
                            .put("refresh_token", refreshed == 0 ? "first-refresh" : "rotated-refresh");
                }
                assertEquals(CiOwnerSession.CONTACT, url);
                String id = body.getString("operationId");
                if (original == null) original = id;
                assertEquals(original, id);
                if (body.getString("mode").equals("point.read") && !readExpired) {
                    readExpired = true;
                    throw new CiOwnerSession.HttpError(401);
                }
                assertEquals(readExpired ? "second" : "first", token);
                if (saved == null) {
                    assertEquals("point.contact", body.getString("mode"));
                    saved = new JSONObject().put("id", "runtime-" + ++inserts).put("signalId", id)
                            .put("status", "COMPLETED").put("verification", new JSONObject().put("status", "verified"))
                            .put("result", new JSONObject().put("message", "original result"));
                }
                return new JSONObject().put("operationId", id).put("core", new JSONObject().put("task", saved));
            }
        }
        Endpoint endpoint = new Endpoint();
        try (CiOperationRegistry registry = new CiOperationRegistry(app, database)) {
            CiOwnerSession session = new CiOwnerSession(isolated, endpoint);
            session.signIn("fixture@example.test", "fixture");
            String id = registry.begin("/ci/action", new JSONObject(), session.owner(), "remember");
            JSONObject first = session.request("owner", "point.contact", id, "remember");
            registry.bindRuntime(id, first);
            session = new CiOwnerSession(isolated, endpoint);
            JSONObject read = session.request("owner", "point.read", id, null);
            JSONObject binding = registry.bindRuntime(id, read);
            assertEquals(id, binding.getString("local_operation_id"));
            assertTrue(binding.getBoolean("verified"));
            assertEquals("original result", CiOverlayService.normalizeRuntimeResult(read.getJSONObject("task")
                    .getJSONObject("result")).getString("answer"));
            JSONObject repeated = session.request("owner", "point.contact", id, "remember");
            assertEquals(first.toString(), repeated.toString());
            assertEquals(1, endpoint.refreshed);
            assertEquals(1, endpoint.inserts);
            assertEquals("", registry.pointIntent(id, "other"));
        } finally {
            app.deleteDatabase(database);
            app.deleteSharedPreferences(scope + "ci.owner.session.v1");
        }
    }
}
