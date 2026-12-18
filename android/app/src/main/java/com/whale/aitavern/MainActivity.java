package com.whale.aitavern;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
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
import android.view.WindowInsets;
import android.view.WindowManager;
import android.widget.FrameLayout;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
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
                // 手拼 JSON 遇到引号/换行就坏掉，统一用 JSONObject
                try {
                    return new org.json.JSONObject()
                            .put("error", String.valueOf(t.getMessage()))
                            .toString();
                } catch (Exception ignored) {
                    return "{\"error\":\"unknown\"}";
                }
            }
        }

        /** 再次尝试申请高刷（用户从设置页点按钮触发） */
        @JavascriptInterface
        public String applyHighRefresh() {
            // 这个方法从 WebView 的 JS 线程进来，改 WindowManager.LayoutParams 必须在主线程：
            // 之前直接调，异常被吞掉，按钮看起来永远无效。
            runOnUiThread(() -> {
                try {
                    requestedFps = RefreshRateHelper.requestHighest(MainActivity.this);
                } catch (Throwable ignored) {}
            });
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
        // 用一层 FrameLayout 包住 WebView：Android 15 的 edge-to-edge 内边距要加在容器上，
        // 直接给 WebView 设 padding 会被它自己的 inset 处理覆盖掉。
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF0D1117);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setTextZoom(100);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        // https 页面里不允许加载 http 子资源（原生桥不受影响，用户自己的 http 服务器照样能用）
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        web.setBackgroundColor(0xFF0D1117);
        web.setOverScrollMode(WebView.OVER_SCROLL_NEVER);

        // Android 15（targetSdk 35）起系统强制 edge-to-edge：窗口铺到状态栏/导航栏下面，
        // WebView 内容会顶到系统栏上（顶栏文字被状态栏图标压住）。把系统栏高度让成内边距；
        // 34 及以下系统仍是旧的「窗口自动避开系统栏」，加了反而会双重留白，所以只对 35+ 生效。
        if (Build.VERSION.SDK_INT >= 35) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                // 键盘弹出时也要让出高度：adjustResize 在 edge-to-edge 下不再自动缩窗口
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                int bottom = Math.max(bars.bottom, ime.bottom);
                Log.i("LmgInsets", "top=" + bars.top + " bottom=" + bottom + " ime=" + ime.bottom);
                v.setPadding(bars.left, bars.top, bars.right, bottom);
                return insets;
            });
            root.requestApplyInsets();
        }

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
                String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
                // blob: / data: 必须放行（返回 null = 交回 WebView 自己处理）。
                //
                // 为什么：页面把用户选的图片 URL.createObjectURL(file) 转成
                // blob:https://appassets.androidplatform.net/xxxx 再交给 <img>。
                // 这个 blob 的 host 恰好也是 APP_HOST，于是曾走到下面的 serveAsset，
                // 而 blob 不是 assets 里的文件 → 404 → img.onerror →「图片读取失败」。
                // 换头像和导入角色卡封面都栽在这里。
                if (scheme.equals("blob") || scheme.equals("data")) return null;
                if (APP_HOST.equals(u.getHost())) {
                    return serveAsset(u.getPath());
                }
                // 页面是纯本地的一个 https 来源，不该再去拉任何外部子资源。
                // 返回 403 而不是 null，避免请求真的发出去（也挡住 iframe 里的外部内容）。
                return forbidden();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (APP_HOST.equals(u.getHost())) return false;
                // 外部链接只放行这三种 scheme，file:/javascript:/intent: 一律丢弃
                String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
                if (scheme.equals("http") || scheme.equals("https") || scheme.equals("mailto")) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, u));
                    } catch (Exception ignored) {}
                }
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

            /*
             * 页面里的 confirm() / alert() 必须在这里接住。
             *
             * 不实现这两个回调时，WebChromeClient 的默认实现直接返回 false 且**不弹任何框**，
             * 于是 JS 的 confirm() 永远等于「用户点了取消」。表现就是一堆操作点下去没反应：
             *   - 导入数据备份：`if (!confirm('导入会覆盖当前所有数据。继续？')) return;` → 永远 return
             *   - 删角色 / 删世界书条目 / 删正则 / 清空聊天：全部静默取消
             *   - store.js 里那个 alert('保存失败…') 也不会显示
             */
            @Override
            public boolean onJsAlert(WebView v, String url, String message,
                                     final android.webkit.JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("知道了", new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface d, int w) { result.confirm(); }
                        })
                        .setCancelable(false)
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView v, String url, String message,
                                      final android.webkit.JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("确定", new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface d, int w) { result.confirm(); }
                        })
                        .setNegativeButton("取消", new DialogInterface.OnClickListener() {
                            @Override public void onClick(DialogInterface d, int w) { result.cancel(); }
                        })
                        .setCancelable(false)
                        .show();
                return true;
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
        // 路径里出现 .. 直接 404，别让 /../ 把 assets 之外的路径拼进来
        if (path.contains("..")) return notFound();
        String name = "www" + path;
        try {
            InputStream in = getAssets().open(name);
            Map<String, String> h = new HashMap<>();
            h.put("Access-Control-Allow-Origin", "*");
            h.put("Cache-Control", "no-cache");
            return new WebResourceResponse(mimeOf(name), "UTF-8", 200, "OK", h, in);
        } catch (IOException e) {
            return notFound();
        }
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                new HashMap<String, String>(),
                new ByteArrayInputStream("not found".getBytes(StandardCharsets.UTF_8)));
    }

    private static WebResourceResponse forbidden() {
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
                new HashMap<String, String>(),
                new ByteArrayInputStream("forbidden".getBytes(StandardCharsets.UTF_8)));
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
            // 交给页面处理（关闭弹层 / 返回上一屏）。
            // 页面要是没回话（JS 抛错、渲染进程卡住），800ms 后兜底退出，
            // 否则会卡在一个按返回没反应的页面上。
            final boolean[] answered = {false};
            web.evaluateJavascript(
                "(function(){"
                + "var s=document.getElementById('sheet');"
                + "if(s&&!s.hidden){window.dispatchEvent(new Event('popstate'));return 'handled';}"
                + "if(window.UI&&UI.screen&&UI.screen!=='home'){window.dispatchEvent(new Event('popstate'));return 'handled';}"
                + "return 'exit';"
                + "})()",
                value -> {
                    answered[0] = true;
                    if ("\"exit\"".equals(value)) finish();
                });
            web.postDelayed(() -> { if (!answered[0]) finish(); }, 800);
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
