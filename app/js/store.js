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
      userName: '你',
      userPersona: '',
      memOn: true,
      memEvery: 30,
      temp: 1.1,
      maxTok: 1000,
    },
    characters: [],
    chats: {},     // chatId -> { charId, messages: [], memory: [], summarizedUpTo: 0 }
    activeChat: null,
    schema: 1,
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
    return db;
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
      d.characters.push(ch);
      save();
      return ch;
    },
    updateChar(id, patch) {
      const ch = this.getChar(id);
      if (ch) { Object.assign(ch, patch); save(); }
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
    ensureChat(charId) {
      return this.chatForChar(charId) || this.createChat(charId);
    },
    addMessage(chatId, msg) {
      const c = load().chats[chatId];
      if (!c) return;
      c.messages.push(Object.assign({ ts: Date.now() }, msg));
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

    deleteChat(chatId) {
      const d = load();
      delete d.chats[chatId];
      saveNow();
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

    // ---- 导入/导出 ----
    exportAll() { return JSON.stringify(load(), null, 2); },
    importAll(json) {
      const obj = JSON.parse(json);
      db = merge(DEFAULTS, obj);
      saveNow();
    },
    resetAll() { db = JSON.parse(JSON.stringify(DEFAULTS)); saveNow(); },
  };

  window.Store = Store;
})();
