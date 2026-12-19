package ua.cimeika.cipoint;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;

final class ChatGptAndroidAdapter implements CiExternalAssistantAdapter {
    private static final String PACKAGE_NAME = "com.openai.chatgpt";
    private static final String CI_GPT_URL = "https://chatgpt.com/g/g-Uc7qoEi2e";
    private static final String VOICE_URL = "https://chatgpt.com/?mode=voice";
    private final Context context;

    ChatGptAndroidAdapter(Context context) {
        this.context = context.getApplicationContext();
    }

    @Override public String id() {
        return "chatgpt";
    }

    @Override public boolean isAvailable() {
        return context.getPackageManager().getLaunchIntentForPackage(PACKAGE_NAME) != null;
    }

    @Override public String open() {
        return launch(CI_GPT_URL);
    }

    @Override public String openVoice() {
        return launch(VOICE_URL);
    }

    // Acceptance means Android routed the URL. Only ChatGPT can start audio.
    private String launch(String url) {
        try {
            Intent app = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            app.setPackage(PACKAGE_NAME);
            app.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (CI_GPT_URL.equals(url)) app.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP);
            context.startActivity(app);
            return "accepted_app";
        } catch (Exception ignored) { }

        try {
            Intent web = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            web.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(web);
            return "accepted_web";
        } catch (Exception ignored) {
            return "failed";
        }
    }
}
