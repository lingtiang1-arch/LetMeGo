/* remote.js — 远程后台对接
   职责：
     1. 生成/记住设备标识
     2. 启动时向后端拉配置（公告、开关、额度）
     3. 把「聊天」转成走后端代理（Key 不上手机）
 */
(function () {

  const DEV_KEY = 'lmg_device_id';
  const CFG_KEY = 'lmg_remote_cfg';

  /* ---------------- 设备标识 ---------------- */
  function deviceId() {
    let id = localStorage.getItem(DEV_KEY);
    if (!id) {
      // 随机 32 位十六进制，作为这台设备的身份
      const arr = new Uint8Array(16);
      (crypto.getRandomValues ? crypto : { getRandomValues: (a) => {
        for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
      } }).getRandomValues(arr);
      id = Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(DEV_KEY, id);
    }
    return id;
  }

  function deviceName() {
    const ua = navigator.userAgent;
    let m = /Android[^;]*;\s*([^)]+)\)/.exec(ua);
    let name = m ? m[1].trim() : 'Android 设备';
    name = name.replace(/Build\/.*$/, '').trim().slice(0, 30);
    return name || 'Android 设备';
  }

  /* ---------------- 版本模式 ---------------- */
  /** 'local' = 纯本地版，'cloud' = 云版（只能用服务器） */
  function mode() {
    try {
      if (window.NativeDevice && window.NativeDevice.mode) {
        return window.NativeDevice.mode();
      }
    } catch (e) {}
    return 'local';   // 网页预览时按本地版
  }

  function isCloud() { return mode() === 'cloud'; }

  /** 云版烤进包里的默认地址 */
  function defaultServer() {
    try {
      if (window.NativeDevice && window.NativeDevice.defaultServer) {
        return String(window.NativeDevice.defaultServer() || '');
      }
    } catch (e) {}
    return '';
  }

  /** 地址是否锁定（锁了就不给用户改） */
  function serverLocked() {
    try {
      if (window.NativeDevice && window.NativeDevice.lockServer) {
        return !!window.NativeDevice.lockServer();
      }
    } catch (e) {}
    return false;
  }

  /**
   * 首次启动时把默认地址写进设置。
   * 用户后来改过的话不覆盖（除非锁定了）。
   *
   * 本地版这里必须**反着做**：老数据（旧版本、导入的备份）里可能残留
   * settings.serverUrl，一旦被读到，isEnabled() 就会把本地版当成云版 ——
   * 表现就是「明明装的本地版，却连上了别人的服务器、还不让填 Key」。
   * 所以本地版启动时把残留地址清掉。
   */
  function ensureServer() {
    const s = Store.settings;
    if (!isCloud()) {
      if (s.serverUrl) {
        delete s.serverUrl;
        Store.saveNow();
      }
      return;
    }
    const def = defaultServer();
    if (!def) return;
    if (serverLocked()) {
      // 锁定的版本：永远用包里带的地址，用户改不了
      if (s.serverUrl !== def) {
        s.serverUrl = def;
        Store.saveNow();
      }
      return;
    }
    // 没锁：只在用户没填过时预填
    if (!s.serverUrl) {
      s.serverUrl = def;
      Store.saveNow();
    }
  }

  /**
   * 云版强制走远程；本地版**永远不走服务器**，只用用户自己填的 Key。
   * 早先写的是 `if (isCloud()) return true; return !!serverBase();`
   * —— 本地版只要数据里残留 serverUrl 就变云版，属于最坑的一种「默认连我的服务器」。
   */
  function isEnabled() {
    return isCloud();
  }

  /* ---------------- 配置缓存 ---------------- */
  let cached = null;

  function loadCached() {
    if (cached) return cached;
    try {
      cached = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
    } catch (e) { cached = null; }
    return cached;
  }

  function saveCached(cfg) {
    cached = cfg;
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
  }

  function serverBase() {
    // 本地版即便数据里有 serverUrl 也不认：防止旧数据/导入备份把它顶成云版
    if (!isCloud()) return '';
    const s = Store.settings;
    let u = (s.serverUrl || '').trim().replace(/\/+$/, '');
    return u;
  }

  /* ---------------- 拉配置 ---------------- */
  async function fetchConfig() {
    if (!isEnabled()) return null;
    // 设备标识只走 header：URL 查询串会进日志、进代理、进浏览器历史
    const url = serverBase() + '/api/config';
    try {
      // 统一走 Net：原生桥能绕开 CORS，浏览器里走 fetch
      const text = await Net.get(url, {
        'X-Device': deviceId(),
        'X-Device-Name': deviceName(),
      });
      const data = JSON.parse(text);
      if (data.error) {
        const err = new Error(data.error);
        err.blocked = /停用/.test(data.error);
        throw err;
      }
      saveCached(data);
      applyToSettings(data);
      return data;
    } catch (e) {
      if (e.status === 403 || /停用/.test(e.message || '')) e.blocked = true;
      const c = loadCached();
      if (c) { e.usingCache = true; applyToSettings(c); }
      throw e;
    }
  }

  /**
   * 把服务端下发的参数写进本地设置。
   * 服务端返回值同样是外部输入：只认白名单字段，数值一律钳到合理区间，
   * 免得一个坏配置把温度写成 9999 或者 maxTokens 写成负数。
   */
  function applyToSettings(cfg) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return;
    const s = Store.settings;
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

    if (typeof cfg.defaultModel === 'string' && /^[A-Za-z0-9._:\/-]{1,80}$/.test(cfg.defaultModel)) {
      s.model = cfg.defaultModel;
    }
    const t = num(cfg.defaultTemp);
    if (t !== null) s.temp = clamp(t, 0, 2);
    const mt = num(cfg.maxTokens);
    if (mt !== null) s.maxTok = Math.round(clamp(mt, 64, 64000));
    if (typeof cfg.memoryOn === 'boolean') s.memOn = cfg.memoryOn;
    const me = num(cfg.memEvery);
    if (me !== null) s.memEvery = Math.round(clamp(me, 5, 500));
    Store.save();
  }

  /* ---------------- 原生桥白名单 ---------------- */
  /**
   * 把「本机要访问的主机」告诉原生桥。
   * 自定义后端（自己搭的 DeepSeek 兼容服务）也要能连，所以从设置里取 host，
   * 而不是在 Java 里写死；api.deepseek.com 在 Java 侧永远保留。
   */
  function allowedHosts() {
    const out = [];
    const add = (v) => {
      try {
        const u = new URL(String(v || ''));
        if (u.hostname && out.indexOf(u.hostname) < 0) out.push(u.hostname);
      } catch (e) {}
    };
    add(Store.settings.baseUrl || 'https://api.deepseek.com');
    add(serverBase());
    return out;
  }

  function syncAllowedHosts() {
    try {
      if (window.NativeHttp && window.NativeHttp.setAllowedHosts) {
        window.NativeHttp.setAllowedHosts(JSON.stringify(allowedHosts()));
      }
    } catch (e) {}
  }

  /** 界面用的当前配置（含缓存） */
  function current() {
    return cached || loadCached();
  }

  /* ---------------- 聊天代理 ---------------- */
  /**
   * 走服务端代理。返回与 Engine.generate 相同的形态：
   * 通过 onText 逐块回调，最终 resolve 完整文本。
   */
  async function chatStream(messages, opts, onText, onReason) {
    if (!isEnabled()) throw new Error('还没设服务器地址');

    const cfg = current() || {};
    if (cfg.allowChat === false) {
      throw new Error('管理员已暂停对话服务');
    }
    if (cfg.quota && cfg.quota.daily > 0 && cfg.quota.left === 0) {
      throw new Error('今天的次数用完了');
    }

    const body = Object.assign({
      model: (Store.settings.model || 'deepseek-flash'),
      messages,
      temperature: Number(Store.settings.temp) || 1.1,
      max_tokens: Number(Store.settings.maxTok) || 1000,
      stream: true,
    }, (window.Engine && Engine.samplingParams) ? Engine.samplingParams(Store.settings) : {});

    const headers = {
      'Content-Type': 'application/json',
      'X-Device': deviceId(),
    };

    let full = '';
    const parser = Net.makeSseParser((t) => {
      full += t;
      onText(t, full);
    }, (r) => {
      if (onReason) onReason(r, r);
    });

    const ctrl = new AbortController();
    chatStream.abort = () => { try { ctrl.abort(); } catch (e) {} };

    await Net.postStream(serverBase() + '/api/chat', headers, body, parser, ctrl.signal);
    return full;
  }

  /** 非流式（记忆总结用） */
  async function chatOnce(messages, opts) {
    if (!isEnabled()) throw new Error('还没设服务器地址');
    const body = Object.assign({
      model: Store.settings.model || 'deepseek-flash',
      messages,
      temperature: 0.3,
      max_tokens: 600,
      stream: false,
    }, opts || {});

    const text = await Net.post(
      serverBase() + '/api/chat',
      { 'Content-Type': 'application/json', 'X-Device': deviceId() },
      body
    );
    const j = JSON.parse(text);
    const c = j.choices && j.choices[0];
    if (!c) throw new Error('返回内容为空');
    return (c.message && c.message.content) || '';
  }

  window.Remote = {
    deviceId, deviceName, isEnabled, serverBase, mode, isCloud,
    defaultServer, serverLocked, ensureServer,
    fetchConfig, current, applyToSettings,
    allowedHosts, syncAllowedHosts,
    chatStream, chatOnce,
  };
})();
