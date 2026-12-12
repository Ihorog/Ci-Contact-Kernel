package ua.cimeika.cipoint;

import static org.junit.Assert.*;

import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.UUID;

@RunWith(AndroidJUnit4.class)
public class CiOperationRegistryTest {
    private Context context;
    private CiOperationRegistry registry;
    private String databaseName;

    @Before public void setUp() {
        context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        databaseName = "ci_operation_registry_test_" + UUID.randomUUID() + ".db";
        registry = new CiOperationRegistry(context, databaseName);
    }

    @After public void tearDown() { registry.close(); }

    private JSONObject response(String id) throws Exception {
        return new JSONObject().put("task", new JSONObject().put("id", id).put("state", "RUNNING"));
    }

    @Test public void conflictingConcurrentBindingsAreNotAcknowledgedOrOverwritten() throws Exception {
        String local = registry.begin("/ci/action", new JSONObject());
        CountDownLatch start = new CountDownLatch(1);
        ExecutorService pool = Executors.newFixedThreadPool(2);
        try {
            Future<JSONObject> first = pool.submit(() -> { start.await(); return registry.bindRuntime(local, response("task-a")); });
            Future<JSONObject> second = pool.submit(() -> { start.await(); return registry.bindRuntime(local, response("task-b")); });
            start.countDown();
            JSONObject a = first.get();
            JSONObject b = second.get();
            assertTrue((a.length() == 0) != (b.length() == 0));
            String stored = registry.runtimeBinding(local).optString("operation_id");
            assertTrue(stored.equals("task-a") || stored.equals("task-b"));
            assertTrue(registry.hasRuntimeConflict(local));
            registry.finishCloudDispatch(local, true);
            assertTrue(registry.hasRuntimeConflict(local));
            assertEquals(0, registry.bindRuntime(local, response(stored)).length());
        } finally { pool.shutdownNow(); }
    }

    @Test public void unfinishedOperationSurvivesPruningAndReopen() throws Exception {
        String local = registry.begin("/ci/action", new JSONObject());
        registry.bindRuntime(local, response("task-pending"));
        for (int i = 0; i < 520; i++) registry.begin("/ci/context", new JSONObject());
        registry.close();
        registry = new CiOperationRegistry(context, databaseName);
        assertEquals("task-pending", registry.runtimeBinding(local).optString("operation_id"));
    }

    @Test public void ambiguousDispatchCannotBeRepeatedAfterRestart() throws Exception {
        String local = registry.begin("/ci/action", new JSONObject());
        assertTrue(registry.beginCloudDispatch(local));
        assertFalse(registry.beginCloudDispatch(local));
        registry.finishCloudDispatch(local, false);
        registry.close();
        registry = new CiOperationRegistry(context, databaseName);
        assertFalse(registry.beginCloudDispatch(local));
        assertFalse(registry.pendingCloudSync(16, "").contains(local));
        assertEquals(1, registry.status().optInt("cloud_uncertain"));
    }

    @Test public void historyOmitsRuntimePayloadAndIncompleteBindingIsRejected() throws Exception {
        String local = registry.begin("/ci/action", new JSONObject());
        registry.finish(local, true, "test", new JSONObject());
        JSONObject response = response("task-safe");
        response.put("private_payload", "must-not-appear-in-history");
        registry.bindRuntime(local, response);
        assertEquals(0, registry.bindRuntime(local,
                new JSONObject().put("task", new JSONObject().put("state", "COMPLETED"))).length());
        assertEquals("task-safe", registry.runtimeBinding(local).optString("operation_id"));
        JSONObject row = registry.recentHistory(1, "").getJSONObject(0);
        assertEquals("task-safe", row.optString("runtime_operation_id"));
        assertFalse(row.toString().contains("must-not-appear-in-history"));
    }

    @Test public void ownerQueueAndLargeResultSurviveRestart() throws Exception {
        String first = registry.begin("/ci/contact", new JSONObject(), "owner", "first");
        String second = registry.begin("/ci/contact", new JSONObject(), "owner", "second");
        JSONObject core = response("task-b");
        core.getJSONObject("task").put("result", new JSONObject().put("message", "recorded"))
                .put("padding", new String(new char[20000]).replace((char) 0, 'x'));
        registry.bindRuntime(second, core);
        registry.markPointRead(second, "owner", "task-b");
        registry.close();
        registry = new CiOperationRegistry(context, databaseName);
        assertEquals(first, registry.latestPoint("owner"));
        assertFalse(registry.pendingCloudSync(16, "").contains(first));
        assertEquals("recorded", registry.runtimeBinding(second).getJSONObject("payload")
                .getJSONObject("task").getJSONObject("result").getString("message"));
    }

    @Test public void lateReceiptCannotRegressConfirmationOrVerifiedResult() throws Exception {
        String id = registry.begin("/ci/action", new JSONObject());
        JSONObject core = response("task");
        JSONObject task = core.getJSONObject("task");
        task.put("state", "WAITING_APPROVAL");
        JSONObject waiting = registry.bindRuntime(id, core);
        assertTrue(CiOverlayPhase.approvalMatches(id, waiting.getString("local_operation_id"), waiting.getString("state")));
        assertEquals("WAITING_APPROVAL", registry.bindRuntime(id, response("task")).getString("state"));
        task.put("state", "COMPLETED").put("verification", new JSONObject().put("status", "verified"))
                .put("result", new JSONObject().put("message", "done"));
        registry.bindRuntime(id, core);
        JSONObject saved = registry.bindRuntime(id, response("task"));
        assertEquals("COMPLETED", saved.getString("state"));
        assertTrue(saved.getBoolean("verified"));
        assertEquals("done", CiOverlayService.normalizeRuntimeResult(saved.getJSONObject("payload")
                .getJSONObject("task").getJSONObject("result")).getString("answer"));
    }

    @Test public void runtimeMessageCanBeRenderedWithoutAlteringEvidence() throws Exception {
        JSONObject original = new JSONObject().put("outcome", "ok").put("message", "Завершено");
        JSONObject projection = CiOverlayService.normalizeRuntimeResult(original);
        assertEquals("Завершено", projection.optString("answer"));
        assertFalse(original.has("answer"));
    }

    @Test public void offlineReplayKeepsEvidenceAndLabelsItsAgeAndStatus() throws Exception {
        JSONObject original = new JSONObject().put("answer", "Збережено")
                .put("evidence", new JSONObject().put("verified", false));
        JSONObject display = CiOverlayService.labelOfflineResult(original, true);
        assertTrue(display.optString("display_prefix").contains("попередній результат"));
        assertTrue(display.optString("display_prefix").contains("не підтверджено"));
        assertFalse(original.has("display_prefix"));
        assertFalse(display.getJSONObject("evidence").getBoolean("verified"));
    }
}
