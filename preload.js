// preload.js — 桥接层：窗口控制 + 视频下载 + 自定义标题栏注入
const { contextBridge, ipcRenderer } = require('electron');

// 暴露给页面的原生接口
contextBridge.exposeInMainWorld('ytNative', {
  version: '1.0.0',
  // 窗口控制
  minimize: () => ipcRenderer.send('win-minimize'),
  close: () => ipcRenderer.send('win-close'),
  toggleMaximize: () => ipcRenderer.send('win-toggle-maximize'),
  // 全屏：返回 Promise，主进程 setFullScreen 完成后 resolve（供主世界拦截器等待时序）
  enterFullscreen: () => ipcRenderer.invoke('win-enter-fullscreen'),
  exitFullscreen: () => ipcRenderer.invoke('win-exit-fullscreen'),
  // 视频下载（传视频 URL，主进程用 yt-dlp 下载成 mp4）
  downloadVideo: (url) => ipcRenderer.send('download-video', url),
  // 翻译（主进程 Node https，绕过 renderer 的 SSL 问题）
  translate: (text) => ipcRenderer.invoke('translate-text', text),
  // 批量翻译（输入句子数组，返回 {原文:译文} 映射）
  translateBatch: (texts) => ipcRenderer.invoke('translate-batch', texts),
  // 下载字幕 timedtext XML
  fetchTimedText: (url) => ipcRenderer.invoke('fetch-timedtext', url),
  // 监听主进程捕获到的字幕 XML
  onCaptionsCaptured: (callback) => ipcRenderer.on('captions-captured', (e, xml) => callback(xml)),
  // 监听下载结果
  onDownloadResult: (callback) => ipcRenderer.on('download-result', (e, result) => callback(result)),
  // 监听最大化状态变化
  onMaximizedChanged: (callback) => ipcRenderer.on('win-maximized-changed', (e, isMax) => callback(isMax))
});

// ============ 自定义标题栏（无边框窗口拖动 + 按钮） ============
// preload 在页面加载前运行，用 DOMContentLoaded 确保 body 就绪后注入
// 标题栏独立于 YouTube 的 DOM，稳定可靠，不会因 SPA 重建而消失

const TITLEBAR_HEIGHT = 40;
let isMaximized = false;
let isFullscreen = false;
// 标题栏是否可见（由鼠标 hover 控制，而非全屏状态）
let titlebarVisible = false;

// 标题栏显隐规则（hover 边栏）：
//  - 鼠标移到顶部热区 → 标题栏滑入显示
//  - 鼠标移出标题栏 → 标题栏滑出隐藏
//  - 全屏时内容铺满（offset=0），非全屏时内容下移让位（offset=40）
// 标题栏本身是否可见由 hover 决定，与全屏无关。
function updateTitleBarVisibility() {
  const bar = document.getElementById('yt-native-titlebar');
  if (!bar) return;

  if (titlebarVisible) {
    bar.style.transform = 'translateY(0)';
    bar.style.pointerEvents = 'auto';
    bar.style.opacity = '1';
  } else {
    bar.style.transform = 'translateY(-100%)';
    bar.style.pointerEvents = 'none';
    bar.style.opacity = '0';
  }

  // 内容偏移只跟窗口全屏有关，与标题栏 hover 无关
  applyContentOffset(isFullscreen ? 0 : TITLEBAR_HEIGHT);
}

