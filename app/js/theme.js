/* theme.js — 主题初始化
   浅色是主、深色是第二套完整主题。没选过就跟随系统；用户选过就记住。
   原来这段是 index.html 里的内联 <script>，为了让 CSP 能去掉 'unsafe-inline'
   （内联脚本一旦允许，属性注入型 XSS 就能直接执行），这里挪成外部文件，
   并且用 <script src> 而不是 defer，保证在首屏绘制前就把 data-theme 写好。
   window.EFTheme.get() / set('light'|'dark') / toggle() 供设置页调用。 */
(function () {
  var KEY = 'ef-theme';
  var root = document.documentElement;
  function apply(t) {
    if (t === 'light') root.setAttribute('data-theme', 'light');
    else root.removeAttribute('data-theme');
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', t === 'light' ? '#F4F4F2' : '#191919');
  }
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) {}
  if (saved !== 'light' && saved !== 'dark') {
    saved = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
      ? 'dark' : 'light';
  }
  apply(saved);
  window.EFTheme = {
    get: function () { return root.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; },
    set: function (t) {
      t = t === 'light' ? 'light' : 'dark';
      try { localStorage.setItem(KEY, t); } catch (e) {}
      apply(t);
    },
    toggle: function () { this.set(this.get() === 'light' ? 'dark' : 'light'); }
  };
})();
