package ua.cimeika.cipoint;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;

/** Resumes a verified APK install after the unknown-sources permission returns. */
public final class CiInstallPermissionActivity extends Activity {
    private static final int REQUEST = 1;
    private boolean asked;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (canInstall()) {
            continueInstall();
            return;
        }
        asked = true;
        startActivityForResult(new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + getPackageName())
        ), REQUEST);
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == REQUEST && canInstall()) continueInstall();
        else finish();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (asked && canInstall()) continueInstall();
    }

    private boolean canInstall() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || getPackageManager().canRequestPackageInstalls();
    }

    private void continueInstall() {
        if (isFinishing()) return;
        asked = false;
        startService(new Intent(this, CiOverlayService.class)
                .setAction(CiOverlayService.ACTION_INSTALL_UPDATE));
        finish();
    }
}
