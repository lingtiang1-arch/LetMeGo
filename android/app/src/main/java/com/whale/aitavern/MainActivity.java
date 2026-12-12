package com.whale.aitavern;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.view.KeyEvent;
import android.view.WindowManager;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

public class MainActivity extends Activity {

    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String APP_URL = "https://" + APP_HOST + "/index.html";

    private WebView web;
    private ValueCallback<Uri[]> filePickerCallback;
    private static final int REQ_FILE = 1001;
    private static final int REQ_SAVE = 1002;
    /** 等待写入的导出内容（用户在系统「保存到」界面选好位置后写入） */
    private volatile String pendingSaveContent;
    private float requestedFps = 0f;

    /** 暴露给页面的设备信息（设置页用来显示刷新率） */
    private class DeviceInfo {
        /** 版本模式：local = 纯本地，cloud = 云版 */
        @JavascriptInterface
        public String mode() {
            return BuildConfig.MODE;
        }

        /** 云版烤进包里的默认服务器地址；本地版为空 */
        @JavascriptInterface
        public String defaultServer() {
            return BuildConfig.DEFAULT_SERVER == null ? "" : BuildConfig.DEFAULT_SERVER;
        }

        /** 地址是否锁定（不显示输入框，用户改不了） */
        @JavascriptInterface
        public boolean lockServer() {
            return BuildConfig.LOCK_SERVER;
        }

        /**
         * 当前装的是哪个版本，形如 "1.2"。
         *
         * 页面拿它和服务器下发的 latestVersion 比对，判断要不要提示更新。
         * 没有这个接口，App 根本不知道自己是不是旧版 —— 更新提醒就无从谈起。
         *
         * 注意：返回的是 versionName（给人看的），不是 versionCode。
         * 比对逻辑在 app.js 的 compareVersion()，按点分段逐段比较。
         */
        @JavascriptInterface
        public String version() {
            return BuildConfig.VERSION_NAME;
        }

        /** 版本代号（递增整数），用于「必须大于某个版本」这种判断 */
        @JavascriptInterface
        public int versionCode() {
            return BuildConfig.VERSION_CODE;
        }

        @JavascriptInterface
        public String refreshInfo() {
            try {
                float cur = RefreshRateHelper.currentRefreshRate(MainActivity.this);
                float max = RefreshRateHelper.highestRefreshRate(
                        RefreshRateHelper.currentDisplay(MainActivity.this));
                org.json.JSONObject o = new org.json.JSONObject();
                o.put("current", (double) cur);
                o.put("max", (double) max);
                o.put("requested", (double) requestedFps);
                o.put("sdk", Build.VERSION.SDK_INT);
                o.put("model", Build.MODEL);
                return o.toString();
            } catch (Throwable t) {
                return "{\"error\":\"" + t.getMessage() + "\"}";
            }
        }

        /** 再次尝试申请高刷（用户从设置页点按钮触发） */
        @JavascriptInterface
        public String applyHighRefresh() {
            requestedFps = RefreshRateHelper.requestHighest(MainActivity.this);
            return refreshInfo();
        }

