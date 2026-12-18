/* ui.js — 界面渲染与交互 */
(function () {
  const $ = (id) => document.getElementById(id);

  const UI = {
    screen: 'home',
    /**
     * 当前会话。
     *
     * 这里用 getter 每次从 Store 重新取，而不是缓存一个副本。
     * 原因（这是个真出过的 bug）：Store.getChat() 返回的是深拷贝，
     * 如果把它缓存下来，撤回/回溯改的是 Store 里的真数据，
     * 而缓存里还留着被删的那句话 —— 下一次 send() 用它构建提示词，
     * AI 就又能读到已经撤回的内容。
     *
     * 现在任何时刻读 UI.currentChat 都等于「Store 里的最新状态」，
     * 从根上不可能分叉。
     */
    get currentChat() {
      if (!this._chatId) return null;
      return Store.getChat(this._chatId);
    },
    set currentChat(chat) {
      // 只记 id，不存对象
      this._chatId = chat && chat.id ? chat.id : null;
    },
    _chatId: null,
    currentChar: null,
    generating: false,
    tab: 'chars',

    /* ---------------- 通用 ---------------- */
    toast(msg, ms = 2000) {
      const t = $('toast');
      t.textContent = msg;
      t.hidden = false;
      clearTimeout(t._timer);
      t._timer = setTimeout(() => { t.hidden = true; }, ms);
    },

    /**
     * 页面切换。这是全app唯一的路由出口。
     *
     * 动画（见 style.css 的 .screen 部分）：
     *   新页 250ms 淡入 + 上移 8px 归位
     *   旧页 150ms 淡出
     * 两页同时叠着播放，所以不会白屏，也不会因为一进一出而抖布局。
     *
     * 滚动位置：每页自己的滚动容器是独立的（.scroll / #msgList），
     * 切回来时天然保留原位置；这里额外在离场前记一下首页滚动点，
     * 防止 iOS 上 overflow 容器在 visibility 变化时被重置。
     */
    go(name, title) {
      // 首次调用时把 HTML 里已经 active 的页认作当前页，
      // 这样首屏不会播入场动画（避免和字体加载抢帧），
      // 而且第一次从首页切走时能正常播出退场。
      if (!this._activeScreen) {
        this._activeScreen = document.querySelector('.screen.active') || null;
      }

      const prev = this._activeScreen;
      const el = $('screen-' + name);
      if (!el) return;

      // 同一页重复 go 不做动画（比如打开设置里再点保存回首页）
      if (prev === el && el.classList.contains('active')) {
        this._applyTopbar(name, title);
        if (name === 'home') this.renderHome();
        return;
      }

      const reduceMotion = window.matchMedia &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      // 时长常量：和 style.css 里的 --ef-d-page（360ms 斜切快门）保持一致。
      // 新旧两页同时播放：新页从左擦入盖住旧页，旧页轻微左移变暗。
      const DUR_OUT = 360;   // 旧页 efUnder
      const DUR_IN = 360;    // 新页 efShutter（无 delay）

      // ---- 离场 ----
      if (prev && prev !== el) {
        this._rememberScroll(prev);
        prev.classList.remove('active', 'entering');
        if (!reduceMotion) {
          prev.classList.add('leaving');
          clearTimeout(prev._leaveTimer);
          prev._leaveTimer = setTimeout(() => {
            prev.classList.remove('leaving');
          }, DUR_OUT);
        } else {
          prev.classList.remove('leaving');
        }
      }

      // ---- 进场 ----
      el.classList.remove('leaving');
      el.classList.add('active');
      el.classList.remove('entering');
      if (!reduceMotion) {
        // 强制一次回流，确保动画从头开始（不然连续切换时动画不重播）
        void el.offsetWidth;
        el.classList.add('entering');
        clearTimeout(el._enterTimer);
        // 快门动画无 delay，与旧页同时播放，播完即摘类
        el._enterTimer = setTimeout(() => {
          el.classList.remove('entering');
        }, DUR_IN);
      }

      this._activeScreen = el;
      this._applyTopbar(name, title);
      this._restoreScroll(el);

      if (name === 'home') this.renderHome();
    },

    /** 顶栏 / FAB 的显隐（与动画无关，抽出来避免重复） */
    _applyTopbar(name, title) {
      this.screen = name;
      // 传空字符串表示"明确不要标题"，只有 undefined 才用默认值
      $('topTitle').textContent = (title === undefined)
        ? 'Let Me Go'
        : title;
      // 顶栏眉标：每页一个英文代号，放在中文标题上方
      const EB = { home: 'TERMINAL', chat: 'COMM LINK', char: 'OPERATOR FILE', set: 'SYSTEM', mem: 'MEMORY BANK', world: 'WORLD BOOK', plugin: 'EXTENSION' };
      const teb = $('topEyebrow');
      if (teb) teb.textContent = EB[name] || 'TERMINAL';
      $('btnBack').hidden = (name === 'home');
      $('btnMenu').hidden = (name !== 'home');
      $('fab').hidden = (name !== 'home');
    },

    /** 离场前记住这一页滚到哪了 */
    _rememberScroll(screenEl) {
      if (!screenEl) return;
      const box = screenEl.querySelector('.scroll') || screenEl.querySelector('#msgList');
      if (box) screenEl._scrollTop = box.scrollTop;
    },

    /**
     * 回到这一页时恢复滚动位置。
     * 聊天页例外：它有自己的贴底逻辑（_stickBottom / scrollBottom），
     * 强行恢复反而会和流式输出打架，所以只恢复 .scroll 类容器。
     */
    _restoreScroll(screenEl) {
      if (!screenEl) return;
      const box = screenEl.querySelector('.scroll');
      if (!box) return;
      const y = screenEl._scrollTop || 0;
      if (y > 0) {
        // 等一帧，避免在动画首帧写 scrollTop 触发额外重排
        requestAnimationFrame(() => { box.scrollTop = y; });
      }
    },

    /* ---------------- 首页 ---------------- */
    renderHome() {
      const chars = Store.characters();
      const chats = Store.chats();

      const charList = $('charList');
      // 记录行字段：No.001 / 2026.12.07 / 计数
      const pad = (n, w) => String(n).padStart(w || 2, '0');
      const fmtDate = (t) => {
        if (!t) return '----.--.--';
        const d = new Date(t);
        return d.getFullYear() + '.' + pad(d.getMonth() + 1) + '.' + pad(d.getDate());
      };
      const no = (i) => 'No.' + pad(i + 1, 3);
      // messages 可能是坏的（导入的备份缺字段/不是数组），这里一律当空处理，
      // 否则一行 TypeError 就能把整个首页画白
      const msgsOf = (ch) => (ch && Array.isArray(ch.messages)) ? ch.messages : [];
      const msgCount = (ch) => msgsOf(ch).filter(m => m && m.role !== 'sys').length;

      charList.innerHTML = chars.map((c, i) => {
        const ch = chats.find(x => x.charId === c.id);
        return `
        <div class="item" data-char="${esc(c.id)}" style="--i:${Math.min(i, 12)}">
          <img class="avatar" src="${esc(safeAvatar(c.avatar, c.name))}" alt="">
          <div class="meta">
            <div class="rec ef-field"><span class="no">${no(i)}</span><span>${fmtDate(c.created)}</span><span class="count">${pad(msgCount(ch))} MSG</span></div>
            <div class="name">${esc(c.name)}</div>
            <div class="sub">${esc((c.desc || '还没写设定').replace(/\n/g, ' ').slice(0, 40))}</div>
          </div>
        </div>`;
      }).join('');

      const chatList = $('chatList');
      chatList.innerHTML = chats.map((ch, i) => {
        const c = Store.getChar(ch.charId);
        if (!c) return '';
        const last = msgsOf(ch).filter(m => m && m.role !== 'sys').slice(-1)[0];
        const preview = last ? (last.role === 'user' ? '我：' : '') + (last.content || '') : '（还没开始）';
        return `
        <div class="item" data-chat="${esc(ch.id)}" style="--i:${Math.min(i, 12)}">
          <img class="avatar" src="${esc(safeAvatar(c.avatar, c.name))}" alt="">
          <div class="meta">
            <div class="rec ef-field"><span class="no">${no(i)}</span><span>${fmtDate(ch.updated || (last && last.ts))}</span><span class="count">${pad(msgCount(ch))} MSG</span></div>
            <div class="name">${esc(ch.title || c.name)}${ch.parent ? '<span class="tag-branch">分支</span>' : ''}</div>
            <div class="sub">${esc(preview.replace(/\n/g, ' ').slice(0, 42))}</div>
          </div>
        </div>`;
      }).join('');

      // 标题随标签变化
      const pt = document.querySelector('.page-title');
      if (pt) pt.textContent = this.tab === 'chars' ? '酒馆' : '对话';
      const heb = $('homeEyebrow');
      if (heb) heb.textContent = this.tab === 'chars' ? 'ARCHIVE' : 'RECORDS';
      const hm = $('homeMeta');
      if (hm) {
        // 字段之间用竖线分隔，不用中间点
        hm.textContent = fmtDate(Date.now()) + '  │  ' + pad(chars.length) + ' 角色'
          + '  │  ' + pad(chats.length) + ' 对话';
      }

      // 看板：三个真实计数（角色 / 对话 / 消息），全都来自本地数据
      const totalMsgs = chats.reduce((n, ch) => n + msgCount(ch), 0);
      const bdC = $('bdChars'), bdH = $('bdChats'), bdM = $('bdMsgs');
      if (bdC) bdC.textContent = pad(chars.length);
      if (bdH) bdH.textContent = pad(chats.length);
      if (bdM) bdM.textContent = pad(totalMsgs);
      // 一个角色都没有时，这一格垫黄：需要看一眼
      const bdCell = $('bdCellChars');
      if (bdCell) bdCell.classList.toggle('alert', chars.length === 0);

      // 说明两栏的区别：内容其实是同一批（一个角色一个会话），
      // 区别只在信息侧重，说清楚免得以为是重复功能
      const note = $('tabNote');
      if (note) {
        note.textContent = this.tab === 'chars'
          ? '按角色看 │ 显示设定'
          : '按最近聊过排序 │ 显示最后一句';
      }

      $('homeEmpty').hidden = !(this.tab === 'chars' ? chars.length === 0 : chats.length === 0);
      // 空状态文案跟着当前标签走：书架说「角色」，对话说「对话」
      const emptyTitle = $('emptyTitle'), emptyDesc = $('emptyDesc');
      if (emptyTitle && emptyDesc) {
        if (this.tab === 'chars') {
          emptyTitle.textContent = '还没有角色';
          emptyDesc.innerHTML = '点右下角 ＋ 新建一个<br>或从菜单导入角色卡';
        } else {
          emptyTitle.textContent = '还没有对话';
          emptyDesc.innerHTML = '新建或打开一个角色，<br>聊几句就会出现在这里';
        }
      }
      $('charList').hidden = this.tab !== 'chars';
      $('chatList').hidden = this.tab !== 'chats';

      charList.onclick = (e) => {
        const it = e.target.closest('[data-char]');
        if (it) App.openChar(it.dataset.char);
      };
      chatList.onclick = (e) => {
        const it = e.target.closest('[data-chat]');
        if (it) App.openChat(it.dataset.chat);
      };

      // 备份提醒：有数据且超过 7 天没导出才出现，导出成功后自己收起来
      if (window.App && App.refreshBackupHint) App.refreshBackupHint();
    },

    /* ---------------- 聊天页 ---------------- */
    renderChat(chat, char) {
      this.currentChat = chat;
      this.currentChar = char;

      // 顶部角色胶囊
      const av = $('chatAvatar');
      if (av) av.src = safeAvatar(char.avatar, char.name);
      // 顶胶囊显示会话标题（起过名就用自己的，否则用角色名）
      const who = $('chatWho');
      if (who) who.textContent = chat.title || char.name;

      const box = $('msgList');
      box.innerHTML = chat.messages.map((m, i) => msgHtml(m, i, char)).join('');
      this.renderPluginPanels(chat, char);
      this.scrollBottom(true);
    },

    /**
     * 插件钩子 ui.panel：插件可以在聊天页底部挂自己的按钮条 / 小面板。
     * 每次进聊天页重建一次，无插件时直接移除容器（零开销路径）。
     *
     * 约定：插件返回 [{ id, title, html } | null]，html 由插件自己负责转义
     * （它能读 API Key，本来就不是安全边界，见设置页的提示）。
     */
    renderPluginPanels(chat, char) {
      const host = $('pluginPanels');
      if (!host) return;
      host.innerHTML = '';
      if (!(window.Plugins && Plugins.active && Plugins.collect)) {
        host.hidden = true;
        return;
      }
      let panels = [];
      try {
        panels = Plugins.collect('ui.panel', { chat: chat, char: char }) || [];
      } catch (e) {
        if (Plugins.log) Plugins.log('error', 'ui.panel 钩子异常：' + (e && e.message));
        panels = [];
      }
      // collect 返回的是 [{ pluginId, priority, value }] 包装数组，
      // 插件自己的返回值在 .value 里；value 还可能是一组面板的数组。
      // 老写法直接拿包装对象当面板用，title/html 全 undefined →
      // 容器被显示出来但内容全空（真机验收 P0-2）。
      const flat = [];
      for (const p of panels) {
        if (!p) continue;
        const v = p.value !== undefined ? p.value : p;
        if (!v) continue;
        if (Array.isArray(v)) { for (const q of v) if (q) flat.push(q); continue; }
        flat.push(v);
      }
      if (!flat.length) { host.hidden = true; return; }
      host.hidden = false;
      host.innerHTML = flat.map((p) => `
        <div class="plugin-panel" data-plugin-panel="${esc(p.id || '')}">
          ${p.title ? `<span class="ef-field">${esc(p.title)}</span>` : ''}
          <div class="pp-body">${p.html || ''}</div>
        </div>`).join('');
    },

    appendMessage(m, char) {
      const box = $('msgList');
      const i = box.children.length;
      box.insertAdjacentHTML('beforeend', msgHtml(m, i, char));
      // 发消息时用平滑滚动，只滚一次，观感好
      this.scrollBottom(false);
    },

    /**
     * 流式思考：在最后一条 AI 气泡上方挂一个可折叠的推理块。
     * 只有思考型模型才会调到这里；空文本直接忽略。
     */
    /** 预设下拉：选项来自 Store.settings.presets */
    renderPresetOptions(currentId) {
      const sel = $('sPresetPick');
      if (!sel) return;
      const list = Store.settings.presets || [];
      const head = '<option value="">（不用预设）</option>';
      sel.innerHTML = head + list.map((p) => {
        const on = p.id === currentId ? ' selected' : '';
        return `<option value="${esc(p.id)}"${on}>${esc(p.name)}</option>`;
      }).join('');
    },

    updateLastReasoning(text) {
      const list = document.getElementById('msgList');
      if (!list) return;
      const nodes = list.querySelectorAll('.msg.ai');
      if (!nodes.length) return;
      const msg = nodes[nodes.length - 1];
      let box = msg.querySelector('details.think');
      if (!box) {
        box = document.createElement('details');
        box.className = 'think';
        const sum = document.createElement('summary');
        sum.textContent = '思考过程';
        const pre = document.createElement('pre');
        box.appendChild(sum);
        box.appendChild(pre);
        msg.insertBefore(box, msg.querySelector('.bubble'));
      }
      box.querySelector('pre').textContent = text;
    },

    updateLastBubble(text) {
      const box = $('msgList');
      const last = box.lastElementChild;
      if (!last) return;
      const b = last.querySelector('.bubble');
      if (b) {
        // display 正则必须在每帧更新时也跑：否则生成时是原文、生成完突然变，观感是闪烁
        b.textContent = dispText(text, 'ai');
        // 流式输出期间每帧都在长高：必须瞬时跟随。
        // 用 smooth 会让每帧发起一次新的平滑动画，互相打断，
        // 在高刷屏上表现为"追不上"的抖动。这里直接贴底。
        this._stickBottom();
      }
    },

    /** 只有在用户本来就贴着底部时才自动跟随，避免打断用户翻历史 */
    _stickBottom() {
      const box = $('msgList');
      if (!box) return;
      const gap = box.scrollHeight - box.scrollTop - box.clientHeight;
      if (gap > 120) return;          // 用户往上翻过，不抢滚动
      box.scrollTop = box.scrollHeight;   // 瞬时，零动画开销
    },

    scrollBottom(instant) {
      const box = $('msgList');
      if (!box) return;
      if (instant) {
        box.scrollTop = box.scrollHeight;
        return;
      }
      requestAnimationFrame(() => {
        box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
      });
    },

    setTyping(on) {
      $('typing').hidden = !on;
      const st = $('chatSt');
      if (st) st.textContent = on ? '正在输入…' : '在线';
      if (on) this.scrollBottom();
    },

    setGenerating(on) {
      this.generating = on;
      const btn = $('btnSend');
      btn.classList.toggle('stop', on);
      btn.textContent = on ? '■' : '↑';
      $('input').disabled = false;
    },

    /* ---------------- 角色编辑 ---------------- */
    fillCharForm(char) {
      $('fName').value = char.name || '';
      $('fDesc').value = char.desc || '';
      $('fFirst').value = char.first || '';
      $('fExample').value = char.example || '';
      $('charAvatar').src = safeAvatar(char.avatar, char.name);
      // 备选开场白：整体重建，避免上一张卡的内容残留
      const list = $('altGreetList');
      if (list) {
        list.innerHTML = '';
        (Array.isArray(char.alternate_greetings) ? char.alternate_greetings : [])
          .forEach((t) => addAltGreetRow(t));
      }
    },

    /** 备选开场白追加一行（textarea + 删掉）；text 可为空 */
    addAltGreetRow(text) {
      return addAltGreetRow(text);
    },

    readCharForm() {
      const alts = Array.from(document.querySelectorAll('#altGreetList textarea'))
        .map((t) => t.value.trim())
        .filter(Boolean);
      return {
        name: $('fName').value.trim() || '未命名角色',
        desc: $('fDesc').value.trim(),
        first: $('fFirst').value.trim(),
        example: $('fExample').value.trim(),
        alternate_greetings: alts,
      };
    },

    /* ---------------- 设置 ---------------- */
    fillSettings() {
      const s = Store.settings;

      // 版本行
      const vl = $('versionLine');
      if (vl) {
        // 版本号从原生桥读，别再硬编码 —— 否则改了 build.gradle
        // 这里忘了改，界面上就会一直显示旧版本。
        let ver = '';
        try {
          if (window.NativeDevice && window.NativeDevice.version) {
            ver = String(window.NativeDevice.version() || '');
          }
        } catch (e) {}
        vl.textContent = 'Let Me Go' + (ver ? ' v' + ver : '');
      }

      // 插件摘要（N 个插件 · M 个运行中）
      this.fillPluginSummary();

      // 数据区（1.28）：上次导出时间 + 引用自检结果
      const bi = $('backupInfo');
      if (bi) {
        const label = (window.App && App.backupAgeLabel) ? App.backupAgeLabel() : '—';
        bi.textContent = '上次导出：' + label + '（备份不含 API Key）';
      }
      const sc = $('selfCheckInfo');
      if (sc) {
        const r = Store.lastCheck;
        if (!r) sc.textContent = '数据自检：未运行';
        else if (r.ok) sc.textContent = '数据自检：正常';
        else sc.textContent = '数据自检：发现 ' + r.count + ' 处引用异常（不影响使用，已记进控制台）';
      }

      $('sKey').value = s.apiKey || '';
      $('sBase').value = s.baseUrl || '';
      $('sModel').value = s.model || '';
      $('sUserName').value = s.userName || '';
      $('sUserPersona').value = s.userPersona || '';
      $('sMemOn').checked = !!s.memOn;
      $('sMemEvery').value = s.memEvery || 30;
      $('sTemp').value = s.temp || 1.1;
      $('sMaxTok').value = s.maxTok || 1000;
      $('sTopP').value = s.topP != null ? s.topP : 1;
      $('sFreqPen').value = s.freqPen != null ? s.freqPen : 0;
      $('sPresPen').value = s.presPen != null ? s.presPen : 0;
      $('sStop').value = s.stop || '';
      $('sContextBudget').value = s.contextBudget || 6000;
      $('sWorldScanDepth').value = s.worldScanDepth || 4;
      $('sWorldBudgetPct').value = s.worldBudgetPct || 30;
      $('sRetrievalK').value = s.retrievalK || 8;
      $('tempLabel').textContent = (s.temp || 1.1).toFixed(1);

      $('sJailbreak').value = s.jailbreak || '';
      this.renderPresetOptions(s.presetId || '');
      $('sAuthorNote').value = s.authorNote || '';
      $('sAuthorNoteDepth').value = s.authorNoteDepth != null ? s.authorNoteDepth : 3;
      $('sAuthorNoteEvery').value = s.authorNoteEvery || 0;
      $('sSeed').value = (s.seed === '' || s.seed == null) ? '' : s.seed;
      const rbtn = $('sRegexBtn');
      if (rbtn) rbtn.textContent = '正则规则（' + ((s.regex || []).length) + ' 条）';

      // 思考型模型（v4-pro / reasoner）服务端不认这两个惩罚参数，禁用并变灰，免得用户以为坏了。
      // 只影响输入框可用性，readSettings 仍照常读原值，换回普通模型后数值原样生效。
      // 用 addEventListener + 模块级 flag：oninput = 会静默顶掉别人挂的处理器，重复进设置页也不能叠加。
      if (!modelPenaltyBound) {
        $('sModel').addEventListener('input', syncThinkingPenalty);
        modelPenaltyBound = true;
      }
      syncThinkingPenalty();

      // 后端档案：下拉里列出已存的几组。切换只改上面三个输入框，点「保存」才落库。
      // 和 sModel 一样只绑一次，重复进设置页不能叠加监听。
      if (!profilesBound) {
        $('sProfilePick').addEventListener('change', (e) => {
          const p = (Store.settings.profiles || []).find(x => x.id === e.target.value);
          if (!p) return;
          $('sKey').value = p.apiKey || '';
          $('sBase').value = p.baseUrl || '';
          $('sModel').value = p.model || '';
          syncThinkingPenalty();
          UI.toast('已载入「' + p.name + '」，点保存生效');
        });
        $('sProfileSave').addEventListener('click', () => {
          const apiKey = $('sKey').value.trim();
          if (!apiKey) return UI.toast('先把 Key 填上再存');
          const baseUrl = $('sBase').value.trim() || 'https://api.deepseek.com';
          const model = $('sModel').value.trim() || 'deepseek-flash';
          const list = Store.settings.profiles || (Store.settings.profiles = []);
          const name = model + ' @ ' + baseUrl.replace(/^https?:\/\//, '');
          let p = list.find(x => x.baseUrl === baseUrl && x.model === model);
          if (p) {
            p.apiKey = apiKey;
            p.name = name;
          } else {
            p = { id: 'p' + Date.now().toString(36), name, baseUrl, model, apiKey };
            list.push(p);
          }
          Store.saveNow();
          renderProfilePick();
          $('sProfilePick').value = p.id;
          UI.toast('已存为后端「' + name + '」');
        });
        $('sProfileDel').addEventListener('click', () => {
          const id = $('sProfilePick').value;
          const list = Store.settings.profiles || [];
          const p = list.find(x => x.id === id);
          if (!p) return UI.toast('先在下拉里选一个后端');
          UI.confirmDanger({
            title: '删掉这个后端？',
            text: `将从本机移除后端「${p.name}」的地址、模型和 Key。\n` +
                  `聊天记录不受影响，但以后要用得重新填一遍。`,
            okText: '删掉',
            solid: true,
            onOk: () => {
              const idx = list.indexOf(p);
              if (idx >= 0) list.splice(idx, 1);
              Store.saveNow();
              renderProfilePick();
              UI.toast('已删除');
            },
          });
        });
        profilesBound = true;
      }
      renderProfilePick();
    },

    readSettings() {
      return {
        apiKey: $('sKey').value.trim(),
        baseUrl: $('sBase').value.trim() || 'https://api.deepseek.com',
        model: $('sModel').value.trim() || 'deepseek-flash',
        userName: $('sUserName').value.trim() || '你',
        userPersona: $('sUserPersona').value.trim(),
        memOn: $('sMemOn').checked,
        memEvery: Math.max(10, Number($('sMemEvery').value) || 30),
        temp: Number($('sTemp').value),
        maxTok: Number($('sMaxTok').value) || 1000,
        // Top P：空值和 0 都算「不限制」（存 0，engine 只发 0 < topP < 1）
        topP: (function () {
          const raw = $('sTopP').value.trim();
          if (raw === '') return 0;
          const n = Number(raw);
          if (!Number.isFinite(n) || n <= 0) return 0;
          return Math.min(1, n);
        })(),
        freqPen: Math.min(2, Math.max(-2, Number($('sFreqPen').value) || 0)),
        presPen: Math.min(2, Math.max(-2, Number($('sPresPen').value) || 0)),
        // 停止词原样存文本（一行一个），切分和校验都在 engine.samplingParams 里做
        stop: $('sStop').value,
        // 作者注：空 = 不启用；depth 夹在 0~20（0 = 紧贴最后一条历史之前）
        authorNote: $('sAuthorNote').value,
        authorNoteDepth: Math.min(20, Math.max(0, Number($('sAuthorNoteDepth').value) || 0)),
        jailbreak: $('sJailbreak').value,
        presetId: $('sPresetPick').value,
        authorNoteEvery: Math.min(50, Math.max(0, Number($('sAuthorNoteEvery').value) || 0)),
        seed: (function () { const v = $('sSeed').value.trim(); if (!v) return ''; const n = Number(v); return Number.isInteger(n) && n >= 0 ? n : ''; })(),
        contextBudget: Math.min(200000, Math.max(1000, Number($('sContextBudget').value) || 6000)),
        worldScanDepth: Math.min(50, Math.max(1, Number($('sWorldScanDepth').value) || 4)),
        worldBudgetPct: Math.min(60, Math.max(5, Number($('sWorldBudgetPct').value) || 30)),
        retrievalK: Math.min(50, Math.max(1, Number($('sRetrievalK').value) || 8)),
      };
    },

    /* ---------------- 记忆库 ---------------- */
    renderMemory(chat) {
      const list = $('memList');
      const mem = chat.memory || [];
      if (!mem.length) {
        list.innerHTML = '<div class="hint">还没有记忆。聊得多了会自动总结，也可以点下面的「新建」手动加一条。</div>';
        return;
      }
      // 记一行一条，编号和别处的记录行对齐（No.001 起）
      list.innerHTML = mem.map((m, i) => `
        <div class="mem-item" data-mem="${esc(m.id)}">
          <span class="mi-no ef-field">No.${String(i + 1).padStart(3, '0')}</span>
          <div class="t">${esc(m.text)}</div>
          <button class="x" data-del="${esc(m.id)}" aria-label="删除这条记忆">×</button>
        </div>`).join('');
    },

    /* ---------------- 世界书 ---------------- */
    renderWorld() {
      const list = $('worldList');
      const entries = Store.worldEntries();
      if (!entries.length) {
        list.innerHTML = '<div class="hint">还没有条目。点下面的「新建」加一条。</div>';
        return;
      }
      list.innerHTML = entries.map((e, i) => {
        const tags = [];
        if (e.constant) tags.push('常驻');
        if (!e.enabled) tags.push('已停用');
        const keys = e.keys.length ? e.keys.join('、') : (e.constant ? '' : '（没有触发词，不会被触发）');
        return `
        <div class="mem-item${e.enabled ? '' : ' off'}" data-world="${esc(e.id)}">
          <span class="mi-no ef-field">No.${String(i + 1).padStart(3, '0')}</span>
          <div class="t"><b>${esc(e.title)}</b>${tags.length ? ' <span class="ef-field">[' + esc(tags.join('/')) + ']</span>' : ''}
            ${keys ? `<div class="hint">${esc(keys)}</div>` : ''}</div>
          <button class="x" data-wmove="-1" data-id="${esc(e.id)}" aria-label="上移" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="x" data-wmove="1" data-id="${esc(e.id)}" aria-label="下移" ${i === entries.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="x" data-wdel="${esc(e.id)}" aria-label="删除这条世界书">×</button>
        </div>`;
      }).join('');
    },

    /* ---------------- 底部弹层 ---------------- */
    sheet(html, onMount) {
      $('sheetBody').innerHTML = html;
      // 取消按钮可能被上一次「强制更新」藏掉了，每次开新弹层都恢复
      const cancel = $('sheetCancel');
      if (cancel) cancel.hidden = false;
      $('sheet').hidden = false;
      if (onMount) onMount($('sheetBody'));
    },
    closeSheet() { $('sheet').hidden = true; },

  /**
   * 危险操作二次确认。
     *
     * 为什么不用原生 confirm：
     *   1. Android WebView 里 confirm 的样式完全不可控，看起来像网页弹框
     *   2. 原生 confirm 只能显示一行字，说不清「到底会删几条什么」
     *   3. 安卓上 confirm 可能被拦截（部分 WebView 配置里直接返回 false）
     *
     * 注意：index.html 里 .sheet 自带一个 #sheetCancel「取消」按钮，
     * 所以这里**不再重复添加**取消，只挂数据确认按钮，取消复用外面那个。
     *
     * @param {object} o
     *   o.title     标题
     *   o.text      说明文字
     *   o.preview   要删除的内容预览（HTML，可选）
     *   o.okText    确认按钮文字
     *   o.solid     是否用实心红（不可撤销的才用）
     *   o.onOk      确认回调
     */
    confirmDanger(o) {
      const btnCls = 'sheet-btn danger' + (o.solid ? ' danger-solid' : '');

      this.sheet(`
        <h4><span class="ef-eyebrow">${esc(o.eyebrow || 'CONFIRM')}</span>${esc(o.title || '确认')}</h4>
        ${o.text ? `<div class="confirm-text">${esc(o.text)}</div>` : ''}
        ${o.preview ? `<div class="confirm-preview">${o.preview}</div>` : ''}
        <button class="${btnCls}" data-c="ok">${esc(o.okText || '确定')}</button>
      `, (body) => {
        body.onclick = (e) => {
          const b = e.target.closest('[data-c]');
          if (!b || b.dataset.c !== 'ok') return;
          this.closeSheet();
          // 下一帧再执行，让弹层先收起来，避免回调里改 DOM 和关闭动画抢帧
          requestAnimationFrame(() => { if (o.onOk) o.onOk(); });
        };
      });
    },

    /* ---------------- 插件页 ---------------- */
    /**
     * 设置页那一行摘要。只报数，不报错 —— 出错去插件页看日志。
     * 没插件时也写清楚，别让「读取中…」一直挂着。
     */
    fillPluginSummary() {
      const el = $('pluginSummary');
      if (!el) return;
      const P = window.Plugins;
      if (!P || !P.list) { el.textContent = '插件运行时没加载'; return; }
      let list = [];
      try { list = P.list() || []; } catch (e) { list = []; }
      if (!list.length) { el.textContent = '还没装插件；内置示例会在插件页里出现'; return; }
      const live = list.filter((p) => p.enabled && p.ready).length;
      el.textContent = list.length + ' 个插件 · ' + live + ' 个运行中';
    },

    /**
     * 插件列表。
     * 每行一套：编号 + 名称/版本/来源 + 状态行 + 开关。
     * 点行本体进配置（有 configSchema 才可点），点 × 卸载。
     */
    renderPlugins() {
      const box = $('pluginList');
      if (!box) return;
      const P = window.Plugins;
      if (!P) {
        box.innerHTML = '<div class="hint">插件功能不可用：没找到插件运行时。</div>';
        this.renderPluginLog();
        return;
      }

      let list = [];
      try { list = P.list() || []; } catch (e) { list = []; }

      if (!list.length) {
        box.innerHTML = '<div class="hint">还没有装过插件。下面可以选一个 .zip 包装上，或者从内置示例开始玩。</div>';
        this.renderPluginLog();
        return;
      }

      box.innerHTML = list.map((p, i) => {
        const no = String(i + 1).padStart(3, '0');
        // 状态：ready → 运行中；有 enabled 但没 ready → 暂不可用（原因一行字）
        let stText = '未启用';
        if (p.state === 'error') stText = '加载失败';
        else if (p.enabled && p.ready) stText = '运行中';
        else if (p.enabled && !p.ready) stText = '暂不可用';
        const stCls = (p.enabled && p.ready) ? 'on' : (p.state === 'error' ? 'err' : '');
        const reason = (!p.enabled && p.reason && p.reason !== '未启用') ? p.reason
          : (p.enabled && !p.ready ? p.reason : '');
        const cat = p.category ? `<span class="ef-field">${esc(p.category.toUpperCase())}</span>` : '';
        const src = p.source === 'builtin' ? '内置' : '用户';
        const hasSchema = p.configSchema && Object.keys(p.configSchema).length > 0;

        return `
        <div class="plug-row${p.enabled ? ' on' : ''}" data-plug="${esc(p.id)}">
          <span class="mi-no ef-field">No.${no}</span>
          <div class="pr-main"${hasSchema ? ' data-plug-cfg="1" role="button" tabindex="0"' : ''}>
            <div class="pr-name">${esc(p.name)}${cat}</div>
            <div class="pr-sub">
              <span class="ef-field">v${esc(p.version)}</span>
              <span>${esc(src)}</span>
              ${p.enabled ? '' : ''}
            </div>
            ${reason ? `<div class="pr-reason">${esc(reason)}</div>` : ''}
            ${p.description ? `<div class="pr-desc">${esc(p.description)}</div>` : ''}
          </div>
          <div class="pr-side">
            <label class="sw-wrap" aria-label="${p.enabled ? '停用' : '启用'} ${esc(p.name)}">
              <input type="checkbox" class="sw" data-plug-toggle="1" ${p.enabled ? 'checked' : ''}>
            </label>
            <span class="pr-st ${stCls}">${esc(stText)}</span>
          </div>
          ${p.source === 'builtin'
            ? '<button class="x" disabled title="内置插件不能卸载，只能停用">×</button>'
            : `<button class="x" data-plug-del="1" aria-label="卸载 ${esc(p.name)}">×</button>`}
        </div>`;
      }).join('');

      this.renderPluginLog();
    },

    renderPluginLog() {
      const box = $('pluginLog');
      if (!box) return;
      const P = window.Plugins;
      if (!P || !P.logs) { box.innerHTML = ''; return; }
      let logs = [];
      try { logs = P.logs() || []; } catch (e) { logs = []; }
      if (!logs.length) {
        box.innerHTML = '<div class="hint">还没有日志。</div>';
        return;
      }
      box.innerHTML = logs.slice(-40).reverse().map(l => {
        const t = l.at ? new Date(l.at) : null;
        const hhmm = t ? String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0') : '';
        // 时间戳与正文之间要有可见分隔：窄体英文后直接接中文会黏成一坨
        return `<div class="plug-log lv-${esc(l.level)}"><span class="pl-time ef-field">${esc(hhmm)}</span><span class="pl-text">${esc(l.text)}</span></div>`;
      }).join('');
    },

    /** 插件配置表单。schema 由 plugin.json 的 configSchema 驱动。 */
    pluginConfigSheet(desc) {
      const schema = desc.configSchema || {};
      const cur = desc.settings || {};
      const rows = Object.keys(schema).map((key) => {
        const f = schema[key];
        const v = cur[key];
        const label = esc(f.label || key);
        if (f.type === 'boolean') {
          return `<label class="switch-row"><span>${label}</span>
            <input type="checkbox" class="sw" id="pc_${esc(key)}" ${v ? 'checked' : ''}></label>
            ${f.description ? `<div class="hint">${esc(f.description)}</div>` : ''}`;
        }
        if (f.type === 'textarea') {
          return `<label>${label}<textarea id="pc_${esc(key)}" rows="5">${esc(v == null ? '' : v)}</textarea></label>
            ${f.description ? `<div class="hint">${esc(f.description)}</div>` : ''}`;
        }
        if (f.type === 'select' && Array.isArray(f.options)) {
          const opts = f.options.map(o =>
            `<option value="${esc(o.value)}"${String(o.value) === String(v) ? ' selected' : ''}>${esc(o.label)}</option>`).join('');
          return `<label>${label}<select id="pc_${esc(key)}">${opts}</select></label>
            ${f.description ? `<div class="hint">${esc(f.description)}</div>` : ''}`;
        }
        const type = f.type === 'number' ? 'number' : (f.type === 'password' ? 'password' : 'text');
        const min = f.min != null ? ` min="${esc(f.min)}"` : '';
        const max = f.max != null ? ` max="${esc(f.max)}"` : '';
        const step = f.step != null ? ` step="${esc(f.step)}"` : '';
        const ph = f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : '';
        return `<label>${label}<input id="pc_${esc(key)}" type="${type}"${min}${max}${step}${ph} value="${esc(v == null ? '' : v)}"></label>
          ${f.description ? `<div class="hint">${esc(f.description)}</div>` : ''}`;
      }).join('');

      this.sheet(`
        <h4><span class="ef-eyebrow">CONFIG / ${esc(desc.id.toUpperCase())}</span>${esc(desc.name)}</h4>
        ${rows || '<div class="hint">这个插件没有可配置项。</div>'}
        <button class="btn-p" id="plugCfgOk" style="margin-top:12px">保存</button>
      `, () => {
        const ok = $('plugCfgOk');
        if (!ok) return;
        ok.onclick = () => {
          const patch = {};
          for (const key of Object.keys(schema)) {
            const el = $('pc_' + key);
            if (!el) continue;
            const f = schema[key];
            if (f.type === 'boolean') patch[key] = !!el.checked;
            else if (f.type === 'number') patch[key] = el.value === '' ? null : Number(el.value);
            else patch[key] = el.value;
          }
          // 保存失败必须说出来，并且**不关弹层** —— 关掉的话用户以为存上了，
          // 下次进来发现还是旧值，也看不到任何原因。
          try {
            Plugins.setConfig(desc.id, patch);
          } catch (e) {
            this.toast('保存失败：' + ((e && e.message) || e), 4000);
            return;
          }
          this.closeSheet();
          this.renderPlugins();
          this.toast('已保存');
        };
      });
    },
  };

  /* ---------------- 工具 ---------------- */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * 头像取值的唯一入口：合法 data:image 才用，否则退回占位图。
   * 渲染时还要再 esc 一次 —— 导入的数据不可信，别让引号跑出属性。
   */
  function safeAvatar(u, name) {
    const v = (window.Store && Store.sanitizeAvatar) ? Store.sanitizeAvatar(u) : '';
    return v || placeholderAvatar(name || '?');
  }

  function placeholderAvatar(name) {    const ch = (name || '?').trim().charAt(0) || '?';
    // 统一冷色调（靛蓝 → 紫 → 蓝绿），跟整体设计语言一致
    // Endfield 中性灰阶（去掉蓝紫）；字色 #EDEDED，在最浅的 #5C5C5C 上仍有 5.7:1
    const colors = ['#2E2E2E', '#3A3A3A', '#454542', '#4F4F4B', '#5C5C5C', '#353535'];
    let h = 0;
    for (let i = 0; i < (name || '').length; i++) h = (h * 31 + name.charCodeAt(i)) % 997;
    const bg = colors[h % colors.length];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">
      <rect width="96" height="96" fill="${bg}"/>
      <text x="48" y="48" font-size="44" fill="#EDEDED" text-anchor="middle"
        dominant-baseline="central" font-family="sans-serif">${esc(ch)}</text></svg>`;
    return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
  }

  /** display 正则：只在渲染前改写，不动存储。engine 没加载时原样返回。 */
  function dispText(t, side) {
    const s = t == null ? '' : String(t);
    if (window.Engine && Engine.applyRegex) return Engine.applyRegex(s, 'display', side || null);
    return s;
  }

  // sModel 的思考模型联动只绑一次；重复进设置页不能叠加监听
  let modelPenaltyBound = false;

  /**
   * 后端档案下拉：把已存的后端列出来，并尽量高亮「当前填的这组」。
   * 判断靠 baseUrl + model 两个字段 —— 同一组里 Key 换了也算同一组。
   */
  let profilesBound = false;
  function renderProfilePick() {
    const sel = $('sProfilePick');
    if (!sel) return;
    const list = Store.settings.profiles || [];
    sel.innerHTML = '<option value="">（未选择）</option>' +
      list.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    const baseUrl = ($('sBase').value || '').trim() || 'https://api.deepseek.com';
    const model = ($('sModel').value || '').trim() || 'deepseek-flash';
    const cur = list.find(p => p.baseUrl === baseUrl && p.model === model);
    sel.value = cur ? cur.id : '';
  }

  function syncThinkingPenalty() {
    const thinking = /reasoner|pro/i.test($('sModel').value.trim());
    for (const id of ['sFreqPen', 'sPresPen']) {
      $(id).disabled = thinking;
      $(id).style.opacity = thinking ? '0.45' : '';
    }
  }

  function msgHtml(m, i, char) {
    if (m.role === 'sys') {
      return `<div class="msg sys"><div class="bubble">${esc(m.content)}</div></div>`;
    }
    const isUser = m.role === 'user';
    const name = isUser ? Store.settings.userName : (char ? char.name : 'AI');
    const av = isUser ? '' : safeAvatar(char && char.avatar, name);
    // 多候选：只在 AI 气泡、且候选多于一条时出现 ‹ 2/3 ›
    const swipes = Array.isArray(m.swipes) ? m.swipes : [];
    const nav = (!isUser && swipes.length > 1)
      ? `<div class="swipe-nav">
          <button class="sw-b" data-swdir="-1"${(m.swipeIdx || 0) <= 0 ? ' disabled' : ''} aria-label="上一条候选">‹</button>
          <span class="sw-n">${(m.swipeIdx || 0) + 1}/${swipes.length}</span>
          <button class="sw-b" data-swdir="1"${(m.swipeIdx || 0) >= swipes.length - 1 ? ' disabled' : ''} aria-label="下一条候选">›</button>
        </div>`
      : '';
    // 思考型模型会带回推理过程：默认折叠，点开才看，别让它把正文顶下去
    const think = (!isUser && m.reasoning)
      ? `<details class="think"><summary>思考过程</summary><pre>${esc(m.reasoning)}</pre></details>`
      : '';
    return `<div class="msg ${isUser ? 'user' : 'ai'}" data-i="${i}">
      ${isUser ? '' : `<img class="av" src="${esc(av)}" alt="">`}
      ${think}
      <div class="bubble">${esc(dispText(m.content, m.role === 'user' ? 'user' : 'ai'))}</div>
      ${nav}
    </div>`;
  }

  /**
   * 备选开场白追加一行（textarea + 删掉）。
   * 用逐行增删而不是整表重绘：重绘会把用户正在输入的内容（还没保存的）冲掉。
   */
  function addAltGreetRow(text) {
    const list = $('altGreetList');
    if (!list) return null;
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;align-items:flex-start;margin-bottom:8px';
    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.placeholder = '另一句开场白（换个时间、场景或心情）';
    ta.value = text == null ? '' : String(text);
    ta.style.flex = '1';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn-s';
    del.textContent = '删掉';
    del.addEventListener('click', () => row.remove());
    row.appendChild(ta);
    row.appendChild(del);
    list.appendChild(row);
    return row;
  }

  window.UI = UI;
  window.esc = esc;
  window.placeholderAvatar = placeholderAvatar;
  window.msgHtml = msgHtml;
})();
