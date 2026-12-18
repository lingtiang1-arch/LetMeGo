/* ==========================================================================
 * plugin.js —— Let Me Go 插件运行时
 * --------------------------------------------------------------------------
 * 设计目标（照搬 QQ Agent 的「插件机制」，不是搬它的插件）：
 *   1. 清单校验：plugin.json 不合规只降级 + 记录问题，绝不抛到 UI；
 *   2. 能力注册：插件声明 capabilities，别人可以 requires 它（硬依赖）；
 *   3. 钩子总线：五个酒馆语义钩子，按 priority 排序、逐个 try/catch 隔离；
 *   4. 配置持久化：manifest.settings + configSchema 驱动自动生成表单；
 *   5. 包安装：内置包可跳过，用户包只支持 **stored（不压缩）** 的 zip，
 *      其余格式明确报错，不做半支持。
 *
 * 为什么不用 import()：APK 里页面 origin 是 file://（null），Chromium 禁止
 * 从 file:// 加载 ES module（CORS）。所以这里用「读源码文本 → 极简 CJS 求值」：
 *   new Function('module', 'exports', 'api', 'require', src)
 * 插件只写普通 CJS：module.exports = (api) => ({ hooks: {...} })。
 *
 * ⚠️ 安全边界（不假装沙箱）：插件是任意本地 JS，能读到 localStorage 里的
 *    API Key 与聊天记录。UI 里必须原样告知用户。
 *
 * 依赖：无（不引任何 npm 包）。运行时只用到标准浏览器 API。
 * 测试：tools/test_plugin.mjs 会 import 本文件，所以文件末尾同时挂了
 *    window.Plugins / module.exports，两边都能拿。
 * ========================================================================== */
