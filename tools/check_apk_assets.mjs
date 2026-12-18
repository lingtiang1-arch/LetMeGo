#!/usr/bin/env node
/* check_apk_assets.mjs —— 检查 APK 里有没把前端资源（特别是 plugins/）打进去
 *
 * 为什么需要：app\plugins\ 不在 app\js\ 下面，syncWeb 只要路径配置一歪就会漏掉，
 * 而漏掉的表现是「装得上、但内置插件永远不出现」，非常难看出来。
 *
 * 用法：node tools/check_apk_assets.mjs <apk路径>
 * 读 zip 的中央目录就够了，不解压任何内容。 */

import fs from 'node:fs';
import path from 'node:path';

const apk = process.argv[2];
if (!apk || !fs.existsSync(apk)) {
  console.error('用法：node tools/check_apk_assets.mjs <apk路径>');
  process.exit(2);
}

const buf = fs.readFileSync(apk);

// ---- 找 EOCD（End of Central Directory）
let eocd = -1;
for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65536; i--) {
  if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
}
if (eocd < 0) { console.error('不是合法的 zip'); process.exit(2); }

const count = buf.readUInt16LE(eocd + 10);
let off = buf.readUInt32LE(eocd + 16);

// ---- 遍历中央目录，收集文件名
const names = [];
for (let i = 0; i < count; i++) {
  if (buf.readUInt32LE(off) !== 0x02014b50) break;
  const nameLen = buf.readUInt16LE(off + 28);
  const extraLen = buf.readUInt16LE(off + 30);
  const commentLen = buf.readUInt16LE(off + 32);
  const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
  names.push(name);
  off += 46 + nameLen + extraLen + commentLen;
}

const wanted = [
  ['assets/www/index.html', '前端入口'],
  ['assets/www/js/plugin.js', '插件内核'],
  ['assets/www/js/engine.js', '生成引擎'],
  ['assets/www/plugins/manifest.json', '内置插件索引'],
  ['assets/www/plugins/hello-panel/plugin.json', '示例插件清单'],
  ['assets/www/plugins/hello-panel/index.js', '示例插件代码'],
  ['assets/www/plugins/prompt-inject/plugin.json', '示例插件清单'],
  ['assets/www/plugins/prompt-inject/index.js', '示例插件代码'],
  ['assets/www/css/style.css', '样式'],
];

let bad = 0;
console.log('APK: ' + path.basename(apk) + '  ' + Math.round(buf.length / 1024 * 10) / 10 + ' KB  ' + count + ' 个条目\n');

for (const [p, why] of wanted) {
  const hit = names.includes(p);
  console.log('  ' + (hit ? 'ok  ' : 'MISS') + '  ' + p + '  (' + why + ')');
  if (!hit) bad++;
}

// 插件目录里所有条目都列出来，方便确认没打歪
const plug = names.filter((n) => n.startsWith('assets/www/plugins/'));
console.log('\n插件目录条目（' + plug.length + ' 个）：');
for (const n of plug.sort()) console.log('  ' + n);

// 顺带看一眼 js 是不是都在，防止 syncWeb 只同步了一部分
const jsCount = names.filter((n) => n.startsWith('assets/www/js/')).length;
console.log('\nassets/www/js/ 下 ' + jsCount + ' 个文件');

if (bad) {
  console.error('\n有 ' + bad + ' 个必需文件没打进 APK');
  process.exit(1);
}
console.log('\n全部必需文件都在');