function injectTitleBar() {
  if (document.getElementById('yt-native-titlebar')) return;
  if (!document.body) return;

  // 隐藏原生滚动条（仍可正常滚动），避免标题栏右端被滚动条截断
  if (!document.getElementById('yt-native-scrollbar-css')) {
    const css = document.createElement('style');
    css.id = 'yt-native-scrollbar-css';
    css.textContent = 'html,body{scrollbar-width:none!important}::-webkit-scrollbar{width:0!important;height:0!important;display:none!important}';
    (document.head || document.documentElement).appendChild(css);
  }

  const bar = document.createElement('div');
  bar.id = 'yt-native-titlebar';
  bar.style.cssText = [
    'position:fixed', 'top:0', 'left:0', 'right:0',
    'height:' + TITLEBAR_HEIGHT + 'px',
    'z-index:2147483647',
    'display:flex', 'align-items:center',
    'justify-content:space-between',
    'background:#0f0f0f',
    'padding:0 10px',
    'box-sizing:border-box',
    '-webkit-app-region:drag',
    'user-select:none',
    'will-change:transform',
    'transition:transform .18s ease, opacity .18s ease'
  ].join(';');

  // 中间标题：绝对定位真居中（不受左右按钮数量影响）
  const title = document.createElement('div');
  title.textContent = 'YouTube';
  title.style.cssText = [
    'position:absolute', 'left:50%', 'top:50%',
    'transform:translate(-50%,-50%)',
    'color:#ddd', 'font-size:13px', 'font-family:sans-serif',
    'pointer-events:none',
    '-webkit-app-region:drag'
  ].join(';');

  // 左侧按钮区（返回/刷新/下载），不可拖动
  const btnZoneLeft = document.createElement('div');
  btnZoneLeft.style.cssText = [
    'display:flex', 'align-items:center', 'gap:2px',
    '-webkit-app-region:no-drag'
  ].join(';');

  // 右侧按钮区（最小化/最大化/关闭），不可拖动
  const btnZone = document.createElement('div');
  btnZone.style.cssText = [
    'display:flex', 'align-items:center', 'gap:2px',
    '-webkit-app-region:no-drag'
  ].join(';');

  // 用 DOM API 构建 SVG，避开 YouTube 的 Trusted Types (CSP 禁止 innerHTML)
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const makeIcon = (...lines) => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 12 12');
    svg.setAttribute('fill', 'none');
    for (const [x1, y1, x2, y2] of lines) {
      const ln = document.createElementNS(SVG_NS, 'line');
      ln.setAttribute('x1', x1); ln.setAttribute('y1', y1);
      ln.setAttribute('x2', x2); ln.setAttribute('y2', y2);
      ln.setAttribute('stroke', 'currentColor');
      ln.setAttribute('stroke-width', '1.5');
      svg.appendChild(ln);
    }
    return svg;
  };

  const mkBtn = (label, action, hoverBg, titleText) => {
    const b = document.createElement('button');
    if (typeof label === 'string') b.textContent = label;
    else b.appendChild(label);
    b.title = titleText || '';
    b.style.cssText = [
      'width:34px', 'height:28px', 'display:flex', 'align-items:center', 'justify-content:center',
      'background:transparent', 'color:#ddd', 'font-size:15px', 'border:none', 'border-radius:4px',
      'cursor:pointer', 'font-family:sans-serif', 'padding:0', 'margin:0', 'outline:none',
      '-webkit-app-region:no-drag'
    ].join(';');
    b.onmouseenter = () => b.style.background = hoverBg;
    b.onmouseleave = () => b.style.background = 'transparent';
    b.onclick = action;
    return b;
  };

  // 统一的窗口控制图标（同尺寸/同线宽，避免字符字形差异）
  const ICON_MIN = makeIcon([1.5, 6, 10.5, 6]);
  const ICON_CLOSE = makeIcon([2, 2, 10, 10], [10, 2, 2, 10]);

  // 返回按钮
  const back = mkBtn('←', () => { try { history.back(); } catch(e){} }, 'rgba(255,255,255,.15)', '返回');
  // 刷新按钮
  const refresh = mkBtn('↻', () => { try { location.reload(); } catch(e){} }, 'rgba(255,255,255,.15)', '刷新');
  // 下载按钮：直接让主进程取当前页面 URL 下载（避免隔离世界拿不到主世界函数）
  const download = mkBtn('⬇', () => { ipcRenderer.send('win-download-current'); }, 'rgba(255,255,255,.15)', '下载当前视频（mp4）');
  // 最小化 / 关闭（右上角）：同款图标 + 同款 hover 背景
  const minimize = mkBtn(ICON_MIN, () => ipcRenderer.send('win-minimize'), 'rgba(255,255,255,.15)', '最小化');
  const close = mkBtn(ICON_CLOSE, () => ipcRenderer.send('win-close'), 'rgba(255,255,255,.15)', '关闭');

  // 左侧按钮区：返回 / 刷新 / 下载
  btnZoneLeft.appendChild(back);
  btnZoneLeft.appendChild(refresh);
  btnZoneLeft.appendChild(download);

  // 右侧按钮区：最小化 / 关闭
  btnZone.appendChild(minimize);
  btnZone.appendChild(close);

  // 组装：左按钮区 + 标题(中间弹性) + 右按钮区
  bar.appendChild(btnZoneLeft);
  bar.appendChild(title);
  bar.appendChild(btnZone);

  document.body.appendChild(bar);

  // ============ hover 边栏显隐：鼠标挪到屏幕最顶部才显示 ============
  // 用一个极窄的顶部热区（6px 高）触发标题栏滑入；标题栏展开后，鼠标在其上
  // 停留保持显示，移出标题栏区域后滑出隐藏。避免干扰 YouTube 顶部搜索框。
  const hotzone = document.createElement('div');
  hotzone.id = 'yt-native-hotzone';
  hotzone.style.cssText = [
    'position:fixed', 'top:0', 'left:0', 'right:0',
    'height:6px', 'z-index:2147483646',
    '-webkit-app-region:no-drag',
    'pointer-events:auto'
  ].join(';');
  document.body.appendChild(hotzone);

  let hideTimer = null;
  const showBar = () => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    titlebarVisible = true;
    updateTitleBarVisibility();
  };
  const scheduleHide = () => {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      titlebarVisible = false;
      updateTitleBarVisibility();
    }, 200);
  };

  // 鼠标进入热区 → 显示标题栏
  hotzone.addEventListener('mouseenter', showBar);
  // 鼠标在标题栏上停留 → 保持显示（进入时取消隐藏定时器）
  bar.addEventListener('mouseenter', showBar);
  // 鼠标移出标题栏 → 延迟隐藏（给一点缓冲，避免抖动）
  bar.addEventListener('mouseleave', scheduleHide);

  updateTitleBarVisibility();
}

