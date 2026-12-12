package ua.cimeika.cipoint;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;

/** Persisted across reboot. Downloads run under a job, outside receiver deadlines. */
public final class CiUpdateScheduler extends JobService {
    private static final int JOB_ID = 7;
    private CiUpdateManager running;

    static void schedule(Context context) {
        if (!"ua.cimeika.ci".equals(context.getPackageName())) return;
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null || scheduler.getPendingJob(JOB_ID) != null) return;
        scheduler.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(context, CiUpdateScheduler.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .setPeriodic(6L * 60 * 60 * 1000)
                .build());
    }

    @Override public boolean onStartJob(JobParameters params) {
        if (!"ua.cimeika.ci".equals(getPackageName())) return false;
        CiUpdateManager manager = new CiUpdateManager(this, null);
        running = manager;
        manager.checkNow(() -> new android.os.Handler(getMainLooper()).post(() -> {
            if (running != manager) return;
            running = null;
            manager.close();
            jobFinished(params, false);
        }));
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        if (running != null) running.close();
        running = null;
        return true;
    }
}
