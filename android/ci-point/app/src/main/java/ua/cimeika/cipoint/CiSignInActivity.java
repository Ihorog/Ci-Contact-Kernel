package ua.cimeika.cipoint;

import android.app.Activity;
import android.os.Bundle;
import android.text.InputType;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

public final class CiSignInActivity extends Activity {
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        if (!CiOwnerSession.enabled()) { finish(); return; }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        setTitle("Ci · Вхід власника");
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        int inset = Math.round(20 * getResources().getDisplayMetrics().density);
        form.setPadding(inset, inset, inset, inset);
        EditText email = new EditText(this);
        email.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        email.setSingleLine(); email.setHint("Електронна пошта");
        EditText password = new EditText(this);
        password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        password.setSingleLine(); password.setHint("Пароль чинного облікового запису");
        password.setSaveEnabled(false);
        Button login = new Button(this);
        login.setText("Увійти");
        TextView status = new TextView(this);
        form.addView(email); form.addView(password); form.addView(login); form.addView(status);
        setContentView(form);
        login.setOnClickListener(v -> {
            String address = email.getText().toString();
            String secret = password.getText().toString();
            password.setText("");
            login.setEnabled(false);
            new Thread(() -> {
                try {
                    new CiOwnerSession(this).signIn(address, secret);
                    runOnUiThread(() -> { android.widget.Toast.makeText(this, "Вхід підтверджено", android.widget.Toast.LENGTH_SHORT).show(); finish(); });
                } catch (Exception e) {
                    runOnUiThread(() -> { login.setEnabled(true); status.setText("Вхід не підтверджено. Перевірте обліковий запис і з’єднання."); });
                }
            }, "ci-owner-login").start();
        });
    }
}
