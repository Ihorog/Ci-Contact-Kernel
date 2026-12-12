package ua.cimeika.cipoint;

import static org.junit.Assert.*;
import static org.junit.Assume.assumeTrue;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.net.URL;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public final class CiOwnerLocalStackTest {
    @Test public void renewedSessionReturnsCommittedResultToOriginalPoint() throws Exception {
        String anon = InstrumentationRegistry.getArguments().getString("pointLocalAnon", "");
        assumeTrue("Local Supabase fixture is required", !anon.isEmpty());
        String base = "http://127.0.0.1:54321";
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String scope = UUID.randomUUID().toString();
        Context isolated = new ContextWrapper(app) {
            @Override public SharedPreferences getSharedPreferences(String name, int mode) {
                return app.getSharedPreferences(scope + name, mode);
            }
        };
        JSONObject login = new JSONObject().put("email", scope + "@example.test").put("password", UUID.randomUUID().toString());
        CiOwnerSession.send(new URL(base + "/auth/v1/signup"), login, "", anon);
        class LocalStack implements CiOwnerSession.Transport {
            long expires;
            int rotations;
            @Override public JSONObject post(String url, JSONObject body, String token) throws Exception {
                boolean auth = !url.equals(CiOwnerSession.CONTACT);
                String path = auth ? new URL(url).getFile() : "/functions/v1/ci-link";
                JSONObject response = CiOwnerSession.send(new URL(base + path), body, token, anon);
                if (auth) {
                    expires = response.getLong("expires_at");
                    if (url.endsWith("refresh_token")) rotations++;
                }
                return response;
            }
        }
        LocalStack stack = new LocalStack();
        CiOwnerSession session = new CiOwnerSession(isolated, stack);
        String db = scope + ".db";
        CiOperationRegistry registry = new CiOperationRegistry(app, db);
        CiContextClient client = new CiContextClient(app, session, registry);
        try {
            session.signIn(login.getString("email"), login.getString("password"));
            String owner = session.owner();
            String intent = "remember this Android test event";
            AtomicReference<JSONObject> first = new AtomicReference<>();
            CountDownLatch sent = new CountDownLatch(1);
            CiContextCard card = CiContextCard.from(new JSONObject().put("id", "current")
                    .put("context", new JSONObject().put("intent", intent))
                    .put("routing", new JSONObject().put("action", "resolve_intent")));
            client.execute(card, new JSONObject(), new CiContextProvider.Callback() {
                public void onSuccess(JSONObject ignored) { }
                public void onError(String error) { sent.countDown(); }
                public void onRuntimeState(JSONObject binding) { first.set(binding); sent.countDown(); }
            });
            assertTrue(sent.await(40, TimeUnit.SECONDS));
            assertNotNull(first.get());
            String id = first.get().getString("local_operation_id");
            JSONObject initial = first.get().getJSONObject("payload");
            String runtime = initial.getJSONObject("task").getString("id");
            int before = stack.rotations;
            long delay = Math.max(0L, stack.expires * 1000 - System.currentTimeMillis() + 1500);
            assertTrue("Local Auth must issue a short-lived token", delay < 70000);
            Thread.sleep(delay);
            AtomicReference<JSONObject> returned = new AtomicReference<>();
            CountDownLatch done = new CountDownLatch(1);
            client.resumePoint("", false, new CiContextProvider.Callback() {
                public void onSuccess(JSONObject ignored) { }
                public void onError(String error) { done.countDown(); }
                public void onRuntimeState(JSONObject binding) { returned.set(binding); done.countDown(); }
            });
            assertTrue(done.await(40, TimeUnit.SECONDS));
            JSONObject binding = returned.get();
            assertNotNull(binding);
            assertEquals(before + 1, stack.rotations);
            assertEquals(owner, session.owner());
            assertEquals(id, binding.getString("local_operation_id"));
            assertEquals(runtime, binding.getString("operation_id"));
            assertTrue(binding.getBoolean("verified"));
            JSONObject result = binding.getJSONObject("payload").getJSONObject("task").getJSONObject("result");
            assertEquals(initial.getJSONObject("task").getJSONObject("result").getString("message"),
                    CiOverlayService.normalizeRuntimeResult(result).getString("answer"));
            JSONObject replay = session.request(owner, "point.contact", id, intent);
            assertEquals(runtime, replay.getJSONObject("task").getString("id"));
            assertEquals(id, replay.getJSONObject("task").getString("signalId"));
        } finally {
            client.close();
            app.deleteDatabase(db);
            app.deleteSharedPreferences(scope + "ci.owner.session.v1");
        }
    }
}
