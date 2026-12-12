package ua.cimeika.cipoint;

import java.util.Locale;

/** Glass honeycomb for the personal Ci Point. A tap selects. Only confirm executes. */
final class CiHoneycomb {
    static final int DARK = 0xFF08090D;
    static final int GOLD = 0xFFD7B46A;
    static final int SKY = 0xFF78A8FF;
    static final int INK = 0xFFF4F1EA;

    static final String[] DOMAINS = {
            "Час і календар",
            "Свята й привітання",
            "Родина",
            "Їжа й рецепти",
            "Музика й настрій",
            "Здоров'я",
            "Дім",
            "Покупки і списки",
            "Гроші",
            "Навчання",
            "Подорожі",
            "Робота і справи"
    };

    static final class Cell {
        final int domainIndex;
        final String domain;
        final String label;
        final String where;

        Cell(int domainIndex, String domain, String label, String where) {
            this.domainIndex = domainIndex;
            this.domain = domain;
            this.label = label;
            this.where = where;
        }
    }

    static final class Board {
        final String nowLine;
        final String source;
        final Cell[] ring;
        final int rotation;
        final int selected;
        final boolean confirmed;

        Board(String nowLine, String source, Cell[] ring, int rotation, int selected, boolean confirmed) {
            this.nowLine = nowLine;
            this.source = source;
            this.ring = ring;
            this.rotation = rotation;
            this.selected = selected;
            this.confirmed = confirmed;
        }
    }

    private CiHoneycomb() { }

    static String period(int hour) {
        if (hour < 6) return "ніч";
        if (hour < 12) return "ранок";
        if (hour < 18) return "день";
        return "вечір";
    }

    /** Each swipe turns the body by a different step, and none of them select. */
    static int rotate(int rotation, String direction) {
        int delta = "left".equals(direction) ? 1
                : "right".equals(direction) ? 3
                : "up".equals(direction) ? 5
                : "down".equals(direction) ? 7
                : 0;
        return Math.floorMod(rotation + delta, DOMAINS.length);
    }

    static boolean tapExecutes() {
        return false;
    }

    static Board present(int rotation, int selected, boolean confirmed, String nowLine, String hint, String source) {
        int bias = bias(hint);
        Cell[] ring = new Cell[6];
        for (int i = 0; i < ring.length; i++) {
            int domain = Math.floorMod(rotation + bias + i * 2, DOMAINS.length);
            ring[i] = new Cell(domain, DOMAINS[domain], actionFor(domain, hint), "клітинка " + i);
        }
        int safeSelected = selected >= 0 && selected < ring.length ? selected : -1;
        return new Board(nowLine == null ? "" : nowLine, source == null ? "clock" : source,
                ring, Math.floorMod(rotation, DOMAINS.length), safeSelected, confirmed && safeSelected >= 0);
    }

    static Board select(Board board, int index) {
        if (board == null || index < 0 || index >= board.ring.length) return board;
        return new Board(board.nowLine, board.source, board.ring, board.rotation, index, false);
    }

    static Board confirm(Board board) {
        if (board == null || board.selected < 0) return board;
        return new Board(board.nowLine, board.source, board.ring, board.rotation, board.selected, true);
    }

    private static int bias(String hint) {
        if (hint == null) return 0;
        String value = hint.toLowerCase(Locale.ROOT);
        if (value.contains("рецепт") || value.contains("їж") || value.contains("страв")) return 3;
        if (value.contains("музик")) return 4;
        if (value.contains("родин") || value.contains("сім")) return 2;
        if (value.contains("свят")) return 1;
        if (value.contains("купи") || value.contains("спис")) return 7;
        return 0;
    }

    private static String actionFor(int domain, String hint) {
        boolean recipe = hint != null && hint.toLowerCase(Locale.ROOT).contains("рецепт");
        switch (domain) {
            case 0: return "нагадати за 1 год";
            case 1: return "привітати";
            case 2: return "поділитися з родиною";
            case 3: return recipe ? "замінити продукт" : "відкрити рецепт";
            case 4: return recipe ? "музика на кухню" : "музика під настрій";
            case 5: return "перевірити самопочуття";
            case 6: return "стан дому";
            case 7: return "додати до списку";
            case 8: return "записати витрату";
            case 9: return "короткий урок";
            case 10: return "маршрут";
            default: return "наступна справа";
        }
    }
}
