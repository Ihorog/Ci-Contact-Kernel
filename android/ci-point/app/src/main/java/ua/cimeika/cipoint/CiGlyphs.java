package ua.cimeika.cipoint;

import android.graphics.Path;
import androidx.core.graphics.PathParser;

/** Line icons on a 24-unit grid, indexed like CiHoneycomb.DOMAINS. */
final class CiGlyphs {
    static final String[] LABELS = {
        "Час", "Свята", "Родина", "Рецепти", "Музика", "Здоров’я",
        "Дім", "Списки", "Гроші", "Уроки", "Маршрут", "Справи"
    };
    static final Path[] ICONS = {
        PathParser.createPathFromPathData("M12 3A9 9 0 1 1 11.99 3 M12 7V12L16 14"),
        PathParser.createPathFromPathData("M3 8H21V12H3Z M5 12V21H19V12 M12 8V21 M12 8C2 8 5 -2 12 8C19 -2 22 8 12 8"),
        PathParser.createPathFromPathData("M9 4A3 3 0 1 1 8.99 4 M2 20V18Q2 13 9 13Q16 13 16 18V20 M16 5Q21 8 16 11 M18 14Q22 15 22 20"),
        PathParser.createPathFromPathData("M3 3V8Q3 11 7 11Q11 11 11 8V3 M7 3V21 M20 21V3Q15 5 15 14H20"),
        PathParser.createPathFromPathData("M9 17V6L20 3V15 M9 10L20 7 M9 17A3.4 3 0 1 1 8.99 17 M20 15A3.4 3 0 1 1 19.99 15"),
        PathParser.createPathFromPathData("M12 21L4 13C-2 6 7 0 12 7C17 0 26 6 20 13Z M4 12H9L11 9L13 15L15 12H20"),
        PathParser.createPathFromPathData("M2 11L12 3L22 11 M5 9V21H10V15H14V21H19V9"),
        PathParser.createPathFromPathData("M4 7H20L21 21H3Z M8 10V6A4 4 0 0 1 16 6V10 M9 15L11 17L16 12"),
        PathParser.createPathFromPathData("M20 8V5H5Q2 5 2 8V18Q2 20 5 20H20V16 M3 9H21V16H16A3 3 0 0 1 16 10 M16 13H17"),
        PathParser.createPathFromPathData("M12 6Q8 3 2 5V19Q8 17 12 20Q16 17 22 19V5Q16 3 12 6V20"),
        PathParser.createPathFromPathData("M12 2A10 10 0 1 1 11.99 2 M16 8L14 14L8 16L10 10Z"),
        PathParser.createPathFromPathData("M3 7H21V20H3Z M8 7V4H16V7 M3 11Q12 16 21 11 M12 12V15"),
    };
    private CiGlyphs() { }
}
