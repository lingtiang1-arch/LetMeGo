/* app.js — 主控制器：把界面、存储、引擎串起来 */
(function () {
  const $ = (id) => document.getElementById(id);

  let editingCharId = null;   // null = 新建
  let memChatId = null;

  // OOC 暂时关掉：模型目前把「（OOC：…）」当角色台词来接，回得不对
  const CMD_OOC_OFF = 'OOC 暂时不可用：模型还分不清旁白和台词';

  /* ================= 编辑单条消息 ================= */

  /**
   * 点气泡编辑这一条。
   * 只改 content，不动 summarizedUpTo：下次总结仍以旧快照为准，属于可接受的近似。
   */
  function openMsgEditor(chatId, index) {
    const chat = Store.getChat(chatId);
    if (!chat) return;
    const msg = chat.messages[index];
    if (!msg) return;
    const who = msg.role === 'user' ? '你' : '角色';
    UI.sheet(`<h4><span class="ef-eyebrow">EDIT</span>编辑${who}的一条</h4>
      <label>内容<textarea id="msgEditText" rows="8">${esc(msg.content)}</textarea></label>
      <div class="hint">只改这一条的文字，后面的对话不受影响。</div>
      <button class="btn-p" id="msgEditSave" style="margin-top:12px">保存</button>
      <button class="btn-s" id="msgBranch" style="margin-top:10px">从这条另开一支</button>
      <div class="hint">另开的分支是复制出来的新会话，原来这段一个字都不动。</div>`,
      () => {
        $('msgBranch').onclick = () => {
          UI.closeSheet();
          App.branchFrom(chatId, index);
        };
        $('msgEditSave').onclick = () => {
          const t = $('msgEditText').value;
          if (!t.trim()) return UI.toast('内容不能为空');
          const cur = Store.getChat(chatId).messages[index];
          const patch = { content: t };
          // 这条有多候选时，改的是当前显示的那一页
          if (cur && Array.isArray(cur.swipes) && cur.swipes.length && typeof cur.swipeIdx === 'number') {
            const list = cur.swipes.slice();
            list[cur.swipeIdx] = t;
            patch.swipes = list;
          }
          Store.updateMessage(chatId, index, patch);
          UI.closeSheet();
          const fresh = Store.getChat(chatId);
          UI.renderChat(fresh, Store.getChar(fresh.charId));
          UI.toast('已保存');
        };
      });
  }


  /* ================= 开场白（主 + 备选） ================= */

  /** 把角色的开场白收成一张列表：[{ label, text }]。主开场白永远排第一。 */
  function greetingsOf(char) {
    const out = [];
    if (char && char.first && String(char.first).trim()) {
      out.push({ label: '主开场白', text: String(char.first) });
    }
    const alts = char && Array.isArray(char.alternate_greetings) ? char.alternate_greetings : [];
    alts.forEach((t, k) => {
      if (t && String(t).trim()) out.push({ label: '备选 ' + (k + 1), text: String(t) });
    });
    return out;
  }

  /** 只留一行预览，太长用省略号收掉 */
  function peek(text, n) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  /** 开场白选择器：选中回调传回文本；没有可选的就直接回调空串 */
  function pickGreeting(char, onPicked) {
    const list = greetingsOf(char);
    if (list.length <= 1) { onPicked(''); return; }
    const rows = list.map((g, k) => `<div class="item" data-g="${k}" style="cursor:pointer">
        <b>${esc(g.label)}</b>
        <div class="hint" style="margin:4px 0 0">${esc(peek(g.text, 60))}</div>
      </div>`).join('');
    UI.sheet(`<h4><span class="ef-eyebrow">OPENING</span>选一个开场白</h4>
      <p class="hint">这只是开场第一句，之后怎么发展看你怎么聊。</p>
      <div id="grList">${rows}</div>`,
      () => {
        $('grList').onclick = (ev) => {
          const it = ev.target.closest('[data-g]');
          if (!it) return;
          const g = list[Number(it.dataset.g)];
          UI.closeSheet();
          if (g) onPicked(g.text);
        };
      });
  }

  const App = {

    /* ================= 启动 ================= */
    init() {
      bindEvents();

      // 云版：先把包里烤好的服务器地址写进设置，再拉一次后台配置。
      // 本地版 isEnabled() 是 false，整段跳过；拉不到就用上次缓存，不拦界面。
      if (window.Remote) {
        try {
          Remote.ensureServer();
          // 先把要访问的主机告诉原生桥，否则第一个请求会被白名单挡掉
          Remote.syncAllowedHosts();
          if (Remote.isEnabled()) Remote.fetchConfig().catch(() => {});
        } catch (e) { /* 配置失败不影响本地功能 */ }
      }

      // 插件运行时：读内置清单 + 上次保存的启用状态/配置，把插件装起来。
      // 异步是给「运行时求值插件源码」留的余地；失败不影响启动（boot 内部全 try/catch）。
      if (window.Plugins && Plugins.boot) {
        Plugins.boot().then(() => {
          // 装完重画一次插件面板（首页没有面板，这里只是兜底）
          if (UI.currentChat) {
            try { UI.renderPluginPanels(UI.currentChat, UI.currentChar); } catch (e) {}
          }
        }).catch((e) => {
          if (Plugins.log) Plugins.log('error', '插件启动失败：' + (e && e.message));
        });
      }

      UI.fillSettings();
      UI.go('home');
      refreshBackupHint();

      // 云版：Key 由服务器保管，设置页那块 Key 输入框要收起来
      if (window.Remote && Remote.isEnabled()) {
        const kf = $('keyField');
        if (kf) kf.hidden = true;
      }

      // 没填 Key 就弹一次引导。云版没有本地 Key，这个条件会永远成立，
      // 变成每次启动都弹，所以云版跳过引导（它的说明在设置页和菜单里）。
      const cloudMode = !!(window.Remote && Remote.isEnabled());
      if (!Store.settings.apiKey && !cloudMode) {
        setTimeout(() => this.firstRunGuide(), 500);
      }
    },

    /* 更新提醒：这一版没有在线更新通道（没有服务端下载地址），
       所以不自动查、也不放「检查更新」按钮，免得点了只能看到一句「去主页下载」。
       将来要接的话，把 checkUpdate/updateUrl 加回来，并在 Remote.fetchConfig 成功后调用。 */

    /** 顶部公告条 */
    renderAnnouncement(cfg) {
      const bar = $('announceBar');
      const txt = $('announceText');
      if (!bar || !txt) return;
      const msg = cfg && cfg.announcement ? String(cfg.announcement).trim() : '';
      if (!msg) { bar.hidden = true; return; }
      txt.textContent = msg;
      bar.classList.toggle('warn', cfg.announcementLevel === 'warn');
      bar.hidden = false;
    },

    /** 首次使用的引导（云版不用填 Key，文案和步骤都要换） */
    firstRunGuide() {
      const cloud = !!(window.Remote && Remote.isEnabled());
      const intro = cloud
        ? '这个版本连的是官方服务器：不用填 Key，选个角色就能聊。对话会经过服务器转发给模型。'
        : '这个 App 本身不带 AI，要用你自己的 DeepSeek Key 才能说话。Key 只存在你手机里，不上传。';
      const keyBtn = cloud
        ? ''
        : '<button class="sheet-btn" data-g="key">① 去填 API Key（必做）</button>';

      UI.sheet(`
        <h4><span class="ef-eyebrow">START HERE</span>先做${cloud ? '两' : '三'}件事</h4>
        <div class="hint" style="margin:0 0 14px">${intro}</div>
        ${keyBtn}
        <button class="sheet-btn" data-g="demo">${cloud ? '①' : '②'} 先建一个示例角色试试</button>
        <button class="sheet-btn" data-g="skip">${cloud ? '②' : '③'} 我知道了，先自己看看</button>
      `, (body) => {
        body.onclick = (e) => {
          const b = e.target.closest('[data-g]');
          if (!b) return;
          const g = b.dataset.g;
          UI.closeSheet();
          if (g === 'key') App.goSettings();
          if (g === 'demo') App.createDemoChar();
          if (g === 'skip') UI.renderHome();
        };
      });
    },

    /** 建一个示例角色，让用户立刻能感受到效果 */
    createDemoChar() {
      const existing = Store.characters().find(c => c.name === '小鲸鱼');
      if (existing) {
        UI.toast('示例角色已经在了');
        return this.openChar(existing.id);
      }
      const c = Store.addChar({
        name: '小鲸鱼',
        desc: '一只蓝白色的鲸鱼，话不多但很护着你。有点笨，会自己承认。'
          + '说话随意，偶尔用「唔」「诶」开头，会害羞但是嘴硬。',
        first: '（从水里探出头）……你来了。',
        example: '用户：今天好累\n小鲸鱼：（尾巴拍了下水）那……歇会儿吧。我在。',
      });
      UI.toast('示例角色已创建');
      this.openChar(c.id);
    },

    /* ================= 首页 ================= */
    openChar(charId) {
      const chatId = Store.ensureChat(charId);
      const char = Store.getChar(charId);
      const chat = Store.getChat(chatId);
      const gs = greetingsOf(char);
      // 全新会话（只有开场那一条）且有多条开场白：先让用户挑一句再进去
      if (gs.length > 1 && chat && chat.messages.length <= 1) {
        pickGreeting(char, (text) => {
          if (text) {
            if (chat.messages.length === 1) Store.updateMessage(chatId, 0, { content: text });
            else Store.addMessage(chatId, { role: 'assistant', content: text });
          }
          this.openChat(chatId);
        });
        return;
      }
      this.openChat(chatId);
    },

    openChat(chatId) {
      const chat = Store.getChat(chatId);
      if (!chat) return UI.toast('会话不存在');
      const char = Store.getChar(chat.charId);
      if (!char) return UI.toast('角色已被删除');
      // 标题留空：角色名已经显示在下面的胶囊里，重复反而乱
      UI.go('chat', '');
      UI.renderChat(chat, char);
      $('input').value = '';
      $('input').focus();
    },

    /* ================= 发送消息 ================= */
    async send() {
      if (UI.generating) {
        if (window.Remote && Remote.isEnabled() && Remote.chatStream.abort) Remote.chatStream.abort();
        else Engine.abort();
        return;
      }

      const text = $('input').value.trim();
      if (!text) return;
      // 云版不需要本地 Key：Key 在服务器上。本地版才要求填。
      if (!Store.settings.apiKey && !(window.Remote && Remote.isEnabled())) {
        UI.toast('还没填 API Key，去设置里填一下');
        return App.goSettings();
      }

      const chat = UI.currentChat;
      const char = UI.currentChar;
      if (!chat || !char) return;

      // 斜杠命令：不进聊天记录，直接干活
      if (text.charAt(0) === '/') {
        const stripped = text.slice(1);
        const sp = stripped.indexOf(' ');
        const cmd = (sp < 0 ? stripped : stripped.slice(0, sp)).toLowerCase();
        const rest = sp < 0 ? '' : stripped.slice(sp + 1).trim();
        if (cmd) return this._runSlash(cmd, chat, char, rest);
      }

      // 1. 上屏用户消息
      // 注意：必须先写进 Store，再拿去渲染。
      // UI.currentChat 是拷贝，直接 push 再 Store.save() 什么也存不下。
      const userMsg = { role: 'user', content: text, ts: Date.now() };
      Store.addMessage(chat.id, userMsg);
      UI.appendMessage(userMsg, char);
      $('input').value = '';
      autoGrow($('input'));

      // 2. 生成回复（用最新的会话，别用上面那个已经被 push 过的旧拷贝）
      await this._runGeneration(Store.getChat(chat.id), char);
    },

    /**
     * 斜杠命令。现在只做三个最常用的，都不写进聊天记录：
     *   /continue  让角色接着写下去
     *   /sum       立刻总结一次记忆
     *   /help      列出可用命令
     */
    /** 命令表（发送键左边那个 / 按钮和 /help 都走这里） */
    showCommands() {
      UI.sheet(`<h4><span class="ef-eyebrow">COMMANDS</span>可用命令</h4>
        <div class="hint">发消息时以 / 开头也照样能用；命令本身不进聊天记录。</div>
        <button class="sheet-btn" data-cmd="/continue"><span class="sb-k ef-field">01</span>continue — 让角色接着说<span class="sb-en">CONTINUE</span></button>
        <button class="sheet-btn" data-cmd="/sum"><span class="sb-k ef-field">02</span>sum — 立刻总结一次记忆<span class="sb-en">SUMMARIZE</span></button>
        <button class="sheet-btn" data-cmd="/undo"><span class="sb-k ef-field">03</span>undo — 撤回上一条<span class="sb-en">UNDO</span></button>
        <button class="sheet-btn is-off" id="cmdOocOff"><span class="sb-k ef-field">04</span>ooc 内容 — 用括号旁白的方式说话<span class="sb-off">暂时不可用</span></button>
        <button class="btn-p" data-close="1">知道了</button>`, (body) => {
        body.querySelectorAll('[data-cmd]').forEach((b) => {
          b.onclick = () => {
            UI.closeSheet();
            $('input').value = b.dataset.cmd;
            autoGrow($('input'));
            $('input').focus();
          };
        });
        const off = body.querySelector('#cmdOocOff');
        if (off) off.onclick = () => UI.toast(CMD_OOC_OFF, 3200);
        body.querySelector('[data-close]').onclick = () => UI.closeSheet();
      });
    },

    async _runSlash(cmd, chat, char, rest) {
      $('input').value = '';
      autoGrow($('input'));
      rest = rest || '';

      if (cmd === 'help' || cmd === '?') return this.showCommands();

      if (cmd === 'continue' || cmd === 'cont') {
        if (UI.generating) return UI.toast('正在生成，先停下');
        return this._runGeneration(Store.getChat(chat.id), char);
      }

      if (cmd === 'undo') {
        if (UI.generating) return UI.toast('正在生成，先停下');
        return this.undoLast();
      }

      // /ooc 暂时停用：模型会把旁白当台词接，等提示词里补上说明再开
      if (cmd === 'ooc') {
        return UI.toast(CMD_OOC_OFF, 3200);
      }

      if (cmd === 'sum' || cmd === 'summary') {
        if (UI.generating) return UI.toast('正在生成，先停下');
        UI.toast('开始总结…');
        try {
          const before = (Store.getChat(chat.id).memory || []).length;
          await Engine.summarize(Store.getChat(chat.id));
          const fresh = Store.getChat(chat.id);
          const after = (fresh.memory || []).length;
          if (fresh) UI.renderChat(fresh, char);
          UI.toast(after > before ? '已记下 ' + (after - before) + ' 条' : '这次没总结出新内容');
        } catch (e) {
          UI.toast(e && e.message ? e.message : '总结失败', 4000);
        }
        return;
      }

      UI.toast('没有这个命令，发 /help 看看');
    },

    /** 生成一条 AI 回复并入库 */
    async _runGeneration(chat, char, opts) {
      const swipe = !!(opts && opts.swipe);
      UI.setTyping(true);
      UI.setGenerating(true);

      const chatId = chat.id;

      // 普通生成：先落一条空的 assistant 占位，之后流式往里填（必须走 Store）。
      // swipe（再要一个候选）：不新建占位，直接把最后那条回复的气泡当画布改写，
      // 用户看到的是"同一句在被重写"，而不是凭空多出一个空泡。
      let holderIdx = -1;
      if (swipe) {
        holderIdx = Store.getChat(chatId).messages.length - 1;
      } else {
        const holder = { role: 'assistant', content: '', ts: Date.now() };
        Store.addMessage(chatId, holder);
        holderIdx = Store.getChat(chatId).messages.length - 1;
        UI.appendMessage(holder, char);
      }

      // swipe 期间先记住旧的候选，失败要能还原
      const before = swipe ? Store.getChat(chatId).messages[holderIdx] : null;
      const beforeSnapshot = before
        ? { content: before.content, swipes: before.swipes ? before.swipes.slice() : null, swipeIdx: before.swipeIdx }
        : null;

      let ok = false;
      try {
        // 云版走服务端代理（Key 在服务器上）；本地版直连 DeepSeek。
        // 两条路都是流式，onDelta 形状一致：updateLastBubble 只认累计全文。
        const useRemote = !!(window.Remote && Remote.isEnabled());
        const messages = useRemote
          ? Engine.buildMessages(Store.getChat(chatId), char)
          : null;

        let full = '';
        let reasoning = '';
        if (useRemote) {
          full = await Remote.chatStream(messages, {}, (t, all) => {
            UI.updateLastBubble(all);
          }, (r, all) => {
            UI.updateLastReasoning(all);
          });
        } else {
          const g = await Engine.generate(Store.getChat(chatId), char, (delta, all) => {
            UI.updateLastBubble(all);
          }, (r, all) => {
            UI.updateLastReasoning(all);
          });
          full = g.text;
          reasoning = g.reasoning || '';
        }

        if (swipe) {
          // 追加一条候选，并切到最新那条
          const cur = Store.getChat(chatId).messages[holderIdx];
          const list = Array.isArray(cur.swipes) && cur.swipes.length ? cur.swipes.slice() : [cur.content || ''];
          const next = list.concat([full]);
          Store.updateMessage(chatId, holderIdx, { swipes: next, swipeIdx: next.length - 1, content: full, reasoning });
          ok = full.trim().length > 0;
          UI.renderChat(Store.getChat(chatId), char);
          if (!ok) UI.toast('AI 这次没说话');
        } else {
          // 把最终内容写回 Store 里那一条；同时记成第一条候选
          Store.updateMessage(chatId, holderIdx, { content: full, swipes: [full], swipeIdx: 0, reasoning });
          ok = full.trim().length > 0;
          if (!ok) {
            // 空回复：把占位删掉，别留一条空气泡
            Store.truncateMessages(chatId, holderIdx);
            UI.renderChat(Store.getChat(chatId), char);
            UI.toast('AI 这次没说话，点 ↻ 重试');
          }
        }
      } catch (e) {
        if (swipe && beforeSnapshot) {
          // 还原成原来那条候选，别让半截文字留在气泡里
          Store.updateMessage(chatId, holderIdx, beforeSnapshot);
          UI.renderChat(Store.getChat(chatId), char);
        } else {
          Store.truncateMessages(chatId, holderIdx);
          UI.renderChat(Store.getChat(chatId), char);
        }
        if (e.name !== 'AbortError') {
          UI.toast(e.message || '出错了', 4000);
        }
      } finally {
        UI.setTyping(false);
        UI.setGenerating(false);
        Store.saveNow();
      }

      // 3. 自动记忆（异步，不阻塞）
      if (ok && Engine.needsSummary(Store.getChat(chatId))) {
        setTimeout(() => this._autoSummarize(chatId), 600);
      }
    },

    /** 重新生成最后一条 */
    async regen() {
      if (UI.generating) return;
      const chat = UI.currentChat;
      const char = UI.currentChar;
      if (!chat || !char) return;
      if (!Store.settings.apiKey && !(window.Remote && Remote.isEnabled())) {
        UI.toast('还没填 API Key');
        return App.goSettings();
      }

      // 最后一条已经是回复 → 再要一个候选（swipe），不再把旧的那条删掉
      const lastMsg = chat.messages[chat.messages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        await this._runGeneration(chat, char, { swipe: true });
        return;
      }

      /**
       * 砍掉尾部所有 assistant 消息，直到遇到 user。
       *
       * 注意：不能对 chat.messages 直接 pop —— UI.currentChat 是 Store 的拷贝，
       * 在拷贝上删东西，Store 里一点没变，下一轮提示词还是带旧回复。
       * 所以先算出要保留多少条，再一次性截断 Store。
       */
      let keep = chat.messages.length;
      while (keep > 0 && chat.messages[keep - 1].role === 'assistant') keep--;
      const removed = chat.messages.length - keep;

      if (keep === 0 || chat.messages[keep - 1].role !== 'user') {
        UI.toast('没有可以重新生成的内容');
        if (removed) {
          Store.truncateMessages(chat.id, keep);
          UI.renderChat(Store.getChat(chat.id), char);
        }
        return;
      }

      if (removed) Store.truncateMessages(chat.id, keep);
      const fresh = Store.getChat(chat.id);
      UI.renderChat(fresh, char);
      await this._runGeneration(fresh, char);
    },

    /* ================= 撤回 / 回溯 / 重开 ================= */

    /** 从 Store 重新取一遍会话，保证拿到的是最新副本（getChat 返回的是拷贝） */
    _freshChat() {
      if (!UI.currentChat) return null;
      return Store.getChat(UI.currentChat.id);
    },

    /** 预览一段文本，太长就截断 */
    _peek(text, n = 120) {
      const s = String(text || '').replace(/\s+/g, ' ').trim();
      if (!s) return '（空）';
      return s.length > n ? s.slice(0, n) + '…' : s;
    },

    /**
     * 撤回上一条：只删最后一条消息。
     *
     * 典型用法是「AI 回得不满意，但又想留着刚才那句」——
     * 不对，那种应该用回溯。撤回的语义是「刚才那步不算」，
     * 所以删的是**最后一条**，不管是 AI 的还是自己的。
     */
    undoLast() {
      if (UI.generating) { UI.toast('正在生成，先停下'); return; }
      const chat = this._freshChat();
      const char = UI.currentChar;
      if (!chat || !char) return;

      if (!chat.messages.length) { UI.toast('已经没有消息了'); return; }
      const last = chat.messages[chat.messages.length - 1];
      const isAI = last.role === 'assistant';

      // 这句话如果已经被自动记忆总结过，撤回时会连记忆一起清掉 —— 先告诉用户
      const memHit = (chat.memory || []).filter(m => {
        if (typeof m.from !== 'number') return true;          // 老数据：来源不明，会被整批清
        return m.to > chat.messages.length - 1;               // 覆盖到这条
      }).length;

      UI.confirmDanger({
        title: '撤回上一条？',
        text: (isAI
          ? '会删掉这条消息，删了就找不回来。想让它重新回答，用「重新生成」更好。'
          : '会删掉你刚才发的那句话，删了就找不回来。')
          + (memHit > 0 ? `\n这句话已经进了长期记忆，会一起清掉（${memHit} 条），否则 AI 之后还会记得。` : ''),
        preview: `<div class="item"><span class="who">${isAI ? esc(char.name) : '你'}</span>${esc(this._peek(last.content))}</div>`,
        okText: '撤回这一条',
        onOk: () => {
          const r = Store.undoLast(chat.id);
          const fresh = Store.getChat(chat.id);
          UI.renderChat(fresh, char);
          const pruned = r && r.prunedMemories ? r.prunedMemories : 0;
          UI.toast(pruned > 0 ? `已撤回 1 条，并清掉 ${pruned} 条相关记忆` : '已撤回 1 条');
        },
      });
    },

    /**
     * 回溯到上一条：删掉「我问的那句 + AI 的所有回答」，
     * 把那句话填回输入框，等于回到发送前那一刻。
     *
     * 和「重新生成」的区别：
     *   regen    → 保留你的问题，只让 AI 重答
     *   回溯     → 连你的问题一起收回，可以改完再发
     */
    rewindLast() {
      if (UI.generating) { UI.toast('正在生成，先停下'); return; }
      const chat = this._freshChat();
      const char = UI.currentChar;
      if (!chat || !char) return;

      // 先算一下会删几条、删的是什么，用来做确认预览
      let i = chat.messages.length - 1;
      while (i >= 0 && chat.messages[i].role !== 'user') i--;
      if (i < 0) {
        UI.toast('没有可以回溯的对话');
        return;
      }
      const tail = chat.messages.slice(i);
      const userMsg = chat.messages[i];
      const aiCount = tail.length - 1;

      const previewItems = [];
      previewItems.push(
        `<div class="item"><span class="who">你</span>${esc(this._peek(userMsg.content))}</div>`
      );
      if (aiCount > 0) {
        previewItems.push(
          `<div class="item"><span class="who">${esc(char.name)}（${aiCount} 条回复）</span>${esc(this._peek(tail[tail.length - 1].content))}</div>`
        );
      }

      // 同样要提醒：这几句如果已进记忆，会一起清掉
      const memHit = (chat.memory || []).filter(m => {
        if (typeof m.from !== 'number') return true;
        return m.to > i;
      }).length;

      UI.confirmDanger({
        title: '回溯到上一条？',
        text: `会删掉最近 ${tail.length} 条消息，并把你说过的那句话放回输入框 —— 可以改完再发。`
          + (memHit > 0 ? `\n这些内容已进长期记忆，会一起清掉（${memHit} 条）。` : ''),
        preview: previewItems.join(''),
        okText: '删掉并放回输入框',
        onOk: () => {
          const r = Store.rewindLast(chat.id);
          const fresh = Store.getChat(chat.id);
          UI.renderChat(fresh, char);
          const input = $('input');
          if (input && r.lastUser) {
            input.value = r.lastUser;
            // 复用现有的自增高逻辑，别让多行内容被压扁
            if (typeof autoGrow === 'function') autoGrow(input);
            input.focus();
          }
          const pruned = r.prunedMemories || 0;
          UI.toast(`已回溯 ${r.removed.length} 条` + (pruned > 0 ? `，清掉 ${pruned} 条记忆` : ''));
        },
      });
    },

    /**
     * 一键重开：清空对话 + 清空记忆，回到开场白。
     * 这是三个操作里唯一**不可撤销**的，所以用实心红 + 说清楚会丢什么。
     */
    restartChat() {
      if (UI.generating) { UI.toast('正在生成，先停下'); return; }
      const chat = this._freshChat();
      const char = UI.currentChar;
      if (!chat || !char) return;

      const msgCount = chat.messages.length;
      const memCount = (chat.memory || []).length;
      const noMore = msgCount <= 1 && memCount === 0;
      if (noMore) { UI.toast('已经是全新状态了'); return; }

      const parts = [];
      if (msgCount > 0) parts.push(`${msgCount} 条聊天记录`);
      if (memCount > 0) parts.push(`${memCount} 条记忆`);

      UI.confirmDanger({
        title: '一键重开？',
        text: `「${char.name}」会和你的这段关系彻底回到起点。\n` +
              `将清除：${parts.join(' + ')}。\n` +
              `聊天记录和记忆都会没，不能恢复。`,
        preview: `<div class="item"><span class="who">${esc(char.name)}</span>${esc(this._peek(char.first || '（这个角色没有开场白）', 160))}</div>`,
        okText: '确定重开，全清',
        solid: true,
        onOk: () => {
          Store.restartChat(chat.id);
          if (Store.clearChatVars) Store.clearChatVars(chat.id);
          const fresh = Store.getChat(chat.id);
          UI.renderChat(fresh, char);
          const input = $('input');
          if (input) { input.value = ''; if (typeof autoGrow === 'function') autoGrow(input); }
          UI.toast('已重开');
        },
      });
    },

    /**
     * 从某条消息处另开一支（复制式）。
     *
     * 直接复制到 `index` 为止，跳进新会话，原会话原地不动。
     * 不需要确认弹层：这一步不删任何东西，最坏也只是多出一个会话。
     */
    branchFrom(chatId, index) {
      if (UI.generating) { UI.toast('正在生成，先停下'); return; }
      const src = Store.getChat(chatId);
      const char = src ? Store.getChar(src.charId) : null;
      if (!src || !char) return;
      const id = Store.branchChat(chatId, index);
      if (!id) { UI.toast('没法从这里分支'); return; }
      this.openChat(id);
      const cut = String(Number(index) + 1);
      UI.toast(`已开新分支（复制到第 ${cut} 条），原来那段没动`);
    },

    /** 导出当前会话为 .jsonl（每行一条消息，给别的酒馆软件读） */
    exportChatJsonl() {
      const chat = this._freshChat();
      if (!chat || !chat.messages.length) { UI.toast('这段还没有消息'); return; }
      const char = Store.getChar(chat.charId) || {};
      const text = chatToJsonl(chat, char);
      const day = new Date().toISOString().slice(0, 10);
      const safe = String(char.name || 'chat').replace(/[\\/:*?"<>|\s]+/g, '_');
      // octet-stream：给 application/json 时 Downloads 会再补一个 .json，
    // 用户看到的就是 x.jsonl.json；octet-stream 不会追加后缀。
    saveText(safe + '-' + day + '.jsonl', 'application/octet-stream', text);
    },

    /**
     * 导入 .jsonl：找到/新建同名角色，开一个只会话把记录灌进去。
     * 文件名里没有角色信息，所以讲者名只能从消息的 name 字段猜（取第一条角色消息的 name）。
     */
    /**
     * 导入 .jsonl 的两个入口：选文件（SAF 文件选择器）/ 直接粘文本。
     * 粘文本这条不是凑数：安卓的文件选择器在部分机型上很难点到指定目录，
     * 从聊天软件里复制一段过来反而更快。
     */
    openImportJsonl() {
      UI.sheet(`
        <h4><span class="ef-eyebrow">IMPORT</span>导入聊天记录</h4>
        <div class="hint">选一个 .jsonl 文件，或者把内容直接粘进来。</div>
        <button class="sheet-btn" data-act="pick"><span class="sb-k ef-field">01</span>选文件<span class="sb-en">FILE</span></button>
        <button class="sheet-btn" data-act="paste"><span class="sb-k ef-field">02</span>粘贴文本<span class="sb-en">PASTE</span></button>
      `, (body) => {
        body.onclick = (e) => {
          const b = e.target.closest('[data-act]');
          if (!b) return;
          const a = b.dataset.act;
          UI.closeSheet();
          if (a === 'pick') $('fileChatJsonl').click();
          if (a === 'paste') App.openPasteJsonl();
        };
      });
    },

    openPasteJsonl() {
      UI.sheet(`<h4><span class="ef-eyebrow">PASTE</span>粘贴 .jsonl 文本</h4>
        <textarea id="jsonlPaste" rows="8" placeholder='每行一条：{"name":"角色名","is_user":false,"mes":"内容"}'></textarea>
        <button class="btn-p" id="jsonlPasteOk" style="margin-top:12px">导入</button>`,
        () => {
          $('jsonlPasteOk').onclick = () => {
            const text = $('jsonlPaste').value;
            if (!text.trim()) return UI.toast('先把内容粘进来');
            UI.closeSheet();
            App.importJsonlText(text, '');
          };
        });
    },

    async importChatJsonl(file) {
      let text = '';
      try {
        text = await file.text();
      } catch (e) {
        UI.toast('读不了这个文件：' + (e.message || e), 4000);
        return;
      }
      this.importJsonlText(text, String(file.name || '').replace(/\.[^.]+$/, ''));
    },

    /**
     * 把 .jsonl 文本灌成会话：找/建同名角色 → 开一个空会话 → 逐条写进去。
     * 文件名里没有角色信息，所以讲者名只能从消息的 name 字段猜（取第一条角色消息的 name）。
     */
    importJsonlText(text, fallbackName) {
      const rows = parseJsonl(text);
      if (!rows.length) { UI.toast('没读到消息，确认是 .jsonl（每行一个 JSON）', 4000); return; }

      const ai = rows.find(r => !r.isUser);
      const charName = (ai && ai.name) || fallbackName || '导入的角色';

      // 去重：同样的聊天记录导第二遍只会多出一份重复会话，先比内容签名再决定要不要建。
      const sig = rows.map(r => (r.isUser ? 'u' : 'a') + '\u0001' + String(r.mes).trim()).join('\u0002');
      const same = Store.chats().find(ch => {
        const msgs = ch.messages || [];
        return msgs.length === rows.length &&
          msgs.map(m => (m.role === 'user' ? 'u' : 'a') + '\u0001' + String(m.content).trim()).join('\u0002') === sig;
      });
      if (same) {
        UI.toast('这段记录已经导入过了，直接打开原会话', 3000);
        this.openChat(same.id);
        return;
      }

      let char = Store.characters().find(c => c.name === charName);
      if (!char) char = Store.addChar({ name: charName, desc: '从聊天记录导入', first: '' });

      // createChat 会自动塞开场白；导入的记录要自己说了算，所以先清空
      const chatId = Store.createChat(char.id);
      Store.truncateMessages(chatId, 0);
      for (const r of rows) {
        Store.addMessage(chatId, { role: r.isUser ? 'user' : 'assistant', content: r.mes, ts: r.ts });
      }
      Store.saveNow();
      this.openChat(chatId);
      UI.toast('已导入 ' + rows.length + ' 条到「' + charName + '」', 3000);
    },

    /**
     * 换一个开场白：清空这段对话 + 记忆，再从选中的那句话重开。
     * 和「一键重开」一样会丢东西，所以先走确认弹层。
     */
    /** 重命名当前会话：只影响列表里那行字，不碰消息 */
    renameChatPrompt() {
      const chat = this._freshChat();
      if (!chat) return;
      const cur = chat.title || '';
      UI.sheet(`<h4><span class="ef-eyebrow">RENAME</span>重命名这段</h4>
        <label>名字<input id="chatTitleInput" maxlength="40" value="${esc(cur)}" placeholder="留空 = 用角色名"></label>
        <button class="btn-p" id="chatTitleOk" style="margin-top:12px">保存</button>`,
        () => {
          const box = $('chatTitleInput');
          box.focus();
          box.select();
          $('chatTitleOk').onclick = () => {
            Store.renameChat(chat.id, box.value);
            UI.closeSheet();
            UI.toast('改好了');
            UI.renderHome();
            App.openChat(chat.id);
          };
        });
    },

    /** 删除当前会话：角色和别的会话都不动 */
    deleteChatPrompt() {
      const chat = this._freshChat();
      if (!chat) return;
      const ch = Store.getChar(chat.charId);
      const name = chat.title || (ch ? ch.name : '这段');
      UI.confirmDanger({
        title: '删除这段会话？',
        text: `「${name}」里的 ${chat.messages.length} 条消息会一起删掉，删了没法撤回。角色还在，之后还能重新开一段。`,
        okText: '删掉',
        onOk: () => {
          Store.deleteChat(chat.id);
          UI.toast('已删除');
          UI.go('home');
        },
      });
    },

    changeGreeting() {
      if (UI.generating) { UI.toast('正在生成，先停下'); return; }
      const chat = this._freshChat();
      const char = UI.currentChar;
      if (!chat || !char) return;
      if (greetingsOf(char).length < 2) { UI.toast('这个角色只有一个开场白'); return; }

      UI.confirmDanger({
        title: '换一个开场白？',
        text: `这段对话和记忆会被清掉，然后从你选的那句重新开始。\n聊天记录不能恢复。`,
        okText: '好，让我选',
        onOk: () => {
          pickGreeting(char, (text) => {
            Store.restartChat(chat.id);
            if (text) Store.updateMessage(chat.id, 0, { content: text });
            const fresh = Store.getChat(chat.id);
            UI.renderChat(fresh, char);
            UI.toast('已换开场白');
          });
        },
      });
    },

    async _autoSummarize(chatId) {
      const chat = Store.getChat(chatId);
      if (!chat) return;
      try {
        await Engine.summarize(chat);
      } catch (e) {
        // 记忆失败不该打扰用户
        console.warn('自动记忆失败', e);
      }
    },

    /* ================= 角色 ================= */
    newChar() {
      editingCharId = null;
      UI.fillCharForm({ name: '', desc: '', first: '', example: '', avatar: '' });
      UI.go('char', '新建角色');
    },

    editChar(charId) {
      const c = Store.getChar(charId);
      if (!c) return;
      editingCharId = charId;
      UI.fillCharForm(c);
      UI.go('char', '编辑角色');
    },

    saveChar() {
      const data = UI.readCharForm();
      const avatar = $('charAvatar').dataset.custom || '';

      if (editingCharId) {
        const patch = Object.assign({}, data);
        if (avatar) patch.avatar = avatar;
        Store.updateChar(editingCharId, patch);
        UI.toast('已保存');
      } else {
        const c = Store.addChar(Object.assign({}, data, { avatar }));
        editingCharId = c.id;
        UI.toast('角色已创建');
      }
      UI.go('home');
    },

    deleteChar() {
      if (!editingCharId) return UI.go('home');
      const c = Store.getChar(editingCharId);
      if (!c) return UI.go('home');
      if (!confirm(`删除角色「${c.name}」？\n它的聊天记录也会一起删掉，不能恢复。`)) return;
      Store.deleteChar(editingCharId);
      UI.toast('已删除');
      UI.go('home');
    },

    /* ================= 设置 ================= */
    goSettings() {
      UI.fillSettings();
      UI.go('set', '设置');
      this.showRefreshInfo();
    },

    /** 显示真实刷新率 + 实测帧率 */
    showRefreshInfo() {
      const el = $('fpsInfo');
      if (!el) return;

      let native = '';
      try {
        if (window.NativeDevice && window.NativeDevice.refreshInfo) {
          const info = JSON.parse(window.NativeDevice.refreshInfo());
          if (info.error) {
            native = '读取失败：' + info.error;
          } else {
            const cur = Math.round(info.current);
            const max = Math.round(info.max);
            const req = Math.round(info.requested || 0);
            native = `当前屏幕 <b>${cur}Hz</b>`;
            if (max > cur) {
              native += ` │ 屏幕最高支持 <b>${max}Hz</b>（现在没跑满）`;
            } else if (max >= 90) {
              native += ` │ 已是屏幕最高刷新率`;
            } else {
              native += ` │ 这块屏幕最高就是 ${max}Hz`;
            }
            if (req) native += `<br>已向系统申请：${req}Hz`;
          }
        } else {
          native = '网页预览模式，读不到屏幕刷新率';
        }
      } catch (e) {
        native = '读取失败：' + e.message;
      }
      el.innerHTML = native;

      // 再实测一次页面帧率，2 秒采样
      this._measureFps(el, native);
    },

    _measureFps(el, prefix) {
      let frames = 0;
      let last = performance.now();
      let worst = 0;
      let deltas = [];
      let started = last;

      const loop = (t) => {
        const d = t - last;
        last = t;
        if (d > 0) { deltas.push(d); if (d > worst) worst = d; }
        frames++;
        if (t - started < 2000) {
          requestAnimationFrame(loop);
          return;
        }
        // 统计
        deltas.sort((a, b) => a - b);
        const p = (x) => deltas[Math.floor(deltas.length * x)] || 0;
        const fps = (frames / ((t - started) / 1000)).toFixed(1);
        el.innerHTML = prefix
          + '<br>实测页面帧率：<b>' + fps + ' FPS</b>'
          + '（帧间隔中位数 ' + p(0.5).toFixed(1) + 'ms，最慢一帧 ' + worst.toFixed(0) + 'ms）';
      };
      requestAnimationFrame(loop);
    },

    applyHighRefresh() {
      const el = $('fpsInfo');
      if (!window.NativeDevice || !window.NativeDevice.applyHighRefresh) {
        UI.toast('网页预览模式，改不了刷新率');
        return;
      }
      try {
        const info = JSON.parse(window.NativeDevice.applyHighRefresh());
        UI.toast('已申请 ' + Math.round(info.requested || 0) + 'Hz');
        this.showRefreshInfo();
      } catch (e) {
        UI.toast('申请失败：' + e.message);
      }
    },

    saveSettings() {
      const s = UI.readSettings();
      Object.assign(Store.settings, s);
      Store.saveNow();
      // 用户可能刚改了接口地址 / 服务器地址，同步给原生桥的白名单
      if (window.Remote) Remote.syncAllowedHosts();
      this.renderAnnouncement(null);
      UI.toast('已保存');
      UI.go('home');
    },

    openMemory(chatId) {
      memChatId = chatId;
      const chat = Store.getChat(chatId);
      if (!chat) return;
      UI.renderMemory(chat);
      UI.go('mem', '记忆库');
    },

    /* ================= 插件 ================= */
    /**
     * 打开插件页。进来先重画列表（启停状态、错误原因都在这里看），
     * 再顺手扫一遍内置插件目录 —— 用户可能刚往 app/plugins 放了个新包。
     */
    openPlugins() {
      if (!window.Plugins) { UI.toast('插件运行时没加载'); return; }
      UI.renderPlugins();
      UI.go('plugin', '插件');
      // 扫描是异步的，扫完再画一次；失败无所谓，内置目录是可选功能
      try {
        const p = Plugins.scanBuiltin && Plugins.scanBuiltin();
        if (p && p.then) {
          p.then(() => {
            if (UI.screen === 'plugin') UI.renderPlugins();
            UI.fillPluginSummary();
          }).catch(() => {});
        }
      } catch (e) { /* 扫描失败不影响已有插件 */ }
    },

    /**
     * 插件列表的点击分发。
     *
     * 列表里三件事都靠 data-* 属性认领（见 ui.js 的 renderPlugins）：
     *   [data-plug-toggle]  开关（input.sw）
     *   [data-plug-cfg]     卡片主体，点开配置弹层
     *   [data-plug-del]     右上角 ×，卸载
     * 插件 id 挂在最近的 [data-plug] 上，别用 e.target 自己猜层级 ——
     * 开关点中的是 input，× 点中的是 button，都不是卡片本身。
     *
     * 任何一步失败都要 toast 出原因。以前这个函数根本不存在，
     * onclick 里抛的异常被事件回调吞掉，界面上只看到滑块变黄、状态没变。
     */
    handlePluginAction(e) {
      const P = window.Plugins;
      if (!P) { UI.toast('插件运行时没加载'); return; }

      const hit = e.target.closest('[data-plug-toggle],[data-plug-cfg],[data-plug-del]');
      if (!hit) return;
      const row = hit.closest('[data-plug]');
      const id = row ? row.dataset.plug : '';
      if (!id) return;

      let desc = null;
      try { desc = P.describe(id); } catch (_) { desc = null; }
      if (!desc) { UI.toast('找不到插件 ' + id + '，列表可能过期了'); UI.renderPlugins(); return; }

      // —— 卸载 ——
      if (hit.hasAttribute('data-plug-del')) {
        UI.confirmDanger({
          eyebrow: 'UNINSTALL',
          title: '卸载 ' + desc.name + '？',
          text: desc.source === 'builtin'
            ? '这是内置插件，卸载后会从列表里消失；重新打开插件页会再扫出来，等于关过一次又开回来。'
            : '插件包和它自己存的数据都会被删掉，删了就找不回来。想先留一手就只是关掉开关。',
          okText: '卸载',
          solid: desc.source !== 'builtin',
          onOk: () => {
            let ok = false;
            try { ok = P.uninstall(id); } catch (err) { UI.toast('卸载失败：' + ((err && err.message) || err), 4000); }
            if (!ok) { UI.toast('卸载失败：插件不存在或已被移除'); }
            UI.renderPlugins();
            UI.fillPluginSummary();
            if (ok) UI.toast('已卸载 ' + desc.name);
          },
        });
        return;
      }

      // —— 配置 ——
      if (hit.hasAttribute('data-plug-cfg')) {
        UI.pluginConfigSheet(desc);
        return;
      }

      // —— 开关 ——
      if (hit.hasAttribute('data-plug-toggle')) {
        const on = !!hit.checked;
        let ok = false;
        let why = '';
        try {
          ok = P.setEnabled(id, on);
        } catch (err) {
          why = (err && err.message) || String(err);
        }
        if (!ok) {
          // 开关已经被浏览器翻过去了，回滚显示，否则界面状态和真实状态对不上
          hit.checked = !on;
          const fresh = (() => { try { return P.describe(id); } catch (_) { return null; } })();
          const r = fresh && fresh.reason ? fresh.reason : (why || '原因不明');
          UI.toast((on ? '没能启用：' : '没能停用：') + r, 4000);
        }
        UI.renderPlugins();
        UI.fillPluginSummary();
        if (ok) UI.toast(on ? desc.name + ' 已启用' : desc.name + ' 已停用');
      }
    },

    /** 装一个插件包（.zip）。只有 stored 模式的 zip 能装，见 plugin.js 的说明。 */
    installPluginZip(file) {
      if (!window.Plugins) return;
      UI.toast('正在解包…', 1500);
      Plugins.installFromZip(file, (res) => {
        if (!res || !res.ok) {
          UI.toast((res && res.error) || '装包失败', 4000);
          UI.renderPlugins();
          return;
        }
        UI.toast(res.message || '装好了', 3000);
        UI.renderPlugins();
      });
    },
  };

  /* ================= 事件绑定 ================= */
  function bindEvents() {
    // 顶栏
    $('btnBack').onclick = () => {
      if (UI.screen === 'chat') { UI.go('home'); }
      else if (UI.screen === 'char') { UI.go('home'); }
      else if (UI.screen === 'set') { UI.go('home'); }
      else if (UI.screen === 'mem') { UI.go(UI.currentChat ? 'chat' : 'home', UI.currentChat ? '' : 'Let Me Go'); }
      else if (UI.screen === 'world') {
        // 从菜单进来就回首页，从设置进来就回设置
        if (UI.worldFrom === 'home') UI.go('home', 'Let Me Go');
        else UI.go('set', '设置');
      }
      else if (UI.screen === 'plugin') {
        // 插件页只从设置页进来，返回也回设置
        UI.go('set', '设置');
      }
      else UI.go('home');
    };

    $('btnMenu').onclick = () => {
      UI.sheet(`
        <h4><span class="ef-eyebrow">TERMINAL / MENU</span>菜单</h4>
        <button class="sheet-btn" data-act="settings"><span class="sb-k ef-field">01</span>设置<span class="sb-en">SYSTEM</span></button>
        <button class="sheet-btn" data-act="newchar"><span class="sb-k ef-field">02</span>新建角色<span class="sb-en">NEW UNIT</span></button>
        <button class="sheet-btn" data-act="import"><span class="sb-k ef-field">03</span>导入角色卡<span class="sb-en">IMPORT</span></button>
        <button class="sheet-btn" data-act="export"><span class="sb-k ef-field">04</span>导出全部数据<span class="sb-en">EXPORT</span></button>
        <button class="sheet-btn" data-act="importJsonl"><span class="sb-k ef-field">05</span>导入聊天记录（.jsonl）<span class="sb-en">IMPORT</span></button>
        <button class="sheet-btn" data-act="world"><span class="sb-k ef-field">06</span>世界书<span class="sb-en">WORLD</span></button>
        <button class="sheet-btn" data-act="memory"><span class="sb-k ef-field">07</span>记忆库<span class="sb-en">MEMORY</span></button>
      `, (body) => {
        body.onclick = (e) => {
          const b = e.target.closest('[data-act]');
          if (!b) return;
          UI.closeSheet();
          const act = b.dataset.act;
          if (act === 'settings') App.goSettings();
          if (act === 'newchar') App.newChar();
          if (act === 'import') $('fileCard').click();
          if (act === 'export') exportData();
          if (act === 'importJsonl') App.openImportJsonl();
          if (act === 'world') {
            UI.worldFrom = 'home';
            UI.renderWorld();
            UI.go('world', '世界书');
          }
          if (act === 'memory') {
            // 记忆是按会话存的：有当前会话就用它，否则挑最近聊过的那个
            const cur = UI.currentChat ? UI.currentChat.id : null;
            if (cur) return App.openMemory(cur);
            const chats = Store.chats().slice().sort((a, b2) =>
              ((b2 && (b2.updated || b2.updatedAt)) || 0) - ((a && (a.updated || a.updatedAt)) || 0));
            if (!chats.length) { UI.toast('还没有聊过天，记忆是空的'); return; }
            UI.toast('先看最近聊过的那一个');
            App.openMemory(chats[0].id);
          }
        };
      });
    };

    // 标签切换
    document.querySelectorAll('.tab').forEach(t => {
      t.onclick = () => {
        document.querySelectorAll('.tab').forEach(x => {
          x.classList.remove('active');
          x.setAttribute('aria-selected', 'false');
        });
        t.classList.add('active');
        t.setAttribute('aria-selected', 'true');
        UI.tab = t.dataset.tab;
        UI.renderHome();
      };
    });

    // 聊天
    $('btnSend').onclick = () => App.send();
    $('btnCmd').onclick = () => App.showCommands();
    $('btnRegen').onclick = () => App.regen();
    const input = $('input');
    input.oninput = () => autoGrow(input);
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !isMobile()) {
        e.preventDefault();
        App.send();
      }
    };

    // 点一条气泡 → 编辑这一条（生成中禁止，避免和流式改写抢同一条消息）
    $('msgList').onclick = (e) => {
      // 点「思考过程」的展开/收起不该被当成点气泡（否则会弹出编辑抽屉）
      if (e.target.closest('details.think')) return;
      const m = e.target.closest('.msg');
      if (!m) return;
      const chat = UI.currentChat;
      if (!chat) return;
      const i = Number(m.dataset.i);
      const msg = chat.messages[i];
      if (!msg || msg.role === 'sys') return;
      if (UI.generating) { UI.toast('正在生成，等它说完'); return; }
      // 先看是不是点了候选翻页按钮
      const nb = e.target.closest('[data-swdir]');
      if (nb) {
        const dir = Number(nb.dataset.swdir);
        const list = Array.isArray(msg.swipes) ? msg.swipes : [];
        const cur = msg.swipeIdx || 0;
        const idx = Math.min(list.length - 1, Math.max(0, cur + dir));
        if (list.length && idx !== cur) {
          Store.updateMessage(chat.id, i, { swipeIdx: idx, content: list[idx] });
          Store.saveNow();
          const fresh = Store.getChat(chat.id);
          UI.renderChat(fresh, Store.getChar(fresh.charId));
        }
        return;
      }
      openMsgEditor(chat.id, i);
    };

    // 聊天页「更多」：撤回 / 回溯 / 重开
    $('btnChatMore').onclick = () => {
      const chat = UI.currentChat;
      const char = UI.currentChar;
      if (!chat || !char) return;

      // 按当前状态实时算能不能用，别让用户点了才被告知不行
      let i = chat.messages.length - 1;
      while (i >= 0 && chat.messages[i].role !== 'user') i--;
      const canRewind = i >= 0;
      const canUndo = chat.messages.length > 0;
      const memCount = (chat.memory || []).length;
      const canRestart = chat.messages.length > 1 || memCount > 0;
      const canGreet = greetingsOf(char).length > 1;

      const dim = (ok) => ok ? '' : ' style="opacity:.4;pointer-events:none"';

      UI.sheet(`
        <h4><span class="ef-eyebrow">ACTIONS</span>${esc(char.name)}</h4>
        <button class="sheet-btn" data-a="undo"${dim(canUndo)}>
          <span class="sb-k ef-field">01</span>撤回上一条
          <span class="sb-note">删掉最后 1 条</span>
        </button>
        <button class="sheet-btn" data-a="rewind"${dim(canRewind)}>
          <span class="sb-k ef-field">02</span>回溯上一条
          <span class="sb-note">收回问题，可改再发</span>
        </button>
        <button class="sheet-btn danger" data-a="restart"${dim(canRestart)}>
          <span class="sb-k ef-field">03</span>一键重开
          <span class="sb-note">清空记录和记忆</span>
        </button>
        <button class="sheet-btn" data-a="greet"${dim(canGreet)}>
          <span class="sb-k ef-field">04</span>换一个开场白
          <span class="sb-note">${canGreet ? '清空这段，从另一句重开' : '这个角色只有一句开场白'}</span>
        </button>
        <button class="sheet-btn" data-a="branch"${dim(chat.messages.length > 0)}>
          <span class="sb-k ef-field">05</span>复制一个分支
          <span class="sb-note">留一份现在的，接着试别的走向</span>
        </button>
        <button class="sheet-btn" data-a="exportJsonl"${dim(chat.messages.length > 0)}>
          <span class="sb-k ef-field">06</span>导出这段（.jsonl）
          <span class="sb-note">给别的酒馆软件读的格式</span>
        </button>
        <button class="sheet-btn" data-a="rename">
          <span class="sb-k ef-field">07</span>重命名这段
          <span class="sb-note">只改列表里显示的名字，聊天内容不变</span>
        </button>
        <button class="sheet-btn danger" data-a="delChat">
          <span class="sb-k ef-field">08</span>删除这段
          <span class="sb-note">只删这段会话，角色还留着</span>
        </button>
      `, (body) => {
        body.onclick = (e) => {
          const b = e.target.closest('[data-a]');
          if (!b) return;
          const a = b.dataset.a;
          UI.closeSheet();
          if (a === 'undo') App.undoLast();
          if (a === 'rewind') App.rewindLast();
          if (a === 'restart') App.restartChat();
          if (a === 'greet') App.changeGreeting();
          if (a === 'branch') App.branchFrom(chat.id, chat.messages.length - 1);
          if (a === 'exportJsonl') App.exportChatJsonl();
          if (a === 'rename') App.renameChatPrompt();
          if (a === 'delChat') App.deleteChatPrompt();
        };
      });
    };

    // FAB
    $('fab').onclick = () => App.newChar();

    // 角色编辑页
    $('btnSaveChar').onclick = () => App.saveChar();
    $('btnAddAltGreet').onclick = () => UI.addAltGreetRow('');
    $('btnDelChar').onclick = () => App.deleteChar();
    $('btnPickAvatar').onclick = () => $('fileAvatar').click();
    $('btnImportCard').onclick = () => $('fileCard').click();

    $('fileAvatar').onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const url = await Cards.fileToDataUrl(f, 320);
        $('charAvatar').src = url;
        $('charAvatar').dataset.custom = url;
        UI.toast('头像已选');
      } catch (err) { UI.toast(err.message); }
      e.target.value = '';
    };

    $('fileCard').onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      await importCardFile(f);
      e.target.value = '';
    };

    $('fileChatJsonl').onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        await App.importChatJsonl(f);
      } catch (err) {
        UI.toast('导入失败：' + (err.message || err), 4000);
      }
      e.target.value = '';
    };

    // 设置页
    $('btnSaveSet').onclick = () => App.saveSettings();
    // 插件页
    const bPlug = $('btnPlugins');
    if (bPlug) bPlug.onclick = () => App.openPlugins();
    const bInst = $('btnPlugInstall');
    if (bInst) bInst.onclick = () => $('filePluginZip').click();
    const fZip = $('filePluginZip');
    if (fZip) {
      fZip.onchange = (e) => {
        const f = e.target.files && e.target.files[0];
        if (f) App.installPluginZip(f);
        e.target.value = '';
      };
    }
    const bClearLog = $('btnPlugClearLog');
    if (bClearLog) bClearLog.onclick = () => {
      if (window.Plugins && Plugins.clearLogs) Plugins.clearLogs();
      UI.renderPluginLog();
    };
    const bPluginList = $('pluginList');
    if (bPluginList) {
      // 开关走 change（点 label / 键盘空格都会触发，且 checked 已是新值），
      // 配置与卸载走 click。两者都落到同一个分发函数上。
      bPluginList.addEventListener('change', (e) => App.handlePluginAction(e));
      bPluginList.addEventListener('click', (e) => App.handlePluginAction(e));
      bPluginList.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (!e.target.closest('[data-plug-cfg]')) return;
        e.preventDefault();
        App.handlePluginAction(e);
      });
    }
    $('btnHighRefresh').onclick = () => App.applyHighRefresh();
    // 主题切换：深色 / 浅色（EFTheme 定义在 index.html 头部脚本）
    const themeBtns = document.querySelectorAll('#themeSeg [data-theme-opt]');
    const syncTheme = () => {
      const cur = window.EFTheme ? window.EFTheme.get() : 'dark';
      themeBtns.forEach(b => {
        const on = b.dataset.themeOpt === cur;
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    };
    themeBtns.forEach(b => {
      b.onclick = () => {
        if (window.EFTheme) window.EFTheme.set(b.dataset.themeOpt);
        syncTheme();
      };
    });
    syncTheme();
    $('sTemp').oninput = () => { $('tempLabel').textContent = Number($('sTemp').value).toFixed(1); };
    $('btnTest').onclick = async () => {
      const r = $('testResult');
      r.textContent = '测试中…';
      // 先临时应用当前输入框的值
      const backup = Object.assign({}, Store.settings);
      Object.assign(Store.settings, UI.readSettings());
      try {
        const reply = await Engine.testConnection();
        r.textContent = '[ OK ] 连接正常，模型回复：「' + reply.slice(0, 30) + '」';
      } catch (err) {
        r.textContent = '[ ERR ] ' + err.message;
      } finally {
        Object.assign(Store.settings, backup);
      }
    };
    $('btnViewMem').onclick = () => {
      const chatId = UI.currentChat ? UI.currentChat.id : null;
      if (!chatId) {
        UI.toast('先进一个角色的聊天，再来看记忆');
        return;
      }
      App.openMemory(chatId);
    };
    // 记忆页
    $('memList').onclick = (e) => {
      const del = e.target.closest('[data-del]');
      if (del) {
        const chat = Store.getChat(memChatId);
        Store.deleteMemory(memChatId, del.dataset.del);
        UI.renderMemory(Store.getChat(memChatId));
        return;
      }
      const item = e.target.closest('[data-mem]');
      if (item) {
        const chat = Store.getChat(memChatId);
        const mem = chat.memory.find(m => m.id === item.dataset.mem);
        if (!mem) return;
        UI.sheet(`<h4><span class="ef-eyebrow">MEMORY</span>编辑记忆</h4>
          <textarea id="memEdit" rows="4">${esc(mem.text)}</textarea>
          <button class="btn-p" id="memSave" style="margin-top:12px">保存</button>`,
          () => {
            $('memSave').onclick = () => {
              Store.updateMemory(memChatId, mem.id, $('memEdit').value.trim());
              UI.closeSheet();
              UI.renderMemory(Store.getChat(memChatId));
            };
          });
      }
    };

    $('btnAddMem').onclick = () => {
      const chat = Store.getChat(memChatId);
      if (!chat) return;
      UI.sheet(`<h4><span class="ef-eyebrow">MEMORY</span>加一条记忆</h4>
        <textarea id="memNew" rows="4" placeholder="例如：他喜欢在深夜聊天，怕被打扰"></textarea>
        <button class="btn-p" id="memAdd" style="margin-top:12px">添加</button>`,
        () => {
          $('memAdd').onclick = () => {
            const v = $('memNew').value.trim();
            if (!v) return UI.toast('内容不能为空');
            Store.addMemory(memChatId, v);
            UI.closeSheet();
            UI.renderMemory(Store.getChat(memChatId));
          };
        });
    };

    // 世界书页
    $('btnViewWorld').onclick = () => {
      UI.worldFrom = 'set';
      UI.renderWorld();
      UI.go('world', '世界书');
    };
    const openWorldEditor = (entry) => {
      const e = entry || { title: '', keys: [], secondaryKeys: [], position: 'after_char', content: '', enabled: true, constant: false };
      UI.sheet(`<h4><span class="ef-eyebrow">WORLD BOOK</span>${entry ? '编辑条目' : '新建条目'}</h4>
        <label>标题<input id="wTitle" maxlength="60" value="${esc(e.title)}"></label>
        <label>触发词（逗号或换行分隔）<input id="wKeys" value="${esc((e.keys || []).join(', '))}" placeholder="例如：王都, 皇宫"></label>
        <div class="hint" id="wKeysHint"></div>
        <label>副触发词（可选，主触发词命中后这里也要命中才算）<input id="wSecKeys" value="${esc((e.secondaryKeys || []).join(', '))}" placeholder="留空表示只看主触发词"></label>
        <label>插入位置<select id="wPosition">
          <option value="after_char"${(e.position || 'after_char') === 'after_char' ? ' selected' : ''}>【记忆】之后（默认）</option>
          <option value="before_char"${e.position === 'before_char' ? ' selected' : ''}>【场景】之后</option>
        </select></label>
        <label>内容<textarea id="wContent" rows="6">${esc(e.content)}</textarea></label>
        <label>命中概率（100 = 一定命中；调低就是每次掷骰）<input id="wProb" type="number" min="0" max="100" value="${e.prob == null ? 100 : Number(e.prob)}"></label>
        <label class="switch-row"><span>启用</span><input type="checkbox" id="wEnabled" ${e.enabled ? 'checked' : ''}></label>
        <label class="switch-row"><span>常驻（不看触发词，每次都带）</span><input type="checkbox" id="wConstant" ${e.constant ? 'checked' : ''}></label>
        <button class="btn-p" id="wSave" style="margin-top:12px">保存</button>`,
        () => {
          // 单字触发词不再被静默丢弃，改成在这里提醒用户：容易误命中，但不拦着保存
          const keyInput = $('wKeys');
          const hint = $('wKeysHint');
          const refreshHint = () => {
            const singles = String(keyInput.value || '')
              .split(/[,，、;；\r\n]+/)
              .map((x) => x.trim())
              .filter((x) => x.length === 1);
            hint.textContent = singles.length
              ? `提示：${singles.join('、')} 是单字触发词，很容易误命中，建议写成更长的词（不影响保存）`
              : '';
          };
          keyInput.addEventListener('input', refreshHint);
          refreshHint();
          $('wSave').onclick = () => {
            const r = Store.saveWorldEntry({
              id: entry ? entry.id : undefined,
              title: $('wTitle').value,
              keys: $('wKeys').value,
              secondaryKeys: $('wSecKeys').value,
              position: $('wPosition').value,
              content: $('wContent').value.trim(),
              prob: Math.max(0, Math.min(100, Number($('wProb').value) || 0)),
              enabled: $('wEnabled').checked,
              constant: $('wConstant').checked,
            });
            if (!r.ok) return UI.toast(r.msg);
            UI.closeSheet();
            UI.renderWorld();
          };
        });
    };
    $('worldList').onclick = (ev) => {
      const mv = ev.target.closest('[data-wmove]');
      if (mv) { Store.moveWorldEntry(mv.dataset.id, Number(mv.dataset.wmove)); UI.renderWorld(); return; }
      const del = ev.target.closest('[data-wdel]');
      if (del) {
        const cur = Store.worldEntries().find(x => x.id === del.dataset.wdel);
        if (cur && confirm(`删除「${cur.title}」？`)) { Store.deleteWorldEntry(cur.id); UI.renderWorld(); }
        return;
      }
      const item = ev.target.closest('[data-world]');
      if (item) {
        const cur = Store.worldEntries().find(x => x.id === item.dataset.world);
        if (cur) openWorldEditor(cur);
      }
    };
    $('btnAddWorld').onclick = () => openWorldEditor(null);

    // ── 备份（1.28）：首页提醒条上的「导出」和设置页的按钮 ──
    const hintAct = $('backupHintAct');
    if (hintAct) hintAct.onclick = () => exportData();
    const expNow = $('btnExportNow');
    if (expNow) expNow.onclick = () => exportData();

    // ── 正则规则：设置页按钮 → 弹层列表 → 弹层编辑器 ──
    const SCOPE_TEXT = { display: '只影响显示', prompt: '只影响送模型', both: '显示+送模型' };
    const regexRules = () => {
      if (!Array.isArray(Store.settings.regex)) Store.settings.regex = [];
      return Store.settings.regex;
    };
    const refreshRegexBtn = () => {
      const b = $('sRegexBtn');
      if (b) b.textContent = `正则规则（${regexRules().length} 条）`;
    };
    const openRegexEditor = (rule) => {
      const r = rule || { name: '', find: '', replace: '', mode: 'literal', scope: 'display', side: 'both', recursive: false, enabled: true };
      UI.sheet(`<h4><span class="ef-eyebrow">REGEX</span>${rule ? '编辑规则' : '新建规则'}</h4>
        <label>名字（自己看着认）<input id="rxName" maxlength="40" value="${esc(r.name)}" placeholder="例如：省略号统一"></label>
        <label>查找<input id="rxFind" value="${esc(r.find)}" placeholder="纯文本就填原文；正则就填表达式"></label>
        <label>替换成<input id="rxReplace" value="${esc(r.replace)}" placeholder="留空 = 把匹配到的删掉"></label>
        <label>模式<select id="rxMode">
          <option value="literal"${(r.mode || 'literal') !== 'regex' ? ' selected' : ''}>纯文本</option>
          <option value="regex"${r.mode === 'regex' ? ' selected' : ''}>正则（自动补 g）</option>
        </select></label>
        <label>作用范围<select id="rxScope">
          <option value="display"${(r.scope || 'display') === 'display' ? ' selected' : ''}>只影响显示（不改存储、不改请求）</option>
          <option value="prompt"${r.scope === 'prompt' ? ' selected' : ''}>只影响送模型的内容</option>
          <option value="both"${r.scope === 'both' ? ' selected' : ''}>两边都改</option>
        </select></label>
        <label>作用对象<select id="rxSide">
          <option value="both"${(r.side || 'both') === 'both' ? ' selected' : ''}>AI 和用户的都改</option>
          <option value="ai"${r.side === 'ai' ? ' selected' : ''}>只改 AI 说的</option>
          <option value="user"${r.side === 'user' ? ' selected' : ''}>只改用户说的</option>
        </select></label>
        <label>递归替换<select id="rxRecursive">
          <option value="0"${r.recursive ? '' : ' selected'}>不递归（跑一遍就停）</option>
          <option value="1"${r.recursive ? ' selected' : ''}>递归（一直替到不再变化）</option>
        </select></label>
        <label class="switch-row"><span>启用</span><input type="checkbox" id="rxEnabled" ${r.enabled === false ? '' : 'checked'}></label>
        <button class="btn-p" id="rxSave" style="margin-top:12px">保存</button>`,
        () => {
          $('rxSave').onclick = () => {
            const find = $('rxFind').value;
            if (!find) return UI.toast('「查找」不能为空');
            const mode = $('rxMode').value;
            // 正则模式当场编译一次，写错了在这里拦住，别等聊天时才发现
            if (mode === 'regex') {
              try { new RegExp(find, 'g'); } catch (e) { return UI.toast('正则写错了：' + e.message); }
            }
            const list = regexRules();
            const next = {
              id: rule ? rule.id : 'rx' + Date.now().toString(36),
              name: $('rxName').value.trim() || find.slice(0, 12),
              find,
              replace: $('rxReplace').value,
              mode,
              scope: $('rxScope').value,
              side: $('rxSide').value,
              recursive: $('rxRecursive').value === '1',
              enabled: $('rxEnabled').checked,
            };
            const i = rule ? list.findIndex((x) => x.id === rule.id) : -1;
            if (i >= 0) list[i] = next; else list.push(next);
            Store.saveNow();
            refreshRegexBtn();
            UI.closeSheet();
            UI.toast('已保存');
            openRegexList();
          };
        });
    };
    const openRegexList = () => {
      const list = regexRules();
      const rows = list.length
        ? list.map((r) => `<div class="item" data-rx="${esc(r.id)}" style="display:flex;align-items:center;gap:10px">
            <div style="flex:1;min-width:0">
              <div><b>${esc(r.name || r.find)}</b>${r.enabled === false ? ' <span class="hint">（已停用）</span>' : ''}</div>
              <div class="hint" style="margin:2px 0 0">${esc(r.find)} → ${esc(r.replace || '（删除）')} · ${r.mode === 'regex' ? '正则' : '纯文本'} · ${SCOPE_TEXT[r.scope || 'display'] || ''} · ${({both:'两边',ai:'只AI',user:'只用户'}[r.side || 'both'])}${r.recursive ? ' · 递归' : ''}</div>
            </div>
            <button class="btn-s" data-rxtoggle="${esc(r.id)}">${r.enabled === false ? '启用' : '停用'}</button>
            <button class="btn-s" data-rxdel="${esc(r.id)}">删</button>
          </div>`).join('')
        : '<p class="hint">还没有规则。点下面「新建」加一条。</p>';
      UI.sheet(`<h4><span class="ef-eyebrow">REGEX</span>正则规则</h4>
        <p class="hint">按顺序执行，后一条处理前一条的结果。只影响显示 = 不改存储也不改请求。</p>
        <div id="rxList">${rows}</div>
        <div class="btn-row" style="margin-top:10px">
          <button class="btn-s" id="rxAdd">新建</button>
          <button class="btn-s" id="rxExport">导出规则</button>
          <button class="btn-s" id="rxImport">粘贴导入</button>
        </div>`,
        () => {
          $('rxAdd').onclick = () => openRegexEditor(null);
          $('rxExport').onclick = () => {
            const rules = regexRules();
            if (!rules.length) return UI.toast('还没有规则可导出');
            saveText('lmg-regex.json', 'application/octet-stream',
              JSON.stringify({ v: 1, rules }, null, 2));
          };
          $('rxImport').onclick = () => {
            UI.sheet(`<h4><span class="ef-eyebrow">IMPORT</span>粘贴正则规则</h4>
              <div class="hint">把导出的 JSON 粘进来（可以是 {rules:[…]}，也可以直接是 [ … ]）。</div>
              <textarea id="rxPaste" rows="8" placeholder='{"v":1,"rules":[{"find":"…","replace":"…","mode":"literal","scope":"both","side":"both"}]}'></textarea>
              <button class="btn-p" id="rxPasteOk" style="margin-top:12px">导入</button>`,
              () => {
                $('rxPasteOk').onclick = () => {
                  const raw = $('rxPaste').value.trim();
                  if (!raw) return UI.toast('先把内容粘进来');
                  let data;
                  try { data = JSON.parse(raw); } catch (e) { return UI.toast('不是合法 JSON：' + e.message); }
                  const incoming = Array.isArray(data) ? data : (data && Array.isArray(data.rules) ? data.rules : null);
                  if (!incoming) return UI.toast('里面没有 rules 数组');
                  const list = regexRules();
                  let added = 0, skipped = 0;
                  for (const it of incoming) {
                    if (!it || typeof it.find !== 'string' || !it.find) { skipped++; continue; }
                    const dup = list.some((x) => x.find === it.find && (x.replace || '') === (it.replace || ''));
                    if (dup) { skipped++; continue; }
                    const mode = it.mode === 'regex' ? 'regex' : 'literal';
                    if (mode === 'regex') {
                      try { new RegExp(it.find, 'g'); } catch (e) { skipped++; continue; }
                    }
                    list.push({
                      id: 'rx' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
                      name: String(it.name || it.find).slice(0, 40),
                      find: it.find,
                      replace: it.replace == null ? '' : String(it.replace),
                      mode,
                      scope: ['display', 'prompt', 'both'].indexOf(it.scope) >= 0 ? it.scope : 'both',
                      side: ['both', 'ai', 'user'].indexOf(it.side) >= 0 ? it.side : 'both',
                      recursive: !!it.recursive,
                      enabled: it.enabled !== false,
                    });
                    added++;
                  }
                  Store.saveNow();
                  refreshRegexBtn();
                  UI.closeSheet();
                  UI.toast(`导入 ${added} 条` + (skipped ? `，跳过 ${skipped} 条（重复或写错）` : ''));
                  openRegexList();
                };
              });
          };
          $('rxList').onclick = (ev) => {
            const tg = ev.target.closest('[data-rxtoggle]');
            if (tg) {
              const it = regexRules().find((x) => x.id === tg.dataset.rxtoggle);
              if (it) { it.enabled = it.enabled === false; Store.saveNow(); openRegexList(); }
              return;
            }
            const del = ev.target.closest('[data-rxdel]');
            if (del) {
              const it = regexRules().find((x) => x.id === del.dataset.rxdel);
              if (it && confirm(`删除规则「${it.name || it.find}」？`)) {
                Store.settings.regex = regexRules().filter((x) => x.id !== it.id);
                Store.saveNow();
                refreshRegexBtn();
                openRegexList();
              }
              return;
            }
            const row = ev.target.closest('[data-rx]');
            if (row) {
              const it = regexRules().find((x) => x.id === row.dataset.rx);
              if (it) openRegexEditor(it);
            }
          };
        });
    };
    $('sRegexBtn').onclick = () => openRegexList();

    /* ---------------- 预设 ---------------- */
    // 预设 = 一组生成参数 + 作者注 + 停止词 + 补充规则的快照。
    // 只存「会影响出话方式」的字段，不碰 Key/地址/名字这些身份设置。
    const PRESET_KEYS = [
      'temp', 'maxTok', 'topP', 'freqPen', 'presPen', 'stop', 'seed',
      'authorNote', 'authorNoteDepth', 'authorNoteEvery',
      'contextBudget', 'worldScanDepth', 'worldBudgetPct', 'retrievalK', 'jailbreak',
    ];
    const presetSnapshot = () => {
      const read = UI.readSettings();
      const out = {};
      for (const k of PRESET_KEYS) out[k] = read[k];
      return out;
    };
    const applyPresetToForm = (p) => {
      if (!p) return;
      const setVal = (id, v) => { const el = $(id); if (el) el.value = v == null ? '' : v; };
      setVal('sTemp', p.temp);
      setVal('sMaxTok', p.maxTok);
      setVal('sTopP', p.topP);
      setVal('sFreqPen', p.freqPen);
      setVal('sPresPen', p.presPen);
      setVal('sStop', p.stop);
      setVal('sSeed', p.seed);
      setVal('sAuthorNote', p.authorNote);
      setVal('sAuthorNoteDepth', p.authorNoteDepth);
      setVal('sAuthorNoteEvery', p.authorNoteEvery);
      setVal('sContextBudget', p.contextBudget);
      setVal('sWorldScanDepth', p.worldScanDepth);
      setVal('sWorldBudgetPct', p.worldBudgetPct);
      setVal('sRetrievalK', p.retrievalK);
      setVal('sJailbreak', p.jailbreak);
      const tl = $('tempLabel');
      if (tl) tl.textContent = (Number(p.temp) || 0).toFixed(1);
      UI.renderPresetOptions(p.id);
    };
    const presets = () => {
      if (!Array.isArray(Store.settings.presets)) Store.settings.presets = [];
      return Store.settings.presets;
    };

    $('sPresetPick').onchange = () => {
      const id = $('sPresetPick').value;
      Store.settings.presetId = id;
      Store.saveNow();
      if (!id) return;
      const p = presets().find((x) => x.id === id);
      if (p) applyPresetToForm(p);
    };

    $('btnPresetSave').onclick = () => {
      UI.sheet(`<h4><span class="ef-eyebrow">PRESET</span>保存为新预设</h4>
        <label>名字<input id="presetName" maxlength="30" placeholder="例如：深夜慢聊"></label>
        <div class="hint">会把当前温度、长度、作者注、停止词、补充规则一起存下来。</div>
        <button class="btn-p" id="presetOk" style="margin-top:12px">保存</button>`,
        () => {
          const box = $('presetName');
          box.focus();
          $('presetOk').onclick = () => {
            const name = box.value.trim() || ('预设 ' + (presets().length + 1));
            const p = Object.assign({ id: 'ps' + Date.now().toString(36), name }, presetSnapshot());
            presets().push(p);
            Store.settings.presetId = p.id;
            Store.saveNow();
            UI.closeSheet();
            UI.renderPresetOptions(p.id);
            UI.toast('已存成「' + name + '」');
          };
        });
    };

    $('btnPresetOver').onclick = () => {
      const id = $('sPresetPick').value;
      if (!id) return UI.toast('先在下拉里选一个预设');
      const p = presets().find((x) => x.id === id);
      if (!p) return;
      Object.assign(p, presetSnapshot());
      Store.saveNow();
      UI.toast('已覆盖「' + p.name + '」');
    };

    $('btnPresetDel').onclick = () => {
      const id = $('sPresetPick').value;
      if (!id) return UI.toast('先在下拉里选一个预设');
      const p = presets().find((x) => x.id === id);
      if (!p) return;
      UI.confirmDanger({
        title: '删除预设？',
        text: `「${p.name}」会被删掉，当前设置里的数值不受影响。`,
        okText: '删掉',
        onOk: () => {
          Store.settings.presets = presets().filter((x) => x.id !== id);
          Store.settings.presetId = '';
          Store.saveNow();
          UI.renderPresetOptions('');
          UI.toast('已删除');
        },
      });
    };

    // 弹层取消
    $('sheetCancel').onclick = () => UI.closeSheet();
    $('sheet').onclick = (e) => { if (e.target.id === 'sheet') UI.closeSheet(); };

    // 长按头像 → 角色管理
    bindLongPress($('msgList'), (el) => {
      if (el.classList.contains('ai') && UI.currentChar) {
        showCharActions(UI.currentChar.id);
      }
    });

    // 首页长按角色 → 编辑/删除
    bindLongPress($('charList'), (el) => {
      const it = el.closest('[data-char]');
      if (it) showCharActions(it.dataset.char);
    });

    // Android 返回键
    window.addEventListener('popstate', () => {
      if (!$('sheet').hidden) { UI.closeSheet(); history.pushState(null, '', location.href); return; }
      if (UI.screen !== 'home') { UI.go('home'); history.pushState(null, '', location.href); }
    });
    history.pushState(null, '', location.href);
  }

  /* ================= 辅助 ================= */
  async function importCardFile(file) {
    try {
      const card = await Cards.importFile(file);

      if (card.bundle) {
        // 完整导出包
        if (!confirm('这是一个数据备份文件，导入会覆盖当前所有数据。继续？')) return;
        Store.importAll(JSON.stringify(card.bundle));
        UI.toast('导入完成');
        UI.go('home');
        return;
      }

      if (card._plainImage) {
        // 只是一张图，当头像
        UI.toast('这张图里没有角色信息，已作为头像使用');
        const url = await Cards.fileToDataUrl(card._plainImage, 320);
        if (UI.screen !== 'char') App.newChar();
        $('charAvatar').src = url;
        $('charAvatar').dataset.custom = url;
        return;
      }

      // 正常角色卡
      let avatar = '';
      if (card._fromPng) avatar = await Cards.fileToDataUrl(card._fromPng, 320);

      const c = Store.addChar({
        name: card.name,
        desc: [card.desc, card.personality && card.personality !== card.desc ? card.personality : '',
               card.scenario ? '【场景】' + card.scenario : ''].filter(Boolean).join('\n\n'),
        first: card.first,
        example: card.example,
        avatar,
      });
      UI.toast('已导入角色：' + c.name);

      // 卡里自带世界书的，顺手导进世界书（同名同内容的跳过，重复导入不会翻倍）
      const book = card._characterBook;
      if (book && Array.isArray(book.entries) && book.entries.length) {
        let added = 0;
        for (const e of book.entries) {
          const content = String(e.content || e.entry || '').trim();
          if (!content) continue;
          const keys = Array.isArray(e.keys) ? e.keys.join(', ') : String(e.keys || '');
          const r = Store.saveWorldEntry({
            title: String(e.name || e.comment || content.slice(0, 12) || '角色卡条目'),
            keys,
            secondaryKeys: Array.isArray(e.secondary_keys) ? e.secondary_keys.join(', ') : String(e.secondary_keys || ''),
            position: e.position === 'before_char' ? 'before_char' : 'after_char',
            content,
            enabled: e.enabled !== false,
            constant: !!e.constant,
            prob: e.probability == null ? 100 : Math.max(0, Math.min(100, Number(e.probability))),
          });
          if (r && r.ok) added++;
        }
        if (added) UI.toast('另外导入了 ' + added + ' 条世界书', 3000);
      }
      UI.go('home');
    } catch (e) {
      UI.toast(e.message || '导入失败', 4000);
    }
  }

  function showCharActions(charId) {
    const c = Store.getChar(charId);
    if (!c) return;
    UI.sheet(`
      <h4><span class="ef-eyebrow">ACTIONS</span>${esc(c.name)}</h4>
      <button class="sheet-btn" data-a="edit"><span class="sb-k ef-field">01</span>编辑角色<span class="sb-en">EDIT</span></button>
      <button class="sheet-btn" data-a="mem"><span class="sb-k ef-field">02</span>打开记忆库<span class="sb-en">MEMORY</span></button>
      <button class="sheet-btn" data-a="clear"><span class="sb-k ef-field">03</span>清空聊天记录<span class="sb-en">CLEAR</span></button>
      <button class="sheet-btn danger" data-a="del"><span class="sb-k ef-field">04</span>删除角色<span class="sb-en">DELETE</span></button>
    `, (body) => {
      body.onclick = (e) => {
        const b = e.target.closest('[data-a]');
        if (!b) return;
        const a = b.dataset.a;
        UI.closeSheet();
        const chatId = Store.ensureChat(charId);
        if (a === 'edit') App.editChar(charId);
        if (a === 'mem') App.openMemory(chatId);
        if (a === 'clear') {
          if (confirm('清空和「' + c.name + '」的聊天记录？记忆库会保留。')) {
            Store.clearMessages(chatId);
            UI.toast('已清空');
            UI.renderHome();
          }
        }
        if (a === 'del') {
          if (confirm('删除角色「' + c.name + '」？聊天记录也会一起删掉，不能恢复。')) {
            Store.deleteChar(charId);
            UI.toast('已删除');
            UI.go('home');
          }
        }
      };
    });
  }

  /**
   * 把一段文本存成文件。
   * 安卓 WebView 不处理 blob 下载：走原生「保存到」界面（1.6 起的 NativeDevice.saveFile），
   * 结果由原生回调 window.__lmgSaveDone(ok, msg)；浏览器预览则走普通下载。
   */
  function saveText(name, mime, text, onDone) {
    const finish = (ok) => { if (typeof onDone === 'function') { try { onDone(ok); } catch (e) {} } };
    if (window.NativeDevice && window.NativeDevice.saveFile) {
      window.__lmgSaveDone = (ok, msg) => {
        UI.toast(ok ? '已导出：' + name : (msg || '导出失败'), ok ? 2500 : 4000);
        finish(ok);
      };
      try {
        window.NativeDevice.saveFile(name, mime, text);
      } catch (e) {
        UI.toast('导出失败：' + (e.message || e), 4000);
        finish(false);
      }
      return;
    }
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    UI.toast('已导出：' + name);
    finish(true);
  }

  /* ---------------- 备份提醒 / 引用自检展示（1.28） ---------------- */

  const BACKUP_KEY = 'lmg_backup_at';
  const BACKUP_INTERVAL_MS = 7 * 24 * 3600 * 1000; // 7 天

  function lastBackupAt() {
    try { return Number(localStorage.getItem(BACKUP_KEY)) || 0; } catch (e) { return 0; }
  }

  function markBackedUp() {
    try { localStorage.setItem(BACKUP_KEY, String(Date.now())); } catch (e) {}
  }

  /** 「今天 / 3 天前 / 从未导出」 */
  function backupAgeLabel(ts) {
    if (!ts) return '从未导出';
    const days = Math.floor((Date.now() - ts) / 86400000);
    if (days <= 0) return '今天';
    if (days === 1) return '昨天';
    return days + ' 天前';
  }

  function backupDue() {
    const t = lastBackupAt();
    return !t || (Date.now() - t) > BACKUP_INTERVAL_MS;
  }

  function hasLocalData() {
    const d = Store.db;
    if (!d) return false;
    return ((d.characters || []).length + Object.keys(d.chats || {}).length) > 0;
  }

  /** 有数据且过期才显示；导出成功后立即收起来 */
  function refreshBackupHint() {
    const el = $('backupHint');
    if (!el) return;
    const show = hasLocalData() && backupDue();
    el.hidden = !show;
    if (!show) return;
    const txt = $('backupHintText');
    if (!txt) return;
    const t = lastBackupAt();
    txt.textContent = t
      ? '上次导出在' + backupAgeLabel(t) + '，建议再备份一次'
      : '还没导出过备份，卸载或换手机会丢数据';
  }

  function exportData() {
    const json = Store.exportAll();
    const name = 'letmego-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    saveText(name, 'application/json', json, (ok) => {
      if (!ok) return;
      markBackedUp();
      refreshBackupHint();
      const info = $('backupInfo');
      if (info) info.textContent = '上次导出：' + backupAgeLabel(lastBackupAt()) + '（不含 API Key）';
    });
    // 备份里不含 Key（Store.exportAll 会剔掉），这里明说一句，免得用户以为换机就万事大吉
    UI.toast('已导出（不含 API Key，换机要重填）', 4000);
  }

  /* ---------------- 聊天记录 .jsonl（跟别的酒馆软件互通） ---------------- */

  /** 当前会话 → .jsonl 文本，每行 { name, is_user, mes, send_date } */
  function chatToJsonl(chat, char) {
    const userName = Store.settings.userName || '你';
    const charName = (char && char.name) || 'AI';
    const lines = (chat.messages || []).map(m => JSON.stringify({
      name: m.role === 'user' ? userName : charName,
      is_user: m.role === 'user',
      mes: m.content || '',
      send_date: new Date(m.ts || Date.now()).toISOString(),
    }));
    return lines.join('\n') + '\n';
  }

  /**
   * .jsonl → 消息数组。
   * 逐行解析、坏行跳过：别的软件导出的文件里常混着空行或元信息行，
   * 不能让一行坏掉毁掉整份文件。
   */
  function parseJsonl(text) {
    const out = [];
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line[0] !== '{') continue;
      let o = null;
      try { o = JSON.parse(line); } catch (e) { continue; }
      if (!o) continue;
      const mes = o.mes != null ? o.mes : (o.content != null ? o.content : o.message);
      if (mes == null || String(mes) === '') continue;
      const ts = Date.parse(o.send_date || o.sendDate || o.date || '') || Date.now();
      out.push({
        isUser: !!(o.is_user != null ? o.is_user : o.isUser),
        name: String(o.name || ''),
        mes: String(mes),
        ts,
      });
    }
    return out;
  }


  function autoGrow(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 120) + 'px';
  }

  function isMobile() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  }

  function bindLongPress(root, cb) {
    let timer = null, target = null, fired = false;
    root.addEventListener('touchstart', (e) => {
      target = e.target;
      fired = false;
      timer = setTimeout(() => { if (target) { fired = true; cb(target); } }, 550);
    }, { passive: true });
    root.addEventListener('touchend', () => { clearTimeout(timer); });
    root.addEventListener('touchmove', () => { clearTimeout(timer); });
    // 长按菜单弹出来以后，抬手还会补一个 click；捕获阶段吃掉它，
    // 否则菜单刚开就被底下那行的 click 关掉/跳走
    root.addEventListener('click', (e) => {
      if (!fired) return;
      fired = false;
      e.stopPropagation();
      e.preventDefault();
    }, true);
  }

  window.App = App;
  // 给 ui.js 用：首页每次重渲染时刷新备份提醒条；设置页显示上次导出时间
  App.refreshBackupHint = refreshBackupHint;
  App.backupAgeLabel = () => backupAgeLabel(lastBackupAt());
  document.addEventListener('DOMContentLoaded', () => App.init());
})();
