const { app, BrowserWindow, Menu, shell, session, ipcMain, dialog, screen } = require('electron');
const { execFile, spawn } = require('child_process');
const path = require('path');
const os = require('os');
const https = require('https');

// GPU 不可用时降级为软件渲染，避免崩溃
app.disableHardwareAcceleration();

// 让应用看起来像原生：单实例 + 应用名
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

app.setName('YouTube');

let mainWindow = null;

const YT_URL = 'https://www.youtube.com';

// ============ 广告拦截规则（请求层，最彻底） ============
const AD_PATTERNS = [
  /doubleclick\.net/,
  /googlesyndication\.com/,
  /googleadservices\.com/,
  /google-analytics\.com/,
  /googletagmanager\.com/,
  /googleads\.g\.doubleclick\.net/,
  /adservice\.google\.com/,
  /imasdk\.googleapis\.com/,
  /video\.google\.com\/videoplayback\?.*(adformat|adid|ad_)/,
  /jnn-pa\.googleapis\.com/,
  /youtube\.com\/api\/stats\/ads/,
  /youtube\.com\/pagead\//,
  /youtube\.com\/ptracking/,
  /youtube\.com\/generate_204/,          // 广告 ping
  /youtube\.com\/api\/stats\/(playback|watchtime)/, // 部分追踪（可选，谨慎）
  /youtubei\/v1\/player\/ad_break/,
  /youtubei\/v1\/next.*ad/,
  /youtubei\/v1\/get_midroll_info/,
  /youtubei\/v1\/player\/get_ad/,
  /adnxs\.com/,
  /adsystem/,
  /adserver/,
  /pubads/,
  /securepubads/,
  /amazon-adsystem\.com/,
  /moatads\.com/,
  /criteo\./,
  /\/ads\//,
  /\/ad_/,
  /\/pagead\//
];

// 通用 HTTPS GET，返回 body 字符串（主进程网络栈，稳定，供翻译/字幕下载使用）
function httpsGet(url, headers) {
  return new Promise((resolve) => {
    const req = https.get(url, { headers: headers || { 'User-Agent': 'Mozilla/5.0' }, timeout: 6000 }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve(data));
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
  });
}

function setupAdBlock() {
  session.defaultSession.webRequest.onBeforeRequest(
    { urls: ['*://*/*'] },
    (details, callback) => {
      const url = details.url;
      for (const pattern of AD_PATTERNS) {
        if (pattern.test(url)) {
          callback({ cancel: true });
          return;
        }
      }
      callback({ cancel: false });
    }
  );

  // 捕获 timedtext 请求（诊断用，实际字幕数据由 renderer 的 fetch/XHR hook 获取）
  const capturedTimedText = new Set();
  session.defaultSession.webRequest.onCompleted(
    { urls: ['*://*/*'] },
    (details) => {
      const url = details.url || '';
      if (/timedtext/i.test(url)) {
        if (!capturedTimedText.has(url)) {
          capturedTimedText.add(url);
          console.log('[请求诊断] timedtext: ' + url.slice(0, 180));
        }
      }
    }
  );
}

// ============ 加载浏览器扩展（沉浸式翻译 + SponsorBlock + uBlock Origin Lite） ============
async function setupExtensions() {
  const extDir = path.join(__dirname, 'extensions');
  const extensions = [
    { name: 'immersive-translate', dir: path.join(extDir, 'immersive-translate') },
    { name: 'sponsorblock', dir: path.join(extDir, 'sponsorblock') },
    { name: 'ublock-lite', dir: path.join(extDir, 'ublock-lite') }
  ];

  for (const ext of extensions) {
    try {
      const fs = require('fs');
      if (!fs.existsSync(path.join(ext.dir, 'manifest.json'))) {
        console.log(`[扩展] 跳过 ${ext.name}：缺少 manifest.json`);
        continue;
      }
      const loaded = await session.defaultSession.loadExtension(ext.dir, { allowFileAccess: true });
      console.log(`[扩展] 已加载 ${ext.name} (id=${loaded.id})`);
    } catch (e) {
      console.log(`[扩展] 加载 ${ext.name} 失败：${e.message}`);
    }
  }
}

