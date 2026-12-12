/* net.js — 网络层
   桌面浏览器：用 fetch 流式
   安卓 App  ：走原生桥（绕过 CORS，且能流式）
*/
(function () {
  const isNative = typeof window.NativeHttp !== 'undefined';

  // ---------- 原生流式回调 ----------
  // id -> { onChunk, onDone, onError, dec }
  // 每条请求持有一个持久的 TextDecoder，避免多字节字符被切断时乱码
  const pending = new Map();
  let seq = 0;

  window.__nativeChunk = function (id, b64) {
    const p = pending.get(String(id));
    if (!p) return;
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const text = p.dec.decode(bytes, { stream: true });
      if (text) p.onChunk(text);
    } catch (e) { /* 忽略单块解码问题 */ }
  };

  window.__nativeDone = function (id, errMsg) {
    const p = pending.get(String(id));
    if (!p) return;
    pending.delete(String(id));
    if (errMsg) p.onError(new Error(errMsg));
    else p.onDone();
  };

  // ---------- 原生异步结果回调（getAsync / postAsync，1.6 起） ----------
  // 旧的同步桥会卡住页面 JS 线程直到网络超时，所以优先走异步接口
  const waiting = new Map();
  window.__nativeResult = function (id, raw) {
    const w = waiting.get(String(id));
    if (!w) return;
    waiting.delete(String(id));
    clearTimeout(w.timer);
    try {
      const r = JSON.parse(raw);
      if (r.error) w.reject(new Error(r.error));
      else w.resolve(r.body);
    } catch (e) { w.reject(e); }
  };

  function nativeAsync(start, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = 'r' + (++seq);
      const timer = setTimeout(() => {
        if (waiting.delete(id)) reject(new Error('请求超时，稍后再试'));
      }, timeoutMs);
      waiting.set(id, { resolve, reject, timer });
      try { start(id); } catch (e) { waiting.delete(id); clearTimeout(timer); reject(e); }
    });
  }

  /**
   * 流式 POST
   * @param {string} url
   * @param {object} headers
   * @param {object} body
   * @param {(text:string)=>void} onChunk
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  function postStream(url, headers, body, onChunk, signal) {
    if (isNative) {
      return new Promise((resolve, reject) => {
        const id = String(++seq);
        let timer = null;
        // 原生桥没有 socket 回调，页面这边只能按「多久没收到块」判断卡死。
        // 不设这个上限，连接被中间设备掐掉时 UI.generating 会永远停不下来。
        const IDLE_MS = 300000;
        const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
        const arm = () => {
          clearTimer();
          timer = setTimeout(() => {
            timer = null;
            if (!pending.has(id)) return;
            pending.delete(id);
            try { window.NativeHttp.cancel(id); } catch (e) {}
            reject(new Error('连接长时间没有响应，已中断'));
          }, IDLE_MS);
        };
        const finish = (ok, err) => {
          clearTimer();
          if (ok) resolve(); else reject(err);
        };
        pending.set(id, {
          onChunk: (t) => { arm(); onChunk(t); },
          onDone: () => finish(true),
          onError: (e) => finish(false, e),
          dec: new TextDecoder('utf-8'),
        });
        arm();
        if (signal) {
          signal.addEventListener('abort', () => {
            try { window.NativeHttp.cancel(id); } catch (e) {}
            const p = pending.get(id);
            if (p) {
              pending.delete(id);
              clearTimer();
              reject(new DOMException('aborted', 'AbortError'));
            }
          });
        }
        try {
          window.NativeHttp.postStream(id, url, JSON.stringify(headers), JSON.stringify(body));
        } catch (e) {
          pending.delete(id);
          clearTimer();
          reject(e);
        }
      });
    }

    // ---- 浏览器实现 ----
    return fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    }).then(async (res) => {
      if (!res.ok) {
        let detail = '';
        try { detail = await res.text(); } catch (e) {}
        throw new Error(httpErrorText(res.status, detail));
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder('utf-8');
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        onChunk(dec.decode(value, { stream: true }));
      }
    });
  }

  /** 非流式 POST（用于总结、测试连接） */
  function post(url, headers, body) {
    if (isNative && window.NativeHttp.postAsync) {
      return nativeAsync((id) => window.NativeHttp.postAsync(id, url, JSON.stringify(headers), JSON.stringify(body)), 200000);
    }
    return fetch(url, {
      method: 'POST', headers, body: JSON.stringify(body),
    }).then(async (res) => {
      const text = await res.text();
      if (!res.ok) throw new Error(httpErrorText(res.status, text));
      return text;
    });
  }

  /** GET 文本。原生桥走 Java，绕开 CORS。headers 可选（云版设备标识只走 header） */
  function get(url, headers) {
    if (isNative && window.NativeHttp.getAsyncH && headers) {
      return nativeAsync(
        (id) => window.NativeHttp.getAsyncH(id, url, JSON.stringify(headers), 8000), 10000);
    }
    if (isNative && window.NativeHttp.getAsync) {
      // 拉配置：8 秒连不上就放弃，用缓存配置，界面不受影响
      return nativeAsync((id) => window.NativeHttp.getAsync(id, url, 8000), 10000);
    }
    return fetch(url, { cache: 'no-store', headers: headers || {} }).then(async (res) => {
      const text = await res.text();
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        try { msg = JSON.parse(text).error || msg; } catch (e) {}
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      return text;
    });
  }

  function httpErrorText(status, detail) {
    let msg = '';
    try {
      const j = JSON.parse(detail);
      msg = (j.error && (j.error.message || j.error)) || j.message || '';
      if (typeof msg === 'object') msg = JSON.stringify(msg);
    } catch (e) {
      msg = (detail || '').slice(0, 200);
    }
    if (status === 401) return 'API Key 不对或已失效（401）' + (msg ? '：' + msg : '');
    if (status === 402) return '余额不足（402）' + (msg ? '：' + msg : '');
    if (status === 429) return '请求太频繁，稍等再试（429）';
    if (status >= 500) return '服务器出错（' + status + '）' + (msg ? '：' + msg : '');
    return '请求失败（' + status + '）' + (msg ? '：' + msg : '');
  }

  /** 解析 SSE 文本块，抽取 delta 文本 */
  function makeSseParser(onText, onReason) {
    // 单条 SSE 行理论上不会这么长；超过 1MB 说明服务端在灌垃圾或没按格式回，
    // 直接丢掉前面的缓冲，避免把整段响应一直留在内存里。
    const MAX_BUF = 1024 * 1024;
    let buf = '';
    return function (chunk) {
      buf += chunk;
      if (buf.length > MAX_BUF) buf = buf.slice(-64 * 1024);
      const lines = buf.split('\n');
      buf = lines.pop();               // 最后一行可能不完整
      for (const line of lines) {
        const t = line.trim();
        if (!t || !t.startsWith('data:')) continue;
        const data = t.slice(5).trim();
        if (data === '[DONE]') continue;
        try {
          const j = JSON.parse(data);
          const d = j.choices && j.choices[0];
          if (!d) continue;
          const delta = d.delta || d.message || {};
          if (delta.content) onText(delta.content);
          // 推理内容不进正文，单独走一条回调（DeepSeek 思考型模型才有）
          if (delta.reasoning_content && onReason) onReason(delta.reasoning_content);
        } catch (e) { /* 忽略不完整帧 */ }
      }
    };
  }

  window.Net = { post, get, postStream, makeSseParser, isNative };
})();
