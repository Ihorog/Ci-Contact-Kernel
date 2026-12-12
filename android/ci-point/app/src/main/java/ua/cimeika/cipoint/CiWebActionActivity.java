package ua.cimeika.cipoint;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;

public final class CiWebActionActivity extends Activity {
    static final String ID = "local_operation_id";
    private static final String ORIGIN = BuildConfig.CI_WEB_ORIGIN;
    private static final String PAGE = ORIGIN + "/ci-point/action/";
    private String id;
    private CiOperationRegistry registry;
    private WebView web;
    private WebMessagePort port;
    private boolean connected;
    private boolean failed;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        id = getIntent().getStringExtra(ID);
        registry = new CiOperationRegistry(this);
        JSONObject result = id == null ? null : registry.webData(id, "pending");
        if (result == null) { finish(); return; }
        web = new WebView(this);
        setContentView(web);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (!"field".equals(BuildConfig.BUILD_TYPE)) return null;
                if (request.isForMainFrame() && "GET".equals(request.getMethod())
                        && PAGE.equals(request.getUrl().toString())) {
                    try {
                        return new WebResourceResponse("text/html", "UTF-8", getAssets().open("index.html"));
                    } catch (java.io.IOException ignored) { /* Return an unavailable page below. */ }
                }
                return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                        java.util.Collections.emptyMap(), new java.io.ByteArrayInputStream(new byte[0]));
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true; // This single document uses a message port and never navigates.
            }
            @Override public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) unavailable();
            }
            @Override public void onReceivedHttpError(WebView v, WebResourceRequest req, WebResourceResponse res) {
                if (req.isForMainFrame()) unavailable();
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (!failed && port == null && PAGE.equals(url) && PAGE.equals(view.getUrl())) {
                    connect(result);
                }
            }
        });
        web.loadUrl(PAGE);
        web.postDelayed(() -> { if (!connected && !isFinishing() && !isDestroyed()) unavailable(); }, 15000);
    }

    private void connect(JSONObject result) {
        WebMessagePort[] channel = web.createWebMessageChannel();
        port = channel[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort sender, WebMessage message) {
                String data = message.getData();
                if (failed || isFinishing() || data == null || data.length() > 16384) return;
                try {
                    if (!connected) {
                        if (!"ci.point.ready.v1".equals(data)) return;
                        connected = true;
                        sender.postMessage(new WebMessage(CiWebAction.model(id, result).toString()));
                    } else if (registry.finishWeb(id, new JSONObject(data))) {
                        startService(new Intent(CiWebActionActivity.this, CiOverlayService.class)
                                .setAction(CiOverlayService.ACTION_WEB_RETURN).putExtra(ID, id));
                        finish();
                    }
                } catch (JSONException e) { unavailable(); }
            }
        });
        web.postWebMessage(new WebMessage("ci.point.connect.v1", new WebMessagePort[]{channel[1]}),
                Uri.parse(ORIGIN));
    }

    private void unavailable() {
        if (failed || isFinishing()) return;
        failed = true;
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        TextView status = new TextView(this);
        status.setText("Вебінтерфейс недоступний. Дію збережено у Ci.");
        panel.addView(status);
        Button back = new Button(this);
        back.setText("Повернути до Ci");
        // A transient web failure must preserve the pending operation for retry.
        back.setOnClickListener(v -> finish());
        panel.addView(back);
        setContentView(panel);
    }

    @Override public void onBackPressed() {
        if (id != null) registry.closeWeb(id, "pending", "cancelled");
        super.onBackPressed();
    }

    @Override protected void onDestroy() {
        if (port != null) port.close();
        if (web != null) {
            if (web.getParent() instanceof android.view.ViewGroup)
                ((android.view.ViewGroup) web.getParent()).removeView(web);
            web.destroy();
        }
        if (registry != null) registry.close();
        super.onDestroy();
    }
}
