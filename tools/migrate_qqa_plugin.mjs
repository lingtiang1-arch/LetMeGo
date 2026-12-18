#!/usr/bin/env node
/* ==========================================================================
 * migrate_qqa_plugin.mjs —— QQ Agent 插件包 → LetMeGo 插件包
 * --------------------------------------------------------------------------
 * QQ Agent 是 Electron + Node 的宿主，LetMeGo 是浏览器/Android WebView 的宿主。
 * 两边插件清单结构相似但不是一回事，这个脚本做「能机械搬的部分」，搬不了的
 * 全部打出来，绝不静默丢。
 *
 * 用法：
 *   node tools/migrate_qqa_plugin.mjs <QQA插件目录> [输出目录]
 *   node tools/migrate_qqa_plugin.mjs "C:\...\qq agent\resources\app\plugins\token-saver"
 *   node tools/migrate_qqa_plugin.mjs "C:\...\plugins" --all --out=dist
 *
 * 设计取舍：
 *   - 只做**结构转换**，不尝试把 ESM import Node 内置模块的代码改成浏览器可跑。
 *     那是改写逻辑，脚本猜不准，宁可标 TODO 让人看。
 *   - 转换结果分成「已转换」「需要手工处理」「无法迁移」三档，输出到 report。
 *   - 目标内核只认五个钩子（plugin.js 的 HOOKS），QQ Agent 的钩子名不在其中
 *     的一律进「需要手工处理」。
 * ========================================================================== */

import fs from 'node:fs';
import path from 'node:path';

/* ---------------------------------------------------------------- 映射表 */

/**
 * QQ Agent 能力名 → LetMeGo 能力名。
 * 右侧为 null 表示「这个能力在 LetMeGo 没有对应物」，属于无法迁移。
 * 右侧为字符串表示可以直接改名。
 */
const CAPABILITY_MAP = {
  // 请求参数变换：QQ Agent 用它改 tools / 温度之类，LetMeGo 里对应 llm.request
  'llm.request-params': null, // llm.request 钩子能做，但语义不同，见注记

  // 消息进入会话前的拦截：LetMeGo 没有「会话之前」这个概念
  'message.keyword-reply': null,
  'message.owner-check': null,
  'message.poke-gate': null,
  'message.gate': null,

  // 指令 / 命令派发：QQ Agent 的 command-gateway 体系
  'command.dispatch': null,
  'command.mute': null,
  'command.unmute': null,
  'command.whole-mute': null,
  'command.whole-unmute': null,
  'command.pause': null,
  'command.resume': null,
  'command.dice': null,
  'command.rps': null,

  // 主动调模型：LetMeGo 插件不允许自己发请求（本地优先、省流量）
  'ai.ask': null,

  // 联网搜索：同上，需要能力声明后由宿主代劳；当前内核未提供
  'search.web': null,

  // 会话控制 / 定时任务 / 表情 / 人设 / 审核：都是 QQ 群场景专属
  'session.control': null,
  'schedule.cron': null,
  'sticker.pick': null,
  'persona.apply': null,
  'moderation.check': null,

  // 其他插件自定义能力（如 currency.v1 / rapport.v1 / cleanup.brief），
  // 名字本身合法，原样保留即可，由插件自己协商
};

/**
 * QQ Agent 代码里的钩子名 → LetMeGo 的五个钩子。
 * 键是 QQ Agent orchestrator.js / manager.js 里的 runHook 名字。
 * 右侧 null = LetMeGo 没有对应时机。
 */
const HOOK_MAP = {
  'before-llm-messages': 'llm.request',      // 改历史消息 → 改请求体
  'before-llm-request': 'llm.request',
  'after-llm-response': 'stream.chunk',      // 拿到模型输出后 → 流式分片钩子
  'after-tool': 'llm.request',               // 截断工具结果 → 也只能在请求体层面做
  'before-send': 'message.beforeSave',       // 发送前 → 落库前
  'after-send': null,                        // LetMeGo 没有「已发出」钩子
  'on-message': null,                        // 没有消息入口钩子（没有群消息概念）
  'before-session': null,
  'after-session': null,
  'on-load': null,                           // 用 setup(api) 代替
  'on-unload': null,                         // 用 api.onCleanup 代替（内核暂无）
};

/** 清单字段：QQA 有、LetMeGo 不认的，直接列出来提示。 */
const DROPPED_FIELDS = {
  entry: 'LetMeGo 固定读 index.js，不需要 entry 字段',
  permissions: 'LetMeGo 用 capabilities 表达权限，permissions 字段忽略',
  intercept: 'LetMeGo 没有拦截链机制',
  settingsUi: 'LetMeGo 用 configSchema 自动生成表单，不支持外挂 settings-ui.js',
  // prompt 不在这里：上面有专门的转换分支，放进这张表会重复报两遍且自相矛盾
};

