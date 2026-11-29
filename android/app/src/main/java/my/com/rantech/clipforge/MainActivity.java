package my.com.rantech.clipforge;

import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.util.HashMap;
import java.util.Map;

/**
 * A thin shell around the ClipForge web app. The server does all the video work;
 * this adds what a plain browser tab cannot: picking files, saving the finished
 * clip to the gallery, and the native share sheet.
 */
public class MainActivity extends Activity {
    private static final int REQ_PICK_FILE = 1;

    private WebView web;
    private FrameLayout root;
    private View errorView;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private ValueCallback<Uri[]> fileCallback;
    private DownloadManager downloads;
    /** Download id -> whether to open the share sheet when it finishes. */
    private final Map<Long, Boolean> pending = new HashMap<>();
    private Uri base;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        base = Uri.parse(BuildConfig.BASE_URL);
        downloads = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);

        root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.bg));
        web = new WebView(this);
        web.setBackgroundColor(getColor(R.color.bg));
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        errorView = buildErrorView();
        errorView.setVisibility(View.GONE);
        root.addView(errorView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true); // the web app remembers the current project in localStorage
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setUserAgentString(s.getUserAgentString() + " ClipForgeApp/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptCookie(true);

        web.addJavascriptInterface(new Bridge(), "ClipForgeApp");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        // "Save" in the web app is a normal download link.
        web.setDownloadListener((url, userAgent, disposition, mime, length) -> fetchClip(url, false));

        IntentFilter done = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(downloadDone, done, Context.RECEIVER_EXPORTED);
        else registerReceiver(downloadDone, done);

        if (savedInstanceState == null || web.restoreState(savedInstanceState) == null) web.loadUrl(BuildConfig.BASE_URL);
    }

    private boolean isOurSite(Uri uri) {
        return uri != null && base.getScheme() != null && base.getScheme().equals(uri.getScheme())
                && base.getHost() != null && base.getHost().equals(uri.getHost()) && base.getPort() == uri.getPort();
    }

    // ----- page loading -----
    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (isOurSite(request.getUrl())) return false;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl())); // anything else opens in the browser
            } catch (ActivityNotFoundException ignored) {
            }
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) errorView.setVisibility(View.VISIBLE);
        }
    }

    private View buildErrorView() {
        int pad = (int) (24 * getResources().getDisplayMetrics().density);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(pad, pad, pad, pad);
        box.setBackgroundColor(getColor(R.color.bg));
        box.setClickable(true);
        TextView title = new TextView(this);
        title.setText(R.string.offline_title);
        title.setTextColor(Color.WHITE);
        title.setTextSize(20);
        title.setGravity(Gravity.CENTER);
        TextView body = new TextView(this);
        body.setText(R.string.offline_body);
        body.setTextColor(0xFF9A9AB0);
        body.setTextSize(15);
        body.setGravity(Gravity.CENTER);
        body.setPadding(0, pad / 3, 0, pad);
        Button retry = new Button(this);
        retry.setText(R.string.retry);
        retry.setOnClickListener(v -> {
            errorView.setVisibility(View.GONE);
            if (web.getUrl() == null) web.loadUrl(BuildConfig.BASE_URL);
            else web.reload();
        });
        box.addView(title);
        box.addView(body);
        box.addView(retry, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return box;
    }

    // ----- file picking and full-screen video -----
    private class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = callback;
            try {
                startActivityForResult(params.createIntent(), REQ_PICK_FILE);
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                Toast.makeText(MainActivity.this, R.string.no_picker, Toast.LENGTH_LONG).show();
                return false;
            }
            return true;
        }

        /** WebView's stock poster is a large grey play icon; show nothing until the first frame instead. */
        @Override
        public Bitmap getDefaultVideoPoster() {
            return Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888);
        }

        @Override
        public void onShowCustomView(View view, CustomViewCallback callback) {
            if (fullscreenView != null) {
                callback.onCustomViewHidden();
                return;
            }
            fullscreenView = view;
            fullscreenCallback = callback;
            view.setBackgroundColor(Color.BLACK);
            root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        }

        @Override
        public void onHideCustomView() {
            if (fullscreenView == null) return;
            root.removeView(fullscreenView);
            fullscreenView = null;
            if (fullscreenCallback != null) fullscreenCallback.onCustomViewHidden();
            fullscreenCallback = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_PICK_FILE || fileCallback == null) return;
        fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
        fileCallback = null;
    }

    // ----- saving and sharing the finished clip -----
    /** Called from the web app: window.ClipForgeApp.share(url). */
    private class Bridge {
        @JavascriptInterface
        public void share(String url) {
            runOnUiThread(() -> fetchClip(url, true));
        }
    }

    /** Downloads a clip into Movies/ClipForge; optionally opens the share sheet afterwards. */
    private void fetchClip(String url, boolean share) {
        Uri uri = Uri.parse(url);
        if (!isOurSite(uri)) return;
        String name = "clipforge-" + System.currentTimeMillis() + ".mp4";
        DownloadManager.Request request = new DownloadManager.Request(uri);
        String cookie = CookieManager.getInstance().getCookie(url); // the passcode session
        if (cookie != null) request.addRequestHeader("Cookie", cookie);
        request.setMimeType("video/mp4");
        request.setTitle(name);
        request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
        request.setDestinationInExternalPublicDir(Environment.DIRECTORY_MOVIES, "ClipForge/" + name);
        pending.put(downloads.enqueue(request), share);
        Toast.makeText(this, share ? R.string.preparing_share : R.string.saving, Toast.LENGTH_SHORT).show();
    }

    private final BroadcastReceiver downloadDone = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1);
            Boolean share = pending.remove(id);
            if (share == null) return; // not one of ours
            boolean ok = false;
            try (Cursor c = downloads.query(new DownloadManager.Query().setFilterById(id))) {
                ok = c != null && c.moveToFirst()
                        && c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS)) == DownloadManager.STATUS_SUCCESSFUL;
            }
            Uri file = ok ? downloads.getUriForDownloadedFile(id) : null;
            if (file == null) {
                Toast.makeText(MainActivity.this, R.string.download_failed, Toast.LENGTH_LONG).show();
            } else if (share) {
                Intent send = new Intent(Intent.ACTION_SEND);
                send.setType("video/mp4");
                send.putExtra(Intent.EXTRA_STREAM, file);
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivity(Intent.createChooser(send, getString(R.string.share_title)));
            } else {
                Toast.makeText(MainActivity.this, R.string.saved, Toast.LENGTH_LONG).show();
            }
        }
    };

    // ----- lifecycle -----
    @Override
    public void onBackPressed() {
        if (fullscreenView != null) {
            web.getWebChromeClient().onHideCustomView();
        } else if (web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush(); // keep the passcode session across app restarts
    }

    @Override
    protected void onDestroy() {
        unregisterReceiver(downloadDone);
        root.removeView(web);
        web.destroy();
        super.onDestroy();
    }
}
