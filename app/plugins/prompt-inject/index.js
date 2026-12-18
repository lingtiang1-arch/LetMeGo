/*
 * prompt-inject —— 示例插件 #2
 *
 * 作用：用 prompt.sections 钩子往系统提示词里插一段用户自己写的设定。
 * 它同时演示了 configSchema 驱动的配置表单：插件页改完点保存，
 * 宿主调 setConfig，然后把新的 config 交给插件（这里读闭包里的 api.config）。
 *
 * 注意 prompt.sections 是**同步**钩子，别在里面等网络，会把生成拖住。
 */
var apiRef = null;

module.exports = {
  setup: function (api) {
    apiRef = api;
    api.log('已加载，当前附加设定：' + (api.config.text || '（空）'));
  },

  hooks: {
    'prompt.sections': function (payload) {
      // apiRef.config 是宿主每次 setConfig 后更新的活对象，
      // 所以改完配置不用重载插件就能生效。
      var cfg = (apiRef && apiRef.config) || {};
      var text = String(cfg.text || '').trim();
      if (!text) return undefined;              // 没内容就不动，返回 undefined = 不改

      var sections = Array.isArray(payload.sections) ? payload.sections.slice() : [];

      // position：插件配置里那个下拉框，早先写了但没人读，两个选项结果完全一样。
      // 现在按 priority 真正生效 —— core 是 0，正数在其后、负数在其前。
      var pos = String(cfg.position || 'end');
      sections.push({
        id: 'prompt-inject',
        text: text,
        // end → 200（整段系统提示词最后，规则之后）
        // beforeRules → -1（core 之前，也就是角色总则前面）
        priority: pos === 'beforeRules' ? -1 : 200,
      });
      return { sections: sections };
    },
  },
};