(function (root) {
  'use strict';

  /* ---------------------------------------------------------------- 常量 */

  var PLUGIN_API_VERSION = 1;

  // 分类沿用 QQ Agent 的词表，避免迁移时再映射一次
  var VALID_CATEGORIES = ['model', 'message', 'knowledge', 'media', 'utility', 'fun', 'query'];

  // id 只允许 字母/数字/._-，且必须以字母或数字开头
  var ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
  // 能力名：a.b 形式（与 QQ Agent CAPABILITY_RE 一致）
  var CAPABILITY_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/;

  // 五个酒馆语义钩子
  var HOOKS = ['prompt.sections', 'llm.request', 'stream.chunk', 'message.beforeSave', 'ui.panel'];

  // 异步钩子的超时（毫秒）。同步钩子不吃这个超时，HTTP 钩子走这里兜底。
  var HOOK_TIMEOUT_MS = 800;

  // 核心安全规则占 priority 100，插件最高 99，永远盖不过核心
  var MAX_PRIORITY = 99;

  // 插件状态存这里（与 Store 的 whale_tavern_v1 分开，避免污染主库）
  var STATE_KEY = 'whale_tavern_plugins_v1';

  // 内置插件目录（相对 app/，运行时相对 index.html 所在的 https 来源）。
  // Android 壳用 appassets.androidplatform.net 提供 assets/www，所以是正常 https 来源，
  // fetch('plugins/xxx/plugin.json') 走同源，不会踩 file:// 的跨域限制。
  var BUILTIN_DIR = 'plugins';

  /* ------------------------------------------------------------ 小工具 */

  function nowMs() { return (root.Date && root.Date.now) ? root.Date.now() : 0; }

  function isStr(v) { return typeof v === 'string'; }
  function isFn(v) { return typeof v === 'function'; }
  function isObj(v) { return v !== null && typeof v === 'object'; }

  // 浅拷贝一个对象（钩子 payload 用，免得插件改到宿主内部引用）
  function shallow(obj) {
    var out = {};
    if (!isObj(obj)) return out;
    for (var k in obj) { if (Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k]; }
    return out;
  }

  function trim(v) { return isStr(v) ? v.replace(/^\uFEFF/, '').trim() : ''; }

  function clampPriority(n) {
    var p = Number(n);
    if (!isFinite(p)) return 50;
    if (p > MAX_PRIORITY) return MAX_PRIORITY;
    if (p < 0) return 0;
    return p;
  }

  /* -------------------------------------------------------- 清单校验 */
  /*
   * normalizeManifest(raw, { fallbackId })
   *   → { manifest, problems }
   * 任何情况下都不 throw。problems 是给人看的字符串数组。
   */
  function normalizeManifest(raw, opts) {
    opts = opts || {};
    var problems = [];
    var src = isObj(raw) ? raw : {};

    if (!isObj(raw)) problems.push('清单不是对象');

    // id
    var id = trim(src.id) || trim(opts.fallbackId);
    if (!id) {
      problems.push('缺少 id');
    } else if (!ID_RE.test(id)) {
      problems.push('id 只能包含字母、数字、. _ -，且以字母或数字开头：' + id);
    }

    // apiVersion
    var apiVersion = Number(src.apiVersion);
    if (!isFinite(apiVersion) || apiVersion <= 0) {
      apiVersion = 1;
      problems.push('apiVersion 缺失，按 1 处理');
    } else if (apiVersion > PLUGIN_API_VERSION) {
      problems.push('插件要求 API v' + apiVersion + '，宿主只支持到 v' + PLUGIN_API_VERSION);
    }

    // category
    var category = trim(src.category).toLowerCase();
    if (!category) {
      category = 'utility';
    } else if (VALID_CATEGORIES.indexOf(category) < 0) {
      problems.push('未知分类 ' + category + '，按 utility 处理');
      category = 'utility';
    }

    // capabilities
    var capabilities = [];
    if (Array.isArray(src.capabilities)) {
      src.capabilities.forEach(function (c) {
        var name = trim(c);
        if (!name) return;
        if (!CAPABILITY_RE.test(name)) { problems.push('能力名不合法：' + name); return; }
        if (capabilities.indexOf(name) >= 0) return;
        capabilities.push(name);
      });
    } else if (src.capabilities != null) {
      problems.push('capabilities 必须是数组');
    }

    // requires：硬依赖，缺失 → 依赖未就绪，插件不可用
    var requires = [];
    if (Array.isArray(src.requires)) {
      src.requires.forEach(function (r) {
        var name = trim(isObj(r) ? r.id : r);
        if (!name) return;
        if (name === id) return;                       // 去自依赖
        if (requires.indexOf(name) >= 0) return;
        requires.push(name);
      });
    } else if (src.requires != null) {
      problems.push('requires 必须是数组');
    }

    // settings：只收原始值，别塞函数进去（要能 JSON 序列化）
    var settings = {};
    if (isObj(src.settings)) {
      for (var k in src.settings) {
        if (!Object.prototype.hasOwnProperty.call(src.settings, k)) continue;
        var v = src.settings[k];
        if (isFn(v) || (v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v) && 'toJSON' in v)) {
          problems.push('settings.' + k + ' 不是可序列化的值，已忽略');
          continue;
        }
        settings[k] = v;
      }
    }

    // configSchema：驱动自动表单
    var configSchema = {};
    if (isObj(src.configSchema)) {
      for (var f in src.configSchema) {
        if (!Object.prototype.hasOwnProperty.call(src.configSchema, f)) continue;
        var def = src.configSchema[f];
        if (!isObj(def)) { problems.push('configSchema.' + f + ' 不是对象，已忽略'); continue; }
        var type = trim(def.type).toLowerCase() || 'text';
        if (['text', 'string', 'textarea', 'number', 'boolean', 'checkbox', 'select', 'password'].indexOf(type) < 0) {
          problems.push('configSchema.' + f + ' 的类型 ' + type + ' 不认识，按 text 处理');
          type = 'text';
        }
        if (type === 'string') type = 'text';
        if (type === 'checkbox') type = 'boolean';
        var item = { type: type, label: trim(def.label) || f };
        if (isStr(def.description)) item.description = def.description;
        if (isStr(def.placeholder)) item.placeholder = def.placeholder;
        if (Array.isArray(def.options)) item.options = def.options.map(function (o) {
          return isObj(o) ? { value: o.value, label: trim(o.label) || String(o.value) } : { value: o, label: String(o) };
        });
        if (type === 'number') {
          if (def.min != null && isFinite(Number(def.min))) item.min = Number(def.min);
          if (def.max != null && isFinite(Number(def.max))) item.max = Number(def.max);
          if (def.step != null && isFinite(Number(def.step))) item.step = Number(def.step);
        }
        configSchema[f] = item;
      }
    }

    // prompt：老格式是字符串，统一转成 sections[]
    var prompt = null;
    if (isStr(src.prompt)) {
      var text = src.prompt.trim();
      prompt = { sections: text ? [{ text: text, priority: 50 }] : [] };
    } else if (isObj(src.prompt)) {
      var sections = [];
      if (Array.isArray(src.prompt.sections)) {
        src.prompt.sections.forEach(function (s) {
          var t = isObj(s) ? trim(s.text) : trim(s);
          if (!t) return;
          sections.push({ text: t, priority: clampPriority(isObj(s) ? s.priority : 50) });
        });
      }
      prompt = { sections: sections };
    }

    var enabledByDefault = src.enabledByDefault !== false;

    var manifest = {
      id: id,
      name: trim(src.name) || id || '未命名插件',
      version: trim(src.version) || '0.0.0',
      apiVersion: apiVersion,
      category: category,
      description: trim(src.description),
      author: trim(src.author),
      enabledByDefault: enabledByDefault,
      capabilities: capabilities,
      requires: requires,
      settings: settings,
      configSchema: configSchema,
      prompt: prompt,
    };

    return { manifest: manifest, problems: problems };
  }

  // 只有「没法用」的问题才把插件判死；缺 version 之类只警告
  function isManifestUsable(manifest, problems) {
    if (!isObj(manifest)) return false;
    if (!manifest.id) return false;
    if (!ID_RE.test(manifest.id)) return false;
    if (Number(manifest.apiVersion) > PLUGIN_API_VERSION) return false;
    if (Array.isArray(problems)) {
      for (var i = 0; i < problems.length; i++) {
        var p = problems[i];
        if (p.indexOf('缺少 id') === 0) return false;
        if (p.indexOf('id 只能包含') === 0) return false;
        if (p.indexOf('插件要求 API v') === 0) return false;
      }
    }
    return true;
  }

  /* ------------------------------------------------------ 状态持久化 */

  function loadState() {
    try {
      var raw = root.localStorage ? root.localStorage.getItem(STATE_KEY) : null;
      if (!raw) return { installed: {}, enabled: {}, config: {} };
      var parsed = JSON.parse(raw);
      return {
        installed: isObj(parsed.installed) ? parsed.installed : {},
        enabled: isObj(parsed.enabled) ? parsed.enabled : {},
        config: isObj(parsed.config) ? parsed.config : {},
      };
    } catch (e) {
      return { installed: {}, enabled: {}, config: {} };
    }
  }

  function saveState(state) {
    try {
      if (root.localStorage) root.localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch (e) { /* 配额满了就算了，别崩 */ }
  }

  /* ------------------------------------------------------------ 核心 */

  var state = loadState();
  var registry = {};      // id -> record
  var order = [];         // 装载顺序
  var logBuf = [];
  var LOG_MAX = 200;

  function log(level, text) {
    var line = '[' + level + '] ' + text;
    logBuf.push({ level: level, text: text, at: nowMs() });
    if (logBuf.length > LOG_MAX) logBuf.shift();
    if (root && root.console && root.console[level === 'error' ? 'error' : 'log']) {
      try { root.console[level === 'error' ? 'error' : 'log']('[plugin]', text); } catch (e) {}
    }
    return line;
  }

  function emit(level, id, msg) { log(level, (id ? id + ': ' : '') + msg); }

  // 给插件用的 api 对象
  function makeApi(rec) {
    var id = rec.manifest.id;
    return {
      id: id,
      version: rec.manifest.version,
      apiVersion: PLUGIN_API_VERSION,
      config: rec.manifest.settings,
      log: function (m) { emit('log', id, m); },
      warn: function (m) { emit('warn', id, m); },
      error: function (m) { emit('error', id, m); },
      on: function (hook, fn, priority) { return registerHook(rec, hook, fn, priority); },
      isSkillActive: function (other) { return isEnabled(other); },
      hasCapability: function (cap) { return hasCapability(cap); },
      capability: function (cap) {
        var owner = findOwner(cap);
        return owner ? (owner.exports && owner.exports.providers && owner.exports.providers[cap]) || null : null;
      },
      // 插件之间互相读配置（只读）
      getSkillConfig: function (other) {
        var r = registry[other];
        return r ? shallow(r.manifest.settings) : null;
      },
      storage: makeStorage(id),
    };
  }

  // 极简按插件隔离的存储：只有一个命名空间前缀，不是安全边界
  function makeStorage(id) {
    var prefix = 'lmg_plugin_' + id + '_';
    function key(k) { return prefix + String(k).replace(/[^a-z0-9._-]/gi, '_'); }
    return {
      get: function (k, dflt) {
        try {
          var raw = root.localStorage ? root.localStorage.getItem(key(k)) : null;
          if (raw == null) return dflt;
          return JSON.parse(raw);
        } catch (e) { return dflt; }
      },
      set: function (k, v) {
        try {
          if (root.localStorage) root.localStorage.setItem(key(k), JSON.stringify(v));
          return true;
        } catch (e) { return false; }
      },
      remove: function (k) {
        try { if (root.localStorage) root.localStorage.removeItem(key(k)); } catch (e) {}
      },
    };
  }

  function findOwner(cap) {
    for (var i = 0; i < order.length; i++) {
      var r = registry[order[i]];
      if (r && r.state === 'loaded' && r.manifest.capabilities.indexOf(cap) >= 0) return r;
    }
    return null;
  }

  function hasCapability(cap) {
    return !!findOwner(cap);
  }

  function isEnabled(id) {
    var r = registry[id];
    if (!r) return false;
    return r.state === 'loaded' || r.state === 'disabled';
  }

  function activationState(id) {
    var r = registry[id];
    if (!r) return {
      usable: false,
      ready: false,
      reason: '未安装',
      capabilities: [],
      available: null,
    };
    if (r.state === 'error') {
      return { usable: false, ready: false, reason: r.error || '加载失败', capabilities: [], available: r.available || null };
    }
    var missing = [];
    r.manifest.requires.forEach(function (dep) {
      if (!registry[dep] || registry[dep].state === 'error' || registry[dep].state === 'missing') missing.push(dep);
    });
    var avail = r.available;                   // { ok: boolean, reason?: string } | null
    // pending 也算「装了、能启用」：注册后还没跑过 applyConfigAndEnable 时是 pending，
    // 如果这里只认 loaded/disabled，registerPlugin 里的首次激活就会把自己判成不可用（死循环）。
    var usable = r.state === 'loaded' || r.state === 'disabled' || r.state === 'pending';
    var ready = usable && missing.length === 0 && (!avail || avail.ok !== false);
    var reason = '';
    if (!ready) {
      if (missing.length) reason = '依赖未就绪：' + missing.join(', ');
      else if (avail && avail.ok === false) reason = avail.reason || '当前不可用';
      else if (r.state === 'error') reason = r.error || '加载失败';
      else reason = '未启用';
    }
    return { usable: usable, ready: ready, reason: reason, capabilities: r.manifest.capabilities.slice(), available: avail };
  }

  /* ------------------------------------------------------ 钩子分发 */

  var hookTable = {};   // hook -> [{ pluginId, fn, priority }]
  HOOKS.forEach(function (h) { hookTable[h] = []; });

  function registerHook(rec, hook, fn, priority) {
    if (!isFn(fn)) { emit('warn', rec.manifest.id, '钩子 ' + hook + ' 的处理器不是函数'); return false; }
    if (HOOKS.indexOf(hook) < 0) { emit('warn', rec.manifest.id, '未知钩子：' + hook); return false; }
    var list = hookTable[hook];
    // 一个插件对同一个钩子只占一个位置。
    // 早先按 fn 身份去重，但插件每次 loadPlugin 都 new Function 重新求值，
    // 生成的是新函数对象，=== 比不过 → 反复开关插件会越挂越多，
    // 同一段文字在提示词里出现好几遍。所以按 pluginId 覆盖，不按函数身份。
    for (var i = 0; i < list.length; i++) {
      if (list[i].pluginId === rec.manifest.id) {
        list[i].fn = fn;
        list[i].priority = clampPriority(priority == null ? 50 : priority);
        return true;
      }
    }
    list.push({ pluginId: rec.manifest.id, fn: fn, priority: clampPriority(priority == null ? 50 : priority) });
    // 稳定排序：同优先级保持装载顺序
    list.sort(function (a, b) {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return order.indexOf(a.pluginId) - order.indexOf(b.pluginId);
    });
    return true;
  }

  function unregisterPlugin(id) {
    HOOKS.forEach(function (h) {
      hookTable[h] = hookTable[h].filter(function (it) { return it.pluginId !== id; });
    });
  }

  /*
   * 同步分发：payload 按插件返回的对象浅合并（后返回的覆盖先返回的）。
   * 任何插件抛错只记日志，不影响别人。
   * 返回合并后的 payload；没有插件注册时直接返回原对象（零开销）。
   */
  function invokeSync(hook, payload) {
    var list = hookTable[hook];
    if (!list || !list.length) return payload;
    var out = payload;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var r = registry[it.pluginId];
      if (!r || r.state !== 'loaded') continue;
      if (!r.enabled || !r.activation.ready) continue;
      try {
        var res = it.fn(shallow(out));
        if (isObj(res)) {
          // 允许插件用 null 表示「不改」
          out = Object.assign(shallow(out), res);
        }
      } catch (e) {
        emit('error', it.pluginId, '钩子 ' + hook + ' 抛出异常：' + (e && e.message ? e.message : String(e)));
      }
    }
    return out;
  }

  // 只收集返回值、不合并（prompt.sections 需要拿到全部 sections 再排序）
  function collect(hook, payload) {
    var list = hookTable[hook];
    var results = [];
    if (!list || !list.length) return results;
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      var r = registry[it.pluginId];
      if (!r || r.state !== 'loaded' || !r.enabled || !r.activation.ready) continue;
      try {
        var res = it.fn(shallow(payload));
        if (res !== undefined && res !== null) results.push({ pluginId: it.pluginId, priority: it.priority, value: res });
      } catch (e) {
        emit('error', it.pluginId, '钩子 ' + hook + ' 抛出异常：' + (e && e.message ? e.message : String(e)));
      }
    }
    return results;
  }

  /*
   * 异步分发：给需要等网络/IO 的钩子用（ui.panel、llm.request 的远端场景）。
   * 每个处理器单独超时 HOOK_TIMEOUT_MS，超时就当没返回。
   * 注意：stream.chunk 这种逐 token 的钩子**不要**走异步，会把流拖成 PPT。
   */
  function invokeAsync(hook, payload) {
    var list = hookTable[hook];
    if (!list || !list.length) return Promise.resolve(payload);
    var tasks = list.map(function (it) {
      var r = registry[it.pluginId];
      if (!r || r.state !== 'loaded' || !r.enabled || !r.activation.ready) return null;
      return new Promise(function (resolve) {
        var done = false;
        var timer = root.setTimeout(function () {
          if (done) return;
          done = true;
          emit('warn', it.pluginId, '钩子 ' + hook + ' 超时（' + HOOK_TIMEOUT_MS + 'ms），已跳过');
          resolve(null);
        }, HOOK_TIMEOUT_MS);
        try {
          var res = it.fn(shallow(payload));
          if (res && isFn(res.then)) {
            res.then(function (v) {
              if (done) return;
              done = true;
              root.clearTimeout(timer);
              resolve(v);
            }, function (e) {
              if (done) return;
              done = true;
              root.clearTimeout(timer);
              emit('error', it.pluginId, '钩子 ' + hook + ' 异步异常：' + (e && e.message ? e.message : String(e)));
              resolve(null);
            });
          } else {
            if (done) return;
            done = true;
            root.clearTimeout(timer);
            resolve(res);
          }
        } catch (e) {
          if (done) return;
          done = true;
          root.clearTimeout(timer);
          emit('error', it.pluginId, '钩子 ' + hook + ' 抛出异常：' + (e && e.message ? e.message : String(e)));
          resolve(null);
        }
      });
    }).filter(Boolean);

    if (!tasks.length) return Promise.resolve(payload);

    return Promise.all(tasks).then(function (vals) {
      var out = payload;
      vals.forEach(function (v) { if (isObj(v)) out = Object.assign(shallow(out), v); });
      return out;
    });
  }

  /* ------------------------------------------------------ 插件装载 */

  function recordFrom(id, manifest, problems, source) {
    return {
      manifest: manifest,
      problems: problems,
      source: source,             // 'builtin' | 'user'
      exports: null,
      enabled: false,
      state: 'pending',           // pending | loaded | disabled | error
      error: '',
      available: null,
      config: {},
    };
  }

  function applyConfigAndEnable(rec) {
    var id = rec.manifest.id;
    var saved = state.config[id];
    // 就地合并进 rec.manifest.settings，**不能换对象**。
    //
    // 这里是 1.30「改完配置不重启不生效」的真根因：makeApi 里 api.config 指向
    // rec.manifest.settings，插件在 setup 时把它存成 apiRef.config。而 refreshActivation()
    // 会对每个插件再跑一遍本函数（setEnabled / setConfig 都会触发），
    // 早先写的是 rec.manifest.settings = merged —— 换成了新对象，
    // 插件手里那份还是旧的，之后 setConfig 再怎么就地改也改不到它。
    //
    // 所以：对象身份必须从头到尾不变，只改内容。
    var live = isObj(rec.manifest.settings) ? rec.manifest.settings : (rec.manifest.settings = {});
    var merged = shallow(live);
    if (isObj(saved)) for (var k in saved) { if (Object.prototype.hasOwnProperty.call(saved, k)) merged[k] = saved[k]; }
    for (var k1 in live) {
      if (Object.prototype.hasOwnProperty.call(live, k1) &&
          !Object.prototype.hasOwnProperty.call(merged, k1)) delete live[k1];
    }
    for (var k2 in merged) { if (Object.prototype.hasOwnProperty.call(merged, k2)) live[k2] = merged[k2]; }

    var enabled;
    if (Object.prototype.hasOwnProperty.call(state.enabled, id)) enabled = !!state.enabled[id];
    else enabled = rec.manifest.enabledByDefault !== false;
    // 依赖未就绪的插件先不启用，等依赖装上后由 refresh() 打开
    var act = activationState(id);
    rec.activation = act;
    rec.enabled = enabled && act.usable;
    rec.state = rec.enabled ? 'loaded' : (act.usable ? 'disabled' : 'error');
    if (!act.usable && !rec.error) rec.error = act.reason || '不可用';
    if (enabled && !act.ready) {
      rec.state = 'disabled';
      emit('warn', id, '暂不可用：' + act.reason);
    }
  }

  function refreshActivation() {
    // 先把所有记录重置成 pending，再按依赖顺序重算
    order.forEach(function (id) {
      var r = registry[id];
      if (!r || r.state === 'error') return;
      r.state = 'pending';
    });
    order.forEach(function (id) {
      var r = registry[id];
      if (!r || r.state === 'error') return;
      applyConfigAndEnable(r);
    });
  }

  /*
   * 注册一个插件（不执行代码）。
   *   entry: { manifestRaw, source, loadSource: () => string }
   * 返回 record。
   */
  function registerPlugin(entry) {
    var fallbackId = trim(entry.id);
    var norm = normalizeManifest(entry.manifestRaw, { fallbackId: fallbackId });
    var id = norm.manifest.id;
    if (!id) {
      emit('error', '', '跳过没有 id 的插件包');
      return null;
    }
    norm.problems.forEach(function (p) { emit('warn', id, p); });
    if (!isManifestUsable(norm.manifest, norm.problems)) {
      var bad = recordFrom(id, norm.manifest, norm.problems, entry.source || 'user');
      bad.state = 'error';
      bad.error = norm.problems.join('；');
      registry[id] = bad;
      if (order.indexOf(id) < 0) order.push(id);
      return bad;
    }
    var rec = recordFrom(id, norm.manifest, norm.problems, entry.source || 'user');
    rec.loadSource = entry.loadSource;
    registry[id] = rec;
    if (order.indexOf(id) < 0) order.push(id);
    applyConfigAndEnable(rec);
    return rec;
  }

  // 执行插件代码。失败只把该插件标死，不影响其它。
  function loadPlugin(id) {
    var rec = registry[id];
    if (!rec) return { ok: false, error: '未安装' };
    if (rec.exports) return { ok: true };
    var src;
    try {
      src = isFn(rec.loadSource) ? rec.loadSource() : '';
    } catch (e) {
      rec.state = 'error';
      rec.error = '读取插件代码失败：' + (e && e.message ? e.message : String(e));
      emit('error', id, rec.error);
      return { ok: false, error: rec.error };
    }
    if (!isStr(src) || !src.trim()) {
      rec.state = 'error';
      rec.error = '插件代码为空';
      emit('error', id, rec.error);
      return { ok: false, error: rec.error };
    }

    var module = { exports: {} };
    var api = makeApi(rec);
    try {
      var fn;
      try {
        fn = new Function('module', 'exports', 'api', 'require', src);
      } catch (e) {
        rec.state = 'error';
        rec.error = '插件语法错误：' + (e && e.message ? e.message : String(e));
        emit('error', id, rec.error);
        return { ok: false, error: rec.error };
      }
      fn(module, module.exports, api, function (name) {
        throw new Error('插件不能 require：' + name);
      });
    } catch (e) {
      rec.state = 'error';
      rec.error = '插件执行出错：' + (e && e.stack ? String(e.stack).split('\n')[0] : String(e));
      emit('error', id, rec.error);
      return { ok: false, error: rec.error };
    }

    var exported = module.exports;
    rec.exports = isFn(exported) ? { setup: exported } : (isObj(exported) ? exported : {});

    // 1) setup(api) / register(api)
    var init = rec.exports.setup || rec.exports.register;
    if (isFn(init)) {
      try {
        var ret = init(api);
        if (isObj(ret) && !rec.exports.hooks) rec.exports.hooks = ret.hooks;
      } catch (e) {
        rec.state = 'error';
        rec.error = 'setup 出错：' + (e && e.stack ? String(e.stack).split('\n')[0] : String(e));
        emit('error', id, rec.error);
        return { ok: false, error: rec.error };
      }
    }

    // 2) 直接导出 hooks
    if (isObj(rec.exports.hooks)) {
      for (var hook in rec.exports.hooks) {
        if (!Object.prototype.hasOwnProperty.call(rec.exports.hooks, hook)) continue;
        var def = rec.exports.hooks[hook];
        var handler = isFn(def) ? def : (isObj(def) ? def.fn || def.handler : null);
        var prio = isObj(def) && def.priority != null ? def.priority : 50;
        if (isFn(handler)) registerHook(rec, hook, handler, prio);
      }
    }

    // 3) available()
    if (isFn(rec.exports.available)) {
      try {
        var a = rec.exports.available();
        rec.available = isObj(a) ? a : { ok: a !== false };
      } catch (e) {
        emit('warn', id, 'available() 抛错：' + (e && e.message ? e.message : String(e)));
        rec.available = { ok: true };
      }
    }

    rec.state = rec.enabled ? 'loaded' : 'disabled';
    rec.activation = activationState(id);
    return { ok: true };
  }

  /*
   * 把上次装好的 zip 插件从 state.installed 恢复进 registry。
   *
   * 为什么必须有这一步：installFromZip 把 { files, at } 存进了 localStorage，
   * 但注册表 registry 只在内存里。重启后如果不重建，用户装的插件会凭空消失——
   * 表现就是「装完能用，退出重进没了」，而 state.installed 还占着存储。
   *
   * files 里的内容在装包时已经解码成文本（rel -> string），直接用就行，
   * 不需要再走一遍 inflate。清单坏掉的包保持静默忽略，不能把启动拖崩。
   */
  function restoreInstalled() {
    var ids = Object.keys(state.installed || {});
    var restored = 0;
    ids.forEach(function (id) {
      var rec0 = state.installed[id];
      if (!rec0 || !isObj(rec0.files)) { delete state.installed[id]; return; }
      var files = rec0.files;
      if (!isStr(files['index.js']) || !isStr(files['plugin.json'])) {
        // 包不完整（比如老版本装下的），丢掉记录免得每次启动都报错
        delete state.installed[id];
        return;
      }
      if (registry[id]) return;   // scanBuiltin 已经先一步注册了（内置插件）
      var manifestRaw;
      try { manifestRaw = JSON.parse(files['plugin.json']); } catch (e) { return; }
      registerPlugin({
        id: id,
        manifestRaw: manifestRaw,
        source: 'user',
        loadSource: function () { return files['index.js']; },
      });
      restored++;
    });
    return restored;
  }

  /*
   * 启动：先发现内置插件（fetch plugins/manifest.json），再装载全部已启用插件。
   *
   * 顺序不能反 —— 早先只在这里 loadPlugin，内置插件要等用户点进插件页才由
   * scanBuiltin 补上，等于「装好了但没生效」。发现失败（没有 plugins/ 目录、
   * Android 上读不到）不能拖垮启动，所以整段 catch 掉当没有内置插件。
   *
   * 返回 Promise<{ loaded, failed }>：app.js 用 .then 接。
   */
  function boot() {
    // 先把上次装上（zip / 内置）的插件从 localStorage 恢复进 registry，
    // 否则重启后 order 是空的，下面的装载循环什么都遍历不到。
    restoreInstalled();

    var scan;
    try {
      scan = scanBuiltin();
    } catch (e) {
      scan = Promise.resolve({ found: 0, loaded: 0, failed: 0 });
    }
    if (!scan || !isFn(scan.then)) scan = Promise.resolve(scan);

    return scan.then(function () {
      var loaded = 0, failed = 0;
      order.forEach(function (id) {
        var rec = registry[id];
        if (!rec || !rec.enabled) return;
        if (rec.state === 'loaded' && rec.exports) { loaded++; return; }
        var r = loadPlugin(id);
        if (r.ok) loaded++; else failed++;
      });
      refreshActivation();
      return { loaded: loaded, failed: failed };
    }, function () {
      // 内置插件发现失败：至少把用户从 zip 装的插件装起来
      var loaded = 0, failed = 0;
      order.forEach(function (id) {
        var rec = registry[id];
        if (!rec || !rec.enabled) return;
        var r = loadPlugin(id);
        if (r.ok) loaded++; else failed++;
      });
      refreshActivation();
      return { loaded: loaded, failed: failed };
    });
  }

  /* ------------------------------------------------------ 公共操作 */

  function list() {
    return order.map(function (id) { return describe(id); }).filter(Boolean);
  }

  function describe(id) {
    var r = registry[id];
    if (!r) return null;
    var act = activationState(id);
    return {
      id: r.manifest.id,
      name: r.manifest.name,
      version: r.manifest.version,
      category: r.manifest.category,
      description: r.manifest.description,
      author: r.manifest.author,
      capabilities: r.manifest.capabilities.slice(),
      requires: r.manifest.requires.slice(),
      configSchema: r.manifest.configSchema,
      settings: shallow(r.manifest.settings),
      source: r.source,
      enabled: !!r.enabled,
      state: r.state,
      ready: act.ready,
      reason: act.reason,
      problems: r.problems.slice(),
      error: r.error,
    };
  }

  function setEnabled(id, on) {
    var r = registry[id];
    if (!r) return false;
    if (on) {
      var act = activationState(id);
      if (!act.usable) { emit('error', id, '无法启用：' + act.reason); return false; }
      if (act.ready || (!act.available && !r.manifest.requires.length)) {
        r.enabled = true;
        state.enabled[id] = true;
        saveState(state);
        // 关掉时 unregisterPlugin 摘掉了钩子，但 exports 还留着；
        // loadPlugin 见到 exports 会提前返回，导致 setup(api) 不再跑、钩子挂不回来。
        // 所以重开前先丢掉缓存，强制重新求值。
        r.exports = null;
        var res = loadPlugin(id);
        if (!res.ok) { r.enabled = false; state.enabled[id] = false; saveState(state); return false; }
        refreshActivation();
        return true;
      }
      emit('error', id, '无法启用：' + act.reason);
      return false;
    }
    r.enabled = false;
    state.enabled[id] = false;
    saveState(state);
    unregisterPlugin(id);
    r.state = 'disabled';
    refreshActivation();
    return true;
  }

  function setConfig(id, patch) {
    var r = registry[id];
    if (!r || !isObj(patch)) return false;
    var next = shallow(state.config[id] || {});
    for (var k in patch) { if (Object.prototype.hasOwnProperty.call(patch, k)) next[k] = patch[k]; }
    state.config[id] = next;
    saveState(state);
    // 就地改 rec.manifest.settings，**不能换成新对象**：
    // makeApi 里 api.config 直接指向这个对象，插件在 setup 时通常存下 api 引用
    // （apiRef.config），一旦换引用，插件读到的永远是装载那一刻的旧值。
    // 早先这里写的是 var live = shallow(...); r.manifest.settings = live;
    // 结果「改完配置不重载就生效」是假的，只有重新 loadPlugin 才对。
    var live = isObj(r.manifest.settings) ? r.manifest.settings : (r.manifest.settings = {});
    for (var k3 in live) {
      if (Object.prototype.hasOwnProperty.call(live, k3) &&
          !Object.prototype.hasOwnProperty.call(next, k3)) delete live[k3];
    }
    for (var k2 in next) { if (Object.prototype.hasOwnProperty.call(next, k2)) live[k2] = next[k2]; }
    r.settings = live;
    return true;
  }

  /* ------------------------------------------------------ zip / 内置扫描 */

  /*
   * 极简 zip 读取：只支持 stored（method 0）与 deflate（method 8），
   * 靠中央目录定位，不处理分卷/加密/ZIP64 以外的花活。
   * 为什么自己写：APK 里没有 npm 依赖，也不想为「装个插件」拉一个库进来。
   *
   * @param {ArrayBuffer|Uint8Array} buf
   * @returns {{ok:boolean, files?:Object<string,string>, error?:string, method?:string}}
   */
  function readZip(buf) {
    var bytes;
    try {
      bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    } catch (e) {
      return { ok: false, error: '读不到文件内容' };
    }
    if (bytes.length < 22) return { ok: false, error: '不是 zip：文件太短' };

    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // 从尾部往前找中央目录结束标记 EOCD(0x06054b50)，注释最长 65535
    var eocd = -1;
    var stop = Math.max(0, bytes.length - 22 - 65535);
    for (var i = bytes.length - 22; i >= stop; i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return { ok: false, error: '不是 zip：找不到目录结尾标记' };

    var count = view.getUint16(eocd + 10, true);
    var cdOff = view.getUint32(eocd + 16, true);
    if (!count) return { ok: false, error: 'zip 里没有文件' };
    if (cdOff >= bytes.length) return { ok: false, error: 'zip 目录偏移越界' };

    var files = {};
    var methods = {};
    var p = cdOff;
    for (var n = 0; n < count; n++) {
      if (p + 46 > bytes.length) return { ok: false, error: 'zip 目录被截断' };
      if (view.getUint32(p, true) !== 0x02014b50) return { ok: false, error: 'zip 目录项损坏' };
      var nameLen = view.getUint16(p + 28, true);
      var extraLen = view.getUint16(p + 30, true);
      var cmtLen = view.getUint16(p + 32, true);
      var method = view.getUint16(p + 10, true);
      var compSize = view.getUint32(p + 20, true);
      var localOff = view.getUint32(p + 42, true);
      var nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
      var name = '';
      try {
        name = new TextDecoder('utf-8').decode(nameBytes);
      } catch (e) {
        for (var q = 0; q < nameBytes.length; q++) name += String.fromCharCode(nameBytes[q]);
      }
      // Windows 的「压缩为 ZIP」可能写反斜杠
      name = name.replace(/\\/g, '/');
      p += 46 + nameLen + extraLen + cmtLen;

      if (name.slice(-1) === '/') continue;              // 目录项
      if (name.indexOf('..') >= 0) continue;             // 防路径穿越

      // 本地文件头：30 字节 + 文件名 + extra
      if (localOff + 30 > bytes.length) return { ok: false, error: 'zip 本地头越界：' + name };
      if (view.getUint32(localOff, true) !== 0x04034b50) return { ok: false, error: 'zip 本地头损坏：' + name };
      var lNameLen = view.getUint16(localOff + 26, true);
      var lExtraLen = view.getUint16(localOff + 28, true);
      var dataOff = localOff + 30 + lNameLen + lExtraLen;
      if (dataOff + compSize > bytes.length) return { ok: false, error: 'zip 数据越界：' + name };
      var raw = bytes.subarray(dataOff, dataOff + compSize);

      if (method === 0) {
        files[name] = raw;
        methods[name] = 0;
      } else if (method === 8) {
        files[name] = raw;                                // 存压缩后的字节，解压交给 zlib
        methods[name] = 8;
      } else {
        return { ok: false, error: '不支持的压缩方式（method ' + method + '）' };
      }
    }
    return { ok: true, files: files, methods: methods };
  }

  // Uint8Array → UTF-8 字符串
  function bytesToText(u8) {
    try {
      return new TextDecoder('utf-8').decode(u8);
    } catch (e) {
      var s = '';
      for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
      return s;
    }
  }

  /*
   * 安装用户插件包（.zip）。
   * 只认两种布局：
   *   plugin.json 在根目录        ← 推荐
   *   某个单层目录下（如 hello/plugin.json）← 允许一层包装（从 GitHub 下载常这样）
   * 另外必须带 index.js。
   *
   * 解压：stored 直接读；deflate 用浏览器自带的 DecompressionStream('deflate-raw')
   * 异步解。Windows 资源管理器 / Compress-Archive / .NET ZipArchive 默认都写 deflate，
   * 只收 stored 会让绝大多数人第一次装包就失败，所以这里真支持 deflate。
   * 老 WebView 没有 DecompressionStream 时退回明确报错，不做半支持。
   */
  function installFromZip(target, onDone) {
    var ok = function (msg) { if (isFn(onDone)) onDone({ ok: true, message: msg }); };
    var bad = function (msg) { emit('error', '', '装包失败：' + msg); if (isFn(onDone)) onDone({ ok: false, error: msg }); };

    var file = target && target.files ? target.files[0] : target;
    if (!file) { bad('没有选文件'); return; }
    if (typeof file.name === 'string' && !/\.zip$/i.test(file.name)) {
      bad('只支持 .zip 插件包'); return;
    }
    if (isFn(file.arrayBuffer)) {
      file.arrayBuffer().then(function (ab) { finish(ab); }, function (e) {
        bad('读文件失败：' + (e && e.message ? e.message : String(e)));
      });
    } else if (isFn(file.slice) && isFn(file.slice(0).arrayBuffer)) {
      file.slice(0).arrayBuffer().then(function (ab) { finish(ab); }, function (e) {
        bad('读文件失败：' + (e && e.message ? e.message : String(e)));
      });
    } else {
      bad('这个环境读不了文件'); return;
    }

    function finish(ab) {
      var z = readZip(ab);
      if (!z.ok) { bad(z.error); return; }

      // 找 plugin.json（根目录优先）
      var names = Object.keys(z.files);
      var jsonPath = null;
      for (var i = 0; i < names.length; i++) {
        if (names[i] === 'plugin.json') { jsonPath = names[i]; break; }
      }
      if (!jsonPath) {
        for (var j = 0; j < names.length; j++) {
          var parts = names[j].split('/');
          if (parts.length === 2 && parts[1] === 'plugin.json') { jsonPath = names[j]; break; }
        }
      }
      if (!jsonPath) { bad('包里没有 plugin.json'); return; }
      var baseDir = jsonPath === 'plugin.json' ? '' : jsonPath.slice(0, jsonPath.length - 'plugin.json'.length);

      var indexPath = baseDir + 'index.js';
      if (!z.files[indexPath]) { bad('包里没有 index.js（要和 plugin.json 放一起）'); return; }

      // 收文件：stored 直接读；deflate 走 DecompressionStream 异步解
      var picked = [];
      for (var k = 0; k < names.length; k++) {
        var nm = names[k];
        if (baseDir && nm.indexOf(baseDir) !== 0) continue;
        var rel = baseDir ? nm.slice(baseDir.length) : nm;
        if (!rel) continue;
        picked.push({ name: nm, rel: rel, m: z.methods[nm] });
      }

      inflateAll(picked.map(function (x) { return z.files[x.name]; }),
        picked.map(function (x) { return x.m; })).then(function (texts) {
        var out = {};
        for (var q = 0; q < picked.length; q++) out[picked[q].rel] = texts[q];
        afterInflate(out);
      }, function (e) {
        bad((e && e.message) || '解包失败');
      });

      function afterInflate(out) {
      var manifestRaw;
      try { manifestRaw = JSON.parse(out['plugin.json']); } catch (e) { bad('plugin.json 不是合法 JSON'); return; }

      var id = trim(manifestRaw && manifestRaw.id);
      if (!id) { bad('plugin.json 里没有 id'); return; }

      var rec = registerPlugin({
        id: id,
        manifestRaw: manifestRaw,
        source: 'user',
        loadSource: function () { return out['index.js']; },
      });
      if (!rec) { bad('清单被拒'); return; }

      // 记下来，下次启动还能读到（localStorage 有配额，插件包一般很小）
      state.installed[id] = { files: out, at: nowMs() };
      saveState(state);

      if (rec.state === 'error') { bad(rec.error || '加载失败'); return; }

      var res = loadPlugin(id);
      if (!res.ok) { bad(res.error || '加载失败'); return; }
      ok('已装上「' + rec.manifest.name + '」');
      }
    }
  }

  /*
   * 批量把 zip 里的字节解成文本。method 0 原样；method 8 用 DecompressionStream。
   * 返回 Promise<string[]>，顺序与输入一致。
   *
   * 为什么不用 zlib：APK 里没有 npm 依赖，而 DecompressionStream('deflate-raw')
   * 恰好就是 zip 用的裸 deflate，前端零依赖就能拿到。
   */
  function inflateAll(blobs, methods) {
    var hasDeflate = methods.indexOf(8) >= 0;
    // 老 WebView 没有 DecompressionStream：只有真的遇到 deflate 才报错，
    // 全 stored 的包照样能装 —— 不能让旧系统连不压缩的包都装不上。
    if (hasDeflate && typeof DecompressionStream !== 'function') {
      return Promise.reject(new Error(
        '这个系统的 WebView 太旧，解不开压缩过的 zip；请用「存储」模式重新打包，或升级系统'));
    }
    var jobs = blobs.map(function (u8, i) {
      if (methods[i] === 0) return Promise.resolve(bytesToText(u8));
      var ds = new DecompressionStream('deflate-raw');
      var stream = new Blob([u8]).stream().pipeThrough(ds);
      return new Response(stream).arrayBuffer().then(function (ab) {
        return bytesToText(new Uint8Array(ab));
      }, function () {
        throw new Error('zip 里的文件解压失败（可能已损坏）');
      });
    });
    return Promise.all(jobs);
  }

  /*
   * 扫描内置插件目录。用 fetch 相对路径，Android 壳里是 https 同源，没问题。
   *
   * 麻烦点：静态资源目录没法列目录，所以内置插件必须登记在
   * plugins/manifest.json（一个 id 数组）里。找不到这个索引就跳过，不算错。
   *
   * @param {(info:{found:number,loaded:number,failed:number})=>void} [onDone]
   */
  function scanBuiltin(onDone) {
    var finish = function (info) {
      if (isFn(onDone)) { try { onDone(info); } catch (e) {} }
      return info;
    };
    if (typeof fetch !== 'function') return Promise.resolve(finish({ found: 0, loaded: 0, failed: 0 }));

    var idxUrl = BUILTIN_DIR + '/manifest.json';
    return fetch(idxUrl, { cache: 'no-cache' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (idx) {
        var ids = Array.isArray(idx) ? idx : (idx && Array.isArray(idx.plugins) ? idx.plugins : []);
        var found = 0, loaded = 0, failed = 0;

        // 逐个读清单（串行：内置插件只有几个，并行没意义还容易打满连接数）
        return ids.reduce(function (chain, rawId) {
          return chain.then(function () {
            var id = trim(rawId);
            if (!id || !ID_RE.test(id)) return null;
            found++;
            // 已经装过（上次启动的 saveState 恢复了用户包/内置包）就跳过
            if (registry[id]) { loaded++; return null; }
            var manifestRaw = null;
            var codeText = '';
            return fetch(BUILTIN_DIR + '/' + id + '/plugin.json', { cache: 'no-cache' })
              .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.json();
              })
              .then(function (raw) {
                manifestRaw = raw;
                // 源码预读：loadPlugin 里的 loadSource 是同步的，而同步 XHR 在
                // Android WebView 上会被拦（且已废弃），所以先异步拿到手再闭包传进去。
                return fetch(BUILTIN_DIR + '/' + id + '/index.js', { cache: 'no-cache' });
              })
              .then(function (r) {
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.text();
              })
              .then(function (src) {
                codeText = src;
                var rec = registerPlugin({
                  id: id,
                  manifestRaw: manifestRaw,
                  source: 'builtin',
                  loadSource: function () { return codeText; },
                });
                if (!rec) { failed++; return null; }
                if (rec.state === 'error') { failed++; return null; }
                loaded++;
                return null;
              })
              .catch(function (e) {
                failed++;
                emit('warn', id, '内置插件读不到：' + (e && e.message ? e.message : String(e)));
              });
          });
        }, Promise.resolve()).then(function () {
          return finish({ found: found, loaded: loaded, failed: failed });
        });
      })
      .catch(function () {
        // 没有索引文件是正常状态（老版本包 / 开发时没放插件）
        return finish({ found: 0, loaded: 0, failed: 0 });
      });
  }

  function uninstall(id) {
    if (!registry[id]) return false;
    // 清掉这个插件的私有存储，免得重装后带着上次的值
    try {
      if (root.localStorage) {
        var prefix = 'lmg_plugin_' + id + '_';
        var kill = [];
        for (var s = 0; s < root.localStorage.length; s++) {
          var key = root.localStorage.key(s);
          if (key && key.indexOf(prefix) === 0) kill.push(key);
        }
        kill.forEach(function (k) { root.localStorage.removeItem(k); });
      }
    } catch (e) {}
    var prefix = 'lmg_plugin_' + id + '_';
    unregisterPlugin(id);
    delete registry[id];
    var i = order.indexOf(id);
    if (i >= 0) order.splice(i, 1);
    delete state.enabled[id];
    delete state.config[id];
    delete state.installed[id];
    // 顺手清掉插件自己存的键（前缀 lmg_plugin_<id>_）
    try {
      if (root.localStorage) {
        var keys = [];
        for (var j = 0; j < root.localStorage.length; j++) {
          var k = root.localStorage.key(j);
          if (k && k.indexOf(prefix) === 0) keys.push(k);
        }
        keys.forEach(function (k) { root.localStorage.removeItem(k); });
      }
    } catch (e) {}
    saveState(state);
    refreshActivation();
    return true;
  }

  /* ------------------------------------------------------ 先声明后覆盖 */

  var Plugins = {
    API_VERSION: PLUGIN_API_VERSION,
    HOOKS: HOOKS.slice(),
    VALID_CATEGORIES: VALID_CATEGORIES.slice(),
    HOOK_TIMEOUT_MS: HOOK_TIMEOUT_MS,
    normalizeManifest: normalizeManifest,
    isManifestUsable: isManifestUsable,
    registerPlugin: registerPlugin,
    loadPlugin: loadPlugin,
    boot: boot,
    scanBuiltin: scanBuiltin,
    installFromZip: installFromZip,
    list: list,
    describe: describe,
    setEnabled: setEnabled,
    setConfig: setConfig,
    uninstall: uninstall,
    invokeSync: invokeSync,
    invokeAsync: invokeAsync,
    collect: collect,
    hasCapability: hasCapability,
    activationState: activationState,
    refresh: refreshActivation,
    logs: function () { return logBuf.slice(); },
    clearLogs: function () { logBuf.length = 0; },
    // 测试用：清空全部运行时状态
    __reset: function () {
      registry = {};
      order = [];
      hookTable = {};
      HOOKS.forEach(function (h) { hookTable[h] = []; });
      logBuf = [];
      state = { installed: {}, enabled: {}, config: {} };
    },
    __state: function () { return state; },
  };

  // 让插件能看到自己是否启用
  Object.defineProperty(Plugins, 'active', {
    enumerable: true,
    get: function () {
      if (!order.length) return false;
      for (var i = 0; i < order.length; i++) {
        var r = registry[order[i]];
        if (r && r.state === 'loaded' && r.enabled) return true;
      }
      return false;
    },
  });

  root.Plugins = Plugins;
  if (typeof module !== 'undefined' && module.exports) module.exports = Plugins;
})(typeof window !== 'undefined' ? window : globalThis);
