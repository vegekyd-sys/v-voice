package live.tianyi.vvoice.tv;

import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/** Owns only the first navigation. The same watchdog moves from Home to the call service. */
final class EntryRecovery {
    private static final int MAX_RETRIES = 2;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final WebView web;
    private final String entry;
    private int retries, attempt;
    private boolean ended, retryQueued;
    private Runnable failed;
    private final Runnable watchdog = () -> check("timeout");

    EntryRecovery(WebView web, String entry) {
        this.web = web;
        this.entry = entry;
    }

    void onFailure(Runnable callback) { if (!ended) failed = callback; }

    void load() {
        if (ended) return;
        attempt++;
        retryQueued = false;
        handler.postDelayed(watchdog, 10500);
        web.loadUrl(entry);
    }

    void error(WebResourceRequest request, int code, boolean http) {
        if (ended || retryQueued) return;
        String path = request.getUrl().getPath();
        boolean main = request.isForMainFrame();
        if (!main && (path == null || !(path.endsWith("/tv-entry.bundle.mjs") ||
                path.endsWith("/tv-startup.bundle.mjs")))) return;
        // Never log a URL: personal entry credentials can be in the fragment.
        String reason = (main ? "entry" : "module") + (http ? " http=" : " net=") + code;
        boolean permanent = http
                ? code < 500 && code != 408
                : code == WebViewClient.ERROR_FAILED_SSL_HANDSHAKE ||
                  code == WebViewClient.ERROR_AUTHENTICATION || code == WebViewClient.ERROR_BAD_URL;
        if (permanent) {
            Log.w("VTVEntry", reason);
            finish(false);
            return;
        }
        check(reason);
    }

    private void check(String reason) {
        if (ended || retryQueued) return;
        int version = attempt;
        web.evaluateJavascript("Boolean(window.vVoiceTV)", result -> {
            if (ended || version != attempt || retryQueued) return;
            if ("true".equals(result)) { finish(true); return; }
            Log.w("VTVEntry", reason + " attempt=" + version);
            if (retries >= MAX_RETRIES) { finish(false); return; }
            retryQueued = true;
            handler.removeCallbacks(watchdog);
            int delay = ++retries == 1 ? 700 : 1900;
            handler.postDelayed(() -> {
                if (ended || version != attempt) return;
                // A slow module may have finished during the backoff.
                web.evaluateJavascript("Boolean(window.vVoiceTV)", ready -> {
                    if (ended || version != attempt) return;
                    if ("true".equals(ready)) { finish(true); return; }
                    load();
                });
            }, delay);
        });
    }

    void ready() { finish(true); }

    private void finish(boolean success) {
        if (ended) return;
        ended = true;
        handler.removeCallbacksAndMessages(null);
        Runnable callback = failed;
        failed = null;
        if (!success && callback != null) callback.run();
    }
}
