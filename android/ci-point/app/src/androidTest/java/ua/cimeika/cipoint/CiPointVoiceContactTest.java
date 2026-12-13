package ua.cimeika.cipoint;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.Context;
import android.content.ContextWrapper;
import android.content.SharedPreferences;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

@RunWith(AndroidJUnit4.class)
public final class CiPointVoiceContactTest {
    @Test public void voiceHandoffUsesOnlyThePublicVoiceLink() {
        List<android.content.Intent> attempts = new ArrayList<>();
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Context isolated = new ContextWrapper(app) {
            @Override public Context getApplicationContext() { return this; }
            @Override public void startActivity(android.content.Intent intent) {
                attempts.add(intent);
                if (intent.getPackage() != null && attempts.size() == 1)
                    throw new android.content.ActivityNotFoundException();
            }
        };
        ChatGptAndroidAdapter adapter = new ChatGptAndroidAdapter(isolated);
        assertEquals("accepted_web", adapter.openVoice());
        assertEquals(2, attempts.size());
        assertEquals("accepted_app", adapter.openVoice());
        assertEquals(3, attempts.size());
        assertEquals("com.openai.chatgpt", attempts.get(2).getPackage());
        assertEquals("com.openai.chatgpt", attempts.get(0).getPackage());
        assertNull(attempts.get(1).getPackage());
        for (android.content.Intent intent : attempts) {
            assertEquals(android.content.Intent.ACTION_VIEW, intent.getAction());
            assertEquals("https://chatgpt.com/?mode=voice", intent.getDataString());
            assertNull(intent.getExtras());
            assertNull(intent.getClipData());
            assertTrue((intent.getFlags() & android.content.Intent.FLAG_ACTIVITY_NEW_TASK) != 0);
            assertEquals(0, intent.getFlags() & android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP);
        }
    }

    @Test public void absentContactIsNotPresentedAsAnAnswer() throws Exception {
        JSONObject status = CiContactPresentation.status(CiContactPresentation.NO_LINK);
        assertEquals(CiContactPresentation.NO_LINK, status.getString("contact_status"));
        assertFalse(status.has("answer"));
        assertFalse(CiContactPresentation.presentedAsAnswer(status));
        assertFalse(CiContactPresentation.speakableAnswer(status));
        String raw = status.toString();
        for (String canned : new String[] {
                "Готово.",
                "Не маю зв'язку з Сі. Спробуй ще раз.",
                "Потрібне твоє підтвердження.",
                "Відкриваю GPT."
        }) {
            assertFalse(raw.contains(canned));
        }
        JSONObject unverified = new JSONObject().put("answer", "Готово.");
        assertTrue(CiContactPresentation.presentedAsAnswer(unverified));
        assertFalse(CiContactPresentation.speakableAnswer(unverified));
    }

