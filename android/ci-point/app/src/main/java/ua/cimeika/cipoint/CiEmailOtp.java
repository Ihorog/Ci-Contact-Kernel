package ua.cimeika.cipoint;

import java.io.IOException;
import java.util.UUID;
import java.util.Locale;
import org.json.JSONObject;

/** One explicit send per local recovery. No receipt or network error resets the latch. */
final class CiEmailOtp {
    static final String ROOT = "https://itrapcdvlhvyahbdvpdc.supabase.co/auth/v1/";
    static final String SEND = ROOT + "otp";
    static final String VERIFY = ROOT + "verify";
    interface State {
        boolean claimed();
        boolean claim();
        void persist(JSONObject auth, String owner) throws Exception;
    }
    private final State state;
    boolean requested() { return state.claimed(); }
    private final CiOwnerSession.Transport transport;
    CiEmailOtp(State state, CiOwnerSession.Transport transport) {
        this.state = state;
        this.transport = transport;
    }

    static boolean enabled() {
        return CiOwnerSession.enabled();
    }

    private static String address(String input) throws Exception {
        String email = input.trim().toLowerCase(Locale.ROOT);
        if (!enabled() || email.length() > 254 || !email.matches("[^@\\s]+@[^@\\s]+[.][^@\\s]+"))
            throw new IOException("owner_email_required");
        return email;
    }

    static boolean endpoint(String url) { return SEND.equals(url) || VERIFY.equals(url); }

    void request(String input) throws Exception {
        String email = address(input);
        synchronized (CiEmailOtp.class) {
            if (state.claimed() || !state.claim()) throw new IOException("otp_locked");
        }
        transport.post(SEND, new JSONObject().put("email", email).put("create_user", false), "");
    }

    void verify(String input, String code) throws Exception {
        String email = address(input);
        if (!state.claimed() || !code.matches("[0-9]{6,10}")) throw new IOException("invalid_code");
        JSONObject response = transport.post(VERIFY, new JSONObject().put("email", email)
                .put("token", code).put("type", "email"), "");
        JSONObject user = response.getJSONObject("user");
        String owner = user.getString("id");
        if (!owner.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
                || !email.equalsIgnoreCase(user.getString("email"))
                || user.optBoolean("is_anonymous") || user.isNull("email_confirmed_at")
                || user.getString("email_confirmed_at").trim().isEmpty())
            throw new IOException("owner_mismatch");
        if (!(response.get("access_token") instanceof String) || !(response.get("refresh_token") instanceof String)
                || response.getString("access_token").trim().isEmpty()
                || response.getString("refresh_token").trim().isEmpty()
                || response.getLong("expires_in") <= 0) throw new IOException("invalid_session");
        // The owner-only gate checks the authenticated subject before looking up an operation.
        // A fresh random ID has no record. Only the precise owner-gated miss is acceptable.
        JSONObject probe = new JSONObject().put("mode", "point.read")
                .put("operationId", "ci-op-" + UUID.randomUUID());
        try {
            transport.post(CiOwnerSession.CONTACT, probe, response.getString("access_token"));
            throw new IOException("unexpected_probe_result");
        } catch (CiOwnerSession.HttpError e) {
            if (!e.ownerMiss) throw e;
        }
        state.persist(response, owner);
    }
}
