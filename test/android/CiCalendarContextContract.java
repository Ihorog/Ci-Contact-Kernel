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
        if (args.length != 3) throw new AssertionError("missing annual fixtures");
        int annual = 0;
        for (String line : Files.readAllLines(Path.of(args[2]))) {
            if (line.isBlank()) continue;
            String[] c = line.split("\t", 2);
            try (var input = Files.newInputStream(Path.of(args[1]))) {
                String actual = CiCalendarCard.read(input, LocalDate.parse(c[0])).stream()
                        .map(e -> e.day + "=" + e.title).collect(java.util.stream.Collectors.joining("|"));
                if (!actual.equals(c[1])) throw new AssertionError(c[0] + ": " + actual);
            }
            annual++;
        }
        if (annual == 0) throw new AssertionError("no annual fixtures");
        System.out.println("CI_CALENDAR_ANNUAL_CONTRACT=PASS " + annual);
    }
}
