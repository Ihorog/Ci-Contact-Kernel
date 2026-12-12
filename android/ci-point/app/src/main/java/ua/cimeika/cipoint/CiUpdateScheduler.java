package ua.cimeika.cipoint;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;

/** Keeps the six-hour update check across process death and reboot. */
public final class CiUpdateScheduler extends BroadcastReceiver {
    static final String ACTION = "ua.cimeika.cipoint.UPDATE_CHECK";
    private static final long INTERVAL_MS = 6L * 60L * 60L * 1000L;

    static void schedule(Context context) {
        if (context == null || !"ua.cimeika.ci".equals(context.getPackageName())) return;
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarms == null) return;
        alarms.setInexactRepeating(
                AlarmManager.ELAPSED_REALTIME,
                SystemClock.elapsedRealtime() + INTERVAL_MS,
                INTERVAL_MS,
                pending(context)
        );
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent != null && Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            schedule(context);
        }
        if (!"ua.cimeika.ci".equals(context.getPackageName())) return;
        PendingResult pending = goAsync();
        CiUpdateManager manager = new CiUpdateManager(context, new CiUpdateManager.Callback() {
            @Override public void onUpdateReady(org.json.JSONObject update) { }
            @Override public void onUpdateState(String state, org.json.JSONObject evidence) { }
        });
        manager.checkNow(() -> {
            pending.finish();
            manager.close();
        });
    }

    private static PendingIntent pending(Context context) {
        Intent intent = new Intent(context, CiUpdateScheduler.class).setAction(ACTION);
        return PendingIntent.getBroadcast(
                context,
                7,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }
}
