/* engine.js — 聊天引擎：上下文构建 / 流式生成 / 长期记忆 */
(function () {
  // 世界书：递归匹配最多 2 轮、单次最多注入 8 条
  const WORLD_ROUNDS = 2;
  const WORLD_MAX_ENTRIES = 8;
  const MAX_CONTEXT_TOKENS = 6000; // 送给模型的历史 token 预算（estimateTokens 估算，从最新往前累加，超了就截断）
  const CHAR_FALLBACK = '角色';
  const USER_FALLBACK = '你';

  function pad2(n) { return String(n).padStart(2, '0'); }

  /**
   * 宏替换。支持：
   *   {{char}} {{user}}                 名字
   *   {{time}} {{date}} {{weekday}}     当前时间 / 日期 / 星期几
   *   {{random::甲::乙::丙}}            从列表里随机挑一个（也接受 {{pick::…}}）
   *   {{roll::20}}                      掷 1..N 的骰子（N 不写默认 20）
   * 写错的宏原样保留，不会被吃掉——用户能立刻看出自己拼错了。
   */
  function replaceMacros(text, charName, userName) {
    if (text === null || text === undefined) return '';
    const now = new Date();
    const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
    let out = String(text)
      .replace(/\{\{\s*char\s*\}\}/gi, charName || CHAR_FALLBACK)
      .replace(/\{\{\s*user\s*\}\}/gi, userName || USER_FALLBACK)
      .replace(/\{\{\s*time\s*\}\}/gi, pad2(now.getHours()) + ':' + pad2(now.getMinutes()))
      .replace(/\{\{\s*date\s*\}\}/gi,
        now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate()))
      .replace(/\{\{\s*weekday\s*\}\}/gi, week);

    // 列表随机：{{random::a::b}} / {{pick::a::b}}（允许空格，允许中文）
    out = out.replace(/\{\{\s*(?:random|pick)\s*::([^{}]*)\}\}/gi, (m, body) => {
      const items = String(body).split('::').map(s => s.trim()).filter(Boolean);
      if (!items.length) return m;
      return items[Math.floor(Math.random() * items.length)];
    });

    // 掷骰：{{roll::20}} → 1..20；不写数字默认 20，上限 1000 防手滑
    out = out.replace(/\{\{\s*roll(?:::(\d+))?\s*\}\}/gi, (m, n) => {
      const max = Math.min(1000, Math.max(1, Number(n) || 20));
      return String(1 + Math.floor(Math.random() * max));
    });

    return out;
  }

  /**
   * 变量与条件块（不嵌套，够用就好）。
   * - {{setvar::名字::值}}   设一个变量，自身不产出文字
   * - {{getvar::名字}}       取出来，没设过就是空
   * - {{if::名字==值::文本}} 条件成立才输出（也支持 != 和只写名字 = 非空）
   * - {{if::名字==值::成立::不成立}}
   * 变量存在 chat.vars 里，一键重开会清掉。
   */
  function expandVars(text, vars) {
    if (!text) return text == null ? '' : String(text);
    let out = String(text);

    // setvar 先扫一遍，后面同一段文字里的 getvar 才拿得到值
    out = out.replace(/\{\{\s*setvar\s*::\s*([^:{}]+?)\s*::([\s\S]*?)\}\}/gi, (m, k, v) => {
      vars[String(k).trim()] = String(v);
      return '';
    });

    out = out.replace(/\{\{\s*getvar\s*::\s*([^:{}]+?)\s*\}\}/gi, (m, k) => {
      const v = vars[String(k).trim()];
      return v == null ? '' : String(v);
    });

    // 条件块最多三轮，处理「一个条件的结果里还写了另一个条件」的简单串联
    for (let round = 0; round < 3; round++) {
      let touched = false;
      out = out.replace(/\{\{\s*if\s*::([\s\S]*?)\}\}/gi, (m, body) => {
        const seg = String(body).split('::');
        if (seg.length < 2) return m;
        const cond = seg[0].trim();
        // 2 段 = {{if::条件::成立时}}；3 段以上 = {{if::条件::成立时::不成立时}}
        const whenTrue = seg[1];
        const whenFalse = seg.length >= 3 ? seg.slice(2).join('::') : '';
        let ok;
        const eq = cond.match(/^([^=!]+?)\s*(==|!=)\s*([\s\S]*)$/);
        if (eq) {
          const name = eq[1].trim();
          const want = eq[3].trim();
          const got = vars[name] == null ? '' : String(vars[name]);
          ok = eq[2] === '==' ? got === want : got !== want;
        } else {
          const got = vars[cond];
          ok = got != null && String(got) !== '';
        }
        touched = true;
        return ok ? whenTrue : whenFalse;
      });
      if (!touched) break;
    }

    return out;
  }

  /**
   * 正则规则：按 settings.regex 的数组顺序执行，scope 决定用在哪一边。
   * - display：渲染前（ui 的 msgHtml / updateLastBubble），不改存储
   * - prompt：送模型前（buildMessages 的历史 content），不改存储
   * - both：两边都做
   * 逐条 try/catch，坏正则只跳过、不中断后续规则；提示只弹一次（模块内 flag）。
   * 约定：宏先展开，正则再跑（正则面对的是最终文本）。
   */
  let regexWarned = false;
  /**
   * @param {string} text
   * @param {'display'|'prompt'} scope  用在哪一边
   * @param {'user'|'ai'|null} side     这条消息是谁说的；null = 只看规则本身的设置
   */
  function applyRegex(text, scope, side) {
    if (text === null || text === undefined) return '';
    let out = String(text);
    const rules = (Store.settings && Store.settings.regex) || [];
    if (!Array.isArray(rules) || !rules.length) return out;
    for (const r of rules) {
      if (!r || r.enabled === false) continue;
      const sc = r.scope || 'both';
      if (sc !== 'both' && sc !== scope) continue;
      // 作用对象：both / user / ai。老规则没有这个字段，按 both 处理。
      const sd = r.side || 'both';
      if (sd !== 'both' && side && sd !== side) continue;
      const find = r.find;
      if (find === null || find === undefined || find === '') continue;
      // 超长 pattern 直接跳过：导入的规则可能带 (a+)+$ 这种灾难性回溯，
      // 同步替换在渲染路径上，跑炸一次就是整页假死。上限和 store 的校验保持一致。
      if (String(find).length > 200) continue;
      const rep = r.replace === null || r.replace === undefined ? '' : String(r.replace);
      // 递归：开着就反复套到不再变化为止（最多 8 轮，防 A→B、B→A 这种死循环）
      // 另外限一个体积：ab→abab 这种每轮翻倍的规则，8 轮能把 10 个字变成 2560 个字，
      // 白白吃掉上下文预算，所以超过「原文 4 倍 + 500 字」就停。
      const maxRound = r.recursive ? 8 : 1;
      const capLen = out.length * 4 + 500;
      try {
        for (let round = 0; round < maxRound; round++) {
          const before = out;
          if (r.mode === 'regex') {
            // 强制带 g，否则只替换第一处
            out = out.replace(new RegExp(String(find), 'g'), rep);
          } else {
            // literal：split/join，避免 replace 的 $& $1 被当占位符
            out = out.split(String(find)).join(rep);
          }
          if (out === before) break;
          if (out.length > capLen) break;   // 涨太狠就停，别把预算吃光
        }
      } catch (e) {
        if (!regexWarned) {
          regexWarned = true;
          if (window.UI && UI.toast) UI.toast('有正则规则写错了，已跳过：' + (r.name || find));
        }
      }
    }
    return out;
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

  /* ---------------- 世界书：粗估 token / 命中 / 预算 ---------------- */

  /**
   * 粗估 token：中日韩字符按 1 个算，其余（英文/数字/符号）按 4 个字符约 1 个算。
   * 只用来做预算和界面显示，不追求精确。
   */
  function estimateTokens(text) {
    const s = String(text == null ? '' : text);
    let cjk = 0;
    for (const ch of s) {
      const c = ch.codePointAt(0);
      if (c >= 0x2e80) cjk++;
    }
    return Math.ceil(cjk + (s.length - cjk) / 4);
  }

  function keysHit(keys, haystack) {
    const list = Array.isArray(keys) ? keys : [];
    const hay = String(haystack || '').toLowerCase();
    for (const k of list) {
      const key = String(k || '').trim().toLowerCase();
      // 单字触发词（雨/剑/店）也允许命中；误命中的风险交给编辑弹层提示用户，不再静默丢弃
      if (key && hay.indexOf(key) >= 0) return true;
    }
    return false;
  }

  /**
   * 副触发词 secondaryKeys：主 key 命中后还要过这一关。
   * 副 key 为空数组（或没配）时退化成只认主 key，和以前行为一致；
   * 有副 key 时必须任意一个命中才触发。constant 条目不走这套。
   */
  function secondaryHit(e, haystack) {
    const subs = Array.isArray(e && e.secondaryKeys) ? e.secondaryKeys : [];
    if (!subs.length) return true;
    return keysHit(subs, haystack);
  }

  /**
   * 世界书匹配：先扫最近 worldScanDepth 条消息，命中后把命中内容也加进扫描文本再扫一轮，
   * 最多 WORLD_ROUNDS 轮、总共最多 WORLD_MAX_ENTRIES 条；enabled=false 的不参与，
   * constant=true 的无条件注入（同样占名额）。
   */
  function matchWorldbook(entries, chat, scanDepth) {
    const list = (entries || [])
      .filter((e) => e && e.enabled !== false)
      .slice()
      // order 大的优先入选（降序）；NaN 一律按 0 算。
      // 配合下面 picked.length >= WORLD_MAX_ENTRIES 的截断，被丢掉的永远是 order 最低的条目
      .sort((a, b) => (Number(b.order) || 0) - (Number(a.order) || 0));
    if (!list.length) return [];

    const depth = Math.max(1, Number(scanDepth) || 4);
    const history = ((chat && chat.messages) || []).filter(
      (m) => m.role === 'user' || m.role === 'assistant'
    );
    const recent = history.slice(-depth).map((m) => String(m.content || '')).join('\n');

    const picked = [];
    const seen = new Set();
    let haystack = recent;
    for (let round = 0; round < WORLD_ROUNDS; round++) {
      let addedText = '';
      for (const e of list) {
        if (picked.length >= WORLD_MAX_ENTRIES) break;
        if (seen.has(e.id)) continue;
        if (!(e.constant || (keysHit(e.keys, haystack) && secondaryHit(e, haystack)))) continue;
        // 概率：默认 100 必中；调低了就每次掷一次，没中当这条没写
        const prob = e.prob == null ? 100 : Math.max(0, Math.min(100, Number(e.prob)));
        if (prob < 100 && Math.random() * 100 >= prob) continue;
        picked.push(e);
        seen.add(e.id);
        addedText += '\n' + String(e.content || '');
      }
      if (!addedText) break; // 这轮没新命中，递归到此为止
      haystack = recent + addedText; // 下一轮拿「消息 + 新命中内容」再扫
    }
    return picked;
  }

  /**
   * position 决定条目插在哪一段：
   * - constant=true 固定走 before_char 的位置
   * - position === 'before_char' → 【场景】之后
   * - 其余（默认 after_char）→ 【记忆】之后
   */
  function isBeforePosition(e) {
    if (e && e.constant) return true;
    return String((e && e.position) || 'after_char') === 'before_char';
  }

  /**
   * 按预算把选中的世界书条目拆成「前置 / 后置」两段文本，超预算的条目整条丢掉（不切半句）。
   * 两段共用同一个 token 预算（合计），预算用 estimateTokens 估算。
   * @returns {{before:string, after:string, text:string, used:number, dropped:number}}
   */
  function fitWorldBudget(entries, budgetTokens) {
    const budget = Math.max(0, Number(budgetTokens) || 0);
    const before = [];
    const after = [];
    let used = 0;
    let dropped = 0;
    for (const e of entries || []) {
      const block = '【' + String(e.title || '设定') + '】\n' + String(e.content || '');
      const tok = estimateTokens(block);
      const empty = !before.length && !after.length;
      if (used + tok > budget) {
        if (!empty) {
          dropped++;
          continue;
        }
        // 第一条都放不下：还是塞进去，但不能超太多，避免世界书一个字都进不去
        if (budget > 0 && tok > budget * 2) {
          dropped++;
          continue;
        }
      }
      (isBeforePosition(e) ? before : after).push(block);
      used += tok;
    }
    const beforeText = before.join('\n');
    const afterText = after.join('\n');
    return {
      before: beforeText,
      after: afterText,
      text: [beforeText, afterText].filter(Boolean).join('\n'),
      used,
      dropped,
    };
  }

  /* ---------------- 记忆检索（不做 embedding） ---------------- */

  /**
   * 把一段文本切成可比较的"词"：中文给 单字 + 2-gram，英文/数字给整词。
   *
   * 为什么要单字：只用 2-gram 时，"剑柄上刻着…"和查询「我的剑呢」一个交集都没有
   * （查询切成「我的/的剑/剑呢」，句子里是「剑柄」），会漏掉真正相关的记忆。
   * 单字会带来「的/我/了」这类噪音，所以下面按文档频率把常见字压掉。
   */
  function tokensOf(text) {
    const out = new Set();
    const src = String(text || '');
    for (const seg of (src.match(/[\u4e00-\u9fff]+/g) || [])) {
      for (let i = 0; i < seg.length; i++) {
        out.add(seg[i]);
        if (i < seg.length - 1) out.add(seg.slice(i, i + 2));
      }
    }
    for (const w of (src.toLowerCase().match(/[a-z0-9]{2,}/g) || [])) out.add(w);
    return out;
  }

  const MEM_HALF_LIFE_DAYS = 14;
  const MEM_DECAY_FLOOR = 0.25;   // 衰减最多压到 1/4，陈年往事也不至于彻底想不起来

  /**
   * 按"用户刚说的话"给记忆打分，取最相关的 K 条。
   *
   * score = Σ 命中词 idf / sqrt(记忆字数) × 时间衰减（半衰期 14 天，最低 0.25）
   * - idf：越少记忆里出现的词信息量越大。「剑」只在 3 条里 → 权重高；
   *        「的/我」几乎每条都有 → 权重低；出现在 60% 以上（且至少 3 条）的直接当噪音丢掉。
   * - 除以 sqrt(长度)：长记忆天然命中多，不除会永远压过短记忆。
   * - 时间衰减：同样相关时近的优先，但不为零。
   *
   * 一条都没命中时不返回空，退回最近 K 条：全空的记忆区会让角色"失忆"，
   * 比带上几条不太相关的更出戏。
   */
  function pickMemory(memory, query, k) {
    if (!memory || !memory.length) return [];
    const limit = Math.max(1, Math.min(50, Number(k) || 8));
    if (memory.length <= limit) return memory.slice();

    const N = memory.length;
    const sets = memory.map(m => tokensOf(m.text));   // 每条的词集合只算一次
    const df = new Map();                             // 文档频率
    for (const set of sets) for (const t of set) df.set(t, (df.get(t) || 0) + 1);

    const q = tokensOf(query);
    const useful = [...q].filter(t => {
      const d = df.get(t) || 0;
      return d > 0 && !(d >= 3 && d / N > 0.6);
    });
    const idf = (t) => Math.log(1 + N / (df.get(t) || 1));

    const now = Date.now();
    const scored = memory.map((m, i) => {
      let w = 0;
      for (const t of useful) if (sets[i].has(t)) w += idf(t);
      const len = Math.max(1, String(m.text || '').length);
      const ageDays = Math.max(0, (now - (m.ts || now)) / 86400000);
      const decay = Math.max(MEM_DECAY_FLOOR, Math.pow(0.5, ageDays / MEM_HALF_LIFE_DAYS));
      return { m, hits: w, score: (w / Math.sqrt(len)) * decay };
    });

    const chosen = scored
      .filter(x => x.hits > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    if (chosen.length < limit) {
      const taken = new Set(chosen.map(x => x.m));
      const rest = scored
        .filter(x => !taken.has(x.m))
        .sort((a, b) => (b.m.ts || 0) - (a.m.ts || 0));
      for (const x of rest) {
        if (chosen.length >= limit) break;
        chosen.push(x);
      }
    }

    // 复原成时间顺序，读起来像"往事"而不是一堆乱序片段
    return chosen.sort((a, b) => (a.m.ts || 0) - (b.m.ts || 0)).map(x => x.m);
  }
  /* ---------------- 系统提示词 ---------------- */
  /**
   * 分层拼装：①总则 ②角色身份 ③角色设定 ④对话对象 ⑤长期记忆 ⑥世界书 ⑦规则
   * worldBefore 是 position=before_char（含 constant）的条目，紧跟在【场景】之后；
   * worldAfter 是默认 after_char 的条目，单独成第⑥层，放在【记忆】之后。
   */
function buildSystemPrompt(char, userName, userPersona, memory, worldBefore, worldAfter, extraRules) {
    char = char || {};
    const parts = [];
    // ① 总则
    parts.push('你正在扮演一个角色进行沉浸式对话。请完全以该角色的身份、语气、思维方式说话。');
    parts.push('');

    // ② 角色身份
    parts.push('【角色名】' + (char.name || CHAR_FALLBACK));

    // ③ 角色设定（老角色卡可能没有某些字段，有才加，避免塞空段落）
    if (char.desc) {
      parts.push('【角色设定】');
      parts.push(char.desc);
    }
    if (char.personality && char.personality !== char.desc) {
      parts.push('【性格】');
      parts.push(char.personality);
    }
    if (char.scenario) {
      parts.push('【场景】');
      parts.push(char.scenario);
    }
    // 前置世界书（before_char / constant）：有场景就紧跟场景，没场景就落在角色设定块之后
    if (worldBefore && String(worldBefore).trim()) {
      parts.push('【世界观设定·前置】（以下背景请默默遵守，不要直接念出来）');
      parts.push(String(worldBefore).trim());
    }
    if (char.system_prompt && String(char.system_prompt).trim()) {
      parts.push('【角色专属指令】');
      parts.push(String(char.system_prompt).trim());
    }
    if (char.example) {
      parts.push('【语气示例】');
      parts.push(char.example);
    }

    // ④ 对话对象
    parts.push('');
    parts.push('【你正在对话的人】');
    parts.push('名字：' + (userName || '你'));
    if (userPersona && userPersona.trim()) {
      parts.push('设定：' + userPersona.trim());
    }

    // ⑤ 长期记忆
    if (memory && memory.length) {
      parts.push('');
      parts.push('【你记得的往事】（这些是之前发生过的事，请自然地在对话中体现，不要逐条复述）');
      for (const m of memory) parts.push(m.text);
    }

    // ⑥ 世界书（只在 position=after_char / 默认值里）
    if (worldAfter && String(worldAfter).trim()) {
      parts.push('');
      parts.push('【世界观设定】（以下背景请默默遵守，不要直接念出来）');
      parts.push(String(worldAfter).trim());
    }

    // ⑦ 规则
    parts.push('');
    parts.push('【规则】');
    parts.push('1. 始终以' + (char.name || CHAR_FALLBACK) + '的身份说话，绝不跳出角色，绝不承认自己是 AI。');
    parts.push('2. 用中文回复，口语化，不要写成小说旁白。');
    parts.push('3. 回复长度随情境自然变化，一般 1~4 句，不要长篇大论。');
    parts.push('4. 可以描写极少量动作神态，用括号包住，比如（歪头）。');
    parts.push('5. 不要替用户说话，不要替用户做决定。');

    // ⑧ 预设里的额外规则（用户自己写的，原样附在规则后面）
    if (extraRules && String(extraRules).trim()) {
      parts.push('');
      parts.push('【补充规则】');
      parts.push(String(extraRules).trim());
    }

    // 设定/示例/记忆里可能写了 {{char}} {{user}}，统一替换成真实名字
    let promptText = replaceMacros(parts.join('\n'), char.name, userName);

    // 插件钩子 prompt.sections：插件可以往系统提示词里插自己的段落。
    // 无插件时 Plugins.active 为 false，这里是纯判断直接直通，开销可忽略。
    //
    // priority 语义：**数字小的在前，数字大的在后**（升序拼接）。
    //   core 用 0 —— 角色设定、对话对象、记忆、世界书、规则全在这一段里，
    //   它必须是骨架，不能被插件挤到后面去。
    //   插件插在 core 之后的用正数（如 200 = 最后），插在 core 之前的用负数（如 -1）。
    //   早先 core 写的是 100（当时以为"越大越靠后"意味着 core 压得住插件），
    //   结果插件 90 排在 core 前面，整段角色设定被推到尾部 —— 1.29 的真机上就是这个表现。
    //
    // 同 priority 时按注册顺序稳定：显式带 _seq，不依赖 Array.sort 的隐式稳定性。
    try {
      if (window.Plugins && Plugins.active && Plugins.invokeSync) {
        const CORE_PRIORITY = 0;
        const payload = {
          char: char,
          user: { name: userName, persona: userPersona || '' },
          memory: Array.isArray(memory) ? memory.slice() : [],
          sections: [{ id: 'core', text: promptText, priority: CORE_PRIORITY }],
          base: promptText,
        };
        const out = Plugins.invokeSync('prompt.sections', payload);
        if (out && Array.isArray(out.sections) && out.sections.length) {
          const sections = out.sections
            .filter(s => s && typeof s.text === 'string' && s.text.trim())
            .map((s, i) => ({ s, i }))
            .sort((a, b) => {
              const pa = Number(a.s.priority);
              const pb = Number(b.s.priority);
              const da = isFinite(pa) ? pa : 50;
              const db = isFinite(pb) ? pb : 50;
              if (da !== db) return da - db;
              return a.i - b.i;             // 同 priority：按到达顺序，稳定
            })
            .map(x => x.s);
          if (sections.length) {
            promptText = sections.map(s => s.text).join('\n\n');
          }
        }
      }
    } catch (e) {
      // 插件炸了绝不能影响正常聊天：吞掉，用原始提示词
      if (window.Plugins && Plugins.log) Plugins.log('error', 'prompt.sections 钩子异常：' + (e && e.message));
    }
    return promptText;
  }

  /*
   * 世界书注入文本：先按最近几句话匹配触发词，再按预算整条取舍。
   * 预算 = contextBudget × worldBudgetPct%，两段（前置/后置）合计按 estimateTokens 算 token。
   * @returns {{before:string, after:string, text:string, used:number, dropped:number}}
   */
  function worldTextFor(chat, s) {
    const empty = { before: '', after: '', text: '', used: 0, dropped: 0 };
    s = s || cfg();
    let entries = [];
    try {
      entries = (Store.worldEntries && Store.worldEntries()) || [];
    } catch (e) {
      entries = [];
    }
    if (!entries.length) return empty;
    const scanDepth = Math.max(1, Number(s.worldScanDepth) || 4);
    let pct = Number(s.worldBudgetPct);
    if (!isFinite(pct)) pct = 30;
    pct = Math.min(100, Math.max(0, pct));
    const total = Math.max(1000, Number(s.contextBudget) || MAX_CONTEXT_TOKENS);
    const budget = Math.floor((total * pct) / 100);
    if (budget <= 0) return empty;
    return fitWorldBudget(matchWorldbook(entries, chat, scanDepth), budget);
  }

  /* ---------------- 构建消息数组 ---------------- */
  function buildMessages(chat, char) {
    const s = cfg();
    char = char || {};
    const charName = char.name || CHAR_FALLBACK;
    const userName = s.userName || USER_FALLBACK;
    // 变量：这一轮里 setvar 会往这里写，结束后回存到 chat.vars
    const vars = Object.assign({}, chat.vars || {});
    const history = (chat.messages || []).filter(m => m.role === 'user' || m.role === 'assistant');

    // 长期记忆不再整包塞进 system：按"用户刚说的这句话"检索最相关的几条。
    // 理由：记忆攒到几十上百条时全塞会把预算吃光，还会稀释角色设定。
    const lastUser = history.length ? [...history].reverse().find(m => m.role === 'user') : null;
    const memory = pickMemory(chat.memory || [], lastUser ? lastUser.content : '', s.retrievalK);

    const world = worldTextFor(chat, s);
    const msgs = [{
      role: 'system',
      content: expandVars(
        buildSystemPrompt(char, s.userName, s.userPersona, memory, world.before, world.after, s.jailbreak),
        vars),
    }];

    // 上下文预算：按 estimateTokens 估算 token，从最新往前累加，超出 MAX_CONTEXT_TOKENS 就停；
    // 最新一条无论多长都会保留，保证模型至少看得到用户刚说的话。
    const picked = [];
    let used = 0;
    // 预算读设置，设置里改了立刻生效；没设置才退回老常量
    const budget = Math.max(1000, Number(s.contextBudget) || MAX_CONTEXT_TOKENS);
    for (let i = history.length - 1; i >= 0; i--) {
      // 先展开宏，再跑 prompt 正则（正则面对的是最终文本）
      const text = applyRegex(expandVars(replaceMacros(history[i].content || '', charName, userName), vars),
        'prompt', history[i].role === 'user' ? 'user' : 'ai');
      const tok = estimateTokens(text);
      if (picked.length && used + tok > budget) break;
      used += tok;
      picked.unshift({ role: history[i].role, content: text });
    }
    for (const m of picked) msgs.push(m);

    // 作者注：插在历史中间而不是最前面，比 system prompt 更容易被遵守。
    // 故意放在预算裁剪之后：这样 depth 调大也不会被裁掉。
    // 注意 post_history_instructions 永远在最末尾，不算在历史条数里。
    const noteText = String(s.authorNote || '').trim();
    // 频率：0 = 每条都插；N>0 = 每 N 条历史才插一次（按当前历史条数取模，聊得久也不会每轮都念一遍）
    const every = Math.max(0, Math.min(50, Number(s.authorNoteEvery) || 0));
    const noteDue = !every || (chat.messages.length % every === 0);
    if (noteText && noteDue) {
      const n = picked.length;
      const depth = Math.min(20, Math.max(0, Number(s.authorNoteDepth) || 0));
      const pos = msgs.length - Math.min(depth, n);
      msgs.splice(pos, 0, {
        role: 'system',
        content: expandVars(replaceMacros(noteText, charName, userName), vars),
      });
    }

    // 角色卡的 post_history_instructions 放在最末尾，用来压住历史里的跑偏
    if (char.post_history_instructions && String(char.post_history_instructions).trim()) {
      msgs.push({
        role: 'system',
        content: expandVars(replaceMacros(String(char.post_history_instructions).trim(), charName, userName), vars),
      });
    }

    // 这一轮里 setvar 写进去的变量回存，下一轮还能读到
    if (chat.id && window.Store && Store.setChatVars) Store.setChatVars(chat.id, vars);
    return msgs;
  }

  /**
   * 采样参数：只在偏离默认值时才发，避免部分兼容接口不认这些字段报 400。
   * 本地直连和云版代理共用这一处。
   */
  function samplingParams(s) {
    const out = {};
    const tp = Number(s && s.topP);
    if (Number.isFinite(tp) && tp > 0 && tp < 1) out.top_p = tp;
    const fp = Number(s && s.freqPen);
    if (Number.isFinite(fp) && fp !== 0) out.frequency_penalty = Math.max(-2, Math.min(2, fp));
    const pp = Number(s && s.presPen);
    if (Number.isFinite(pp) && pp !== 0) out.presence_penalty = Math.max(-2, Math.min(2, pp));
    // 停止词：按行切、去首尾空白、去空行、去重，超过 4 条直接截断（不报错，静默只发前 4 条）
    const rawStop = (s && typeof s.stop === 'string') ? s.stop : '';
    if (rawStop.trim()) {
      const stops = [];
      for (const line of rawStop.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || stops.indexOf(t) >= 0) continue;
        stops.push(t);
        if (stops.length >= 4) break;
      }
      if (stops.length) out.stop = stops;
    }
    // 随机种子：填了才发（0 也是合法值，所以用空串判断）；不填就让服务端随机
    const rawSeed = (s && s.seed);
    if (rawSeed !== '' && rawSeed !== null && rawSeed !== undefined) {
      const sd = Number(rawSeed);
      if (Number.isFinite(sd) && Number.isInteger(sd) && sd >= 0) out.seed = sd;
    }
    return out;
  }
  let currentAbort = null;

  /**
   * @param {object} chat
   * @param {object} char
   * @param {(delta:string, full:string)=>void} onDelta
   * @returns {Promise<string>} 完整回复
   */
  async function generate(chat, char, onDelta, onReason) {
    const s = cfg();

    if (!s.apiKey || !s.apiKey.trim()) {
      throw new Error('还没填 API Key，去设置里填一下');
    }

    const messages = buildMessages(chat, char);

    let body = Object.assign({
      model: s.model || 'deepseek-flash',
      messages,
      temperature: Number(s.temp) || 1.1,
      max_tokens: Number(s.maxTok) || 1000,
      stream: true,
    }, samplingParams(s));

    // 插件钩子 llm.request：发出去之前最后一道关口，插件可以改 body（温度、stop、加字段）。
    // 不允许改 messages —— 那是 prompt.sections 的活，改这里容易把上下文搞坏。
    try {
      if (window.Plugins && Plugins.active && Plugins.invokeSync) {
        const out = Plugins.invokeSync('llm.request', { body: body, chat: chat, char: char });
        if (out && out.body && typeof out.body === 'object') {
          body = out.body;
        }
      }
    } catch (e) {
      if (window.Plugins && Plugins.log) Plugins.log('error', 'llm.request 钩子异常：' + (e && e.message));
    }

    currentAbort = new AbortController();
    let full = '';
    let reasoning = '';
    const parser = Net.makeSseParser((t) => {
      // 插件钩子 stream.chunk：每来一段就用同步链过一遍（同步才能保证顺序，异步会把流搞乱）。
      // 插件抛错直接退回原文，不能因为一个插件把回复吞掉。
      let chunk = t;
      try {
        if (window.Plugins && Plugins.active && Plugins.invokeSync) {
          const out = Plugins.invokeSync('stream.chunk', { text: chunk, full: full });
          if (out && typeof out.text === 'string') chunk = out.text;
        }
      } catch (e) {
        if (window.Plugins && Plugins.log) Plugins.log('error', 'stream.chunk 钩子异常：' + (e && e.message));
        chunk = t;
      }
      if (!chunk) return;
      full += chunk;
      onDelta(chunk, full);
    }, (r) => {
      reasoning += r;
      if (onReason) onReason(r, reasoning);
    });

    try {
      await Net.postStream(chatEndpoint(), headers(), body, parser, currentAbort.signal);
    } finally {
      currentAbort = null;
    }
    return { text: full, reasoning };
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

    // 云版没有本地 Key：连通性等于「能不能拉到服务器配置」
    if (window.Remote && Remote.isEnabled()) {
      const cfgRemote = await Remote.fetchConfig();
      if (!cfgRemote) throw new Error('服务器没有返回配置');
      return '服务器连接正常（' + Remote.serverBase() + '）';
    }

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

    // 云版走服务端代理做总结（否则这里会拿空 Key 直连 DeepSeek 报 401）
    const memMsgs = [
      { role: 'system', content: MEM_PROMPT },
      { role: 'user', content: lines.slice(0, 12000) },
    ];
    const text = (window.Remote && Remote.isEnabled())
      ? await Remote.chatOnce(memMsgs, { temperature: 0.3, max_tokens: 600 })
      : await complete(memMsgs);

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
    pickMemory,
    tokensOf,
    generate, abort, complete, testConnection,
    needsSummary, summarize, buildMessages, buildSystemPrompt, replaceMacros, applyRegex, chatEndpoint, headers,
    estimateTokens, matchWorldbook, fitWorldBudget, worldTextFor, samplingParams,
  };
})();
