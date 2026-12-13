package ua.cimeika.cipoint;

import static org.junit.Assert.*;

import java.time.LocalDateTime;
import org.json.JSONObject;
import org.junit.Test;

public final class CiSpeechTest {
    private final LocalDateTime now = LocalDateTime.of(2026, 12, 13, 17, 17);

    @Test public void answersLocalQuestionsOnly() {
        assertEquals("Зараз 17:17", CiContactPresentation.localReply("Сі, котра година?", now));
        assertTrue(CiContactPresentation.localReply("Який сьогодні день?", now).contains("неділя"));
        assertTrue(CiContactPresentation.localReply("Привіт!", now).contains("чую"));
        assertNull(CiContactPresentation.localReply("Привіт, створи подію", now));
    }

    @Test public void verifiedProjectionCanSpeakWithoutAnAnswerField() throws Exception {
        JSONObject result = new JSONObject().put("projection", new JSONObject().put("message", "Текст"));
        assertEquals("", CiContactPresentation.verifiedSpeech(result));
        result.put("evidence", new JSONObject().put("verified", true));
        assertEquals("Текст", CiContactPresentation.verifiedSpeech(result));
        result.put("answer", "Відповідь");
        assertEquals("Відповідь", CiContactPresentation.verifiedSpeech(result));
    }

    @Test public void pendingAndCachedResultsStaySilent() throws Exception {
        JSONObject result = new JSONObject().put("answer", "Готово")
                .put("evidence", new JSONObject().put("verified", true));
        result.put("requires_confirmation", true);
        assertEquals("", CiContactPresentation.verifiedSpeech(result));
        result.put("requires_confirmation", false).put("display_prefix", "Офлайн");
        assertEquals("", CiContactPresentation.verifiedSpeech(result));
    }
}
