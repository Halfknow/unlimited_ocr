// 必须是外部脚本（不能内联）且在其他资源引用之前加载：
// document.currentScript.src 是浏览器实际用来请求本文件的完整 URL，
// 不管这个页面部署在站点根路径还是被 nginx 挂在任意子路径（如 /uocr/）下都能拿到正确值。
// 用它反推出应用根目录，写成 <base>，后面所有相对路径的资源引用和 fetch() 请求
// 都会自动基于这个根解析，不需要在前端硬编码任何路径前缀。
(function () {
  var src = document.currentScript.src;
  var base = src.replace(/bootstrap\.js(\?.*)?$/, '');
  var baseEl = document.createElement('base');
  baseEl.href = base;
  document.head.insertBefore(baseEl, document.head.firstChild);
})();
