package ua.cimeika.cipoint;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.text.InputFilter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.util.List;

public final class CiCalendarCardActivity extends Activity {
    private static final int OPEN_CALENDAR = 301;
    private static final int SAVE_SVG = 302;
    private static final Uri DOWNLOADS = Uri.parse("content://com.android.providers.downloads.documents/root/downloads");
    private EditText name;
    private TextView status;
    private TextView preview;
    private Button export;
    private SharedPreferences store;
    private LocalDate selectedDay;
    private String preparedSvg;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        store = getSharedPreferences("preview-calendar-card", MODE_PRIVATE);
        ScrollView scroll = new ScrollView(this);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        int pad = Math.round(20 * getResources().getDisplayMetrics().density);
        body.setPadding(pad, pad, pad, pad);
        scroll.addView(body);
        TextView title = new TextView(this);
        title.setTextSize(26);
        title.setText("Сі · Листівка");
        body.addView(title);
        TextView intro = new TextView(this);
        intro.setText("Вибери майбутню одноразову подію на весь день з файла .ics. Файл читається тільки на пристрої.");
        body.addView(intro);
        button(body, "Вибрати файл .ics", this::openCalendar);
        name = new EditText(this);
        name.setSingleLine(true);
        name.setHint("Ім’я для привітання");
        name.setFilters(new InputFilter[]{new InputFilter.LengthFilter(64)});
        body.addView(name);
        button(body, "Підготувати листівку", this::prepare);
        status = new TextView(this);
        status.setAccessibilityLiveRegion(TextView.ACCESSIBILITY_LIVE_REGION_POLITE);
        body.addView(status);
        preview = new TextView(this);
        preview.setTextSize(19);
        body.addView(preview);
        export = button(body, "Зберегти SVG", this::saveSvg);
        button(body, "Видалити локальну листівку", this::clear);
        setContentView(scroll);
        if (state != null && state.containsKey("selectedDay")) {
            selectedDay = LocalDate.parse(state.getString("selectedDay"));
        }
        restore();
    }

    private Button button(LinearLayout parent, String label, Runnable run) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setOnClickListener(v -> run.run());
        parent.addView(button);
        return button;
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (selectedDay != null) state.putString("selectedDay", selectedDay.toString());
    }

    private void openCalendar() {
        Intent open = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
        open.putExtra(DocumentsContract.EXTRA_INITIAL_URI, DOWNLOADS);
        try { startActivityForResult(open, OPEN_CALENDAR); }
        catch (android.content.ActivityNotFoundException e) { status.setText("Системний вибір файлів недоступний."); }
    }

    private void saveSvg() {
        if (preparedSvg == null) return;
        Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE).setType("image/svg+xml");
        save.putExtra(Intent.EXTRA_TITLE, "ci-birthday-card.svg");
        save.putExtra(DocumentsContract.EXTRA_INITIAL_URI, DOWNLOADS);
        try { startActivityForResult(save, SAVE_SVG); }
        catch (android.content.ActivityNotFoundException e) { status.setText("Системне збереження файлів недоступне."); }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (result != RESULT_OK || data == null || data.getData() == null) return;
        Uri uri = data.getData();
        if (!"content".equals(uri.getScheme())) {
            status.setText("Непідтримуване джерело файла.");
            return;
        }
        if (request == OPEN_CALENDAR) {
            status.setText("Читаю події з файла…");
            new Thread(() -> {
                try (InputStream input = getContentResolver().openInputStream(uri)) {
                    List<CiCalendarCard.Event> events = CiCalendarCard.read(input, LocalDate.now());
                    runOnUiThread(() -> { if (!isFinishing() && !isDestroyed()) offer(events); });
                } catch (IOException | SecurityException e) {
                    runOnUiThread(() -> status.setText(e instanceof SecurityException
                            ? "Немає доступу до вибраного файла." : e.getMessage()));
                }
            }, "Ci-local-calendar").start();
        } else if (request == SAVE_SVG && preparedSvg != null) {
            try (OutputStream stream = getContentResolver().openOutputStream(uri, "wt")) {
                if (stream == null) throw new IOException();
                stream.write(preparedSvg.getBytes(StandardCharsets.UTF_8));
            } catch (IOException | SecurityException e) {
                status.setText("Не вдалося зберегти SVG.");
                return;
            }
            status.setText("SVG збережено.");
        }
    }

    private void offer(List<CiCalendarCard.Event> events) {
        if (events.isEmpty()) {
            status.setText("Немає майбутніх одноразових подій на весь день.");
            return;
        }
        String[] labels = new String[events.size()];
        for (int i = 0; i < labels.length; i++) {
            labels[i] = events.get(i).day + " · " + events.get(i).title;
        }
        new AlertDialog.Builder(this).setTitle("Вибери подію")
                .setItems(labels, (dialog, index) -> {
                    selectedDay = events.get(index).day;
                    status.setText("Дата події: " + selectedDay + ". Підтвердь ім’я для привітання.");
                }).setNegativeButton("Скасувати", null).show();
    }

    private void prepare() {
        String recipient = name.getText().toString().replaceAll("[\\p{Cntrl}\\uFFFE\\uFFFF]", " ").trim();
        if (selectedDay == null || selectedDay.isBefore(LocalDate.now())) {
            status.setText("Спершу вибери майбутню подію з файла .ics.");
        } else if (recipient.isEmpty()) {
            status.setText("Введи ім’я для привітання.");
        } else if (store.edit().putString("name", recipient).putString("day", selectedDay.toString()).commit()) {
            restore();
        } else {
            status.setText("Не вдалося зберегти локальну листівку.");
        }
    }

    private void restore() {
        preparedSvg = null;
        String recipient = store.getString("name", "");
        String day = store.getString("day", "");
        if (!recipient.isEmpty() && !day.isEmpty()) {
            LocalDate date = LocalDate.parse(day);
            if (!LocalDate.now().isAfter(date.plusDays(7))) {
                preparedSvg = CiCalendarCard.svg(recipient, date);
                preview.setText("З днем народження, " + recipient + "!\n" + date);
            }
        }
        export.setEnabled(preparedSvg != null);
        if (preparedSvg == null) preview.setText("");
        status.setText(preparedSvg == null ? "Поки немає готової листівки." : "Листівка готова локально.");
    }

    private void clear() {
        if (!store.edit().clear().commit()) {
            status.setText("Не вдалося видалити листівку.");
            return;
        }
        name.setText("");
        selectedDay = null;
        restore();
    }
}
