package ua.cimeika.cipoint;

import java.time.LocalDate;

/** Pure projection: a calendar date predicts work; only local receipts establish facts. */
final class CiCalendarContext {
    enum Step { SELECT_EVENT, CONFIRM_AND_PREPARE, EXPORT, COMPLETE, EXPIRED }
    final Step next;
    final LocalDate eventDay;
    final LocalDate preparationDay;

    private CiCalendarContext(Step next, LocalDate eventDay, LocalDate preparationDay) {
        this.next = next;
        this.eventDay = eventDay;
        this.preparationDay = preparationDay;
    }

    static CiCalendarContext derive(LocalDate today, LocalDate eventDay, boolean prepared, boolean exported) {
        if (eventDay == null) return new CiCalendarContext(Step.SELECT_EVENT, null, null);
        LocalDate proposed = eventDay.minusDays(1).isBefore(today) ? today : eventDay.minusDays(1);
        if (exported && prepared) return new CiCalendarContext(Step.COMPLETE, eventDay, proposed);
        if (today.isAfter(eventDay.plusDays(7)) || (!prepared && today.isAfter(eventDay))) {
            return new CiCalendarContext(Step.EXPIRED, eventDay, proposed);
        }
        return new CiCalendarContext(prepared ? Step.EXPORT : Step.CONFIRM_AND_PREPARE, eventDay, proposed);
    }

    String description() {
        switch (next) {
            case SELECT_EVENT: return "Наступний крок: вибрати подію.";
            case CONFIRM_AND_PREPARE: return "Пропозиція: підготувати до " + preparationDay
                    + ". Подія: " + eventDay + ". Підтвердь ім’я.";
            case EXPORT: return "Підготовлено. Наступний крок: зберегти SVG.";
            case COMPLETE: return "Факт: SVG збережено. Відправлення не виконувалось.";
            default: return "Дата минула. Для нового плану вибери актуальну подію.";
        }
    }
}
