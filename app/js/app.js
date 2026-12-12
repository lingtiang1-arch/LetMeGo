/* app.js — 主控制器：把界面、存储、引擎串起来 */
(function () {
  const $ = (id) => document.getElementById(id);

  let editingCharId = null;   // null = 新建
  let memChatId = null;

  const App = {

    /* ================= 启动 ================= */
    init() {
      bindEvents();

      UI.fillSettings();
      UI.go('home');

      // 没填 Key 就弹一次「先做三件事」
      if (!Store.settings.apiKey) {
        setTimeout(() => this.firstRunGuide(), 500);
      }
    },

    /* ================= 版本更新提醒 ================= */

    /** 当前 App 版本号；浏览器里预览时返回空串，不弹更新 */
    currentVersion() {
      try {
        if (window.NativeDevice && window.NativeDevice.version) {
          return String(window.NativeDevice.version() || '');
        }
      } catch (e) {}
      return '';
    },

    /**
     * 按点分段比较版本号：'1.10' > '1.9'（不能直接字符串比）。
     * 返回 -1 / 0 / 1。
     */
    compareVersion(a, b) {
      const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
      const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
      const len = Math.max(pa.length, pb.length);
      for (let i = 0; i < len; i++) {
        const x = pa[i] || 0, y = pb[i] || 0;
        if (x > y) return 1;
        if (x < y) return -1;
      }
      return 0;
    },

    /**
     * 检查更新。
     *
     * 两级：
     *   minAppVersion  —— 硬门槛。低于它直接盖一层不可关闭的提示，
     *                     因为旧版可能有对不上的数据结构或安全漏洞。
     *   latestVersion  —— 软提醒。可关闭，下次启动还会再提。
     *
     * 浏览器里预览（没有 NativeDevice）时 cur 为空 → 整个跳过，
     * 否则网页版会被误判成"永远是最旧版本"。
     */
    checkUpdate(cfg) {
      const cur = this.currentVersion();
      if (!cur) return;                       // 网页预览 / 拿不到版本，不打扰
      if (!cfg) return;

      const hard = String(cfg.minAppVersion || '').trim();
      const latest = String(cfg.latestVersion || '').trim();
      const tooOld = hard && this.compareVersion(cur, hard) < 0;
      const hasNew = latest && this.compareVersion(cur, latest) < 0;

      if (!tooOld && !hasNew) return;

      // 同一个版本只提醒一次，避免每次拉配置都弹
      const key = 'lmg_update_shown_' + (tooOld ? 'hard_' + hard : 'soft_' + latest);
      if (!tooOld && localStorage.getItem(key) === '1') return;

      const url = this.updateUrl(cfg);
      this.showUpdateSheet({
        forced: tooOld,
        cur,
        target: tooOld ? hard : latest,
        note: String(cfg.updateNote || '').trim(),
        url,
      });

      if (!tooOld) {
        try { localStorage.setItem(key, '1'); } catch (e) {}
      }
    },

    /** 拼出 APK 下载地址：服务端给相对路径，客户端补自己是哪个味道 */
    updateUrl(cfg) {
      const p = String(cfg.updatePath || '').trim();
      if (!p) return '';
      let flavor = 'local';
      try {
        if (window.NativeDevice && window.NativeDevice.mode) {
          flavor = window.NativeDevice.mode() === 'cloud' ? 'cloud' : 'local';
        }
      } catch (e) {}
      return p + flavor + '.apk';
    },

    showUpdateSheet(o) {
      // 强制更新：不能用 UI.sheet（它有取消按钮、点遮罩会关）
      // 这里手动拼一层，去掉取消入口
      const html = `
        <h4><span class="ef-eyebrow">UPDATE</span>${o.forced ? '需要更新后才能继续用' : '有新版本了'}</h4>
        <div class="confirm-text">
          当前版本 <b>${esc(o.cur)}</b>，最新版本 <b>${esc(o.target)}</b>。
          ${o.forced
            ? '这个版本太旧了，继续用可能会出错，请先更新。'
            : '更新后可以用上新功能。'}
        </div>
        ${o.note ? `<div class="confirm-preview">${esc(o.note)}</div>` : ''}
        <button class="sheet-btn danger" data-u="go">
          去下载${o.forced ? '（必须）' : ''}<span class="sb-en">DOWNLOAD</span>
        </button>
        ${o.forced ? '' : '<button class="sheet-btn" data-u="later">以后再说</button>'}
      `;

      UI.sheet(html, (body) => {
        body.onclick = (e) => {
          const b = e.target.closest('[data-u]');
          if (!b) return;
          const act = b.dataset.u;
          UI.closeSheet();
          if (act === 'later') return;
          if (act === 'go') {
            if (!o.url) { UI.toast('没有下载地址'); return; }
            /**
             * 用 window.open 走系统浏览器下载。
             *
             * 为什么不用 XHR 自己下：WebView 里存到外部存储再交给安装器
             * 需要 REQUEST_INSTALL_PACKAGES + FileProvider，这一版没加。
             * 交给系统浏览器是最省事也最稳的。
             */
            let opened = false;
            try {
              const w = window.open(o.url, '_blank');
              opened = !!w;
            } catch (err) {
              opened = false;
            }
            if (!opened) {
              // 有些 WebView 拦 window.open，退化成 location 跳转
              try { location.href = o.url; opened = true; } catch (e) {}
            }
            if (opened) UI.toast('已开始下载，装完覆盖安装即可', 4000);
            else UI.toast('打不开下载页，请用浏览器访问：' + o.url, 6000);
          }
        };
      });

      // 强制更新时，把模板自带的「取消」藏掉，免得用户绕过
      const cancel = $('sheetCancel');
      if (cancel) cancel.hidden = !!o.forced;
    },

    /**
     * 手动检查更新（设置页「检查更新」按钮）。
     *
     * 和启动时的自动检查（checkUpdate）有四个区别：
     *   ① 每次现查，不依赖启动时的缓存结果
     *   ② 不受「同版本只提醒一次」限制 —— 用户主动点的，该弹就弹
     *   ③ 已是最新时给明确提示，而不是默默什么都不做
     *   ④ 每一步失败都有提示（网络不通 / 网页预览）
     */
    async manualCheckUpdate() {
      UI.toast('本地版没有在线更新，去项目主页下载新版本覆盖安装即可', 4000);
    },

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

    /** 首次使用的引导 */
    firstRunGuide() {
      UI.sheet(`
        <h4><span class="ef-eyebrow">START HERE</span>先做三件事</h4>
        <div class="hint" style="margin:0 0 14px">
          这个 App 本身不带 AI，要用你自己的 DeepSeek Key 才能说话。
          Key 只存在你手机里，不上传。
        </div>
        <button class="sheet-btn" data-g="key">① 去填 API Key（必做）</button>
        <button class="sheet-btn" data-g="demo">② 先建一个示例角色试试</button>
        <button class="sheet-btn" data-g="skip">③ 我知道了，先自己看看</button>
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
      if (UI.generating) { Engine.abort(); return; }

      const text = $('input').value.trim();
      if (!text) return;
      if (!Store.settings.apiKey) {
        UI.toast('还没填 API Key，去设置里填一下');
        return App.goSettings();
      }

      const chat = UI.currentChat;
      const char = UI.currentChar;
      if (!chat || !char) return;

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

    /** 生成一条 AI 回复并入库 */
    async _runGeneration(chat, char) {
      UI.setTyping(true);
      UI.setGenerating(true);

      const chatId = chat.id;

      // 先落一条空的 assistant 占位，之后流式往里填。
      // 同样必须走 Store，不能只改传进来的拷贝。
      const holder = { role: 'assistant', content: '', ts: Date.now() };
      Store.addMessage(chatId, holder);
      const holderIdx = Store.getChat(chatId).messages.length - 1;
      UI.appendMessage(holder, char);

      let ok = false;
      try {
        const full = await Engine.generate(Store.getChat(chatId), char, (delta, all) => {
          UI.updateLastBubble(all);
        });
        // 把最终内容写回 Store 里那一条
        Store.updateMessage(chatId, holderIdx, { content: full });
        ok = full.trim().length > 0;
        if (!ok) {
          // 空回复：把占位删掉，别留一条空气泡
          Store.truncateMessages(chatId, holderIdx);
          UI.renderChat(Store.getChat(chatId), char);
          UI.toast('AI 这次没说话，点 ↻ 重试');
        }
      } catch (e) {
        Store.truncateMessages(chatId, holderIdx);
        UI.renderChat(Store.getChat(chatId), char);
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
      if (!Store.settings.apiKey) { UI.toast('还没填 API Key'); return App.goSettings(); }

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
          const fresh = Store.getChat(chat.id);
          UI.renderChat(fresh, char);
          const input = $('input');
          if (input) { input.value = ''; if (typeof autoGrow === 'function') autoGrow(input); }
          UI.toast('已重开');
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
  };

  /* ================= 事件绑定 ================= */
  function bindEvents() {
    // 顶栏
    $('btnBack').onclick = () => {
      if (UI.screen === 'chat') { UI.go('home'); }
      else if (UI.screen === 'char') { UI.go('home'); }
      else if (UI.screen === 'set') { UI.go('home'); }
      else if (UI.screen === 'mem') { UI.go(UI.currentChat ? 'chat' : 'home', UI.currentChat ? '' : 'Let Me Go'); }
      else UI.go('home');
    };

    $('btnMenu').onclick = () => {
      UI.sheet(`
        <h4><span class="ef-eyebrow">TERMINAL / MENU</span>菜单</h4>
        <button class="sheet-btn" data-act="settings"><span class="sb-k ef-field">01</span>设置<span class="sb-en">SYSTEM</span></button>
        <button class="sheet-btn" data-act="newchar"><span class="sb-k ef-field">02</span>新建角色<span class="sb-en">NEW UNIT</span></button>
        <button class="sheet-btn" data-act="import"><span class="sb-k ef-field">03</span>导入角色卡<span class="sb-en">IMPORT</span></button>
        <button class="sheet-btn" data-act="export"><span class="sb-k ef-field">04</span>导出全部数据<span class="sb-en">EXPORT</span></button>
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
    $('btnRegen').onclick = () => App.regen();
    const input = $('input');
    input.oninput = () => autoGrow(input);
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !isMobile()) {
        e.preventDefault();
        App.send();
      }
    };

    // 聊天页长按角色头像 → 角色设置
    $('msgList').onclick = (e) => {
      const m = e.target.closest('.msg');
      if (!m) return;
      // 长按由 touch 处理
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
      `, (body) => {
        body.onclick = (e) => {
          const b = e.target.closest('[data-a]');
          if (!b) return;
          const a = b.dataset.a;
          UI.closeSheet();
          if (a === 'undo') App.undoLast();
          if (a === 'rewind') App.rewindLast();
          if (a === 'restart') App.restartChat();
        };
      });
    };

    // FAB
    $('fab').onclick = () => App.newChar();

    // 角色编辑页
    $('btnSaveChar').onclick = () => App.saveChar();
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

    // 设置页
    $('btnSaveSet').onclick = () => App.saveSettings();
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
    $('btnCheckUpdate').onclick = () => App.manualCheckUpdate();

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

  function exportData() {
    const json = Store.exportAll();
    const name = 'letmego-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    // 安卓 WebView 不处理 blob 下载：走原生「保存到」界面（1.6 起的 NativeDevice.saveFile），
    // 结果由原生回调 window.__lmgSaveDone(ok, msg)
    if (window.NativeDevice && window.NativeDevice.saveFile) {
      window.__lmgSaveDone = (ok, msg) => {
        UI.toast(ok ? '已导出：' + name : (msg || '导出失败'), ok ? 2500 : 4000);
      };
      try {
        window.NativeDevice.saveFile(name, 'application/json', json);
      } catch (e) {
        UI.toast('导出失败：' + (e.message || e), 4000);
      }
      return;
    }
    // 浏览器预览：普通下载
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    UI.toast('已导出：' + name);
  }

  function autoGrow(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 120) + 'px';
  }

  function isMobile() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  }

  function bindLongPress(root, cb) {
    let timer = null, target = null;
    root.addEventListener('touchstart', (e) => {
      target = e.target;
      timer = setTimeout(() => { if (target) cb(target); }, 550);
    }, { passive: true });
    root.addEventListener('touchend', () => { clearTimeout(timer); });
    root.addEventListener('touchmove', () => { clearTimeout(timer); });
  }

  window.App = App;
  document.addEventListener('DOMContentLoaded', () => App.init());
})();
