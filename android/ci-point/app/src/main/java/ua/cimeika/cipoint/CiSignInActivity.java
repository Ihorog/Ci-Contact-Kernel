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
        if (!CiEmailOtp.enabled() || !new CiOwnerSession(this).owner().isEmpty()) { finish(); return; }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        setTitle("Ci · Вхід власника");
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        int inset = Math.round(20 * getResources().getDisplayMetrics().density);
        form.setPadding(inset, inset, inset, inset);
        EditText email = new EditText(this);
        email.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        email.setSingleLine(); email.setHint("Електронна пошта");
        TextView status = new TextView(this);
        CiOwnerSession session = new CiOwnerSession(this);
        CiEmailOtp otp = session.recovery();
        EditText code = new EditText(this);
        code.setSingleLine();
        code.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_VARIATION_PASSWORD);
        code.setHint("Одноразовий код із листа");
        code.setSaveEnabled(false);
        code.setImportantForAutofill(android.view.View.IMPORTANT_FOR_AUTOFILL_NO);
        Button send = new Button(this);
        send.setText("Отримати код один раз");
        Button verify = new Button(this);
        verify.setText("Підтвердити код");
        TextView intro = new TextView(this);
        intro.setText("Для цієї збірки потрібен окремий вхід. Кнопка надішле новий лист. Введіть код лише тут.");
        form.addView(intro);
        form.addView(email);
        if (CiEmailOtp.enabled()) {
            form.addView(send); form.addView(code); form.addView(verify);
        }
        form.addView(status);
        android.widget.ScrollView scroll = new android.widget.ScrollView(this);
        scroll.addView(form);
        setContentView(scroll);

        class Actions {
            void controls(boolean busy) {
                email.setEnabled(!busy);
                send.setEnabled(!busy && !otp.requested());
                code.setEnabled(!busy && otp.requested());
                verify.setEnabled(!busy && otp.requested());
            }

            void start(Button action) {
                String address = email.getText().toString();
                String secret = action == verify ? code.getText().toString().trim() : "";
                code.setText("");
                controls(true);
                status.setText("Зачекайте…");
                new Thread(() -> {
                    try {
                        if (action == send) otp.request(address);
                        else if (action == verify) otp.verify(address, secret);
                        runOnUiThread(() -> {
                            if (isDestroyed() || isFinishing()) return;
                            if (action == send) {
                                controls(false);
                                status.setText("Запит прийнято. Введіть код із листа.");
                                code.requestFocus();
                            } else {
                                android.widget.Toast.makeText(CiSignInActivity.this, "Вхід підтверджено",
                                        android.widget.Toast.LENGTH_SHORT).show();
                                finish();
                            }
                        });
                    } catch (Exception e) {
                        runOnUiThread(() -> {
                            if (isDestroyed() || isFinishing()) return;
                            controls(false);
                            status.setText(action == send && otp.requested()
                                    ? "Доставку не підтверджено. Повторного запиту не буде."
                                    : "Вхід не підтверджено. Перевірте дані та з’єднання.");
                        });
                    }
                }, "ci-owner-login").start();
            }
        }
        Actions actions = new Actions();
        actions.controls(false);
        if (CiEmailOtp.enabled() && otp.requested()) status.setText("Код уже запитано. Введіть пошту й код.");
        send.setOnClickListener(v -> actions.start(send));
        verify.setOnClickListener(v -> actions.start(verify));
    }
}
