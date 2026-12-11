package ua.cimeika.cipoint;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Offline phone fixture for the PR web document. The overlay, journal and web return are the app's. */
public final class CiFieldLauncher extends Activity {
    private static final int OVERLAY = 1;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (Settings.canDrawOverlays(this)) startCheck();
        else if (saved == null) startActivityForResult(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:" + getPackageName())), OVERLAY);
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == OVERLAY && Settings.canDrawOverlays(this)) startCheck();
        else finish();
    }

    private void startCheck() {
        try (CiOperationRegistry journal = new CiOperationRegistry(this)) {
            String ready = journal.webId("ready");
            String pending = journal.webId("pending");
            if (ready.isEmpty() && pending.isEmpty()) {
                JSONObject request = new JSONObject().put("source", "phone-fixture")
                        .put("intent", "Вибрати тестовий запис");
                String id = journal.begin("/ci/action", request);
                JSONObject answer = new JSONObject().put("action", "answer")
                        .put("query", "Вибрати тестовий запис")
                        .put("projection", new JSONObject().put("items", new JSONArray()
                                .put("Перший").put("Другий").put("Третій").put("Четвертий")))
                        .put("evidence", new JSONObject().put("source", "phone-fixture").put("operation_id", id));
                journal.finish(id, true, "phone-fixture", new JSONObject().put("result", answer));
                if (!journal.prepareWeb(id, answer)) throw new IllegalStateException("prepare");
                Log.i("CiPointField", "prepared " + id);
            }
            startForegroundService(new Intent(this, CiOverlayService.class).setAction(CiOverlayService.ACTION_SHOW));
            Toast.makeText(this, "Торкніться плаваючої точки Ci", Toast.LENGTH_LONG).show();
        } catch (JSONException | IllegalStateException e) {
            Toast.makeText(this, "Не вдалося підготувати тестову дію", Toast.LENGTH_LONG).show();
        }
        finish();
    }
}
