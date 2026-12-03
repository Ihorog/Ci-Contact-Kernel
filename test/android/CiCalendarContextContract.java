package ua.cimeika.cipoint;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;

public final class CiCalendarContextContract {
    public static void main(String[] args) throws Exception {
        int count = 0;
        for (String line : Files.readAllLines(Path.of(args[0]))) {
            if (line.isBlank()) continue;
            String[] c = line.split("\\t");
            if (c.length != 7) throw new AssertionError(line);
            CiCalendarContext model = CiCalendarContext.derive(LocalDate.parse(c[1]),
                    c[2].equals("-") ? null : LocalDate.parse(c[2]),
                    Boolean.parseBoolean(c[3]), Boolean.parseBoolean(c[4]));
            String deadline = model.preparationDay == null ? "-" : model.preparationDay.toString();
            if (!model.next.name().equals(c[5]) || !deadline.equals(c[6])) {
                throw new AssertionError(c[0] + ": " + model.next + "/" + deadline);
            }
            count++;
        }
        if (count == 0) throw new AssertionError("no test vectors");
        System.out.println("CI_CALENDAR_CONTEXT_CONTRACT=PASS " + count);
    }
}
