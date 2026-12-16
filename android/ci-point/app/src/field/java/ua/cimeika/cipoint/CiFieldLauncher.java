package ua.cimeika.cipoint;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Offline operator. Synthetic fixture is opt-in for the existing emulator test only. */
public final class CiFieldLauncher extends Activity {
    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (!Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "Ci · чинний доступ поверх екрана відсутній", Toast.LENGTH_LONG).show();
            finish();
        } else if (getIntent().getBooleanExtra("ci_test_fixture", false)) startCheck();
        else {
            startForegroundService(new Intent(this, CiOverlayService.class).setAction(CiOverlayService.ACTION_SHOW));
            finish();
        }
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