function setupInjection() {
  // 读入注入脚本（去广告 + 双语字幕 + 评论翻译）
  const fs = require('fs');
  const injectCode = fs.readFileSync(path.join(__dirname, 'inject.js'), 'utf8');

  // 转发 renderer 的诊断日志到主进程终端（用于排查字幕翻译等）
  mainWindow.webContents.on('console-message', (e, level, message) => {
    // 转发所有 [诊断] 和 [字幕翻译] 前缀的日志
    if (message && (message.startsWith('[字幕翻译]') || message.startsWith('[诊断]'))) {
      console.log(message);
    }
  });

  const doInject = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // 确保 body 就绪后再注入（inject.js 依赖 document.body）
    const guard = `
      (function(){
        var __run = function(){ ${injectCode} };
        if (document.body) { __run(); }
        else { document.addEventListener('DOMContentLoaded', __run); }
      })();
    `;
    mainWindow.webContents.executeJavaScript(guard).catch(() => {});
  };

  // dom-ready 首次注入（YouTube 是 SPA，导航后 dom 会重建）
  mainWindow.webContents.on('dom-ready', doInject);
  // 兜底：did-finish-load 再注入一次，防止 dom-ready 过早
  mainWindow.webContents.on('did-finish-load', doInject);
  // 导航完成后也重新注入（SPA 内部跳转）
  mainWindow.webContents.on('did-navigate', doInject);
}

