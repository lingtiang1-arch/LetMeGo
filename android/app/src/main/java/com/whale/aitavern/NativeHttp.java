package com.whale.aitavern;

import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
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
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 原生 HTTP 桥。
 * WebView 里直接 fetch 第三方 API 会被 CORS 拦住，且拿不到 SSE 流；
 * 这里用 HttpURLConnection 发请求，把数据块通过 evaluateJavascript 推回页面。
 *
 * 安全约束（1.23 起）：
 *  - 只允许访问白名单主机（页面通过 setAllowedHosts 声明，默认只有 api.deepseek.com）
 *  - 只放行 Authorization / Content-Type / Accept 三个请求头
 *  - 不自动跟随跨主机跳转；同主机最多 3 跳，且不接受 https → http 降级
 *  - 响应正文 8MB 上限；流式块合并到 32KB 再推回页面
 *  - 所有 @JavascriptInterface 方法都在后台线程执行，不阻塞页面 JS 线程
 */
public class NativeHttp {

    /** 单次响应最多 8MB，超出立即断开 */
    private static final int MAX_BODY_BYTES = 8 * 1024 * 1024;
    /** 流式推送前先攒到 32KB，减少 evaluateJavascript 次数 */
    private static final int CHUNK_FLUSH_BYTES = 32 * 1024;
    private static final int MAX_REDIRECTS = 3;
    /** 默认允许的主机：本地版直连 DeepSeek 官方接口 */
    private static final String DEFAULT_HOST = "api.deepseek.com";
    /**
     * 只放行这些请求头：
     *  - Authorization / Content-Type / Accept：调模型接口必须的
     *  - X-Device / X-Device-Name：云版设备标识（只走 header，不进 URL）
     * 其余一律丢弃，避免页面把任意头（Cookie、X-Forwarded-* 之类）塞进来。
     */
    private static final Set<String> ALLOWED_HEADERS = new java.util.HashSet<>(
            java.util.Arrays.asList("authorization", "content-type", "accept",
                    "x-device", "x-device-name"));

    private final WebView web;
    private final ThreadPoolExecutor pool;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Map<String, AtomicBoolean> cancels = new ConcurrentHashMap<>();
    /** 允许访问的主机名（小写、不含端口） */
    private final Set<String> hosts = ConcurrentHashMap.newKeySet();

    NativeHttp(WebView web) {
        this.web = web;
        hosts.add(DEFAULT_HOST);
        // 有界线程池：队列满了直接报错，不无限堆积请求
        this.pool = new ThreadPoolExecutor(
                2, 4, 30, TimeUnit.SECONDS,
                new LinkedBlockingQueue<>(64),
                r -> {
                    Thread t = new Thread(r, "lmg-http");
                    t.setDaemon(true);
                    return t;
                });
    }

    /* ---------------- 白名单 ---------------- */

    /**
     * 页面启动/改设置时调用：声明本机允许访问的主机。
     * 参数是 JSON 数组，元素可以是 "https://host:port/path" 或裸主机名。
     * api.deepseek.com 永远保留，避免页面被改坏后连官方接口都发不出去。
     */
    @JavascriptInterface
    public void setAllowedHosts(final String json) {
        if (json == null) return;
        try {
            JSONArray arr = new JSONArray(json);
            Set<String> next = ConcurrentHashMap.newKeySet();
            next.add(DEFAULT_HOST);
            for (int i = 0; i < arr.length(); i++) {
                String h = normalizeHost(arr.optString(i, ""));
                if (h != null) next.add(h);
            }
            hosts.retainAll(next);
            hosts.addAll(next);
        } catch (Exception ignored) {
            // 解析失败就保持原样，不放宽也不收紧
        }
    }

