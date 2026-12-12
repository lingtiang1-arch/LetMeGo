package com.whale.aitavern;

import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 原生 HTTP 桥。
 * WebView 里直接 fetch 第三方 API 会被 CORS 拦住，且拿不到 SSE 流；
 * 这里用 HttpURLConnection 发请求，把数据块通过 evaluateJavascript 推回页面。
 */
public class NativeHttp {

    private final WebView web;
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Map<String, AtomicBoolean> cancels = new ConcurrentHashMap<>();

    NativeHttp(WebView web) {
        this.web = web;
    }

    /** 流式 POST（SSE）。数据块以 Base64 回传，避免转义地狱。 */
    @JavascriptInterface
    public void postStream(final String id, final String url, final String headersJson, final String bodyJson) {
        final AtomicBoolean cancel = new AtomicBoolean(false);
        cancels.put(id, cancel);

        pool.execute(() -> {
            HttpURLConnection conn = null;
            try {
                conn = open(url, headersJson, bodyJson);
                int code = conn.getResponseCode();

                if (code < 200 || code >= 300) {
                    String detail = readAll(conn.getErrorStream());
                    emitDone(id, "请求失败（" + code + "）" + trim(detail));
                    return;
                }

                InputStream in = conn.getInputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) != -1) {
                    if (cancel.get()) break;
                    byte[] chunk = new byte[n];
                    System.arraycopy(buf, 0, chunk, 0, n);
                    emitChunk(id, Base64.encodeToString(chunk, Base64.NO_WRAP));
                }
                in.close();
                emitDone(id, null);

            } catch (Exception e) {
                emitDone(id, friendly(e));
            } finally {
                if (conn != null) conn.disconnect();
                cancels.remove(id);
            }
        });
    }

    /** 非流式 POST，同步返回 JSON 包装结果 */
    @JavascriptInterface
    public String post(final String url, final String headersJson, final String bodyJson) {
        HttpURLConnection conn = null;
        try {
            conn = open(url, headersJson, bodyJson);
            int code = conn.getResponseCode();
            String body = code >= 200 && code < 300
                    ? readAll(conn.getInputStream())
                    : readAll(conn.getErrorStream());

            JSONObject out = new JSONObject();
            if (code < 200 || code >= 300) {
                out.put("error", "请求失败（" + code + "）" + trim(body));
            } else {
                out.put("body", body);
            }
            return out.toString();
        } catch (Exception e) {
            try {
                return new JSONObject().put("error", friendly(e)).toString();
            } catch (Exception ignored) {
                return "{\"error\":\"未知错误\"}";
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** GET，用于拉后台配置 */
    @JavascriptInterface
    public String get(final String url) {
        return doGet(url, 15000);
    }

    /** 异步 GET：后台线程请求，结果回调 window.__nativeResult(id, json)，不阻塞页面 JS 线程 */
    @JavascriptInterface
    public void getAsync(final String id, final String url, final int timeoutMs) {
        pool.execute(() -> emitResult(id, doGet(url, timeoutMs)));
    }

    /** 异步非流式 POST（总结、测试连接），结果同样回调 window.__nativeResult */
    @JavascriptInterface
    public void postAsync(final String id, final String url, final String headersJson, final String bodyJson) {
        pool.execute(() -> emitResult(id, post(url, headersJson, bodyJson)));
    }

    private void emitResult(final String id, final String json) {
        final String js = "window.__nativeResult&&window.__nativeResult("
                + JSONObject.quote(id) + "," + JSONObject.quote(json == null ? "" : json) + ")";
        ui.post(() -> web.evaluateJavascript(js, null));
    }

    private String doGet(final String url, int timeoutMs) {
        if (timeoutMs <= 0) timeoutMs = 15000;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Cache-Control", "no-cache");

            int code = conn.getResponseCode();
            String body = code >= 200 && code < 300
                    ? readAll(conn.getInputStream())
                    : readAll(conn.getErrorStream());

            JSONObject out = new JSONObject();
            if (code < 200 || code >= 300) {
                // 尽量把服务端的错误信息带出来
                String msg = trim(body);
                try {
                    JSONObject err = new JSONObject(body);
                    if (err.has("error")) msg = err.getString("error");
                } catch (Exception ignored) {}
                out.put("error", msg);
            } else {
                out.put("body", body);
            }
            return out.toString();
        } catch (Exception e) {
            try {
                return new JSONObject().put("error", friendly(e)).toString();
            } catch (Exception ignored) {
                return "{\"error\":\"未知错误\"}";
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    @JavascriptInterface
    public void cancel(String id) {
        AtomicBoolean c = cancels.get(id);
        if (c != null) c.set(true);
    }

    /* ---------------- 内部 ---------------- */

    private HttpURLConnection open(String url, String headersJson, String bodyJson) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        // 后台可能在公网/穿透链路上，给宽一点
        conn.setConnectTimeout(30000);
        conn.setReadTimeout(180000);
        conn.setRequestProperty("Accept", "text/event-stream, application/json");

        JSONObject h = new JSONObject(headersJson);
        Iterator<String> keys = h.keys();
        while (keys.hasNext()) {
            String k = keys.next();
            conn.setRequestProperty(k, h.getString(k));
        }

        byte[] payload = bodyJson.getBytes(StandardCharsets.UTF_8);
        conn.setFixedLengthStreamingMode(payload.length);
        OutputStream os = conn.getOutputStream();
        os.write(payload);
        os.flush();
        os.close();
        return conn;
    }

    private void emitChunk(final String id, final String b64) {
        ui.post(() -> web.evaluateJavascript(
                "window.__nativeChunk&&window.__nativeChunk('" + id + "','" + b64 + "')", null));
    }

    private void emitDone(final String id, final String err) {
        final String e = err == null ? "" : err.replace("\\", "\\\\").replace("'", "\\'")
                .replace("\n", " ").replace("\r", " ");
        ui.post(() -> web.evaluateJavascript(
                "window.__nativeDone&&window.__nativeDone('" + id + "','" + e + "')", null));
    }

    private static String readAll(InputStream in) {
        if (in == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            char[] buf = new char[2048];
            int n;
            while ((n = r.read(buf)) != -1) sb.append(buf, 0, n);
        } catch (IOException ignored) {}
        return sb.toString();
    }

    private static String trim(String s) {
        if (s == null) return "";
        s = s.trim();
        return s.length() > 300 ? s.substring(0, 300) : s;
    }

    private static String friendly(Exception e) {
        String m = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
        if (m.contains("Unable to resolve host")) return "连不上网络，检查手机网络或接口地址";
        if (m.contains("timeout") || m.contains("Timeout")) return "请求超时，稍后再试";
        if (m.contains("SSL") || m.contains("Cert")) return "证书错误：" + m;
        return m;
    }
}