// 创建原生风格的窗口
function createWindow() {
  // 定位到主显示器：多显示器环境下，窗口固定出现在主屏，避免跑到副屏/屏幕外
  let primaryBounds = null;
  try {
    primaryBounds = screen.getPrimaryDisplay().workArea;
  } catch (e) {
    primaryBounds = null;
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 940,
    minHeight: 600,
    // 主显示器定位：若拿得到主屏 workArea，就把窗口摆到主屏中央（随后全屏）
    ...(primaryBounds ? {
      x: primaryBounds.x + Math.round((primaryBounds.width - 1280) / 2),
      y: primaryBounds.y + Math.round((primaryBounds.height - 800) / 2),
    } : {}),
    // 无边框：用自定义标题栏（preload 注入），沉浸式且可拖
    frame: false,
    title: 'YouTube',
    backgroundColor: '#0f0f0f',
    icon: path.join(__dirname, 'icons', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 拦截广告请求
      session: session.defaultSession
    }
  });

  // 原生中文应用菜单（去掉 Chrome 痕迹）
  buildMenu();

  // 设置注入（去广告 + 双语字幕 + 评论翻译）
  setupInjection();

  // 监听最大化/还原，通知页面切换标题栏显隐
  const notifyMaxState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('win-maximized-changed', mainWindow.isMaximized());
    }
  };
  mainWindow.on('maximize', notifyMaxState);
  mainWindow.on('unmaximize', notifyMaxState);

  // 通知 renderer 系统全屏状态变化（renderer 据此隐藏/恢复标题栏）
  const notifyFullScreenState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('win-fullscreen-changed', mainWindow.isFullScreen());
    }
  };
  mainWindow.on('enter-full-screen', notifyFullScreenState);
  mainWindow.on('leave-full-screen', notifyFullScreenState);

  // ============ 全屏策略：窗口恒全屏，与视频全屏解耦 ============
  // 目标：应用窗口始终全屏显示，视频的 HTML5 全屏/退出全屏只发生在窗口内部，
  // 不再联动窗口本身的全屏状态。即「视频退出全屏，应用仍是全屏」。
  // 因此：不拦截 requestFullscreen，也不在 enter/leave-html-full-screen 时
  // 切换窗口全屏。视频全屏走原生 HTML5 全屏，窗口全屏由启动时固定。

  mainWindow.loadURL(YT_URL);

  mainWindow.once('ready-to-show', () => {
    // 先把窗口摆到主显示器（已在构造时定位），再全屏启动
    mainWindow.show();
    // 启动即全屏：直接在主显示器铺满，避免「只在托盘/副屏」的观感
    if (!mainWindow.isFullScreen()) {
      try {
        mainWindow.setFullScreen(true);
      } catch (e) { /* 全屏失败则保持普通窗口 */ }
    }
  });

  // 所有新窗口/弹窗都在当前窗口内打开，不跳浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      mainWindow.loadURL(url);
    }
    return { action: 'deny' };
  });

  // 外部链接交给系统浏览器
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(YT_URL) && !url.includes('google') && !url.includes('gstatic')) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// 原生中文菜单栏
function buildMenu() {
  const template = [
    {
      label: 'YouTube',
      submenu: [
        { label: '关于 YouTube', role: 'about' },
        { type: 'separator' },
        { label: '退出', role: 'quit' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '实际大小', role: 'resetZoom' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
        { label: '开发者工具', role: 'toggleDevTools' }
      ]
    },
    {
      label: '下载',
      submenu: [
        {
          label: '下载当前视频（mp4）',
          accelerator: 'CmdOrCtrl+D',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const url = mainWindow.webContents.getURL();
            downloadVideo(url, (result) => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('download-result', result);
              }
            });
          }
        }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '最大化/还原', click: () => { if (mainWindow) { if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize(); } } },
        { label: '关闭', role: 'close' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ============ 视频下载（yt-dlp → mp4） ============
// 把 Electron 里已登录的 YouTube cookie 导出成 Netscape 格式，
// 传给 yt-dlp，绕过 YouTube 的「Sign in to confirm you're not a bot」验证
function exportYoutubeCookies(cb) {
  const cookiesPath = path.join(os.tmpdir(), 'yt-native-cookies.txt');
  session.defaultSession.cookies.get({ url: 'https://www.youtube.com' })
    .then((cookies) => {
      // Netscape cookies.txt 格式
      const lines = ['# Netscape HTTP Cookie File'];
      for (const c of cookies) {
        const domain = (c.domain || '').startsWith('.') ? c.domain : '.' + (c.domain || '.youtube.com');
        const secure = c.secure ? 'TRUE' : 'FALSE';
        const expires = c.expirationDate ? Math.floor(c.expirationDate) : 0;
        lines.push([
          domain, 'TRUE', c.path || '/', secure, String(expires),
          c.name, c.value
        ].join('\t'));
      }
      require('fs').writeFileSync(cookiesPath, lines.join('\n') + '\n');
      cb(cookiesPath, cookies.length);
    })
    .catch(() => cb(null, 0));
}

// ============ 外部工具路径（Linux / Windows 通用） ============
function resolveTool(name) {
  const fs = require('fs');
  const exe = process.platform === 'win32' ? name + '.exe' : name;
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const candidates = [
    path.join(process.resourcesPath || __dirname, exe),
    path.join(__dirname, exe),
    path.join(localBin, exe)
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return { bin: p, dir: path.dirname(p) };
  }
  return { bin: exe, dir: localBin }; // 未找到则交给 PATH 查找
}

// yt-dlp JS 运行时参数：仅在本地装有 deno 时指定，否则由其自行获取
function runtimeArgs() {
  const fs = require('fs');
  const args = ['--remote-components', 'ejs:github'];
  const deno = resolveTool('deno');
  if (fs.existsSync(deno.bin)) args.unshift('--js-runtimes', 'deno:' + deno.dir);
  return args;
}

// 用 yt-dlp --get-title 快速获取视频标题（不下载）
function getVideoTitle(url, cb) {
  const ytdlpBin = resolveTool('yt-dlp').bin;
  const child = spawn(ytdlpBin, [
    url, '--get-title', '--no-playlist', ...runtimeArgs()
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => out += d.toString());
  child.on('close', () => {
    const title = out.trim().split('\n')[0] || '';
    cb(title);
  });
  child.on('error', () => cb(''));
}

function downloadVideo(url, callback) {
  const ytdlpBin = resolveTool('yt-dlp').bin;
  // Windows 上「下载」目录可能被重定向（OneDrive / 注册表 Known Folder），
  // app.getPath('downloads') 会读取系统真实位置，Linux 上等价于 ~/Downloads
  let defaultDir;
  try {
    defaultDir = app.getPath('downloads');
  } catch (e) {
    defaultDir = path.join(os.homedir(), 'Downloads');
  }
  if (!defaultDir || !require('fs').existsSync(defaultDir)) {
    defaultDir = path.join(os.homedir(), 'Downloads');
  }

  // 1. 先拿标题，用于保存对话框默认文件名
  getVideoTitle(url, (rawTitle) => {
    // Windows 文件名不能含 \\/:*?"<>|、控制字符，且不能以点/空格结尾
    let title = (rawTitle || 'video')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/[. ]+$/, '')
      .trim()
      .slice(0, 120);
    // Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）需避开
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(title)) title = '_' + title;
    if (!title) title = 'video';
    const defaultPath = path.join(defaultDir, title + '.mp4');

    // 2. 弹出保存对话框，让用户选位置和文件名
    const opts = {
      title: '保存视频',
      defaultPath: defaultPath,
      filters: [{ name: 'MP4 视频', extensions: ['mp4'] }]
    };
    dialog.showSaveDialog(mainWindow, opts).then((res) => {
      if (res.canceled || !res.filePath) {
        callback({ success: false, canceled: true, error: '' });
        return;
      }
      const savePath = res.filePath;

      // 3. 导出 cookie 并下载到用户选择的位置
      exportYoutubeCookies((cookiesPath, cookieCount) => {
        const args = [
          url,
          '-o', savePath,
          '-f', 'best[ext=mp4][height<=1080]/best[height<=1080]/best',
          '--merge-output-format', 'mp4',
          '--no-playlist',
          '--js-runtimes', 'deno:' + localBin,
          '--remote-components', 'ejs:github'
        ];

        if (cookiesPath && cookieCount > 0) {
          args.push('--cookies', cookiesPath);
        }

        const child = spawn(ytdlpBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });

        let stderrBuf = '';
        child.stderr.on('data', (d) => {
          stderrBuf += d.toString();
          if (stderrBuf.length > 2048) stderrBuf = stderrBuf.slice(-2048);
        });

        child.on('error', (err) => {
          callback({ success: false, error: 'yt-dlp 启动失败：' + err.message });
        });

        child.on('close', (code) => {
          if (cookiesPath) { try { require('fs').unlinkSync(cookiesPath); } catch (e) {} }
          if (code === 0) {
            callback({ success: true, file: savePath });
          } else {
            const errLine = stderrBuf.split('\n').filter(l => l.includes('ERROR') || l.includes('error')).slice(-1)[0] || '';
            callback({ success: false, error: errLine || ('yt-dlp 退出码 ' + code) });
          }
        });
      });
    }).catch((e) => {
      callback({ success: false, error: '保存对话框失败：' + e.message });
    });
  });
}

