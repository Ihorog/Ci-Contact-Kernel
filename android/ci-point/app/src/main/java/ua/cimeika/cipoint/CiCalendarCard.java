package ua.cimeika.cipoint;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;

final class CiCalendarCard {
    private static final int MAX_BYTES = 262144;

    static final class Event {
        final LocalDate day;
        final String title;

        Event(LocalDate day, String title) {
            this.day = day;
            this.title = title;
        }
    }

    static List<Event> read(InputStream input, LocalDate today) throws IOException {
        if (input == null) throw new IOException("Не вдалося відкрити файл.");
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        int n;
        while ((n = input.read(chunk)) != -1) {
            if (bytes.size() + n > MAX_BYTES) throw new IOException("Файл .ics завеликий.");
            bytes.write(chunk, 0, n);
        }

        String[] lines = new String(bytes.toByteArray(), StandardCharsets.UTF_8)
                .replaceFirst("^\uFEFF", "").replaceAll("\\r?\\n[ \\t]", "").trim().split("\\r?\\n");
        if (!"BEGIN:VCALENDAR".equalsIgnoreCase(lines[0])
                || !"END:VCALENDAR".equalsIgnoreCase(lines[lines.length - 1])) {
            throw new IOException("Вибери файл календаря .ics.");
        }
        List<Event> events = new ArrayList<>();
        ArrayDeque<String> stack = new ArrayDeque<>();
        LocalDate day = null;
        String title = "";
        boolean skip = false;
        boolean sawStart = false;
        for (String line : lines) {
            int colon = line.indexOf(':');
            if (colon < 0) continue;
            String property = line.substring(0, colon).toUpperCase(Locale.ROOT);
            String value = line.substring(colon + 1);
            if ("BEGIN".equals(property)) {
                String type = value.toUpperCase(Locale.ROOT);
                if ("VEVENT".equals(type) && stack.size() == 1 && "VCALENDAR".equals(stack.peek())) {
                    day = null;
                    title = "";
                    skip = false;
                    sawStart = false;
                }
                stack.push(type);
            } else if ("END".equals(property)) {
                if (stack.isEmpty() || !stack.peek().equalsIgnoreCase(value)) {
                    throw new IOException("Пошкоджена структура календаря.");
                }
                if (stack.size() == 2 && "VEVENT".equals(stack.peek()) && !skip
                        && day != null && !day.isBefore(today) && !title.isEmpty()) {
                    if (events.size() == 200) throw new IOException("Забагато подій у файлі.");
                    events.add(new Event(day, title));
                }
                stack.pop();
            } else if (stack.size() == 2 && "VEVENT".equals(stack.peek())) {
                String key = property.split(";", 2)[0];
                if ("DTSTART".equals(key)) {
                    if (sawStart) skip = true;
                    sawStart = true;
                    if (value.matches("[0-9]{8}") && ("DTSTART".equals(property) || "DTSTART;VALUE=DATE".equals(property))) {
                        try { day = LocalDate.parse(value, DateTimeFormatter.BASIC_ISO_DATE); }
                        catch (java.time.DateTimeException ignored) { skip = true; }
                    }
                } else if ("SUMMARY".equals(key)) {
                    title = value.replaceAll("\\\\[nN]", " ").replace("\\,", ",").replace("\\;", ";").trim();
                    if (title.length() > 160) title = title.substring(0, 160);
                } else if ("RRULE".equals(key) || "RDATE".equals(key) || "RECURRENCE-ID".equals(key)
                        || ("STATUS".equals(key) && "CANCELLED".equalsIgnoreCase(value))) {
                    skip = true;
                }
            }
        }
        if (!stack.isEmpty()) throw new IOException("Пошкоджена структура календаря.");
        events.sort(Comparator.comparing(e -> e.day));
        return events;
    }

    static String svg(String name, LocalDate day) {
        String safe = name.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace("\"", "&quot;").replace("'", "&apos;");
        int size = Math.min(56, 760 / Math.max(1, name.codePointCount(0, name.length())));
        return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1080 720\">"
                + "<defs><linearGradient id=\"b\" x2=\"100%\" y2=\"100%\"><stop stop-color=\"#c7e5ff\"/>"
                + "<stop offset=\"1\" stop-color=\"#ffe8b0\"/></linearGradient></defs>"
                + "<rect width=\"1080\" height=\"720\" fill=\"url(#b)\"/>"
                + "<rect x=\"64\" y=\"64\" width=\"952\" height=\"592\" rx=\"44\" fill=\"#fff\" fill-opacity=\".68\"/>"
                + "<g fill=\"#173158\" font-family=\"sans-serif\" text-anchor=\"middle\">"
                + "<text x=\"540\" y=\"260\" font-size=\"56\">З днем народження!</text>"
                + "<text x=\"540\" y=\"355\" font-size=\"" + size + "\">" + safe + "</text>"
                + "<text x=\"540\" y=\"440\" font-size=\"31\">Радості, тепла й гарних моментів!</text>"
                + "<text x=\"540\" y=\"510\" font-size=\"24\">" + day + "</text></g></svg>";
    }
}
