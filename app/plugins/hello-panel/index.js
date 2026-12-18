/*
 * hello-panel —— 内置示例插件
 *
 * 演示两件事：
 *   1. ui.panel 钩子：在聊天页底部挂自己的内容；
 *   2. api.storage：按插件隔离的本地存储（前缀 lmg_plugin_<id>_）。
 *
 * 插件就是一个普通的 CJS 模块：module.exports = { setup, hooks }。
 * 宿主用 new Function 求值，所以这里不能写 import/export，也不能 require。
 */
module.exports = {
  setup(api) {
    api.log('hello-panel 已装载');

    // 记一下这次装载的时间，面板里显示，证明 storage 确实落盘了
    api.storage.set('bootedAt', Date.now());
  },

  hooks: {
    // ui.panel：返回 { id, title, html }，html 由插件自己负责转义
    // （它能读到 localStorage 里的 API Key，本来就不是安全边界）
    'ui.panel': (payload) => {
      const config = payload && payload.char ? payload.char : null;
      const bootedAt = api_storage_note(payload);
      const text = escapeHtml(String(config && config.name ? '当前角色：' + config.name : ''));
      return {
        id: 'hello-panel',
        title: 'HELLO PANEL',
        html: `<div style="font-size:13px;line-height:1.6">${text ? text + '｜' : ''}${escapeHtml(String(bootedAt || ''))}</div>`,
      };
    },
  },
};

// 小工具：极简转义。插件代码跑在宿主页面里，一定要自己转义用户数据。
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// 这里不能用闭包里的 api（hooks 是独立调用的），所以从宿主全局拿一次
function api_storage_note() {
  try {
    const raw = window.localStorage.getItem('lmg_plugin_hello-panel_bootedAt');
    if (!raw) return '还没有装载记录';
    const t = new Date(JSON.parse(raw));
    return '装载于 ' + t.toLocaleString();
  } catch (e) {
    return '';
  }
}