        /**
         * 导出文件：弹出系统「保存到」界面，用户选好位置后写入。
         * WebView 不处理 blob 下载，所以导出必须走这里。
         * 结果异步回调页面的 window.__lmgSaveDone(ok, msg)。
         */
        @JavascriptInterface
        public boolean saveFile(final String name, final String mime, final String content) {
            pendingSaveContent = content;
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType(mime == null || mime.isEmpty() ? "application/json" : mime);
                    i.putExtra(Intent.EXTRA_TITLE, name == null ? "letmego-backup.json" : name);
                    startActivityForResult(i, REQ_SAVE);
                } catch (Exception e) {
                    pendingSaveContent = null;
                    notifySave(false, "无法打开保存界面：" + e.getMessage());
                }
            });
            return true;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // 仅调试包开启 WebView 远程调试，正式包保持关闭
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setTextZoom(100);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);

        web.setBackgroundColor(0xFF0D1117);
        web.setOverScrollMode(WebView.OVER_SCROLL_NEVER);

        // 原生网络桥：绕过 CORS，并支持 SSE 流式回调
        web.addJavascriptInterface(new NativeHttp(web), "NativeHttp");

        // 设备信息桥：让设置页能显示真实刷新率 / 申请高刷 / 知道自己是哪个版本
        web.addJavascriptInterface(new DeviceInfo(), "NativeDevice");

        // 主动申请高刷新率（90/120Hz）。失败无副作用。
        requestedFps = RefreshRateHelper.requestHighest(this);
        Log.i("WhaleRefresh", "请求刷新率: " + requestedFps + "Hz");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (APP_HOST.equals(u.getHost())) {
                    return serveAsset(u.getPath());
                }
                return null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (APP_HOST.equals(u.getHost())) return false;
                // 外部链接用系统浏览器打开
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (Exception ignored) {}
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb,
                                             FileChooserParams params) {
                if (filePickerCallback != null) filePickerCallback.onReceiveValue(null);
                filePickerCallback = cb;
                try {
                    Intent i = params.createIntent();
                    // 页面接受 JSON（备份 / 角色卡）时不按 MIME 过滤：
                    // 很多文件管理器把 .json 报成 octet-stream 或 text/plain，过滤后会选不到
                    String[] acc = params.getAcceptTypes();
                    boolean wantsJson = false;
                    if (acc != null) {
                        for (String t : acc) {
                            if (t != null && t.toLowerCase().contains("json")) wantsJson = true;
                        }
                    }
                    if (wantsJson) {
                        i = new Intent(Intent.ACTION_GET_CONTENT);
                        i.setType("*/*");
                    }
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    startActivityForResult(i, REQ_FILE);
                    return true;
                } catch (Exception e) {
                    filePickerCallback = null;
                    return false;
                }
            }
        });

        if (savedInstanceState == null) {
            web.loadUrl(APP_URL);
        } else {
            web.restoreState(savedInstanceState);
        }
    }

    /** 从 assets/www 提供静态文件，给页面一个正常的 https 来源 */
    private WebResourceResponse serveAsset(String path) {
        if (path == null || path.equals("/")) path = "/index.html";
        String name = "www" + path;
        try {
            InputStream in = getAssets().open(name);
            Map<String, String> h = new HashMap<>();
            h.put("Access-Control-Allow-Origin", "*");
            h.put("Cache-Control", "no-cache");
            return new WebResourceResponse(mimeOf(name), "UTF-8", 200, "OK", h, in);
        } catch (IOException e) {
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                    new HashMap<String, String>(),
                    new ByteArrayInputStream("not found".getBytes()));
        }
    }

    private static String mimeOf(String name) {
        String n = name.toLowerCase();
        if (n.endsWith(".html")) return "text/html";
        if (n.endsWith(".js")) return "application/javascript";
        if (n.endsWith(".css")) return "text/css";
        if (n.endsWith(".json")) return "application/json";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".svg")) return "image/svg+xml";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    /** 把导出结果告诉页面 */
    private void notifySave(boolean ok, String msg) {
        final String js = "window.__lmgSaveDone&&window.__lmgSaveDone(" + ok + ","
                + org.json.JSONObject.quote(msg == null ? "" : msg) + ")";
        web.post(() -> web.evaluateJavascript(js, null));
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_SAVE) {
            String content = pendingSaveContent;
            pendingSaveContent = null;
            if (res != Activity.RESULT_OK || data == null || data.getData() == null || content == null) {
                notifySave(false, "已取消导出");
                return;
            }
            try (OutputStream os = getContentResolver().openOutputStream(data.getData(), "wt")) {
                if (os == null) throw new IOException("无法写入所选位置");
                os.write(content.getBytes(StandardCharsets.UTF_8));
                os.flush();
                notifySave(true, "已保存");
            } catch (Exception e) {
                notifySave(false, "保存失败：" + e.getMessage());
            }
            return;
        }
        if (req == REQ_FILE) {
            Uri[] out = null;
            if (res == Activity.RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    out = new Uri[n];
                    for (int i = 0; i < n; i++) out[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    out = new Uri[]{data.getData()};
                }
            }
            if (filePickerCallback != null) {
                filePickerCallback.onReceiveValue(out);
                filePickerCallback = null;
            }
            return;
        }
        super.onActivityResult(req, res, data);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            // 交给页面处理（关闭弹层 / 返回上一屏）
            web.evaluateJavascript(
                "(function(){"
                + "var s=document.getElementById('sheet');"
                + "if(s&&!s.hidden){window.dispatchEvent(new Event('popstate'));return 'handled';}"
                + "if(window.UI&&UI.screen&&UI.screen!=='home'){window.dispatchEvent(new Event('popstate'));return 'handled';}"
                + "return 'exit';"
                + "})()",
                value -> {
                    if (value != null && value.contains("exit")) {
                        finish();
                    }
                });
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }
}
