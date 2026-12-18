/* store.js — 本地存储 + 数据模型 */
(function () {
  // 注意：这个键名不要跟着 App 改名一起改。
  // 它只是本地存储的标识，改了就找不到老用户已经存下的角色和聊天记录。
  const KEY = 'whale_tavern_v1';

  const DEFAULTS = {
    settings: {
      apiKey: '',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
      // 后端档案：存几组「地址 + 模型 + Key」，下拉里随时切
      // 每项 { id, name, baseUrl, model, apiKey }
      profiles: [],
      userName: '你',
      userPersona: '',
      memOn: true,
      memEvery: 30,
      temp: 1.1,
      maxTok: 1000,
      topP: 1,      // 1 = 不限制（不发送）
      freqPen: 0,   // frequency_penalty，0 = 不发送
      presPen: 0,   // presence_penalty，0 = 不发送
      stop: '',     // 停止词，一行一个纯文本；engine 负责切分，空 = 不发送
      authorNote: '',       // 作者注：插在历史中间的一段提醒，空 = 不启用
      authorNoteDepth: 3,   // 插在历史倒数第几条之前；0 = 紧贴最后一条历史之前
    authorNoteEvery: 0,   // 每多少条历史才插一次作者注；0 = 每条都插
      regex: [],            // 正则规则：[{ id, name, find, replace, mode, scope, enabled }]
      contextBudget: 6000, // 上下文预算（token 估算，和 engine 的 MAX_CONTEXT_TOKENS 同一把尺、默认 6000）
      worldScanDepth: 4,    // 世界书扫描最近几条消息找触发词
      worldBudgetPct: 30,   // 世界书最多占上下文预算的百分比
      retrievalK: 8,        // 每次按相关度带几条长期记忆进 system（不整包塞）
    jailbreak: '',
    presets: [],
    seed: '',             // 随机种子；空 = 不发送，让服务端随机
    },
    characters: [],
    // 世界书：entries 每项 { id, title, keys:[], content, enabled, constant, order }
    worldbook: { entries: [] },
    chats: {},     // chatId -> { charId, messages: [], memory: [], summarizedUpTo: 0 }
    activeChat: null,
    schema: 3,
  };

  // 深合并默认值，防止旧版本缺字段
  function merge(def, got) {
    if (got === null || got === undefined) return JSON.parse(JSON.stringify(def));
    if (Array.isArray(def)) return Array.isArray(got) ? got : [];
    if (typeof def !== 'object') return got;
    const out = {};
    for (const k of Object.keys(def)) out[k] = merge(def[k], got[k]);
    for (const k of Object.keys(got)) if (!(k in out)) out[k] = got[k];
    return out;
  }

  // 世界书条目的上限（超出直接拒收，不静默截断，免得用户以为存上了）
  const WORLD_ENTRY_MAX_CHARS = 4000;
  const WORLD_ENTRY_LIMIT = 200;

  /** 触发词：允许用户写 "a,b、c" 或一行一个，统一拆成数组 */
  function splitKeys(v) {
    if (Array.isArray(v)) return v.map((k) => String(k).trim()).filter(Boolean);
    return String(v == null ? '' : v)
      .split(/[,，、\n]/)
      .map((k) => k.trim())
      .filter(Boolean);
  }

  /**
   * 头像校验：只接受 data:image/...;base64 的内联图片（占位图也是这种形式）。
   * 备份文件是外部输入，之前会把任意字符串直接塞进 <img src>，
   * 一个带引号的 avatar 就能闭合并拼出 onerror= 事件。
   */
  const AVATAR_RE = /^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/;

  function sanitizeAvatar(v) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s) return '';
    if (s.length > 2000000) return '';        // 单张头像上限 ~1.5MB 原始数据
    if (AVATAR_RE.test(s)) return s;
    return '';
  }

  /** 导入的数据整体过一遍：角色头像不合法就清空，别让它进到渲染层 */
  function sanitizeCharacters(d) {
    if (!d || !Array.isArray(d.characters)) return;
    d.characters = d.characters.filter((c) => c && typeof c === 'object').map((c) => {
      c.avatar = sanitizeAvatar(c.avatar);
      return c;
    });
  }

  /* ---------------- 导入数据的形状校验 ----------------
     备份文件是外部输入。它的 id 会原样拼进 HTML 属性
     （data-char / data-chat / data-mem / data-rx / option value），
     一个带引号的 id 就能闭合属性、拼出 onerror= 事件。
     所以：id 只收安全字符，不合规的换成本机生成的；
     结构不对的（chats 缺 messages、规则超长）当场修掉。 */

  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  const newId = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  // 正则规则的安全上限：条数多了会拖慢每条消息的渲染；
  // 单条 pattern 限长，是给 (a+)+$ 这类灾难性回溯加的成本上限。
  const REGEX_RULE_LIMIT = 50;
  const REGEX_FIND_MAX = 200;

  function sanitizeRegex(d) {
    const s = d && d.settings;
    if (!s || !Array.isArray(s.regex)) return;
    const pick = (v, ok, def) => (ok.indexOf(v) >= 0 ? v : def);
    s.regex = s.regex
      .filter((r) => r && typeof r === 'object')
      .slice(0, REGEX_RULE_LIMIT)
      .map((r) => ({
        id: SAFE_ID.test(String(r.id == null ? '' : r.id)) ? String(r.id) : newId('r'),
        name: r.name == null ? '' : String(r.name).slice(0, 80),
        find: r.find == null ? '' : String(r.find).slice(0, REGEX_FIND_MAX),
        replace: r.replace == null ? '' : String(r.replace).slice(0, 2000),
        mode: pick(r.mode, ['regex', 'literal'], 'literal'),
        scope: pick(r.scope, ['display', 'prompt', 'both'], 'display'),
        side: pick(r.side, ['both', 'ai', 'user'], 'both'),
        enabled: r.enabled !== false,
        recursive: !!r.recursive,
      }))
      .filter((r) => r.find !== '');
  }

  function sanitizeIds(d) {
    // 1) 角色 id：不合规的重生成，并记下映射给会话用
    const remap = {};
    if (Array.isArray(d.characters)) {
      d.characters = d.characters
        .filter((c) => c && typeof c === 'object')
        .map((c) => {
          const old = c.id == null ? '' : String(c.id);
          if (SAFE_ID.test(old)) { c.id = old; return c; }
          c.id = newId('c');
          remap[old] = c.id;
          return c;
        });
    }

    // 2) 会话：key 和 id 都要合规；charId 跟着重映射走
    const chats = {};
    const src = (d.chats && typeof d.chats === 'object') ? d.chats : {};
    for (const k of Object.keys(src)) {
      const v = src[k];
      if (!v || typeof v !== 'object') continue;
      const id = SAFE_ID.test(k) ? k : newId('h');
      v.id = id;
      let cid = v.charId == null ? '' : String(v.charId);
      if (remap[cid]) cid = remap[cid];
      // 找不到角色的会话首页本来也不画：保留消息，但别让坏 id 进 DOM
      v.charId = SAFE_ID.test(cid) ? cid : '';
      chats[id] = v;
    }
    d.chats = chats;
    if (d.activeChat && !chats[d.activeChat]) d.activeChat = null;

    // 3) 消息 / 记忆：类型兜底 + id 收敛
    for (const ch of Object.values(chats)) {
      if (!Array.isArray(ch.messages)) ch.messages = [];
      ch.messages = ch.messages
        .filter((m) => m && typeof m === 'object')
        .map((m) => {
          m.content = m.content == null ? '' : String(m.content);
          if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'sys') m.role = 'user';
          return m;
        });
      if (!Array.isArray(ch.memory)) ch.memory = [];
      ch.memory = ch.memory
        .filter((m) => m && typeof m === 'object')
        .map((m) => {
          const mid = m.id == null ? '' : String(m.id);
          m.id = SAFE_ID.test(mid) ? mid : newId('m');
          m.text = m.text == null ? '' : String(m.text);
          return m;
        });
      if (!Number.isFinite(Number(ch.summarizedUpTo))) ch.summarizedUpTo = 0;
    }

    // 4) 后端档案的 id（设置页把它拼进 <option value>）+ 正则规则
    const s = d.settings;
    if (s && Array.isArray(s.profiles)) {
      s.profiles = s.profiles
        .filter((p) => p && typeof p === 'object')
        .map((p) => {
          p.id = SAFE_ID.test(String(p.id == null ? '' : p.id)) ? String(p.id) : newId('p');
          return p;
        });
    }
    sanitizeRegex(d);
  }

  /**
   * 世界书兜底：旧数据、导入的外部数据都可能缺字段或类型不对。
   * 只补齐不改写，保证 engine 那边拿到的每条都有 keys/content/order。
   */
  function normalizeWorldbook(d) {
    if (!d) return;
    if (!d.worldbook || typeof d.worldbook !== 'object') d.worldbook = { entries: [] };
    const wb = d.worldbook;
    if (!Array.isArray(wb.entries)) wb.entries = [];
    wb.entries = wb.entries
      .filter((e) => e && typeof e === 'object')
      .map((e, i) => ({
        id: e.id ? String(e.id) : 'w' + i + '-' + Math.random().toString(36).slice(2, 7),
        title: e.title ? String(e.title) : '未命名',
        keys: splitKeys(e.keys),
        secondaryKeys: splitKeys(e.secondaryKeys),
        position: e.position === 'before_char' ? 'before_char' : 'after_char',
        content: e.content == null ? '' : String(e.content),
        enabled: e.enabled !== false,
        constant: !!e.constant,
        order: Number.isFinite(Number(e.order)) ? Number(e.order) : i,
        // 概率：100 一定命中；调低就是每次掷骰，没中就当这条不存在
        prob: e.prob == null ? 100 : Math.max(0, Math.min(100, Number(e.prob) || 0)),
      }))
      .sort((a, b) => a.order - b.order)
      .map((e, i) => ((e.order = i), e));
  }

  let db = null;

  function load() {
    if (db) return db;
    try {
      const raw = localStorage.getItem(KEY);
      db = raw ? merge(DEFAULTS, JSON.parse(raw)) : JSON.parse(JSON.stringify(DEFAULTS));
    } catch (e) {
      console.error('加载数据失败', e);
      db = JSON.parse(JSON.stringify(DEFAULTS));
    }
    normalizeWorldbook(db);
    migrate(db);
    runSelfCheck(db);
    return db;
  }

  /**
   * 引用完整性自检：只读，不改数据。
   *
   * 起因：有一次界面上出现过「角色忽然变 00」，但复现不出来。与其猜，
   * 不如把「数据里到底有没有对不上的引用」变成可观测的：启动时跑一遍，
   * 结果挂在 lastCheck 上，设置页能看见，控制台也留一份。
   * 宁可能用但记录异常，也不要自作主张删用户的数据。
   */
  let lastCheck = { ok: true, count: 0, issues: [] };

  function selfCheck(d) {
    const issues = [];
    const chars = d.characters || [];
    const byId = new Map(chars.map((c) => [c.id, c]));
    const chats = d.chats || {};

    for (const cid of Object.keys(chats)) {
      const ch = chats[cid];
      if (!ch || typeof ch !== 'object') { issues.push('会话 ' + cid + ' 结构损坏'); continue; }
      if (!ch.charId) issues.push('会话 ' + cid + ' 没有角色归属');
      else if (!byId.has(ch.charId)) issues.push('会话 ' + cid + ' 指向已不存在的角色');
      if (!Array.isArray(ch.messages)) issues.push('会话 ' + cid + ' 的消息不是数组');
    }
    for (const c of chars) {
      if (!c || !c.id) issues.push('有一个角色没有 id');
    }
    if (d.activeChat && !chats[d.activeChat]) issues.push('上次打开的会话已不存在');

    return { ok: issues.length === 0, count: issues.length, issues: issues.slice(0, 8) };
  }

  function runSelfCheck(d) {
    try {
      lastCheck = selfCheck(d);
      if (!lastCheck.ok) console.warn('[selfcheck] 发现 ' + lastCheck.count + ' 处引用异常：', lastCheck.issues);
    } catch (e) {
      lastCheck = { ok: true, count: 0, issues: ['自检本身出错了：' + (e && e.message)] };
    }
    return lastCheck;
  }

  /**
   * 数据版本迁移。schema 2 起：
   * - 正则规则补齐 side（作用对象）与 recursive（递归替换）
   * - settings 补齐 authorNoteEvery / seed / retrievalK
   * schema 3 起：
   * - 插件开关与配置单独存在 whale_tavern_plugins_v1，这里只把版本号抬上去，
   *   并保证 settings.plugins（内置插件清单快照）是个对象，方便导出备份带出去。
   * 老数据缺字段一律按默认值补，不丢任何内容。
   */
  function migrate(db2) {
    if ((db2.schema || 1) >= 3) return;
    if ((db2.schema || 1) < 2) {
      const s = db2.settings || (db2.settings = {});
      if (s.authorNoteEvery == null) s.authorNoteEvery = 0;
      if (s.seed == null) s.seed = '';
      if (s.retrievalK == null) s.retrievalK = 8;
      for (const r of (s.regex || [])) {
        if (!r) continue;
        if (r.side == null) r.side = 'both';
        if (r.recursive == null) r.recursive = false;
      }
      db2.schema = 2;
    }
    const s2 = db2.settings || (db2.settings = {});
    if (!s2.plugins || typeof s2.plugins !== 'object') s2.plugins = {};
    db2.schema = 3;
    try { localStorage.setItem(KEY, JSON.stringify(db2)); } catch (e) {}
  }

  let saveTimer = null;
  function save() {
    // 轻量节流，避免每次按键都写盘
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        localStorage.setItem(KEY, JSON.stringify(db));
      } catch (e) {
        alert('保存失败，可能是手机存储满了：' + e.message);
      }
    }, 120);
  }

  function saveNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    localStorage.setItem(KEY, JSON.stringify(db));
  }

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  const Store = {
    get db() { return load(); },
    get settings() { return load().settings; },
    save,
    saveNow,

    // ---- 角色 ----
    characters() { return load().characters; },
    getChar(id) { return load().characters.find(c => c.id === id) || null; },
    addChar(c) {
      const d = load();
      const ch = Object.assign({
        id: uid(), name: '新角色', desc: '', first: '',
        example: '', avatar: '', created: Date.now(),
      }, c);
      ch.avatar = sanitizeAvatar(ch.avatar);
      d.characters.push(ch);
      save();
      return ch;
    },
    updateChar(id, patch) {
      const ch = this.getChar(id);
      if (ch) {
        if (patch && 'avatar' in patch) patch.avatar = sanitizeAvatar(patch.avatar);
        Object.assign(ch, patch);
        save();
      }
      return ch;
    },
    deleteChar(id) {
      const d = load();
      d.characters = d.characters.filter(c => c.id !== id);
      // 连带删掉它的会话
      for (const cid of Object.keys(d.chats)) {
        if (d.chats[cid].charId === id) delete d.chats[cid];
      }
      saveNow();
    },

    // ---- 会话 ----
    chats() {
      const d = load();
      return Object.keys(d.chats)
        .map(id => Object.assign({ id }, d.chats[id]))
        .sort((a, b) => (b.updated || 0) - (a.updated || 0));
    },
    getChat(id) {
      const d = load();
      const c = d.chats[id];
      if (!c) return null;
      // 必须带上 id：调用方（记忆/摘要/重生成）都依赖 chat.id
      return Object.assign({ id }, c);
    },
    chatForChar(charId) {
      const d = load();
      const found = Object.keys(d.chats).find(id => d.chats[id].charId === charId);
      return found ? found : null;
    },
    createChat(charId) {
      const d = load();
      const id = uid();
      const ch = this.getChar(charId);
      d.chats[id] = {
        charId,
        title: '',
        messages: ch && ch.first
          ? [{ role: 'assistant', content: ch.first, ts: Date.now() }]
          : [],
        memory: [],
        summarizedUpTo: 0,
        updated: Date.now(),
      };
      saveNow();
      return id;
    },
    /** 会话标题：没起名就用角色名 */
    chatTitle(chatId) {
      const c = load().chats[chatId];
      if (!c) return '';
      if (c.title) return c.title;
      const ch = this.getChar(c.charId);
      return ch ? ch.name : '对话';
    },
    renameChat(chatId, title) {
      const c = load().chats[chatId];
      if (!c) return;
      c.title = String(title || '').trim().slice(0, 40);
      c.updated = Date.now();
      saveNow();
    },
    ensureChat(charId) {
      return this.chatForChar(charId) || this.createChat(charId);
    },
    addMessage(chatId, msg) {
      const c = load().chats[chatId];
      if (!c) return;
      let m = Object.assign({ ts: Date.now() }, msg);
      // 插件钩子 message.beforeSave：落盘前让插件看一眼消息内容。
      // 返回 { content } 就改写正文，返回 null 就是拦下这条不存；抛错按原样存。
      if (window.Plugins && Plugins.active) {
        try {
          const out = Plugins.invokeSync('message.beforeSave', {
            role: m.role, content: m.content, chatId: chatId, chat: c,
          });
          if (out === null) return;
          if (out && typeof out.content === 'string') m = Object.assign(m, { content: out.content });
        } catch (e) {
          if (Plugins.log) Plugins.log('error', 'message.beforeSave 钩子异常：' + (e && e.message));
        }
      }
      c.messages.push(m);
      c.updated = Date.now();
      save();
    },
    updateMessage(chatId, index, patch) {
      const c = load().chats[chatId];
      if (c && c.messages[index]) { Object.assign(c.messages[index], patch); save(); }
    },
    /**
     * 把消息截断到 length 条（丢掉后面所有）。
     * 用于生成失败时撤掉那条空的 assistant 占位。
     * 会同步收拢记忆游标，避免游标指向不存在的位置。
     */
    truncateMessages(chatId, length) {
      const c = load().chats[chatId];
      if (!c || !Array.isArray(c.messages)) return;
      const n = Math.max(0, Math.min(length, c.messages.length));
      c.messages.length = n;
      c.updated = Date.now();
      if (typeof c.summarizedUpTo === 'number' && c.summarizedUpTo > n) {
        c.summarizedUpTo = n;
      }
      saveNow();
    },
    popMessage(chatId) {
      const c = load().chats[chatId];
      if (!c) return null;
      const m = c.messages.pop();
      save();
      return m;
    },

    /**
     * 删掉消息之后，清理被这些消息喂出来的记忆。
     *
     * 为什么必须做（踩过的坑）：
     *   撤回只删 messages 是不够的。如果那句话早就被「自动记忆」总结进
     *   memory，它会一直躺在 system 提示词的「【你记得的往事】」里，
     *   AI 下一轮照样会主动提起 —— 用户看到的就是「撤回了但它还记得」。
     *
     * 删不掉的旧数据怎么办：
     *   用户升级前写的记忆没有 from/to 标记，没法判断来源。
     *   这时按「整批回退」处理：清空这段区间之后的记忆，并把游标退回去，
     *   让下次 summarize 重新总结剩下的消息。宁可少记，也不能记住撤回的内容。
     *
     * @param {object} c      会话对象（store 里的真数据）
     * @param {number} keepUpTo  删完之后还剩多少条消息
     */
    _pruneMemoryFor(c, keepUpTo) {
      if (!c) return;
      const mem = c.memory || [];
      const before = mem.length;

      // 1) 有来源标记的：只要它覆盖到的消息落在了被删区间，就整条删掉
      //    （一条记忆没法只删一半，只能整条丢，否则就是"半真半假"）
      const kept = mem.filter((m) => {
        if (typeof m.from !== 'number') return true;   // 交给第 2 步
        return m.to <= keepUpTo;
      });

      // 2) 没有来源标记的（老数据）：只要有记忆，就整批视为不可信
      //    因为无法判断哪条来自被删掉的那几句话
      const hasLegacy = kept.some((m) => typeof m.from !== 'number');
      if (hasLegacy) {
        c.memory = [];
      } else {
        c.memory = kept;
      }

      // 3) 游标退回到剩下的消息数，下次总结从正确位置继续
      if (typeof c.summarizedUpTo === 'number' && c.summarizedUpTo > keepUpTo) {
        c.summarizedUpTo = keepUpTo;
      }

      return { removedMemories: before - c.memory.length };
    },

    /**
     * 撤回：删掉最后一条消息。
     * 返回被删的那条（没有就返回 null），调用方拿它做提示。
     * 一次只删一条 —— 「撤回」的语义就是撤一步，连删两条由调用方自己循环。
     */
    undoLast(chatId) {
      const c = load().chats[chatId];
      if (!c || !c.messages.length) return null;
      const m = c.messages.pop();
      c.updated = Date.now();
      // 关键：同步清掉被这条消息喂出来的记忆，否则 AI 还会记得
      const pruned = this._pruneMemoryFor(c, c.messages.length);
      saveNow();
      return { message: m, prunedMemories: pruned ? pruned.removedMemories : 0 };
    },

    /**
     * 回溯到上一条：把尾部这段「AI 回复 + 我问的那句」整段删掉，
     * 让用户回到刚打完那句话、还没发出去的状态。
     *
     * 规则：从末尾往前删，直到删掉一个 user 为止（含）。
     * 所以：
     *   [.., user, assistant]      → 删两条，剩 [..]
     *   [.., user, assistant, assistant]（重生成过的）→ 删三条
     *   [.., assistant]（开场白）   → 不删，返回空
     * 返回值：{ removed: [...], lastUser: 那句 user 的文本 }
     */
    rewindLast(chatId) {
      const c = load().chats[chatId];
      if (!c || !c.messages.length) return { removed: [], lastUser: '' };
      const removed = [];
      // 先吃掉尾部所有非 user 的（assistant / sys）
      while (c.messages.length && c.messages[c.messages.length - 1].role !== 'user') {
        removed.push(c.messages.pop());
      }
      // 再吃掉那个 user 本身
      let lastUser = '';
      if (c.messages.length && c.messages[c.messages.length - 1].role === 'user') {
        const u = c.messages.pop();
        lastUser = u.content || '';
        removed.push(u);
      }
      if (removed.length) {
        c.updated = Date.now();
        // 关键：回溯掉的内容如果已经被总结进记忆，同样要清掉，
        // 否则 AI 还会提起「你已经收回的那句话」。
        const pruned = this._pruneMemoryFor(c, c.messages.length);
        saveNow();
        return { removed, lastUser, prunedMemories: pruned ? pruned.removedMemories : 0 };
      }
      return { removed, lastUser, prunedMemories: 0 };
    },

    /**
     * 一键重开：清空对话，回到角色的开场白。
     * 和 clearMessages 的区别 —— 这个会**连记忆一起清**（真正的重开），
     * clearMessages 保留记忆库（只是清聊天记录）。
     */
    restartChat(chatId) {
      const c = load().chats[chatId];
      if (!c) return null;
      const ch = this.getChar(c.charId);
      c.messages = ch && ch.first
        ? [{ role: 'assistant', content: ch.first, ts: Date.now() }]
        : [];
      c.memory = [];
      c.summarizedUpTo = 0;
      c.updated = Date.now();
      saveNow();
      return c;
    },

    /**
     * 从某一处复制一个分支出来。
     *
     * 复制式：原会话一个字都不动，新建一份独立的 chat 接着往下聊。
     * 好处是实现简单、两个分支互不影响；代价是消息重复存一份
     * （聊天记录本来就只有几十 KB，值得）。
     */
    branchChat(chatId, uptoIndex) {
      const d = load();
      const src = d.chats[chatId];
      if (!src) return null;
      const len = src.messages.length;
      const upto = Math.max(-1, Math.min(Number(uptoIndex), len - 1));
      const id = uid();
      const messages = upto >= 0
        ? JSON.parse(JSON.stringify(src.messages.slice(0, upto + 1)))
        : [];
      d.chats[id] = {
        charId: src.charId,
        messages,
        memory: JSON.parse(JSON.stringify(src.memory || [])),
        summarizedUpTo: Math.min(src.summarizedUpTo || 0, messages.length),
        parent: chatId,          // 来源会话，列表里据此标「分支」
        branchAt: upto,          // 从第几条切出去（原会话下标）
        created: Date.now(),
        updated: Date.now(),
      };
      saveNow();
      return id;
    },

    /** 变量：{{setvar}} 写进来的东西，按会话存 */
    setChatVars(chatId, vars) {
      const c = load().chats[chatId];
      if (!c) return;
      c.vars = Object.assign({}, vars || {});
      save();
    },
    clearChatVars(chatId) {
      const c = load().chats[chatId];
      if (!c) return;
      c.vars = {};
      saveNow();
    },

    deleteChat(chatId) {
      const d = load();
      if (!d.chats[chatId]) return false;
      delete d.chats[chatId];
      saveNow();
      return true;
    },
    clearMessages(chatId) {
      const c = load().chats[chatId];
      if (!c) return;
      const ch = this.getChar(c.charId);
      c.messages = ch && ch.first
        ? [{ role: 'assistant', content: ch.first, ts: Date.now() }]
        : [];
      c.summarizedUpTo = 0;
      c.updated = Date.now();
      saveNow();
    },

    // ---- 记忆 ----
    memory(chatId) {
      const c = load().chats[chatId];
      return c ? c.memory : [];
    },
    /**
     * 写一条记忆。
     *
     * fromIdx / toIdx 记录这条记忆是从哪段消息总结出来的（左闭右开）。
     * 作用：撤回/回溯时能知道「这条记忆涉及的消息被删了」，需要一并清掉。
     * 老数据没有这两个字段，撤回时按「来源不明 → 保守整批回退」处理。
     */
    addMemory(chatId, text, fromIdx, toIdx) {
      const c = load().chats[chatId];
      if (!c) return;
      const m = { id: uid(), text, ts: Date.now() };
      if (typeof fromIdx === 'number') m.from = fromIdx;
      if (typeof toIdx === 'number') m.to = toIdx;
      c.memory.push(m);
      save();
    },
    updateMemory(chatId, mid, text) {
      const c = load().chats[chatId];
      if (!c) return;
      const m = c.memory.find(x => x.id === mid);
      if (m) { m.text = text; save(); }
    },
    deleteMemory(chatId, mid) {
      const c = load().chats[chatId];
      if (!c) return;
      c.memory = c.memory.filter(x => x.id !== mid);
      saveNow();
    },

    // ---- 世界书 ----
    /*
     * 单条内容上限 4000 字、总条数上限 200 条，超了直接返回 { ok:false } 交给 UI 提示。
     * shortcut: 上限算的是正文长度（标题/触发词不计），要调改这里两个常量。
     */
    worldEntries() { return load().worldbook.entries; },
    /** 新增或更新一条；带 id 视为更新 */
    saveWorldEntry(input) {
      const e = input || {};
      const content = e.content == null ? '' : String(e.content);
      if (content.length > WORLD_ENTRY_MAX_CHARS) {
        return { ok: false, msg: '正文太长（上限 ' + WORLD_ENTRY_MAX_CHARS + ' 字）' };
      }
      const list = load().worldbook.entries;
      const title = (e.title || '').trim() || '未命名';
      if (e.id) {
        const cur = list.find((x) => x.id === e.id);
        if (!cur) return { ok: false, msg: '这条已经被删了' };
        cur.title = title;
        cur.keys = splitKeys(e.keys);
        cur.secondaryKeys = splitKeys(e.secondaryKeys);
        cur.position = e.position === 'before_char' ? 'before_char' : 'after_char';
        cur.content = content;
        cur.enabled = e.enabled !== false;
        cur.constant = !!e.constant;
      } else {
        if (list.length >= WORLD_ENTRY_LIMIT) {
          return { ok: false, msg: '最多只能有 ' + WORLD_ENTRY_LIMIT + ' 条' };
        }
        list.push({
          id: 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          title,
          keys: splitKeys(e.keys),
          secondaryKeys: splitKeys(e.secondaryKeys),
          position: e.position === 'before_char' ? 'before_char' : 'after_char',
          content,
          enabled: e.enabled !== false,
          constant: !!e.constant,
          order: list.length,
        });
      }
      saveNow();
      return { ok: true };
    },
    deleteWorldEntry(id) {
      const wb = load().worldbook;
      wb.entries = wb.entries.filter((x) => x.id !== id).map((x, i) => ((x.order = i), x));
      saveNow();
    },
    /** 排序：dir = -1 上移 / 1 下移，撞到头就原样返回 */
    moveWorldEntry(id, dir) {
      const list = load().worldbook.entries;
      const i = list.findIndex((x) => x.id === id);
      const j = i + (dir < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= list.length) return false;
      const t = list[i];
      list[i] = list[j];
      list[j] = t;
      list.forEach((x, k) => (x.order = k));
      saveNow();
      return true;
    },

    // ---- 导入/导出 ----
    /**
     * 导出备份。
     * Key 不进备份：备份是拿来发给别人/传到网盘的，带上 Key 等于把额度送人。
     * 想换机继续用，把 Key 单独抄过去（或者用「后端」里存一组再手填）。
     */
    exportAll() {
      const d = JSON.parse(JSON.stringify(load()));
      if (d.settings) {
        d.settings.apiKey = '';
        if (Array.isArray(d.settings.profiles)) {
          for (const p of d.settings.profiles) if (p && typeof p === 'object') p.apiKey = '';
        }
      }
      return JSON.stringify(d, null, 2);
    },
    importAll(json) {
      if (typeof json !== 'string' || json.length > 40 * 1024 * 1024) {
        throw new Error('备份文件太大或不是文本');
      }
      // 备份是外部文件：解析时直接丢掉 __proto__ / constructor / prototype，
      // 免得一份构造出来的 JSON 改掉全局对象的原型（原型污染）。
      const obj = JSON.parse(json, (k, v) =>
        (k === '__proto__' || k === 'constructor' || k === 'prototype') ? undefined : v);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error('备份格式不对');
      }
      const next = merge(DEFAULTS, obj);
      normalizeWorldbook(next); // 老备份没有世界书 / 字段不全，这里补上
      sanitizeCharacters(next); // 头像只留合法的 data:image
      sanitizeIds(next);        // id/消息/规则的形状与安全字符
      // 先落盘再换内存里的 db：写不进去（存储满）就整单失败，
      // 不会出现「内存里是新数据、磁盘里是旧数据」的半截状态。
      try {
        localStorage.setItem(KEY, JSON.stringify(next));
      } catch (e) {
        throw new Error('手机存储空间不足，导入没有生效：' + (e && e.message ? e.message : e));
      }
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      db = next;
      runSelfCheck(db);
    },
    resetAll() { db = JSON.parse(JSON.stringify(DEFAULTS)); saveNow(); },
    sanitizeAvatar,
    /** 最近一次自检结果（只读快照） */
    get lastCheck() { return lastCheck; },
    /** 手动再跑一次自检，返回最新结果 */
    check() { return runSelfCheck(load()); },
  };

  window.Store = Store;
})();
