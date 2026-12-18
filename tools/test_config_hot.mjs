/**
 * 配置热更新测试：同一进程内改完配置，下一句就必须生效。
 *
 * 背景（1.30 验收发现）：把 position 从 end 改成 beforeRules，点保存，
 * 重开弹层确认已落盘，但发消息顺序不变；杀进程重启才生效。
 *
 * 根因不在 setConfig，而在 applyConfigAndEnable：
 *     rec.manifest.settings = merged;   // 换掉了对象引用
 * 而 makeApi 里 api.config 直接指向装载时的那个对象。refreshActivation 每次被调
 * （setEnabled、依赖变化、卸载别人……）都会重建 settings，插件手里就永远握着旧对象。
 *
 * 这个测试锁住三件事：
 *   1. 同一进程内 setConfig 后，插件钩子立刻读到新值
 *   2. 中间穿插 refresh() / setEnabled 也不掉链子（引用不能换）
 *   3. 两次 buildSystemPrompt 的顺序确实不同，且【角色名】始终在【规则】前
 *
 * 跑法：node tools/test_config_hot.mjs
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');

let pass = 0;
const failures = [];
function ok(cond, name) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { failures.push(name); console.log('  FAIL ' + name); }
}
function group(t) { console.log('\n' + t); }

/* ---------------- 环境替身 ---------------- */
function makeStorage() {
  const m = new Map();
  return {
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(k, String(v)); },
    removeItem(k) { m.delete(k); },
    clear() { m.clear(); },
    get length() { return m.size; },
    key(i) { return Array.from(m.keys())[i] ?? null; },
  };
}
globalThis.localStorage = makeStorage();
globalThis.window = globalThis;

/** 每次调用都拿到全新的 module 实例（plugin.js 的模块级 var 要干净） */
function loadPlugins() {
  const p = path.join(ROOT, 'app', 'js', 'plugin.js');
  delete require.cache[require.resolve(p)];
  const P = require(p);
  globalThis.Plugins = P;
  globalThis.window.Plugins = P;
  return P;
}

/**
 * engine.js 只挂在 window 上，不 module.exports。
 * 整个测试进程只加载一次 —— 每次调用都重载会让 window.Engine 被换掉，
 * 而插件哈希表里挂着的钩子仍然有效，结果像是"改配置没反应"的假象。
 */
let ENGINE = null;
function loadEngine() {
  if (ENGINE) return ENGINE;
  const p = path.join(ROOT, 'app', 'js', 'engine.js');
  delete require.cache[require.resolve(p)];
  require(p);
  ENGINE = globalThis.window.Engine;
  return ENGINE;
}

const fs = require('node:fs');
const INJECT_SRC = fs.readFileSync(
  path.join(ROOT, 'app', 'plugins', 'prompt-inject', 'index.js'), 'utf8');
const INJECT_MANIFEST = JSON.parse(fs.readFileSync(
  path.join(ROOT, 'app', 'plugins', 'prompt-inject', 'plugin.json'), 'utf8'));

const INJECTED = 'ACC-TEST-写作偏好';
const CHAR = { name: 'Acc', desc: '一个话很少的审计员。', first: '……' };

/** 装一个真实的 prompt-inject（走 registerPlugin，不依赖 fetch） */
function installInject(P, position) {
  const m = JSON.parse(JSON.stringify(INJECT_MANIFEST));
  m.settings = { text: INJECTED, position: position };
  P.registerPlugin({
    id: m.id,
    manifestRaw: m,
    source: 'user',
    loadSource: () => INJECT_SRC,
  });
  P.setEnabled(m.id, true);
  P.setConfig(m.id, { text: INJECTED, position: position });
}

const build = () => loadEngine().buildSystemPrompt(CHAR, '你', '', [], '', '', '');

