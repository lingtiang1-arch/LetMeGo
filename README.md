# Let Me Go

一个跑在 Android 手机上的 AI 角色聊天（酒馆）应用。

纯客户端，**不依赖任何服务器**：自己填 DeepSeek API Key，数据全部存在本机。
支持 SillyTavern 角色卡、长期记忆、流式输出。

**只需要一个 API Key**：装上 → 填 Key → 选/建一个角色 → 直接开聊。没有注册、没有账号、没有服务器地址要填。

> 当前版本：**1.31**（versionCode 31，2026-12-18）。更新记录见 [CHANGELOG](CHANGELOG.md)。

### 安装与升级须知（先看）

- GitHub 上公开的版本：**v1.7 是 debug 签名**；**v1.28 与 v1.31 是作者正式线（whale）签名**。两条线的证书不同，不能互相覆盖安装。
- **v1.7（或任何 debug 签名版）升级到 v1.31**：先在旧版「设置 → 导出全部数据」→ 卸载旧版 → 安装 v1.31 → 「导入全部数据」→ 重新填 API Key（备份不含 Key）。
- **已安装官方 v1.28 正式包**：可直接覆盖安装 v1.31，数据保留。**请尽快升级**：v1.28 的 `isEnabled` 判断仍受残留 `serverBase` 影响，本地版可能连往旧服务器地址；v1.30 已修，v1.31 已包含该修复。

---

## 特性

- **角色卡**：创建、编辑、头像；可直接导入 SillyTavern 的 PNG 角色卡（V2 / V3）与 JSON
- **流式输出**：逐字显示，可随时中断
- **长期记忆**：聊够设定条数自动总结要点，之后自动带进上下文；可查看、编辑、删除
- **双主题**：深色 / 浅色，未选择时跟随系统
- **高刷新率**：启动时向系统申请屏幕最高刷新率（90 / 120 / 240Hz）
- **记忆按相关度挑**：不再整段塞进上下文，按你刚说的话给每条记忆打分，只带最相关的几条（可调条数）
- **聊天记录可搬**：导出 / 导入 .jsonl，能跟别的酒馆软件互通
- **后端存档**：地址 + 模型 + Key 可存几组，换中转站时下拉切换
- **纯本地数据**：角色、对话、记忆、Key 都在手机本地存储里，不上传
- **无第三方依赖**：前端零框架，APK 不到 1 MB

---

## 用起来

### 直接装 APK

从 [Releases](../../releases) 下载最新 apk，传到手机上安装。
首次打开按引导填入 API Key。

