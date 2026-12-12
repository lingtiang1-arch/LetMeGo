/* engine.js — 聊天引擎：上下文构建 / 流式生成 / 长期记忆 */
(function () {
  const MAX_CONTEXT_CHARS = 24000;  // 送给模型的历史字符预算（从最新往前累加，超了就截断）
  const CHAR_FALLBACK = '角色';
  const USER_FALLBACK = '你';

  /** 宏替换：{{char}} / {{user}}（不区分大小写）→ 实际名字
   *  shortcut: 只支持这两个宏；若要支持 {{persona}}、<BOT> 等酒馆扩展宏再升级 */
  function replaceMacros(text, charName, userName) {
    if (text === null || text === undefined) return '';
    return String(text)
      .replace(/\{\{\s*char\s*\}\}/gi, charName || CHAR_FALLBACK)
      .replace(/\{\{\s*user\s*\}\}/gi, userName || USER_FALLBACK);
  }
  const MEM_PROMPT = '你是一个对话记忆整理助手。请把下面这段聊天记录压缩成简短的要点，用来帮助之后继续对话。\n\n'
    + '要求：\n'
    + '1. 用第三人称，简短分条，每条一行，以「- 」开头\n'
    + '2. 只记录：发生了什么事、关系进展、重要设定、对方的偏好雷点、承诺过的约定\n'
    + '3. 不记录无意义的寒暄\n'
    + '4. 总共不超过 200 字\n'
    + '5. 只输出要点，不要任何开场白或解释';

  function cfg() { return Store.settings; }

  function baseUrl() {
    let u = (cfg().baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
    return u;
  }
  function chatEndpoint() {
    return baseUrl() + '/chat/completions';
  }
  function headers() {
    return {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + (cfg().apiKey || '').trim(),
    };
  }

  /* ---------------- 系统提示词 ---------------- */
  function buildSystemPrompt(char, userName, userPersona, memory) {
    char = char || {};
    const parts = [];
    parts.push('你正在扮演一个角色进行沉浸式对话。请完全以该角色的身份、语气、思维方式说话。');
    parts.push('');
    parts.push('【角色名】' + (char.name || CHAR_FALLBACK));

    if (char.desc) {
      parts.push('【角色设定】');
      parts.push(char.desc);
    }
    // 下面这些字段老角色卡可能没有，有才加，避免塞空段落
    if (char.personality && char.personality !== char.desc) {
      parts.push('【性格】');
      parts.push(char.personality);
    }
    if (char.scenario) {
      parts.push('【场景】');
      parts.push(char.scenario);
    }
    if (char.system_prompt && String(char.system_prompt).trim()) {
      parts.push('【角色专属指令】');
      parts.push(String(char.system_prompt).trim());
    }
    if (char.example) {
      parts.push('【语气示例】');
      parts.push(char.example);
    }

    parts.push('');
    parts.push('【你正在对话的人】');
    parts.push('名字：' + (userName || '你'));
    if (userPersona && userPersona.trim()) {
      parts.push('设定：' + userPersona.trim());
    }

    if (memory && memory.length) {
      parts.push('');
      parts.push('【你记得的往事】（这些是之前发生过的事，请自然地在对话中体现，不要逐条复述）');
      for (const m of memory) parts.push(m.text);
    }

    parts.push('');
    parts.push('【规则】');
    parts.push('1. 始终以' + (char.name || CHAR_FALLBACK) + '的身份说话，绝不跳出角色，绝不承认自己是 AI。');
    parts.push('2. 用中文回复，口语化，不要写成小说旁白。');
    parts.push('3. 回复长度随情境自然变化，一般 1~4 句，不要长篇大论。');
    parts.push('4. 可以描写极少量动作神态，用括号包住，比如（歪头）。');
    parts.push('5. 不要替用户说话，不要替用户做决定。');

    // 设定/示例/记忆里可能写了 {{char}} {{user}}，统一替换成真实名字
    return replaceMacros(parts.join('\n'), char.name, userName);
  }

  /* ---------------- 构建消息数组 ---------------- */
  function buildMessages(chat, char) {
    const s = cfg();
    char = char || {};
    const charName = char.name || CHAR_FALLBACK;
    const userName = s.userName || USER_FALLBACK;
    const history = (chat.messages || []).filter(m => m.role === 'user' || m.role === 'assistant');

    const msgs = [{
      role: 'system',
      content: buildSystemPrompt(char, s.userName, s.userPersona, chat.memory),
    }];

    // 上下文预算：按字符数从最新往前累加，超出 MAX_CONTEXT_CHARS 就停；
    // 最新一条无论多长都会保留，保证模型至少看得到用户刚说的话。
    const picked = [];
    let used = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      const text = replaceMacros(history[i].content || '', charName, userName);
      if (picked.length && used + text.length > MAX_CONTEXT_CHARS) break;
      used += text.length;
      picked.unshift({ role: history[i].role, content: text });
    }
    for (const m of picked) msgs.push(m);

    // 角色卡的 post_history_instructions 放在最末尾，用来压住历史里的跑偏
    if (char.post_history_instructions && String(char.post_history_instructions).trim()) {
      msgs.push({
        role: 'system',
        content: replaceMacros(String(char.post_history_instructions).trim(), charName, userName),
      });
    }
    return msgs;
  }

  /* ---------------- 流式生成 ---------------- */
  let currentAbort = null;

  /**
   * @param {object} chat
   * @param {object} char
   * @param {(delta:string, full:string)=>void} onDelta
   * @returns {Promise<string>} 完整回复
   */
  async function generate(chat, char, onDelta) {
    const s = cfg();

    if (!s.apiKey || !s.apiKey.trim()) {
      throw new Error('还没填 API Key，去设置里填一下');
    }

    const messages = buildMessages(chat, char);

    const body = {
      model: s.model || 'deepseek-flash',
      messages,
      temperature: Number(s.temp) || 1.1,
      max_tokens: Number(s.maxTok) || 1000,
      stream: true,
    };

    currentAbort = new AbortController();
    let full = '';
    const parser = Net.makeSseParser((t) => {
      full += t;
      onDelta(t, full);
    });

    try {
      await Net.postStream(chatEndpoint(), headers(), body, parser, currentAbort.signal);
    } finally {
      currentAbort = null;
    }
    return full;
  }

  function abort() {
    if (currentAbort) {
      try { currentAbort.abort(); } catch (e) {}
      currentAbort = null;
    }
  }

  /* ---------------- 非流式调用（总结 / 测试） ---------------- */
  async function complete(messages, opts) {
    const s = cfg();

    const body = Object.assign({
      model: s.model || 'deepseek-flash',
      messages,
      temperature: 0.3,
      max_tokens: 600,
      stream: false,
    }, opts || {});

    const raw = await Net.post(chatEndpoint(), headers(), body);
    const j = JSON.parse(raw);
    const c = j.choices && j.choices[0];
    if (!c) throw new Error('返回内容为空');
    return (c.message && c.message.content) || '';
  }

  async function testConnection() {
    const s = cfg();

    if (!s.apiKey || !s.apiKey.trim()) throw new Error('还没填 API Key');
    const raw = await Net.post(chatEndpoint(), headers(), {
      model: s.model || 'deepseek-flash',
      messages: [{ role: 'user', content: '回复两个字：正常' }],
      max_tokens: 16,
      stream: false,
    });
    const j = JSON.parse(raw);
    const c = j.choices && j.choices[0];
    if (!c) throw new Error('接口返回格式不对');
    return (c.message && c.message.content) || '正常';
  }

  /* ---------------- 长期记忆 ---------------- */
  /** 判断是否需要总结 */
  function needsSummary(chat) {
    const s = cfg();
    if (!s.memOn) return false;
    const every = Math.max(10, Number(s.memEvery) || 30);
    const since = chat.messages.length - (chat.summarizedUpTo || 0);
    return since >= every;
  }

  /** 总结新消息，写入记忆库 */
  async function summarize(chat) {
    const start = chat.summarizedUpTo || 0;
    const slice = chat.messages.slice(start);
    if (slice.length < 4) return null;

    const char = Store.getChar(chat.charId);
    const lines = slice.map(m => {
      const who = m.role === 'user' ? (cfg().userName || '用户') : (char ? char.name : '角色');
      return who + '：' + m.content;
    }).join('\n');

    const text = await complete([
      { role: 'system', content: MEM_PROMPT },
      { role: 'user', content: lines.slice(0, 12000) },
    ]);

    const cleaned = (text || '').trim();
    if (!cleaned) return null;

    // 拆成一条条记忆
    const items = cleaned.split('\n')
      .map(l => l.replace(/^[-*·•\d.\s]+/, '').trim())
      .filter(l => l.length > 1);

    const list = items.length ? items : [cleaned];

    // 注意：getChat 返回的是副本，必须用 Store 的写入接口落盘
    // from/to 记下这批记忆是从哪段消息总结的 —— 撤回时靠它判断要不要清
    for (const it of list) {
      Store.addMemory(chat.id, it, start, chat.messages.length);
    }
    // 记录已总结到哪，避免重复总结同一批消息
    const rawChat = Store.db.chats[chat.id];
    if (rawChat) {
      rawChat.summarizedUpTo = chat.messages.length;
      Store.saveNow();
    }
    return list;
  }

  window.Engine = {
    generate, abort, complete, testConnection,
    needsSummary, summarize, buildMessages, buildSystemPrompt, replaceMacros, chatEndpoint, headers,
  };
})();