/* ================= 1. 同一进程内改 position，立刻生效 ================= */
group('同一进程内改 position，下一句就生效');
{
  globalThis.localStorage = makeStorage();
  const P = loadPlugins();
  installInject(P, 'end');

  const before = build();
  const iRules0 = before.indexOf('【规则】');
  const iInject0 = before.indexOf(INJECTED);
  const iRole0 = before.indexOf('【角色名】');

  ok(iRules0 >= 0 && iInject0 >= 0, '改之前两段都在');
  ok(iRules0 < iInject0, 'end：【规则】在注入之前');
  ok(iRole0 < iRules0, 'end：【角色名】在【规则】之前');

  // 用户在弹层点保存 —— 只有这一步，没有任何重启
  const r = P.setConfig('prompt-inject', { text: INJECTED, position: 'beforeRules' });
  ok(r === true, 'setConfig 返回 true');

  const after = build();
  const iInject1 = after.indexOf(INJECTED);
  const iRoles1 = after.indexOf('你正在扮演一个角色');
  const iRole1 = after.indexOf('【角色名】');
  const iRules1 = after.indexOf('【规则】');

  ok(iInject1 === 0, 'beforeRules：注入立刻跑到最开头（位置 ' + iInject1 + '）');
  ok(iInject1 < iRoles1, 'beforeRules：注入在「你正在扮演一个角色」之前');
  ok(iRole1 < iRules1, 'beforeRules：【角色名】仍在【规则】之前');
  ok(before !== after, '两次 system 字符串不同（不是缓存）');
  ok(iInject1 < iRules1 && iInject0 > iRules0, '两次的相对位置真的反过来了');
}

/* ================= 2. 中间穿插 refresh / 开关，引用不能换 ================= */
group('穿插 refresh() 与 setEnabled 后仍然热更新');
{
  globalThis.localStorage = makeStorage();
  const P = loadPlugins();
  installInject(P, 'end');
  build();

  // 这两个都会走 applyConfigAndEnable，早先就是它们把 settings 换成新对象
  P.refresh();
  P.setEnabled('prompt-inject', true);
  P.refresh();

  P.setConfig('prompt-inject', { text: INJECTED, position: 'beforeRules' });
  const out = build();
  ok(out.indexOf(INJECTED) === 0, '穿插 refresh 后依然立刻生效（位置 ' + out.indexOf(INJECTED) + '）');

  // 再切回去
  P.setConfig('prompt-inject', { text: INJECTED, position: 'end' });
  const out2 = build();
  ok(out2.indexOf(INJECTED) > out2.indexOf('【规则】'), '切回 end 也立刻生效');
  ok(out2.indexOf('【角色名】') < out2.indexOf('【规则】'), '切回后骨架顺序仍正确');
}

/* ================= 3. 只改 text，不碰 position ================= */
group('只改文案也立刻生效');
{
  globalThis.localStorage = makeStorage();
  const P = loadPlugins();
  installInject(P, 'end');
  build();

  P.setConfig('prompt-inject', { text: 'NEW-TEXT-2', position: 'end' });
  const out = build();
  ok(out.indexOf('NEW-TEXT-2') > 0, '新文案立刻出现在 system 里');
  ok(out.indexOf(INJECTED) < 0, '旧文案消失（不是两份都留着）');
}

/* ================= 4. 插件被卸载后不再注入 ================= */
group('卸载后钩子干净摘除');
{
  globalThis.localStorage = makeStorage();
  const P = loadPlugins();
  installInject(P, 'end');
  build();
  P.uninstall('prompt-inject');
  const out = build();
  ok(out.indexOf(INJECTED) < 0, '卸载后 system 里没有插件内容');
  ok(out.indexOf('【规则】') > 0, '骨架还在');
}

/* ---------------- 收尾 ---------------- */
console.log('\n' + '='.repeat(56));
if (failures.length) {
  console.log('FAILED  ' + failures.length + ' 项');
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
} else {
  console.log('PASSED  ' + pass + ' 项全部通过');
}