> Key 在 [platform.deepseek.com](https://platform.deepseek.com/api_keys) 申请。充值 10 元能用很久。

### 为什么必须自己填 Key

应用本身不代理任何请求，所有对话直接打到你配置的 API 地址。
所以每个人用自己的 Key、自己付自己的账，作者不承担任何调用成本，也看不到你的对话。

---

## 从源码构建

**环境**：JDK 17+、Android SDK（platform 35、build-tools 35）

```bash
cd android
./gradlew assembleLocalRelease
```

产物在 `android/app/build/outputs/apk/local/release/`。

Windows 用 `gradlew.bat`。

### 换机器要改的两个地方

1. **`android/local.properties`** —— 里面是本机 SDK 路径，换机器必须改成你自己的：

   ```
   sdk.dir=C:/你的/Android/Sdk
   ```

   这个文件不进版本库（已在 `.gitignore` 里），丢了也能让 Android Studio 自动重建。

2. **`android/gradle/wrapper/gradle-wrapper.properties`** —— `distributionUrl` 现在指向
   腾讯云镜像（国内直连 Gradle 官网常常卡住）。想用官方源就改回
   `https://services.gradle.org/distributions/gradle-8.9-bin.zip`。

### 签名

仓库**不含**签名密钥，也不要提交 keystore。直接运行 `assembleLocalRelease` 而未配置签名时，会使用本机 debug 签名，装机能用，但不能覆盖官方正式包。

官方发布的 **v1.28 / v1.31** 使用作者正式线（whale）证书，SHA-256：`ED:A9:B5:A8:A2:D8:DC:B6:F3:41:79:3B:33:6A:6A:EF:33:AF:E7:E3:18:89:EF:BD:E4:25:59:26:0E:49:1F:37`。v1.7 发布包是 debug 签名，与正式线不兼容。

要签正式包：

```bash
export KEYSTORE_PASSWORD=你的密码
export KEY_ALIAS=你的别名
export KEY_PASSWORD=你的密码
# 并把 keystore 放到 android/keystore/release.keystore
```

> **keystore 一定要备份。** 丢了就无法给已安装的用户推送更新，只能让他们卸载重装。

---

## 项目结构

```
app/                     前端（WebView 里运行）
├── index.html
├── css/
│   ├── style.css        样式
│   └── tokens.css       设计令牌（颜色、间距、字体）
├── js/
│   ├── store.js         本地存储 + 数据模型
│   ├── net.js           网络层（浏览器 fetch / 原生桥）
│   ├── cards.js         PNG 角色卡解析
│   ├── engine.js        提示词构建 + 流式生成 + 记忆
│   ├── ui.js            渲染
│   └── app.js           主控制器
├── plugins/             内置插件（每个子目录一份 plugin.json + index.js）
├── fonts/               Saira（OFL 授权）
└── img/                 图标

android/                 安卓外壳（Gradle 工程）
├── app/src/main/java/com/whale/aitavern/
│   ├── MainActivity.java      WebView 宿主、文件选择、返回键、刷新率申请
│   ├── NativeHttp.java        HTTP 桥
│   └── RefreshRateHelper.java 高刷新率协商
├── app/src/main/res/          图标、字符串、主题、网络安全配置
└── webassets/www/             ← 前端打进 APK 的副本（见下）

tools/                   辅助脚本
├── build_release.ps1    打正式包（只出 local 变体）
├── test_plugin.mjs      插件内核单测
├── bench_plugin.cjs     插件热路径基准
├── migrate_qqa_plugin.mjs  QQ Agent 插件包迁移
├── gen_icon_v2.py       从源图生成各尺寸图标
└── mock_api.py          本地假接口，用来调试流式输出
```

### 关于 `android/webassets/www`

`app/` 是前端源码，真正打进 APK 的是 `android/webassets/www/`。
每次构建前，Gradle 的 `syncWeb` 任务会把 `app/` 整个拷过去（见
`android/app/build.gradle` 末尾），所以：

- **改代码只改 `app/`**，不要去改 `android/webassets/www/`，会被覆盖
- 那个目录是构建产物且已列在 `.gitignore` 里，**不进版本库**；删掉也没关系，下次构建会自动生成

### 插件

`app/plugins/` 是内置插件目录，`app/js/plugin.js` 是插件内核。玩家的用法见
`docs/使用说明.md` 第九章，这里是开发者视角。

**内置插件的发现**：静态资源目录列不出目录内容，所以内置插件必须登记在
`app/plugins/manifest.json`（一个 id 数组）里。`Plugins.boot()` 启动时先读这个索引，
再逐个 fetch `plugins/<id>/plugin.json` 和 `index.js`，所以你新写的内置插件要记得加进索引。

**最小插件**：

```
app/plugins/my-plugin/
├── plugin.json
└── index.js
```

```json
{
  "id": "my-plugin",
  "name": "我的插件",
  "version": "1.0.0",
  "apiVersion": 1,
  "category": "utility",
  "capabilities": [],
  "configSchema": {
    "greeting": { "type": "text", "label": "问候语", "default": "你好" }
  }
}
```

```js
module.exports = {
  setup(api) {
    api.log('启动：' + api.id);
  },
  hooks: {
    'prompt.sections': { fn, priority: 50 },
    'message.beforeSave': { fn, priority: 30 },
  },
};

function fn(payload) {
  return { sections: [{ id: 'x', text: '追加的一段', priority: 50 }] };
}
```

**入口是 CommonJS 形状**：内核用 `new Function('module','exports','api','require', src)` 求值，
所以写 `module.exports = {...}`，不能用 `import`/`export`，也没有 Node 的 `fs`/`path`。

**五个钩子**：

| 钩子 | 时机 | 返回 |
|---|---|---|
| `prompt.sections` | 组装 system prompt | `{sections:[{id,text,priority}]}` |
| `llm.request` | 请求体发出前 | `{body}`（不许改 messages） |
| `stream.chunk` | SSE 每来一片 | `{text}`，空串就吞掉这段 |
| `message.beforeSave` | 消息落盘前 | `{content}` 改写；`null` 拦下不存 |
| `ui.panel` | 聊天页渲染完 | `{html}` 插入 `#pluginPanels` |

**`api` 上有什么**：`id`、`version`、`config`、`log/warn/error`、`on(hook, fn, priority)`、
`isSkillActive`、`hasCapability`、`capability(name)`、`getSkillConfig`、`storage`
（键前缀 `lmg_plugin_<id>_`，卸载时一起清）。

**没有插件时是纯判断直通**：每个调用点都是 `if (window.Plugins && Plugins.active && ...)`，
`active` 是 getter，没装插件时一直是 false。实测直通开销 6 ns/次。

**打包成 zip 给人装**：只支持 stored（不压缩）模式。

```powershell
tar -a -c -f my-plugin.zip --format=zip my-plugin
```

**迁移 QQ Agent 插件**：`node tools/migrate_qqa_plugin.mjs <目录> --all --out=<输出>` 会把清单
转成这里的格式，并把搬不了的东西（能力名、拦截链、ESM 入口、Node 内置模块、外挂设置界面）
逐条列出来 —— 不会静默丢。

**已知限制**：没有描述文件系统，插件不能跨重启保存文件；钩子是同步的，异步工作只能
fire-and-forget；单次钩子超时 800ms 后跳过。

### 为什么要有原生桥

WebView 里直接 `fetch` 第三方 API 会被 CORS 拦掉，而且拿不到 SSE 的增量数据。
所以请求交给 Java 的 `HttpURLConnection` 发出，再把数据块通过 `evaluateJavascript` 逐块推回页面。

---

## 设计

界面参考了 [Endfield](https://github.com/ccch1mneyyy/dsh-Go)（终末地）的工业风语言：
眉标 + 中文标题、等高线装饰、切角按钮、数据看板、编号记录行。
深色是主主题，浅色是第二套完整主题。

---

## 已知限制

- 只支持 Android（WebView 方案，未做 iOS）
- 一个角色对应一个会话
- 世界书只支持触发词 + 常驻，未做正则匹配、预设系统
- 未上架任何应用商店：国内商店需要企业资质与内容审核
- 插件 zip 只支持 stored（不压缩）模式，见 `docs/使用说明.md`
- 插件为运行时求值做了妥协：CSP 放开了 `'unsafe-eval'`，只装信得过的插件

---

## 授权

本项目以 [GNU General Public License v3.0](LICENSE) 发布，是 copyleft 许可：

- ✅ 可以自由使用、修改、分发，包括商用
- ⚠️ 但如果你分发修改版（发 APK、放到商店、提供下载），**必须以 GPL-3.0 公开完整源代码**
- ⚠️ 不能把代码拿去做闭源产品

版权声明与第三方组件授权见 [NOTICE](NOTICE)。

字体使用 Saira，遵循 SIL Open Font License 1.1（见 `app/fonts/Saira-OFL.txt`），
与 GPL-3.0 兼容，作为独立作品随附分发。

应用图标由项目作者提供；若你要用于商业分发，请自行确认该图片的授权情况。

---

## 免责声明

本项目仅提供聊天客户端，不提供模型服务。
生成内容的合规与责任由使用者自行承担。