// 让整个 YouTube 界面下移 offset 像素（0 表示不偏移）
// YouTube 顶层是多个 position:fixed 元素（相对视口定位，不受父容器 top 影响），
// 必须逐个往下推，否则标题栏会叠在上面遮住内容：
//   #masthead-container  (搜索框/logo)      fixed top:0    → top:offset
//   #frosted-glass       (毛玻璃背景)        fixed top:0    → top:offset
//   ytd-mini-guide-renderer (迷你侧栏)       fixed top:56px → top:56+offset
//   #page-manager        (页面内容)          margin-top:56px→ margin-top:56+offset
//   tp-yt-app-drawer#guide (左侧栏抽屉)      fixed top:56px → 用 transform 下移（不能改 top，
//                                                否则会破坏收起动画——收起靠 top 变负值）
function applyContentOffset(offset) {
  try {
    const px = offset + 'px';
    const px56 = (56 + offset) + 'px';

    const mc = document.getElementById('masthead-container');
    if (mc) mc.style.setProperty('top', px, 'important');

    const fg = document.getElementById('frosted-glass');
    if (fg) fg.style.setProperty('top', px, 'important');

    const mini = document.querySelector('ytd-mini-guide-renderer');
    if (mini) mini.style.setProperty('top', px56, 'important');

    const pm = document.getElementById('page-manager');
    if (pm) pm.style.setProperty('margin-top', px56, 'important');

    // 左侧栏抽屉：用 transform 下移，保留其自身的 top 收起/展开逻辑
    const guide = document.querySelector('tp-yt-app-drawer#guide');
    if (guide) {
      guide.style.setProperty('transform', offset > 0 ? 'translateY(' + px + ')' : 'none', 'important');
    }
  } catch (e) {}
}

function onReady() {
  injectTitleBar();
  let tries = 0;
  const retry = setInterval(() => {
    if (document.getElementById('yt-native-titlebar')) {
      updateTitleBarVisibility();
    } else {
      injectTitleBar();
    }
    if (++tries > 60) clearInterval(retry);
  }, 500);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', onReady);
} else {
  onReady();
}

// 监听最大化状态变化（主进程发来）
ipcRenderer.on('win-maximized-changed', (e, isMax) => {
  isMaximized = !!isMax;
  updateTitleBarVisibility();
});

// 监听系统全屏状态变化（主进程发来）——标题栏显隐只跟随【窗口全屏】状态，
// 不再受视频 HTML5 全屏（document.fullscreenElement）影响。
// 这样视频退出全屏时，只要窗口仍是全屏，标题栏就保持隐藏。
ipcRenderer.on('win-fullscreen-changed', (e, isFs) => {
  isFullscreen = !!isFs;
  updateTitleBarVisibility();
});

// 监听 SPA 导航，导航后重新偏移内容（masthead 会重建）
window.addEventListener('yt-navigate-finish', () => {
  setTimeout(() => updateTitleBarVisibility(), 200);
});
