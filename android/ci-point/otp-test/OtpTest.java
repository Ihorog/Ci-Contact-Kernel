package ua.cimeika.cipoint;
import java.io.IOException;
import org.json.JSONObject;

final class BuildConfig {
    static String CI_CLOUD_SIGNAL_URL = CiOwnerSession.CONTACT;
    static String CI_AUTH_PUBLIC_KEY = "test";
}

public class OtpTest implements CiEmailOtp.State, CiOwnerSession.Transport {
    static final String EMAIL = "owner@example.org", ID = "11111111-2222-3333-4444-555555555555";
    int sent, verified, saved, probeStatus = 404; boolean ownerMiss = true;
    boolean claimed, timeout, deny;
    JSONObject response;
    CiEmailOtp otp = new CiEmailOtp(this, this);
    public boolean claimed() { return claimed; }
    public boolean claim() { return claimed = !deny; }
    public void persist(JSONObject auth, String owner) {
        check(ID.equals(owner) && response == auth);
        saved++;
    }
    public JSONObject post(String url, JSONObject body, String token) throws Exception {
        if (url.equals(CiOwnerSession.CONTACT)) {
            check("a".equals(token) && "point.read".equals(body.getString("mode")) && body.length()==2);
            if (probeStatus == 200) return new JSONObject();
            throw new CiOwnerSession.HttpError(probeStatus, ownerMiss);
        }
        check(token.isEmpty() && EMAIL.equals(body.getString("email")));
        if (url.equals(CiEmailOtp.ROOT + "otp")) {
            check(body.length()==2 && Boolean.FALSE.equals(body.get("create_user")));
            sent++;
            if (timeout) throw new IOException();
            return new JSONObject();
        }
        check(url.equals(CiEmailOtp.ROOT + "verify") && body.length()==3
                && "email".equals(body.getString("type")) && "001234".equals(body.getString("token")));
        verified++;
        return response;
    }
    interface Attempt { void run() throws Exception; }
    static void reject(Attempt a) throws Exception {
        try { a.run(); } catch (IOException expected) { return; }
        throw new AssertionError("expected rejection");
    }
    static void check(boolean ok) { if(!ok) throw new AssertionError(); }
    public static void main(String[] args) throws Exception { new OtpTest().run(); }
    void run() throws Exception {
        check(!CiEmailOtp.endpoint(CiEmailOtp.SEND + "/other"));
        reject(() -> otp.request("bad address"));
        reject(() -> otp.verify(EMAIL,"001234"));
        deny=true;
        reject(() -> otp.request(EMAIL));
        check(sent==0 && verified==0);
        deny=false; timeout=true;
        reject(() -> otp.request(EMAIL));
        otp = new CiEmailOtp(this, this);
        reject(() -> otp.request(EMAIL));
        check(sent==1);
        reject(() -> otp.verify(EMAIL,"01a234"));

        check(verified==0);
        JSONObject user = new JSONObject().put("id","wrong").put("email",EMAIL).put("email_confirmed_at","2026-12-29");
        response = new JSONObject().put("access_token","a").put("refresh_token","r")
                .put("expires_in",3600).put("user",user);
        reject(() -> otp.verify(EMAIL,"001234"));
        user.put("id",ID).put("email","other@example.org");
        reject(() -> otp.verify(EMAIL,"001234"));
        user.put("email",EMAIL).put("email_confirmed_at",JSONObject.NULL);
        reject(() -> otp.verify(EMAIL,"001234"));
        user.put("email_confirmed_at","2026-12-29").put("is_anonymous",true);
        reject(() -> otp.verify(EMAIL,"001234"));
        user.put("is_anonymous",false);
        response.put("refresh_token",JSONObject.NULL);
        reject(() -> otp.verify(EMAIL,"001234"));
        check(saved==0);
        response.put("refresh_token","r");
        for (int rejected : new int[]{200,401,403,429,503}) {
            probeStatus = rejected;
            reject(() -> otp.verify(EMAIL,"001234"));
        }
        probeStatus = 404;
        ownerMiss = false;
        reject(() -> otp.verify(EMAIL,"001234"));
        check(saved==0);
        ownerMiss = true;
        otp.verify(EMAIL,"001234");
        check(saved==1 && sent==1);
        OtpTest fresh = new OtpTest();
        fresh.otp.request(" OWNER@example.org ");
        check(fresh.sent==1 && fresh.claimed);
        System.out.println("PASS: local OTP transport, single send, validation, simulated persistence");
    }
}