app.whenReady().then(async () => {
  setupAdBlock();

  // 加载扩展（沉浸式翻译 + SponsorBlock + uBlock Origin Lite）
  await setupExtensions();

  // 窗口控制 IPC（无边框窗口需要自定义关闭/最小化按钮）
  ipcMain.on('win-minimize', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.on('win-close', () => { if (mainWindow) mainWindow.close(); });
  ipcMain.on('win-toggle-maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });

  // 全屏切换 IPC：返回 Promise，等窗口全屏状态真正切换完成后再 resolve，
  // 主世界拦截器据此控制时序（先窗口全屏、后视频 HTML5 全屏），消除中间态。
  ipcMain.handle('win-enter-fullscreen', () => {
    return new Promise((resolve) => {
      if (!mainWindow || mainWindow.isDestroyed()) return resolve(false);
      if (mainWindow.isFullScreen()) return resolve(true);
      const done = () => { mainWindow.removeListener('enter-full-screen', done); resolve(true); };
      mainWindow.once('enter-full-screen', done);
      // 兜底：300ms 内事件未触发也 resolve，避免卡死
      setTimeout(() => { mainWindow.removeListener('enter-full-screen', done); resolve(true); }, 300);
      mainWindow.setFullScreen(true);
    });
  });
  ipcMain.handle('win-exit-fullscreen', () => {
    return new Promise((resolve) => {
      if (!mainWindow || mainWindow.isDestroyed()) return resolve(false);
      if (!mainWindow.isFullScreen()) return resolve(true);
      const done = () => { mainWindow.removeListener('leave-full-screen', done); resolve(true); };
      mainWindow.once('leave-full-screen', done);
      setTimeout(() => { mainWindow.removeListener('leave-full-screen', done); resolve(true); }, 300);
      mainWindow.setFullScreen(false);
    });
  });

  // ============ 翻译 IPC（主进程用 Node https 请求，绕过 renderer 的 SSL 问题） ============
  // 有道翻译（dict.youdao.com/jsonapi，国内，快）——但整句翻译常返回空（web_trans 缺失），仅单词/短语有效
  async function translateYoudao(text) {
    try {
      const url = 'https://dict.youdao.com/jsonapi?le=auto&q=' + encodeURIComponent(text);
      const body = await httpsGet(url);
      if (!body) return '';
      const data = JSON.parse(body);
      const wt = data && data.web_trans && data.web_trans['web-translation'];
      if (wt && wt.length) {
        const first = wt[0];
        if (first && first.trans && first.trans.length) {
          return (first.trans[0].value || '').trim();
        }
      }
      // 兜底：basic 词典的 ec/其他释义（单词场景）
      if (data && data.basic && data.basic.explains && data.basic.explains.length) {
        return (data.basic.explains[0] || '').trim();
      }
      return '';
    } catch (e) { return ''; }
  }

  // Google 翻译：多个 client 参数轮换降级。
  // client=gtx 之前被限流（429），dict-chrome-ex / webapp 等走不同的限流池。
  // 依次尝试，谁先成功用谁；全部失败返回空。
  const GOOGLE_CLIENTS = ['dict-chrome-ex', 'gtx', 'webapp', 'translate'];
  async function translateGoogle(text) {
    const encoded = encodeURIComponent(text);
    for (const client of GOOGLE_CLIENTS) {
      try {
        const url = 'https://translate.googleapis.com/translate_a/single?client=' + client +
          '&sl=auto&tl=zh-CN&dt=t&q=' + encoded;
        const body = await httpsGet(url);
        if (!body) continue;
        // 429 限流时返回 "Sorry..." HTML，跳过
        if (body.indexOf('<html') !== -1 || body.indexOf('Sorry') !== -1) continue;
        const data = JSON.parse(body);
        let out = '';
        if (data && data[0]) out = data[0].map(seg => seg[0]).join('');
        if (out) return out;
      } catch (e) { /* 继续下一个 client */ }
    }
    return '';
  }

  ipcMain.handle('translate-text', async (event, text) => {
    if (!text || !text.trim()) return '';
    const key = text.trim();
    // 复用节流后的 Google 优先翻译，有道兜底
    return await translateOne(key);
  });

  // 单句翻译：Google 优先（整句翻译质量高），有道兜底（单词/短语）
  async function translateOne(text) {
    // Google 整句翻译（主进程 https 稳定，质量高）
    const g = await translateGoogle(text);
    if (g) return g;
    // Google 失败时兜底有道
    return await translateYoudao(text);
  }

  // 全局请求节流：控制对 Google 的请求频率，避免批量翻译瞬间打爆触发限流。
  // 两个请求之间至少间隔 THROTTLE_MS 毫秒。
  let lastGoogleReq = 0;
  const THROTTLE_MS = 250;
  async function throttleGoogle(text) {
    const now = Date.now();
    const wait = lastGoogleReq + THROTTLE_MS - now;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastGoogleReq = Date.now();
    return translateGoogle(text);
  }

  // 批量翻译：输入去重后的字幕句数组，输出 {原文: 译文} 映射
  // 并发翻译（每批 2 句 + 节流），避免高频请求触发 Google 限流
  ipcMain.handle('translate-batch', async (event, texts) => {
    if (!Array.isArray(texts) || texts.length === 0) return {};
    const uniq = [];
    const seen = new Set();
    for (const t of texts) {
      const k = (t || '').trim();
      if (k && !seen.has(k)) { seen.add(k); uniq.push(k); }
    }
    const resultMap = {};
    const CONCURRENCY = 2; // 降低并发，配合节流，避免限流
    let idx = 0;
    async function worker() {
      while (idx < uniq.length) {
        const cur = idx++;
        let zh = await throttleGoogle(uniq[cur]);
        if (!zh) zh = await translateYoudao(uniq[cur]);
        if (zh) resultMap[uniq[cur]] = zh;
      }
    }
    const workers = [];
    for (let i = 0; i < Math.min(CONCURRENCY, uniq.length); i++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return resultMap;
  });

  // 下载 YouTube 字幕 timedtext XML（主进程 https，绕过 renderer SSL 问题）
  ipcMain.handle('fetch-timedtext', async (event, url) => {
    if (!url) return '';
    try {
      const body = await httpsGet(url, { 'User-Agent': 'Mozilla/5.0' });
      return body || '';
    } catch (e) { return ''; }
  });

  // 视频下载 IPC：用 yt-dlp 下载 mp4（显式传 URL）
  ipcMain.on('download-video', (event, url) => {
    downloadVideo(url, (result) => {
      if (event.sender && !event.sender.isDestroyed()) {
        event.sender.send('download-result', result);
      }
    });
  });

  // 下载当前视频：主进程直接取当前页面 URL（标题栏按钮走这里，最稳）
  ipcMain.on('win-download-current', (event) => {
    const url = (mainWindow && !mainWindow.isDestroyed())
      ? mainWindow.webContents.getURL()
      : '';
    if (!url) return;
    downloadVideo(url, (result) => {
      if (event.sender && !event.sender.isDestroyed()) {
        event.sender.send('download-result', result);
      }
    });
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('second-instance', () => {
  if (mainWindow) {
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('window-all-closed', () => {
  // 无托盘常驻：所有窗口关闭即退出应用
  app.quit();
});
