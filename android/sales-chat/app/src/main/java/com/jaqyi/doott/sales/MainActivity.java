package com.jaqyi.doott.sales;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * Doott Sales: opens the internal sales assistant (https://chat.doott.jaqyi.com) full screen.
 * - Links to other sites (WhatsApp "wa.me", the main Doott site, …) open in their own apps.
 * - The page's "add screenshots" button opens the phone's gallery / file picker.
 * - Screenshots shared to "Doott Sales" from WhatsApp or the gallery are added to the message box.
 */
public class MainActivity extends Activity {
    private static final String HOME = "https://chat.doott.jaqyi.com/";
    private static final String HOST = "chat.doott.jaqyi.com";
    private static final int PICK_FILES = 1;
    private static final int MAX_SHARED = 8;
    private static final long MAX_SHARED_BYTES = 8L * 1024 * 1024;

    private WebView web;
    private ValueCallback<Uri[]> pendingChooser;
    private boolean pageReady = false;
    private String pendingShare = null;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // the page keeps its session in localStorage
        s.setSupportMultipleWindows(false);    // target=_blank links come through shouldOverrideUrlLoading
        s.setAllowFileAccess(false);
        s.setUserAgentString(s.getUserAgentString() + " DoottSalesApp/1");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (HOST.equals(uri.getHost()) && "https".equals(uri.getScheme())) return false;
                openOutside(uri);
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                pageReady = false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                if (pendingShare != null) { deliverShare(pendingShare); pendingShare = null; }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showOffline();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (pendingChooser != null) pendingChooser.onReceiveValue(null);
                pendingChooser = callback;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("image/*");
                pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    startActivityForResult(Intent.createChooser(pick, "Add screenshots"), PICK_FILES);
                } catch (ActivityNotFoundException e) {
                    pendingChooser = null;
                    Toast.makeText(MainActivity.this, "No app to pick images", Toast.LENGTH_SHORT).show();
                    return false;
                }
                return true;
            }
        });

        if (savedInstanceState != null) web.restoreState(savedInstanceState);
        else web.loadUrl(HOME);
        handleShare(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleShare(intent);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_FILES || pendingChooser == null) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int n = data.getClipData().getItemCount();
                result = new Uri[n];
                for (int i = 0; i < n; i++) result[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }
        pendingChooser.onReceiveValue(result);
        pendingChooser = null;
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    private void openOutside(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "No app can open this link", Toast.LENGTH_SHORT).show();
        }
    }

    private void showOffline() {
        String html = "<html><head><meta name='viewport' content='width=device-width,initial-scale=1'></head>"
                + "<body style='font-family:sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:90vh;margin:0;color:#333'>"
                + "<p style='font-size:18px;font-weight:bold'>No connection</p>"
                + "<p style='color:#777'>Check the internet and try again.</p>"
                + "<button onclick=\"location.href='" + HOME + "'\" style='background:#E23744;color:#fff;border:0;border-radius:10px;padding:12px 28px;font-size:16px'>Try again</button>"
                + "</body></html>";
        web.loadDataWithBaseURL(HOME, html, "text/html", "utf-8", HOME);
    }

    /** Screenshots shared to the app: read them and hand them to the page as data URLs. */
    private void handleShare(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        if (uris.isEmpty()) return;
        intent.setAction(Intent.ACTION_MAIN); // don't add them again after a rotation
        JSONArray items = new JSONArray();
        for (Uri u : uris) {
            if (items.length() >= MAX_SHARED) break;
            try {
                String type = getContentResolver().getType(u);
                if (type == null || !type.startsWith("image/")) continue;
                byte[] bytes = read(u);
                if (bytes == null) continue;
                JSONObject o = new JSONObject();
                o.put("name", nameOf(u));
                o.put("type", type);
                o.put("data", "data:" + type + ";base64," + Base64.encodeToString(bytes, Base64.NO_WRAP));
                items.put(o);
            } catch (Exception ignored) {
                // skip unreadable files
            }
        }
        if (items.length() == 0) {
            Toast.makeText(this, "Only images can be shared here", Toast.LENGTH_SHORT).show();
            return;
        }
        String json = items.toString();
        if (pageReady) deliverShare(json); else pendingShare = json;
    }

    private void deliverShare(String json) {
        web.evaluateJavascript("(function(items){if(window.doottShare){window.doottShare(items);}"
                + "else{window.__doottShared=(window.__doottShared||[]).concat(items);}})(" + json + ")", null);
    }

    private byte[] read(Uri u) throws Exception {
        try (InputStream in = getContentResolver().openInputStream(u)) {
            if (in == null) return null;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[64 * 1024];
            int n;
            long total = 0;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > MAX_SHARED_BYTES) return null;
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private String nameOf(Uri u) {
        try (Cursor c = getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null) return n;
            }
        } catch (Exception ignored) {
            // fall through
        }
        return "screenshot.png";
    }
}