    @Test public void bareTapAndVoiceShareOneContactOperation() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String scope = UUID.randomUUID().toString();
        Context isolated = new ContextWrapper(app) {
            @Override public SharedPreferences getSharedPreferences(String name, int mode) {
                return app.getSharedPreferences(scope + name, mode);
            }
        };
        String database = scope + ".db";
        List<String> modes = new ArrayList<>();
        List<String> intents = new ArrayList<>();
        List<String> ids = new ArrayList<>();
        class Endpoint implements CiOwnerSession.Transport {
            String current;
            @Override public JSONObject post(String url, JSONObject body, String token) throws Exception {
                assertFalse(url.contains("/ci/intent"));
                if (url.contains("grant_type=password")) {
                    return new JSONObject().put("user", new JSONObject().put("id", "owner"))
                            .put("expires_in", 3600).put("access_token", "token")
                            .put("refresh_token", "refresh");
                }
                String mode = body.getString("mode");
                String id = body.getString("operationId");
                modes.add(mode);
                if ("point.contact".equals(mode)) {
                    current = id;
                    ids.add(id);
                    intents.add(body.getJSONObject("point").getString("intent"));
                } else {
                    assertEquals(current, id);
                }
                return new JSONObject().put("operationId", id).put("core", new JSONObject().put("task",
                        new JSONObject().put("id", "runtime-" + id).put("signalId", id)
                                .put("status", "COMPLETED")
                                .put("verification", new JSONObject().put("status", "verified"))
                                .put("result", new JSONObject().put("message", "live"))));
            }
        }
        try (CiOperationRegistry registry = new CiOperationRegistry(app, database)) {
            CiOwnerSession session = new CiOwnerSession(isolated, new Endpoint());
            session.signIn("fixture@example.test", "fixture");
            CiContextClient client = new CiContextClient(app, session, registry);
            try {
                AtomicReference<JSONObject> first = new AtomicReference<>();
                AtomicReference<JSONObject> second = new AtomicReference<>();
                awaitContact(client, "", first);
                awaitContact(client, "яка година", second);
                assertEquals("контакт", intents.get(0));
                assertEquals("яка година", intents.get(1));
                assertEquals(Arrays.asList("point.contact", "point.read", "point.contact", "point.read"), modes);
                assertEquals(ids.get(0), first.get().getString("local_operation_id"));
                assertEquals(ids.get(1), second.get().getString("local_operation_id"));
                assertFalse(ids.get(0).equals(ids.get(1)));
                assertTrue(first.get().getBoolean("verified"));
                assertEquals("live", CiOverlayService.normalizeRuntimeResult(
                        first.get().getJSONObject("payload").getJSONObject("task").getJSONObject("result"))
                        .getString("answer"));
            } finally {
                client.close();
            }
        } finally {
            app.deleteDatabase(database);
        }
    }

    @Test public void unsignedContactDoesNotInventAnAnswer() throws Exception {
        Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
        String scope = UUID.randomUUID().toString();
        Context isolated = new ContextWrapper(app) {
            @Override public SharedPreferences getSharedPreferences(String name, int mode) {
                return app.getSharedPreferences(scope + name, mode);
            }
        };
        String database = scope + ".db";
        CiOwnerSession.Transport transport = (url, body, token) -> {
            fail("unsigned contact must not call a live endpoint");
            return null;
        };
        try (CiOperationRegistry registry = new CiOperationRegistry(app, database)) {
            CiContextClient client = new CiContextClient(
                    app, new CiOwnerSession(isolated, transport), registry);
            try {
                CountDownLatch latch = new CountDownLatch(1);
                AtomicReference<String> error = new AtomicReference<>();
                client.contact("привіт", new JSONObject(), new CiContextProvider.Callback() {
                    @Override public void onSuccess(JSONObject payload) {
                        fail("local payload presented as contact");
                        latch.countDown();
                    }
                    @Override public void onError(String value) {
                        error.set(value);
                        latch.countDown();
                    }
                    @Override public void onRuntimeState(JSONObject binding) {
                        fail("unsigned contact has no runtime binding");
                    }
                });
                assertTrue(latch.await(5, TimeUnit.SECONDS));
                assertEquals("no_live_contact", error.get());
                JSONObject status = registry.status();
                assertEquals(1, status.getInt("total"));
                assertEquals(0, status.getInt("runtime_bound"));
            } finally {
                client.close();
            }
        } finally {
            app.deleteDatabase(database);
        }
    }

    private static void awaitContact(
            CiContextClient client,
            String utterance,
            AtomicReference<JSONObject> binding) throws Exception {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> error = new AtomicReference<>();
        client.contact(utterance, new JSONObject(), new CiContextProvider.Callback() {
            @Override public void onSuccess(JSONObject payload) {
                error.set("success");
                latch.countDown();
            }
            @Override public void onError(String value) {
                error.set(value);
                latch.countDown();
            }
            @Override public void onRuntimeState(JSONObject value) {
                binding.set(value);
                latch.countDown();
            }
        });
        assertTrue(latch.await(5, TimeUnit.SECONDS));
        assertNull(error.get());
        assertTrue(binding.get() != null);
    }
}
