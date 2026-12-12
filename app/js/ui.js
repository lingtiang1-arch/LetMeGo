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
      const EB = { home: 'TERMINAL', chat: 'COMM LINK', char: 'OPERATOR FILE', set: 'SYSTEM', mem: 'MEMORY BANK' };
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
      const msgCount = (ch) => ch ? ch.messages.filter(m => m.role !== 'sys').length : 0;

      charList.innerHTML = chars.map((c, i) => {
        const ch = chats.find(x => x.charId === c.id);
        return `
        <div class="item" data-char="${c.id}" style="--i:${Math.min(i, 12)}">
          <img class="avatar" src="${c.avatar || placeholderAvatar(c.name)}" alt="">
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
        const last = ch.messages.filter(m => m.role !== 'sys').slice(-1)[0];
        const preview = last ? (last.role === 'user' ? '我：' : '') + last.content : '（还没开始）';
        return `
        <div class="item" data-chat="${ch.id}" style="--i:${Math.min(i, 12)}">
          <img class="avatar" src="${c.avatar || placeholderAvatar(c.name)}" alt="">
          <div class="meta">
            <div class="rec ef-field"><span class="no">${no(i)}</span><span>${fmtDate(ch.updated || (last && last.ts))}</span><span class="count">${pad(msgCount(ch))} MSG</span></div>
            <div class="name">${esc(c.name)}</div>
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
    },

    /* ---------------- 聊天页 ---------------- */
    renderChat(chat, char) {
      this.currentChat = chat;
      this.currentChar = char;

      // 顶部角色胶囊
      const av = $('chatAvatar');
      if (av) av.src = char.avatar || placeholderAvatar(char.name);
      const who = $('chatWho');
      if (who) who.textContent = char.name;

      const box = $('msgList');
      box.innerHTML = chat.messages.map((m, i) => msgHtml(m, i, char)).join('');
      this.scrollBottom(true);
    },

    appendMessage(m, char) {
      const box = $('msgList');
      const i = box.children.length;
      box.insertAdjacentHTML('beforeend', msgHtml(m, i, char));
      // 发消息时用平滑滚动，只滚一次，观感好
      this.scrollBottom(false);
    },

    updateLastBubble(text) {
      const box = $('msgList');
      const last = box.lastElementChild;
      if (!last) return;
      const b = last.querySelector('.bubble');
      if (b) {
        b.textContent = text;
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
      $('charAvatar').src = char.avatar || placeholderAvatar(char.name);
    },

    readCharForm() {
      return {
        name: $('fName').value.trim() || '未命名角色',
        desc: $('fDesc').value.trim(),
        first: $('fFirst').value.trim(),
        example: $('fExample').value.trim(),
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

      $('sKey').value = s.apiKey || '';
      $('sBase').value = s.baseUrl || '';
      $('sModel').value = s.model || '';
      $('sUserName').value = s.userName || '';
      $('sUserPersona').value = s.userPersona || '';
      $('sMemOn').checked = !!s.memOn;
      $('sMemEvery').value = s.memEvery || 30;
      $('sTemp').value = s.temp || 1.1;
      $('sMaxTok').value = s.maxTok || 1000;
      $('tempLabel').textContent = (s.temp || 1.1).toFixed(1);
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
        <div class="mem-item" data-mem="${m.id}">
          <span class="mi-no ef-field">No.${String(i + 1).padStart(3, '0')}</span>
          <div class="t">${esc(m.text)}</div>
          <button class="x" data-del="${m.id}" aria-label="删除这条记忆">×</button>
        </div>`).join('');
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
  };

  /* ---------------- 工具 ---------------- */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function placeholderAvatar(name) {
    const ch = (name || '?').trim().charAt(0) || '?';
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

  function msgHtml(m, i, char) {
    if (m.role === 'sys') {
      return `<div class="msg sys"><div class="bubble">${esc(m.content)}</div></div>`;
    }
    const isUser = m.role === 'user';
    const name = isUser ? Store.settings.userName : (char ? char.name : 'AI');
    const av = isUser ? '' : (char && char.avatar ? char.avatar : placeholderAvatar(name));
    return `<div class="msg ${isUser ? 'user' : 'ai'}" data-i="${i}">
      ${isUser ? '' : `<img class="av" src="${av}" alt="">`}
      <div class="bubble">${esc(m.content)}</div>
    </div>`;
  }

  window.UI = UI;
  window.esc = esc;
  window.placeholderAvatar = placeholderAvatar;
  window.msgHtml = msgHtml;
})();
