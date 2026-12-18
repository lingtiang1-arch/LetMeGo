/* cards.js — 角色卡：PNG 解析 / 标准格式导入导出 */
(function () {

  /* ---------------- PNG 分块解析 ---------------- */
  function readPngTextChunks(buffer) {
    const v = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    // PNG 签名 8 字节
    if (bytes.length < 8) return {};
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null;

    const out = {};
    let off = 8;
    const len = bytes.length;
    const utf8 = new TextDecoder('utf-8');

    while (off + 8 <= len) {
      const clen = v.getUint32(off);
      off += 4;
      const type = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
      off += 4;
      if (off + clen > len) break;
      const data = bytes.subarray(off, off + clen);

      if (type === 'tEXt') {
        // keyword\0text
        const z = data.indexOf(0);
        if (z > 0) {
          const kw = utf8.decode(data.subarray(0, z));
          const txt = utf8.decode(data.subarray(z + 1));
          out[kw] = txt;
        }
      } else if (type === 'iTXt') {
        // keyword\0 compressFlag compressMethod langTag\0 translated\0 text
        const z = data.indexOf(0);
        if (z > 0) {
          const kw = utf8.decode(data.subarray(0, z));
          let p = z + 1;
          const compFlag = data[p]; p += 1;
          p += 1; // compMethod
          const z2 = data.indexOf(0, p); // language tag
          const langTag = utf8.decode(data.subarray(p, z2));
          p = z2 + 1;
          const z3 = data.indexOf(0, p); // translated keyword
          p = z3 + 1;
          if (compFlag === 0) {
            out[kw] = utf8.decode(data.subarray(p));
          }
        }
      } else if (type === 'IDAT') {
        // 图片数据开始后不再有文本块，可提前结束
        break;
      }
      off += clen + 4; // 跳过数据 + CRC
    }
    return out;
  }

  function b64ToUtf8(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  /* ---------------- 角色卡 → 内部角色 ---------------- */
  // 支持：V2 规范 (chara/chara_card_v2)、V3、以及裸 JSON
  function normalizeCard(obj) {
    // V2/V3 把真实数据放在 obj.data
    let d = obj;
    if (obj.spec && obj.data) d = obj.data;
    else if (obj.data && (obj.data.name || obj.data.description)) d = obj.data;

    const pick = (...ks) => {
      for (const k of ks) {
        if (d[k] !== undefined && d[k] !== null && String(d[k]).trim() !== '') return String(d[k]);
      }
      return '';
    };
    // 数组字段（alternate_greetings）：过滤空串，缺字段就是空数组
    const pickList = (k) => {
      const v = d[k];
      if (!Array.isArray(v)) return [];
      return v.map(x => (x === null || x === undefined ? '' : String(x)))
        .filter(s => s.trim() !== '');
    };

    const card = {
      name: pick('name', 'char_name') || '未命名角色',
      desc: pick('description', 'char_persona', 'personality', 'desc'),
      first: pick('first_mes', 'first_message', 'greeting', 'char_greeting'),
      example: pick('mes_example', 'example_dialogue', 'char_example'),
      scenario: pick('scenario', 'world_scenario'),
      personality: pick('personality', 'char_persona'),
      system_prompt: pick('system_prompt', 'system'),
      post_history_instructions: pick('post_history_instructions', 'post_history'),
      alternate_greetings: pickList('alternate_greetings'),
    };
    // 开场白要在界面上直接显示，没法等引擎替换，导入时就展开 {{char}} / {{user}}
    //  shortcut: 导入时按当时的用户名定型，之后改用户名不会回溯重算；
    //            若要支持改名后自动更新，需在 ui.js 渲染历史时再调 Engine.replaceMacros
    card.first = expandMacros(card.first, card.name);
    card.alternate_greetings = card.alternate_greetings.map(t => expandMacros(t, card.name));

    // 卡里自带的世界书（character_book）：先原样挂上，由 app 层转成世界书条目后删掉这个字段
    if (d.character_book && Array.isArray(d.character_book.entries) && d.character_book.entries.length) {
      card._characterBook = d.character_book;
    }
    return card;
  }

  /** 从 PNG 文件读出角色卡，失败返回 null */
  async function importPng(file) {
    const buf = await file.arrayBuffer();
    const chunks = readPngTextChunks(buf);
    if (!chunks) throw new Error('这不是有效的 PNG 文件');

    for (const key of ['chara', 'ccv3', 'character', 'card']) {
      if (chunks[key]) {
        try {
          const json = JSON.parse(b64ToUtf8(chunks[key]));
          const c = normalizeCard(json);
          if (c.name || c.desc) return c;
        } catch (e) { /* 试下一个 key */ }
      }
    }
    // 有些卡把 JSON 直接明文放在 tEXt 里
    for (const key of Object.keys(chunks)) {
      const val = chunks[key].trim();
      if (val.startsWith('{')) {
        try {
          const c = normalizeCard(JSON.parse(val));
          if (c.name || c.desc) return c;
        } catch (e) {}
      }
    }
    throw new Error('这张 PNG 里没有找到角色卡数据');
  }

  /** 导入 JSON 角色卡文件 */
  async function importJson(file) {
    // 挡住把几十 MB 的文本塞进来解析：卡再大也用不到这么大
    if (file && file.size > 32 * 1024 * 1024) throw new Error('文件太大（超过 32MB），不像角色卡');
    const text = await file.text();
    const obj = JSON.parse(text);
    // 也可能是完整导出
    if (obj.characters) return { bundle: obj };
    return normalizeCard(obj);
  }

  /** 文件 → 角色（自动判断 PNG / JSON）
   *  安卓文件选择器返回的文件名常常没有扩展名（如 "image:1234"）、type 也可能为空，
   *  所以按文件头字节判断，不只看扩展名。 */
  async function importFile(file) {
    let head = new Uint8Array(0);
    try { head = new Uint8Array(await file.slice(0, 12).arrayBuffer()); } catch (e) {}
    const sig = (arr) => arr.every((v, i) => head[i] === v);
    const pngMagic = sig([0x89, 0x50, 0x4E, 0x47]);
    const otherImage = sig([0xFF, 0xD8, 0xFF]) ||                                  // JPEG
      (sig([0x52, 0x49, 0x46, 0x46]) && head[8] === 0x57 && head[9] === 0x45) ||  // WEBP
      sig([0x47, 0x49, 0x46]);                                                     // GIF
    const isPng = pngMagic || /\.png$/i.test(file.name) || file.type === 'image/png';
    if (isPng) {
      // 先试角色卡，失败就当作纯头像
      try {
        const card = await importPng(file);
        card._fromPng = file;
        return card;
      } catch (e) {
        return { _plainImage: file };
      }
    }
    if (otherImage || /^image\//.test(file.type || '')) return { _plainImage: file };
    try {
      return await importJson(file);
    } catch (e) {
      throw new Error('无法识别这个文件：请选择 PNG 角色卡、JSON 角色卡或备份文件');
    }
  }

  /* ---------------- 宏替换（与 engine.js 的 replaceMacros 同一套规则） ---------------- */
  function expandMacros(text, charName) {
    if (!text) return '';
    const userName = (typeof Store !== 'undefined' && Store.settings && Store.settings.userName) || '你';
    // 引擎已加载时优先用它，保证导入和发送时用同一套规则
    if (typeof Engine !== 'undefined' && typeof Engine.replaceMacros === 'function') {
      return Engine.replaceMacros(text, charName, userName);
    }
    return String(text)
      .replace(/\{\{\s*char\s*\}\}/gi, charName || '角色')
      .replace(/\{\{\s*user\s*\}\}/gi, userName);
  }

  /** 内部角色 → V2 卡 JSON */
  function toV2(char) {
    return {
      spec: 'chara_card_v2',
      spec_version: '2.0',
      data: {
        name: char.name,
        description: char.desc || '',
        personality: char.personality || char.desc || '',
        scenario: char.scenario || '',
        first_mes: char.first || '',
        mes_example: char.example || '',
        creator_notes: '',
        system_prompt: char.system_prompt || '',
        post_history_instructions: char.post_history_instructions || '',
        alternate_greetings: Array.isArray(char.alternate_greetings) ? char.alternate_greetings.slice() : [],
        tags: [],
        creator: '',
        character_version: '1.0',
        extensions: {},
      },
    };
  }

  /**
   * 把图片文件转成 dataURL 供头像用。返回 Promise<dataURL>（缩放后转 jpeg）。
   *
   * 为什么不用 URL.createObjectURL：APK 里页面挂在自造的 https 源上，
   * 原生层会拦子资源请求，blob: 会被当成 assets 路径去读而 404，
   * 表现就是选完图立刻「图片读取失败」。FileReader 直接把字节读成 dataURL，
   * 全程不产生网络/子资源请求，WebView 之外（普通浏览器）行为也一致。
   */
  function fileToDataUrl(file, maxSize = 320) {
    return new Promise((resolve, reject) => {
      if (!file) { reject(new Error('没有选中文件')); return; }
      const fr = new FileReader();
      fr.onerror = () => reject(new Error('图片读取失败'));
      fr.onload = () => {
        const img = new Image();
        img.onload = () => {
          try {
            const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
            const w = Math.round(img.width * scale) || 1;
            const h = Math.round(img.height * scale) || 1;
            const cv = document.createElement('canvas');
            cv.width = w; cv.height = h;
            cv.getContext('2d').drawImage(img, 0, 0, w, h);
            resolve(cv.toDataURL('image/jpeg', 0.86));
          } catch (e) {
            reject(new Error('图片读取失败'));
          }
        };
        img.onerror = () => reject(new Error('图片读取失败'));
        img.src = String(fr.result || '');
      };
      fr.readAsDataURL(file);
    });
  }

  window.Cards = { importFile, importPng, importJson, toV2, normalizeCard, fileToDataUrl };
})();