    /** 把 URL 或裸主机名归一成小写主机名；不合法返回 null */
    private static String normalizeHost(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty()) return null;
        try {
            if (s.contains("://")) {
                s = new URL(s).getHost();
            } else {
                int slash = s.indexOf('/');
                if (slash >= 0) s = s.substring(0, slash);
            }
        } catch (Exception e) {
            return null;
        }
        if (s == null) return null;
        s = s.toLowerCase(Locale.ROOT);
        // 去掉端口
        int colon = s.indexOf(':');
        if (colon >= 0) s = s.substring(0, colon);
        if (s.isEmpty() || s.length() > 253) return null;
        if (!s.matches("[a-z0-9]([a-z0-9.-]*[a-z0-9])?")) return null;
        return s;
    }

    /**
     * 局域网/本机地址：http 只对这些放行。
     * 公网走明文 http 等于把 API Key 写在明信片上（中间人直接读走），
     * 所以公网一律要求 https；用户自己的 NAS / 本地推理服务仍然可以用 http。
     */
    private static boolean isPrivateHost(String host) {
        if (host == null || host.isEmpty()) return false;
        if ("localhost".equals(host) || host.endsWith(".localhost")) return true;
        if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".internal")) return true;
        if (host.indexOf(':') >= 0) return false;
        String[] p = host.split("\\.");
        if (p.length != 4) return false;
        try {
            int a = Integer.parseInt(p[0]), b = Integer.parseInt(p[1]);
            if (a == 127 || a == 10) return true;                 // 本机 / 10.0.0.0/8
            if (a == 192 && b == 168) return true;                // 192.168.0.0/16
            if (a == 172 && b >= 16 && b <= 31) return true;      // 172.16.0.0/12
            if (a == 169 && b == 254) return true;                // link-local
            return false;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    /** 校验 scheme + host，不通过就抛 SecurityException（消息直接给页面看） */
    private URL checkUrl(String url) throws SecurityException, IOException {
        URL u = new URL(url);
        String scheme = u.getProtocol() == null ? "" : u.getProtocol().toLowerCase(Locale.ROOT);
        if (!scheme.equals("http") && !scheme.equals("https")) {
            throw new SecurityException("只允许 http/https 请求，已拦截：" + scheme);
        }
        String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
        if (host.isEmpty() || !hosts.contains(host)) {
            throw new SecurityException("地址不在白名单里，已拦截：" + (host.isEmpty() ? url : host));
        }
        if (scheme.equals("http") && !isPrivateHost(host)) {
            throw new SecurityException("公网地址必须用 https（http 会把 Key 明文发出去），已拦截：" + host);
        }
        return u;
    }

    /* ---------------- 对外接口 ---------------- */

    /** 流式 POST（SSE）。数据块以 Base64 回传，避免转义地狱。 */
    @JavascriptInterface
    public void postStream(final String id, final String url, final String headersJson, final String bodyJson) {
        final AtomicBoolean cancel = new AtomicBoolean(false);

        // 登记取消标记要放进真正开跑的任务里：线程池满了 execute 会抛，
        // 之前是先 put 再 submit，被拒的请求会在 cancels 里留一条永远不删的记录。
        submit(() -> {
            cancels.put(id, cancel);
            HttpURLConnection conn = null;
            try {
                conn = openForPost(url, headersJson, bodyJson);
                int code = conn.getResponseCode();

                if (code < 200 || code >= 300) {
                    String detail = readLimited(conn.getErrorStream(), 8 * 1024);
                    emitDone(id, "请求失败（" + code + "）" + trim(detail));
                    return;
                }

                InputStream in = conn.getInputStream();
                byte[] buf = new byte[4096];
                long total = 0;
                java.io.ByteArrayOutputStream acc = new java.io.ByteArrayOutputStream(CHUNK_FLUSH_BYTES * 2);
                int n;
                while ((n = in.read(buf)) != -1) {
                    if (cancel.get()) break;
                    total += n;
                    if (total > MAX_BODY_BYTES) {
                        emitDone(id, "响应过大（超过 8MB），已中断");
                        return;
                    }
                    acc.write(buf, 0, n);
                    if (acc.size() >= CHUNK_FLUSH_BYTES) {
                        emitChunk(id, Base64.encodeToString(acc.toByteArray(), Base64.NO_WRAP));
                        acc.reset();
                    }
                }
                in.close();
                if (acc.size() > 0) {
                    emitChunk(id, Base64.encodeToString(acc.toByteArray(), Base64.NO_WRAP));
                }
                emitDone(id, null);

            } catch (SecurityException se) {
                emitDone(id, se.getMessage());
            } catch (Exception e) {
                emitDone(id, friendly(e));
            } finally {
                if (conn != null) conn.disconnect();
                cancels.remove(id);
            }
        }, () -> { cancels.remove(id); emitDone(id, "请求太多，稍后再试"); });
    }

    /** 异步 GET：后台线程请求，结果回调 window.__nativeResult(id, json) */
    @JavascriptInterface
    public void getAsync(final String id, final String url, final int timeoutMs) {
        submit(() -> emitResult(id, doGet(url, null, timeoutMs)),
                () -> emitResult(id, errJson("请求太多，稍后再试")));
    }

    /** 带请求头的异步 GET（云版拉配置要把设备标识放 header，不放 URL 查询串） */
    @JavascriptInterface
    public void getAsyncH(final String id, final String url, final String headersJson, final int timeoutMs) {
        submit(() -> emitResult(id, doGet(url, headersJson, timeoutMs)),
                () -> emitResult(id, errJson("请求太多，稍后再试")));
    }

    /** 异步非流式 POST（总结、测试连接），结果同样回调 window.__nativeResult */
    @JavascriptInterface
    public void postAsync(final String id, final String url, final String headersJson, final String bodyJson) {
        submit(() -> emitResult(id, doPost(url, headersJson, bodyJson)),
                () -> emitResult(id, errJson("请求太多，稍后再试")));
    }

    @JavascriptInterface
    public void cancel(String id) {
        AtomicBoolean c = cancels.get(id);
        if (c != null) c.set(true);
    }

    /** 把任务丢进有界线程池；满了就回调 busy 分支，不把异常抛进 WebView 线程 */
    private void submit(Runnable task, Runnable busy) {
        try {
            pool.execute(task);
        } catch (RejectedExecutionException e) {
            ui.post(busy);
        }
    }

    private void emitResult(final String id, final String json) {
        final String js = "window.__nativeResult&&window.__nativeResult("
                + JSONObject.quote(id) + "," + JSONObject.quote(json == null ? "" : json) + ")";
        ui.post(() -> web.evaluateJavascript(js, null));
    }

    private static String errJson(String msg) {
        try {
            return new JSONObject().put("error", msg).toString();
        } catch (Exception ignored) {
            return "{\"error\":\"未知错误\"}";
        }
    }

    /* ---------------- 实现 ---------------- */

    private String doGet(final String url, String headersJson, int timeoutMs) {
        if (timeoutMs <= 0) timeoutMs = 15000;
        HttpURLConnection conn = null;
        try {
            URL u = checkUrl(url);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Cache-Control", "no-cache");
            applyHeaders(conn, headersJson);

            int code = conn.getResponseCode();
            if (isRedirect(code)) {
                conn.disconnect();
                return errJson("服务器要求跳转到其它地址，已拒绝");
            }
            String body = code >= 200 && code < 300
                    ? readLimited(conn.getInputStream(), MAX_BODY_BYTES)
                    : readLimited(conn.getErrorStream(), 8 * 1024);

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
        } catch (SecurityException se) {
            return errJson(se.getMessage());
        } catch (Exception e) {
            return errJson(friendly(e));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String doPost(final String url, final String headersJson, final String bodyJson) {
        HttpURLConnection conn = null;
        try {
            conn = openForPost(url, headersJson, bodyJson);
            int code = conn.getResponseCode();
            String body = code >= 200 && code < 300
                    ? readLimited(conn.getInputStream(), MAX_BODY_BYTES)
                    : readLimited(conn.getErrorStream(), 8 * 1024);

            JSONObject out = new JSONObject();
            if (code < 200 || code >= 300) {
                out.put("error", "请求失败（" + code + "）" + trim(body));
            } else {
                out.put("body", body);
            }
            return out.toString();
        } catch (SecurityException se) {
            return errJson(se.getMessage());
        } catch (Exception e) {
            return errJson(friendly(e));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static boolean isRedirect(int code) {
        return code == 301 || code == 302 || code == 303 || code == 307 || code == 308;
    }

    /**
     * 建连 + 发 body。自己处理跳转：
     * 同主机、最多 3 跳、不允许 https → http 降级；跨主机一律拒绝。
     */
    private HttpURLConnection openForPost(String url, String headersJson, String bodyJson) throws Exception {
        String current = url;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            URL u = checkUrl(current);
            HttpURLConnection conn = (HttpURLConnection) u.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            // 后台可能在公网/穿透链路上，给宽一点
            conn.setConnectTimeout(30000);
            conn.setReadTimeout(180000);
            conn.setRequestProperty("Accept", "text/event-stream, application/json");
            applyHeaders(conn, headersJson);

            byte[] payload = bodyJson == null ? new byte[0] : bodyJson.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(payload.length);
            OutputStream os = conn.getOutputStream();
            os.write(payload);
            os.flush();
            os.close();

            int code = conn.getResponseCode();
            if (isRedirect(code)) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.trim().isEmpty()) {
                    throw new IOException("服务器要求跳转但没有给出地址");
                }
                current = resolveRedirect(current, loc);
                continue;
            }
            return conn;
        }
        throw new IOException("跳转次数过多，已中断");
    }

    /** 计算跳转目标，并检查是否越界 */
    private String resolveRedirect(String base, String location) throws Exception {
        URL from = new URL(base);
        URL to = new URL(from, location.trim());
        URL checked = checkUrl(to.toString());
        if (!to.getHost().equalsIgnoreCase(from.getHost())) {
            throw new SecurityException("跳转目标不是同一个主机，已拒绝：" + to.getHost());
        }
        if ("https".equalsIgnoreCase(from.getProtocol()) && "http".equalsIgnoreCase(to.getProtocol())) {
            throw new SecurityException("拒绝 https 降级到 http 的跳转");
        }
        return checked.toString();
    }

    /** 只放行 Authorization / Content-Type / Accept，其余请求头直接丢弃 */
    private static void applyHeaders(HttpURLConnection conn, String headersJson) {
        if (headersJson == null || headersJson.isEmpty()) return;
        try {
            JSONObject h = new JSONObject(headersJson);
            Iterator<String> keys = h.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                if (k == null) continue;
                if (!ALLOWED_HEADERS.contains(k.toLowerCase(Locale.ROOT))) continue;
                String v = h.optString(k, "");
                if (v.isEmpty()) continue;
                // 头里不能有换行，否则会被拼成 CRLF 注入
                if (v.indexOf('\n') >= 0 || v.indexOf('\r') >= 0) continue;
                conn.setRequestProperty(k, v);
            }
        } catch (Exception ignored) {
            // 头 JSON 解析失败就当没有头
        }
    }

    private void emitChunk(final String id, final String b64) {
        final String js = "window.__nativeChunk&&window.__nativeChunk("
                + JSONObject.quote(id) + "," + JSONObject.quote(b64) + ")";
        ui.post(() -> web.evaluateJavascript(js, null));
    }

    private void emitDone(final String id, final String err) {
        final String js = "window.__nativeDone&&window.__nativeDone("
                + JSONObject.quote(id) + "," + JSONObject.quote(err == null ? "" : err) + ")";
        ui.post(() -> web.evaluateJavascript(js, null));
    }

    /** 读取正文，超过上限就截断（错误信息够用就行，别把内存吃光） */
    private static String readLimited(InputStream in, int limit) {
        if (in == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            char[] buf = new char[2048];
            int n;
            while ((n = r.read(buf)) != -1) {
                if (sb.length() + n > limit) {
                    sb.append(buf, 0, Math.max(0, limit - sb.length()));
                    sb.append("…（内容过大已截断）");
                    break;
                }
                sb.append(buf, 0, n);
            }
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
