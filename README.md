# YouTube 原生桌面客户端

基于 Electron 33 的 YouTube 独立桌面应用，面向 Deepin 25 Linux 定制，主打**去广告 + 双语字幕 + 视频下载**，并针对全屏体验和桌面集成做了深度优化。

## 功能特性

### 广告拦截（三层防线）
- **响应层剥离**：在主进程 `hookFetch` / `hookXHR` 拦截 `player` / `next` 响应，递归清除 `adSlots`、`playerAds`、`adPlacements` 等广告字段，让广告根本不加载
- **播放器 API 关闭**：注入脚本尝试通过 YouTube 播放器 API 标记为无广告环境
- **DOM 兜底跳过**：识别广告类名，自动点「跳过广告」、静音、必要时推进进度，并恢复正常倍速与音量

### 双语字幕翻译
- 抓取 YouTube 原生字幕（兼容 XML `timedtext` 与 json3 两种格式），批量翻译成中文后写回原生字幕元素
- 建立「原文 → 译文」映射表，播放时查表显示，近乎零延迟
- 翻译接口以 Google `client=dict-chrome-ex` 为主，多 client 轮换 + 250ms 节流防限流，有道翻译兜底

### 视频下载
- 通过 `yt-dlp`（配合 `deno` JS runtime）下载 mp4，绕过 YouTube 的机器人验证
- 可在标题栏/菜单触发下载当前视频

### 桌面体验
- **主显示器全屏启动**：`ready-to-show` 时自动全屏，窗口定位到主显示器 `workArea`
- **窗口与视频全屏解耦**：窗口恒全屏，视频 HTML5 全屏在窗口内自然发生，退出视频全屏不影响窗口全屏
- **可隐藏悬停标题栏**：默认隐藏，鼠标移到屏幕最顶部 6px 热区才滑出，不干扰搜索；右上角仅保留关闭按钮
- **无系统托盘**：不驻留托盘，关闭即退出
- **软件渲染兜底**：`app.disableHardwareAcceleration()` + SwiftShader，规避 Deepin 上 GPU 进程反复崩溃（`error_code=1002`）

### 内置扩展
随包内置 `ublock-lite`、`sponsorblock`、`immersive-translate` 三款扩展（`extensions/`）。

## 技术栈

| 项 | 版本 / 说明 |
|----|------------|
| Electron | ^33.4.11 |
| electron-builder | ^24.13.3 |
| 目标平台 | Linux（deb / AppImage） |
| 图标主题 | Deepin `bloom`（SVG 多尺寸图标） |

## 目录结构

```
.
├── main.js          # 主进程：窗口、全屏、翻译、下载、广告响应拦截
├── preload.js       # 预加载：contextBridge API、悬停标题栏
├── inject.js        # 页面注入：去广告、字幕抓取与翻译、响应清理
├── icons/           # 应用图标
├── extensions/      # 内置浏览器扩展
├── gen_icon.py      # 图标生成脚本
├── start.sh         # 开发启动脚本（清理干扰环境变量、禁用 GPU）
├── package.json     # 依赖与 electron-builder 打包配置
└── .gitignore
```

## 运行与构建

```bash
# 安装依赖
npm install

# 开发运行（推荐用 start.sh，已处理 Deepin GPU 崩溃问题）
./start.sh
# 或
npm start

# 打包
npm run dist:deb        # 生成 .deb
npm run dist:appimage   # 生成 .AppImage
npm run dist            # 两者都生成
```

产物输出到 `dist/`（已加入 `.gitignore`）。安装 deb 后：
- 安装路径：`/opt/YouTube/`
- 可执行文件：`/usr/bin/youtube`
- 桌面文件：`/usr/share/applications/youtube.desktop`

### 图标主题说明
Deepin 25 默认图标主题 `bloom` 继承 Papirus 而**不继承 hicolor**，因此需将 SVG 图标安装到 `~/.local/share/icons/bloom/apps/{16,24,32,48,64,96,128,256,512}/youtube.svg`（或系统级 `/usr/share/icons/bloom/apps/...`），桌面图标才能正常显示。

## 依赖说明

视频下载功能依赖 `yt-dlp` 与 `deno`。当前 `main.js` 从 `~/.local/bin/` 读取这两个二进制：

```bash
mkdir -p ~/.local/bin
# 将 yt-dlp 与 deno 放到 ~/.local/bin/ 下
```

> 注意：该路径基于用户主目录（`os.homedir()`），在当前机器有效；若要在其他机器使用下载功能，需另行安装 `yt-dlp` / `deno` 或将其随包分发。去广告与字幕翻译不依赖这两个工具。

## 已知限制

- 前贴片广告可能偶发「闪一下」后被切掉，属 YouTube 投放通道多变所致，无法 100% 无感。
- Google 翻译免费接口存在限流风险，已通过多 client 轮换与节流缓解，仍有极小概率失败（会回退有道）。

## License

MIT