/* ---------------------------------------------------------------- 工具 */

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function warn(list, level, text) {
  list.push({ level, text });
}

/* ---------------------------------------------------------------- 转换 */

/**
 * 转换一份 QQ Agent 清单。
 * @returns {{manifest: object, notes: Array, blocking: Array}}
 */
function convertManifest(src, dirName) {
  const notes = [];      // 需要手工处理，但不阻塞
  const blocking = [];   // 无法迁移

  const out = {};

  /* ---- id ---- */
  out.id = typeof src.id === 'string' && src.id.trim() ? src.id.trim() : dirName;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(out.id)) {
    warn(blocking, 'error', `id「${out.id}」不符合 LetMeGo 的 /^[a-z0-9][a-z0-9._-]*$/i，请手工改名`);
  }

  /* ---- 直接搬 ---- */
  for (const k of ['name', 'version', 'description', 'author']) {
    if (src[k] != null) out[k] = src[k];
  }

  /* ---- apiVersion ---- */
  out.apiVersion = 1; // LetMeGo 只有 v1
  if (src.apiVersion != null && src.apiVersion !== 1) {
    warn(notes, 'warn', `QQA 清单 apiVersion=${src.apiVersion}，LetMeGo 只有 v1，已固化为 1（语义可能不同，请看插件逻辑）`);
  }

  /* ---- category ---- */
  const VALID = ['model', 'message', 'knowledge', 'media', 'utility', 'fun', 'query'];
  if (VALID.includes(src.category)) {
    out.category = src.category;
  } else {
    out.category = 'utility';
    warn(notes, 'warn', `category「${src.category}」不在 LetMeGo 七类里，回落为 utility（可改：${VALID.join(' / ')}）`);
  }

  /* ---- enabledByDefault ---- */
  out.enabledByDefault = src.enabledByDefault !== false;

  /* ---- capabilities ---- */
  const caps = [];
  if (Array.isArray(src.capabilities)) {
    for (const c of src.capabilities) {
      if (Object.prototype.hasOwnProperty.call(CAPABILITY_MAP, c)) {
        const mapped = CAPABILITY_MAP[c];
        if (mapped === null) {
          warn(blocking, 'error', `能力「${c}」在 LetMeGo 没有对应物（依赖 ${describeCap(c)}），这个插件功能无法完整迁移`);
        } else {
          caps.push(mapped);
        }
      } else if (/^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/.test(c)) {
        caps.push(c); // 名字合法且是插件自定义的，原样保留
      } else {
        warn(blocking, 'error', `能力名「${c}」不合法（必须是 a.b 形式），无法迁移`);
      }
    }
  }
  out.capabilities = caps;

  /* ---- requires → 依赖的插件 id ---- */
  if (Array.isArray(src.requires) && src.requires.length) {
    // QQA 的 requires 写的是能力名，不是插件 id，这里没法自动换算
    warn(blocking, 'error', `requires=[${src.requires.join(', ')}] 是 QQA 的能力名依赖，LetMeGo 的 requires 要求写插件 id，无法自动换算`);
    out.requires = [];
  } else {
    out.requires = [];
  }

  /* ---- settings / configSchema ---- */
  if (src.settings && typeof src.settings === 'object') {
    out.settings = src.settings;
  } else {
    out.settings = {};
  }

  if (src.configSchema && typeof src.configSchema === 'object') {
    const schema = {};
    for (const [key, def] of Object.entries(src.configSchema)) {
      if (!def || typeof def !== 'object') continue;
      const item = {};
      // QQA 用 title，LetMeGo 用 label
      if (def.title != null) item.label = def.title;
      if (def.label != null) item.label = def.label;
      if (def.description != null) item.description = def.description;

      let type = def.type || 'string';
      if (type === 'internal') {
        // QQA 的 internal 表示「不在通用表单里编辑」，LetMeGo 没有这个概念
        warn(notes, 'warn', `configSchema.${key} 的类型是 internal（QQA 用它挂外挂设置界面），LetMeGo 会当普通文本处理`);
        type = 'text';
      }
      if (type === 'select') {
        if (Array.isArray(def.options)) {
          item.type = 'text';
          item.description = (item.description || '') +
            (item.description ? ' ' : '') + `可选：${def.options.join(' / ')}`;
          warn(notes, 'warn', `configSchema.${key} 是 select，LetMeGo 表单没有下拉框，已转成文本字段并在说明里列出选项`);
        } else {
          item.type = 'text';
        }
      } else {
        item.type = ['string', 'text', 'number', 'boolean'].includes(type) ? type : 'text';
      }
      if (def.min != null) item.min = def.min;
      if (def.max != null) item.max = def.max;
      schema[key] = item;
    }
    out.configSchema = schema;
  }

  /* ---- prompt ---- */
  if (src.prompt) {
    if (typeof src.prompt === 'string') {
      out.prompt = { sections: [{ text: src.prompt, priority: 50 }] };
      warn(notes, 'info', '清单的 prompt 字符串已转成 prompt.sections（但你还需要在 index.js 里让钩子返回它，见下）');
    } else {
      warn(notes, 'warn', '清单的 prompt 是对象结构，QQA 与 LetMeGo 语义不同，未自动转换，请手工处理');
    }
  }

  /* ---- 不认的字段 ---- */
  for (const [k, why] of Object.entries(DROPPED_FIELDS)) {
    if (src[k] != null) warn(notes, 'warn', `字段「${k}」已丢弃：${why}`);
  }

  return { manifest: out, notes, blocking };
}

function describeCap(c) {
  const m = {
    'llm.request-params': '改模型请求参数的挂载点',
    'message.keyword-reply': '会话创建前的消息拦截',
    'command.dispatch': '指令派发链',
    'ai.ask': '插件主动请求模型',
    'search.web': '联网搜索',
    'session.control': '会话生命周期控制',
  };
  return m[c] || 'QQ 群场景专属能力';
}

/**
 * 扫描 index.js 里用到的钩子名，映射到 LetMeGo 的五个钩子。
 * 只做字符串级扫描，不是真正的 AST 解析 —— 够用且不会误报太多。
 */
function scanEntry(code) {
  const used = new Set();
  const re = /runHook\s*\(\s*['"]([a-z][a-z0-9-]*)['"]/g;
  let m;
  while ((m = re.exec(code))) used.add(m[1]);

  const mapped = {};
  const unmapped = [];
  for (const h of used) {
    if (Object.prototype.hasOwnProperty.call(HOOK_MAP, h)) {
      const t = HOOK_MAP[h];
      if (t === null) unmapped.push(h);
      else mapped[h] = t;
    } else {
      unmapped.push(h);
    }
  }

  const nodeImports = [];
  const impRe = /import\s+[^;]*?from\s+['"]([^'"]+)['"]/g;
  while ((m = impRe.exec(code))) {
    if (m[1].startsWith('node:') || m[1].startsWith('fs') || m[1].startsWith('path')) nodeImports.push(m[1]);
  }

  const hasMaybeDynamicImport = /\bimport\s*\(/.test(code);

  return { used: [...used], mapped, unmapped, nodeImports, hasMaybeDynamicImport };
}

/* ---------------------------------------------------------------- 入口 */

function main() {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    console.log(`用法：
  node tools/migrate_qqa_plugin.mjs <QQA插件目录> [--out=输出目录]
  node tools/migrate_qqa_plugin.mjs <plugins根目录> --all [--out=输出目录]

把 QQ Agent 插件清单转成 LetMeGo 格式，并把搬不了的东西全部列出来。`);
    process.exit(0);
  }

  const srcArg = args[0];
  const all = args.includes('--all');
  const outFlag = args.find((a) => a.startsWith('--out='));
  const outRoot = outFlag ? outFlag.slice('--out='.length) : null;

  const srcRoot = path.resolve(srcArg);
  if (!fs.existsSync(srcRoot)) {
    console.error(`找不到目录：${srcRoot}`);
    process.exit(2);
  }

  // 收集待处理的插件目录
  let dirs;
  if (all) {
    dirs = fs.readdirSync(srcRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(srcRoot, d.name))
      .filter((d) => fs.existsSync(path.join(d, 'plugin.json')));
  } else {
    dirs = [srcRoot];
  }

  if (!dirs.length) {
    console.error('没找到任何含 plugin.json 的目录');
    process.exit(2);
  }

  const reports = [];

  for (const dir of dirs) {
    const mfPath = path.join(dir, 'plugin.json');
    if (!fs.existsSync(mfPath)) {
      console.log(`跳过（没有 plugin.json）：${dir}`);
      continue;
    }
    let raw;
    try {
      raw = readJson(mfPath);
    } catch (e) {
      console.log(`\n=== ${path.basename(dir)} ===`);
      console.log(`  无法迁移：plugin.json 不是合法 JSON（${e.message}）`);
      continue;
    }

    const { manifest, notes, blocking } = convertManifest(raw, path.basename(dir));

    let entryScan = null;
    const entryPath = path.join(dir, raw.entry || 'index.js');
    let code = null;
    if (fs.existsSync(entryPath)) {
      code = fs.readFileSync(entryPath, 'utf8');
      entryScan = scanEntry(code);
    } else {
      warn(blocking, 'error', `找不到入口文件 ${path.basename(entryPath)}`);
    }

    if (entryScan) {
      if (entryScan.nodeImports.length) {
        warn(blocking, 'error',
          `入口文件依赖 Node 内置模块：${[...new Set(entryScan.nodeImports)].join(', ')}。LetMeGo 跑在浏览器里，没有 fs/path，必须改写`);
      }
      for (const h of entryScan.unmapped) {
        warn(blocking, 'error', `钩子「${h}」在 LetMeGo 没有对应时机，依赖它的逻辑无法迁移`);
      }
      if (entryScan.hasMaybeDynamicImport) {
        warn(notes, 'warn', '入口文件里有动态 import()，LetMeGo 的 new Function 环境里不可用，需要改写');
      }
      if (/^\s*(import|export)\s/m.test(code)) {
        warn(blocking, 'error', '入口文件是 ESM（import/export）。LetMeGo 用 new Function 求值，必须改成 CommonJS 的 module.exports 写法');
      }
    }

    const report = {
      dir,
      id: manifest.id,
      manifest,
      notes,
      blocking,
      entryScan,
      ok: blocking.length === 0,
    };
    reports.push(report);

    /* ---- 打印 ---- */
    console.log(`\n=== ${path.basename(dir)} ===`);
    console.log(`  id: ${manifest.id}`);
    if (report.ok) {
      console.log('  结论：可以机械迁移（勾子/依赖都对齐了）');
    } else {
      console.log('  结论：无法完整迁移，见下方 error');
    }
    for (const n of report.notes) console.log(`  [${n.level}] ${n.text}`);
    for (const b of report.blocking) console.log(`  [${b.level}] ${b.text}`);

    if (entryScan && Object.keys(entryScan.mapped).length) {
      console.log('  钩子映射：');
      for (const [from, to] of Object.entries(entryScan.mapped)) {
        console.log(`    ${from} → ${to}`);
      }
    }

    /* ---- 落盘 ---- */
    if (outRoot) {
      const dest = path.join(path.resolve(outRoot), manifest.id);
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

      // 入口文件：能直接用的复制，不能用的复制成 index.js.TODO 并附说明
      if (code != null) {
        if (report.ok) {
          fs.writeFileSync(path.join(dest, 'index.js'), code, 'utf8');
        } else {
          fs.writeFileSync(path.join(dest, 'index.js.TODO'), code, 'utf8');
        }
      }

      const md = [
        `# 迁移报告：${manifest.id}`,
        '',
        `来源：\`${dir}\``,
        `结论：**${report.ok ? '可以机械迁移' : '无法完整迁移'}**`,
        '',
        '## 待办',
        '',
        ...(report.ok && !report.notes.length ? ['无。'] : [
          ...report.blocking.map((b) => `- [ ] (阻塞) ${b.text}`),
          ...report.notes.map((n) => `- [ ] (${n.level}) ${n.text}`),
        ]),
        '',
        '## 钩子映射',
        '',
        entryScan && Object.keys(entryScan.mapped).length
          ? Object.entries(entryScan.mapped).map(([f, t]) => `- \`${f}\` → \`${t}\``).join('\n')
          : '（入口文件里没有识别到 runHook 调用）',
        '',
        '## LetMeGo 插件形态提醒',
        '',
        '```js',
        '// index.js 必须是 CommonJS 形态，由 new Function 求值',
        'module.exports = {',
        '  setup(api) {',
        '    api.log("已启动");',
        '    api.on("prompt.sections", function (payload) {',
        '      return { sections: [{ id: "p", text: "注入的文字", priority: 50 }] };',
        '    });',
        '  }',
        '};',
        '```',
        '',
        '可用钩子只有五个：`prompt.sections`、`llm.request`、`stream.chunk`、`message.beforeSave`、`ui.panel`。',
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(dest, 'MIGRATION.md'), md, 'utf8');
      console.log(`  已写入：${dest}`);
    }
  }

  /* ---- 汇总 ---- */
  const okCount = reports.filter((r) => r.ok).length;
  const badCount = reports.length - okCount;
  console.log('\n' + '='.repeat(56));
  console.log(`共 ${reports.length} 个插件：${okCount} 个可机械迁移，${badCount} 个需要人工改写`);
  if (badCount) {
    console.log('\n需要人工改写的：');
    for (const r of reports.filter((x) => !x.ok)) {
      const n = r.blocking.length;
      console.log(`  - ${r.id}（${n} 条阻塞项）`);
    }
  }
  process.exit(badCount ? 1 : 0);
}

main();
