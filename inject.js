// inject.js — 页面注入脚本：跳过视频广告 + 双语字幕翻译
// 通过主进程在 dom-ready 时注入

(function () {
  'use strict';

  // 防重复初始化：多次注入（dom-ready + did-finish-load + did-navigate）时只跑一次
  if (window.__ytNativeInjected) return;
  window.__ytNativeInjected = true;

  // ============ 1. 跳过视频广告（片头 + 片中） ============
  // 三层防线：YouTube 官方 API 关广告 → 请求拦截（主进程） → DOM 兜底激进跳过

  function skipAds() {
    try {
      const video = document.querySelector('video');
      if (!video) return;

      // 判断当前是否在播广告（多种类名，覆盖不同 YouTube 版本）
      const player = document.getElementById('movie_player');
      const isAdPlaying =
        document.querySelector('.ad-showing') !== null ||
        document.querySelector('.ad-interrupting') !== null ||
        document.querySelector('.ytp-ad-player-overlay') !== null ||
        document.querySelector('.ytp-ad-player-overlay-layout') !== null ||
        document.querySelector('.ytp-ad-image-overlay') !== null ||
        document.querySelector('.ytp-ad-text-overlay') !== null ||
        (player && player.classList.contains('ad-showing')) ||
        video.classList.contains('ad-showing');

      if (isAdPlaying) {
        // 1) 点「跳过广告」按钮（对可跳过广告最有效、最安全）
        const skipBtns = document.querySelectorAll(
          '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, ' +
          'button[aria-label*="跳过"], button[aria-label*="Skip"]'
        );
        skipBtns.forEach(b => { try { b.click(); } catch (e) {} });

        // 2) 关闭「广告剩余时间」倒计时类 UI（点不了跳过时，直接结束广告）
        if (player) {
          player.classList.remove('ad-showing', 'ad-interrupting');
        }

        // 3) 静音，防止广告出声
        video.muted = true;

        // 4) 激进兜底：广告本身就是当前 video 的 source 时，
        //    把进度推到广告末尾（video.duration 此时是广告时长，非视频总长）
        //    仅当确认在广告态（上面的类名命中）才做，避免误伤正常短视频。
        if (video.duration && isFinite(video.duration) && video.duration > 0 && video.duration < 90) {
          video.currentTime = video.duration;
        }
      } else {
        // 恢复正常播放速度与音量（防止被之前的跳过逻辑遗留的 16x / 静音影响）
        if (video.playbackRate > 4) {
          video.playbackRate = 1;
        }
      }
    } catch (e) { /* 忽略 */ }
  }

  // 通过 YouTube 播放器 API 关闭广告（最根本）
  function disableAdsViaAPI() {
    try {
      const player = document.getElementById('movie_player');
      if (!player) return;

      // 标记为无广告环境
      player.setAttribute('data-ad-playing', 'false');

      // 覆盖播放器的广告配置（如果存在）
      if (player.getPlayerResponse) {
        const resp = player.getPlayerResponse();
        if (resp && resp.adPlacements) {
          resp.adPlacements = [];
        }
        if (resp && resp.playerAds) {
          resp.playerAds = [];
        }
      }
    } catch (e) { /* 忽略 */ }
  }

  // 拦截 YouTube 的广告数据（响应层）
  function patchAdData() {
    // 覆盖 window.ytInitialPlayerResponse 的广告字段
    try {
      if (window.ytInitialPlayerResponse) {
        window.ytInitialPlayerResponse.adPlacements = [];
        window.ytInitialPlayerResponse.playerAds = [];
      }
    } catch (e) { /* 忽略 */ }
  }

  // ============ 2. 字幕翻译（译文直接替换原生字幕文字） ============
  // 抓取 YouTube 原生字幕，翻译成中文，再把译文写回原生字幕元素

  let translatedCache = {};
  let lastCaption = '';
  let lastZh = '';
  let translateTimer = null;
  let captionPollTimer = null;

  // 优先走主进程翻译（Node https，稳定），失败再退回 renderer 的 fetch
  async function translateViaMain(key) {
    try {
      if (window.ytNative && typeof window.ytNative.translate === 'function') {
        const r = await window.ytNative.translate(key);
        if (r) return r;
      }
    } catch (e) { /* 忽略 */ }
    return '';
  }

  // renderer 内兜底：Google 翻译（多数场景主进程已够用，此处仅保底）
  async function fetchGoogleFallback(key) {
    try {
      const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=zh-CN&dt=t&q=' + encodeURIComponent(key);
      const res = await fetch(url);
      if (!res.ok) return '';
      const data = await res.json();
      let out = '';
      if (data && data[0]) out = data[0].map(seg => seg[0]).join('');
      return out;
    } catch (e) { return ''; }
  }

  async function translateText(text) {
    if (!text || !text.trim()) return '';
    const key = text.trim();
    if (translatedCache[key] !== undefined) return translatedCache[key];

    // 主进程翻译（有道 + Google 并发）优先
    let result = await translateViaMain(key);
    // 兜底：主进程失败时走 renderer fetch
    if (!result) result = await fetchGoogleFallback(key);

    if (result) {
      translatedCache[key] = result;
      return result;
    }
    console.log('[字幕翻译] 所有翻译接口均失败: "' + key.slice(0, 30) + '"');
    return '';
  }

  // ============ 批量字幕翻译 ============
  // 字幕是提前可完整获取的（YouTube timedtext 接口），一次性下载全部字幕句，
  // 批量翻译成中文，建立「原文→译文」映射表。播放时查表直接显示，几乎零延迟。

  let batchZhMap = {};      // 原文 -> 译文 映射表（批量翻译结果）
  let batchState = 'idle';  // idle | loading | done
  let currentVideoId = '';

  // 从页面拿当前视频 ID
  function getVideoId() {
    try {
      const m = location.href.match(/[?&]v=([\w-]{11})/);
      if (m) return m[1];
    } catch (e) {}
    return '';
  }

  // 解析字幕数据，支持两种格式：
  // 1. XML（timedtext 旧格式）：<text>标签
  // 2. json3（新格式）：{"events":[{"segs":[{"utf8":"文字"}]}]}
  function parseTimedText(raw) {
    const list = [];
    const seen = new Set();
    const push = (t) => {
      const s = (t || '').replace(/\s+/g, ' ').trim();
      // 过滤无意义字幕：纯音乐/音效标记、空内容
      if (!s) return;
      if (/^\[?(music|拍手|掌声|音乐|音效|applause|laughter|笑声|歌)\]?$/i.test(s)) return;
      if (s === '[music]' || s === '[Music]') return;
      if (!seen.has(s)) { seen.add(s); list.push(s); }
    };
    try {
      if (!raw) return list;
      const trimmed = raw.trim();
      // json3 格式：以 { 开头
      if (trimmed.startsWith('{')) {
        const data = JSON.parse(trimmed);
        const events = data && data.events;
        if (events && events.length) {
          events.forEach(ev => {
            if (ev.segs && ev.segs.length) {
              // 每条 event 拼接所有 seg 的文字
              let line = '';
              ev.segs.forEach(seg => { line += (seg.utf8 || ''); });
              push(line);
            }
          });
          return list;
        }
      }
      // XML 格式：<text> 标签
      const doc = new DOMParser().parseFromString(raw, 'text/xml');
      const texts = doc.getElementsByTagName('text');
      for (let i = 0; i < texts.length; i++) {
        push(texts[i].textContent);
      }
    } catch (e) { /* 忽略 */ }
    return list;
  }

  // 捕获到 timedtext 响应后：解析 + 批量翻译 + 建映射表
  let batchTranslatedVideos = {}; // 已批量翻译过的视频（去重，避免重复请求重复翻译）
  async function handleCapturedCaptions(xml, videoId) {
    if (!videoId || batchTranslatedVideos[videoId]) return; // 已处理过该视频
    if (batchState === 'loading') return; // 正在处理，避免并发重复
    batchTranslatedVideos[videoId] = true;
    batchState = 'loading';
    try {
      const sentences = parseTimedText(xml);
      if (sentences.length === 0) { batchState = 'idle'; return; }
      if (!window.ytNative || !window.ytNative.translateBatch) { batchState = 'idle'; return; }
      console.log('[字幕翻译] 批量翻译 ' + sentences.length + ' 条字幕（视频 ' + videoId + '）');
      const map = await window.ytNative.translateBatch(sentences);
      if (currentVideoId !== videoId) { batchState = 'idle'; return; } // 已切换视频，丢弃
      batchZhMap = map;
      batchState = 'done';
      console.log('[字幕翻译] 批量翻译完成：' + Object.keys(map).length + ' 条');
    } catch (e) {
      console.log('[字幕翻译] 批量翻译失败: ' + e.message);
      batchState = 'idle';
      delete batchTranslatedVideos[videoId];
    }
  }

  // 清除 YouTube player/next 响应中的广告字段（让广告根本不会加载）
  // 返回清理后的 JSON 对象；若非 JSON 或无需清理则返回原对象
  function stripAdFields(obj) {
    try {
      if (!obj || typeof obj !== 'object') return obj;
      const kill = (o) => {
        if (!o || typeof o !== 'object') return;
        for (const key of Object.keys(o)) {
          const k = key;
          // 直接命中广告字段：删除（adRenderer 必须锚定到词首，避免误删 commentThreadRenderer —— 含 "adRenderer" 子串）
          if (/^adPlacement|^playerAds|^adSlots|^adBreak|^adSlot|^getAdBreak|^adBreakRequest|^adType|^adReasons|^adPreload|^adRenderer|^playerAd|^instreamAd|^companionAd/i.test(k)) {
            delete o[k];
            continue;
          }
          // 递归清理嵌套对象/数组
          const v = o[k];
          if (Array.isArray(v)) {
            for (let i = v.length - 1; i >= 0; i--) {
              if (v[i] && typeof v[i] === 'object' && v[i].adPlacements !== undefined) { v.splice(i, 1); }
              else kill(v[i]);
            }
          } else if (v && typeof v === 'object') {
            // 命中 ad*Renderer 类型的节点（youtube 广告渲染器）
            // 必须锚定前缀，避免误删 loadMoreButtonRenderer / commentsHeaderRenderer / badgeRenderer 等含 "ad" 的正常节点
            if (k.indexOf('Renderer') !== -1 && /^(ad|playerAd|instreamAd|companionAd|promo|sponsor)/i.test(k)) { delete o[k]; continue; }
            kill(v);
          }
        }
      };
      kill(obj);
      return obj;
    } catch (e) { return obj; }
  }

  // 判断 URL 是否是 YouTube 的 player/next 接口（含广告数据）
  function isAdCarryingApi(url) {
    if (!url) return false;
    return /youtubei\/v1\/(player|next|browse|search)/i.test(url);
  }

  // Hook fetch：捕获 timedtext 字幕 + 拦截 player/next 响应剥离广告字段
  function hookFetch() {
    const origFetch = window.fetch;
    if (!origFetch) return;
    console.log('[诊断] fetch hook 已安装');
    window.fetch = async function (...args) {
      const url = (args[0] && typeof args[0] === 'string') ? args[0] : (args[0] && args[0].url);
      let resp;
      try {
        resp = await origFetch.apply(this, args);
      } catch (e) {
        throw e; // 网络错误原样抛出，不重复请求
      }
      if (isAdCarryingApi(url) && /youtubei\/v1\/player/i.test(url)) console.log('[诊断] fetch 拦截到 player: ' + url.slice(0, 100));

      // 1) 字幕捕获（失败不影响主流程）
      try {
        if (url && /timedtext/i.test(url) && batchState !== 'done') {
          const clone = resp.clone();
          const text = await clone.text();
          handleCapturedCaptions(text, getVideoId());
        }
      } catch (e) { /* 忽略 */ }

      // 2) 广告字段剥离：拦截 player/next 响应，删除广告数据，让广告不加载
      if (isAdCarryingApi(url)) {
        try {
          const clone = resp.clone();
          const text = await clone.text();
          const obj = JSON.parse(text);
          const isPlayer = /youtubei\/v1\/player/i.test(url);
          const before = (text.match(/adPlacements|adBreakRenderer|playerAds|getAdBreakRequestParams|adSlotRenderer/g) || []).length;
          const stripped = stripAdFields(obj);
          const after = (JSON.stringify(stripped).match(/adPlacements|adBreakRenderer|playerAds|getAdBreakRequestParams|adSlotRenderer/g) || []).length;
          if (isPlayer && (before > 0 || after > 0)) {
            console.log('[诊断] player 广告字段：剥离前 ' + before + ' 处 → 剥离后 ' + after + ' 处');
          }
          return new Response(JSON.stringify(stripped), {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers
          });
        } catch (e) {
          // 解析失败：返回原始响应，不阻断视频加载
          return resp;
        }
      }

      return resp;
    };
  }

  // Hook XMLHttpRequest：捕获 timedtext 响应（YouTube 部分字幕走 XHR）
  function hookXHR() {
    try {
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      console.log('[诊断] XHR hook 已安装');
      XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__yt_url = url;
        return origOpen.call(this, method, url, ...rest);
      };
      XMLHttpRequest.prototype.send = function (...args) {
        const url = this.__yt_url;
        if (url && /timedtext/i.test(url)) {
          this.addEventListener('load', () => {
            try {
              if (this.responseText && batchState !== 'done') {
                handleCapturedCaptions(this.responseText, getVideoId());
              }
            } catch (e) { /* 忽略 */ }
          });
        }
        // 拦截 player/next 响应：剥离广告字段
        if (url && isAdCarryingApi(url)) {
          if (/youtubei\/v1\/player/i.test(url)) console.log('[诊断] XHR 拦截到 player: ' + url.slice(0, 100));
          this.addEventListener('load', () => {
            try {
              if (this.responseText) {
                const before = (this.responseText.match(/adPlacements|adBreakRenderer|playerAds|getAdBreakRequestParams/g) || []).length;
                const stripped = stripAdFields(JSON.parse(this.responseText));
                const newText = JSON.stringify(stripped);
                if (before > 0) console.log('[诊断] XHR 剥离广告字段 ' + before + ' 处');
                // 用 defineProperty 覆盖 response/responseText，让 YouTube 读到无广告数据
                Object.defineProperty(this, 'responseText', {
                  get: () => newText, configurable: true
                });
                try {
                  Object.defineProperty(this, 'response', {
                    get: () => JSON.parse(newText), configurable: true
                  });
                } catch (e2) { /* response 可能已存在，忽略 */ }
              }
            } catch (e) { /* 忽略 */ }
          });
        }
        return origSend.apply(this, args);
      };
    } catch (e) { /* 忽略 */ }
  }

  // 渲染中文翻译字幕：直接把译文替换掉 YouTube 原生字幕的文字内容。
  // 不新建浮动层，完全复用原生字幕的渲染/定位/动画。
  // 注意：YouTube 页面启用了 Trusted Types，禁止 innerHTML，用 textContent 写入。
  function renderSubtitle(original, zh) {
    if (!zh) return;
    // 找到原生字幕的文字元素（.ytp-caption-segment 是逐词/逐行分段）
    const segments = document.querySelectorAll('.ytp-caption-segment');
    if (segments.length === 0) return;

    // 把译文写回字幕：保留第一个 segment 显示完整译文，其余清空（避免重复）
    segments.forEach((seg, i) => {
      seg.textContent = (i === 0) ? zh : '';
    });
  }

  function getCaptionText() {
    // 抓 .ytp-caption-segment（实际字幕文字，新版是逐词/逐行分段）
    const segments = document.querySelectorAll('.ytp-caption-segment');
    if (segments.length > 0) {
      let text = '';
      segments.forEach(seg => { text += (seg.textContent || ''); });
      const t = text.replace(/\s+/g, ' ').trim();
      if (t) return t;
    }
    // 兜底：抓 .ytp-caption-window-container
    const win = document.querySelector('.ytp-caption-window-container');
    if (win) {
      const t = (win.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) return t;
    }
    // 再兜底：.captions-text（旧版）
    const ct = document.querySelector('.captions-text');
    if (ct) {
      const t = (ct.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) return t;
    }
    return '';
  }

  // 字幕变化时：优先查批量映射表（即时显示译文），未命中再实时翻译兜底
  function onCaptionTick() {
    const captions = getCaptionText();
    if (captions && captions !== lastCaption && captions !== lastZh) {
      lastCaption = captions;
      clearTimeout(translateTimer);

      // 1) 批量映射表命中：直接渲染，零延迟
      const hit = batchZhMap[captions];
      if (hit) {
        lastZh = hit;
        try {
          renderSubtitle(captions, hit);
        } catch (e) { /* 忽略 */ }
        return;
      }

      // 2) 未命中（可能批量翻译还没完成，或字幕是增量拼接的）：
      //    尝试查最长前缀匹配（字幕逐词递增时，完整句已在映射表里）
      const prefixHit = longestPrefixHit(captions);
      if (prefixHit) {
        lastZh = prefixHit;
        try {
          renderSubtitle(captions, prefixHit);
        } catch (e) { /* 忽略 */ }
        return;
      }

      // 3) 都未命中：实时翻译兜底
      console.log('[字幕翻译] 未命中映射表，实时翻译: "' + captions.slice(0, 40) + '"');
      translateTimer = setTimeout(async () => {
        const zh = await translateText(captions);
        if (captions === lastCaption && zh) {
          lastZh = zh;
          try {
            renderSubtitle(captions, zh);
          } catch (e) { /* 忽略 */ }
        }
      }, 50);
    } else if (!captions && lastCaption) {
      lastCaption = '';
      lastZh = '';
    }
  }

  // 在批量映射表中查找「当前字幕」的最长前缀匹配
  // （YouTube 字幕逐词递增，如 "熱狂が止まらない。" 可能以 "熱狂が" 开头逐步出现）
  function longestPrefixHit(text) {
    let best = '';
    for (const key in batchZhMap) {
      if (text.indexOf(key) === 0 && key.length > best.length) {
        best = batchZhMap[key];
      }
    }
    return best;
  }

  // 启动字幕监听（可重复调用，幂等）
  function startCaptionWatcher() {
    if (!captionPollTimer) {
      captionPollTimer = setInterval(onCaptionTick, 250);
    }
  }

  // 自动开启字幕（如果用户没开 CC）
  function ensureCaptionsEnabled() {
    try {
      if (document.querySelector('.ytp-caption-segment')) return;
      const ccBtn = document.querySelector('.ytp-subtitles-button');
      if (!ccBtn) return;
      if (ccBtn.getAttribute('aria-pressed') !== 'true') {
        ccBtn.click();
      }
    } catch (e) { /* 忽略 */ }
  }

  // ============ 4. 下载当前视频（mp4） ============
  function showToast(msg) {
    try {
      let t = document.getElementById('yt-native-toast');
      if (!t) {
        t = document.createElement('div');
        t.id = 'yt-native-toast';
        t.style.cssText = [
          'position:fixed', 'bottom:80px', 'left:50%', 'transform:translateX(-50%)',
          'z-index:2147483647', 'background:rgba(0,0,0,.85)', 'color:#fff',
          'font-size:14px', 'padding:10px 20px', 'border-radius:8px',
          'font-family:sans-serif', 'pointer-events:none', 'transition:opacity .3s',
          'max-width:80%', 'text-align:center'
        ].join(';');
        document.body.appendChild(t);
      }
      t.textContent = msg;
      t.style.opacity = '1';
      clearTimeout(t._timer);
      t._timer = setTimeout(() => { t.style.opacity = '0'; }, 4000);
    } catch (e) {}
  }

  function downloadCurrentVideo() {
    try {
      const url = location.href;
      if (!/watch\?/.test(url) && !/youtu\.be\//.test(url)) {
        showToast('⚠️ 请先打开一个视频页面再下载');
        return;
      }
      if (window.ytNative && window.ytNative.downloadVideo) {
        window.ytNative.downloadVideo(url);
        showToast('⏳ 开始下载（yt-dlp），请稍候…');
      }
    } catch (e) {}
  }

  // 暴露到 window，供主进程菜单栏「下载」菜单项调用
  window.downloadCurrentVideo = downloadCurrentVideo;

  // ============ 5. 屏蔽首页推广内容 ============
  // YouTube 首页的「推广视频」/「广告位」，通过隐藏包含广告徽章的元素
  function hidePromotions() {
    try {
      // 隐藏带「推广」/「赞助」标记的内容
      const badgeSelectors = [
        'ytd-badge-supported-renderer', // 广告/推广徽章容器
        'ytd-display-ad-renderer',      // 展示广告
        'ytd-promoted-sparkles-web-renderer',
        'ytd-ad-slot-renderer',
        'ytd-in-feed-ad-layout-renderer',
        'ytd-banner-promo-renderer'
      ];

      // 方法1：直接隐藏广告渲染元素
      badgeSelectors.forEach(sel => {
        document.querySelectorAll(sel).forEach(el => {
          el.style.display = 'none';
        });
      });

      // 方法2：隐藏包含「广告」「推广」「赞助」文字徽章的视频卡片
      document.querySelectorAll('ytd-rich-item-renderer, ytd-video-renderer').forEach(item => {
        const badge = item.querySelector('ytd-badge-supported-renderer');
        if (badge) {
          const text = badge.textContent || '';
          if (/广告|推广|赞助|Ad|Promo|Sponsored/i.test(text)) {
            item.style.display = 'none';
          }
        }
      });
    } catch (e) { /* 忽略 */ }
  }

  // ============ 6. 评论区自动翻译 ============

  const translatedComments = new WeakSet(); // 记录已翻译的按钮，避免重复点击

  function autoTranslateComments() {
    try {
      // 新版 YouTube 评论翻译按钮的精确 selector
      const translateHosts = document.querySelectorAll(
        'ytd-tri-state-button-view-model.translate-button.ytd-comment-view-model'
      );

      translateHosts.forEach(host => {
        const button = host.querySelector('tp-yt-paper-button');
        if (!button || translatedComments.has(button)) return;
        const text = (button.textContent || '').trim();

        // 命中「翻译成中文(中国/台湾/简体)」或「Translate to Chinese」等
        if (/翻译成中文|Translate to Chinese/i.test(text)) {
          translatedComments.add(button);
          button.click();
        }
      });
    } catch (e) { /* 忽略 */ }
  }

  // 自动展开长评论（「展开」按钮），让翻译覆盖完整评论
  function autoExpandComments() {
    try {
      document.querySelectorAll('tp-yt-paper-button span.more-button').forEach(span => {
        const btn = span.closest('tp-yt-paper-button');
        if (btn && span.textContent.trim() === '展开') {
          btn.click();
        }
      });
    } catch (e) { /* 忽略 */ }
  }

  // ============ 7. 启动 ============
  function start() {
    // 监听下载结果
    if (window.ytNative && window.ytNative.onDownloadResult) {
      window.ytNative.onDownloadResult((result) => {
        if (result && result.success) {
          showToast('✅ 下载完成：' + (result.file || ''));
        } else if (result && result.canceled) {
          // 用户取消保存对话框，不提示
        } else if (result && result.error) {
          showToast('❌ 下载失败：' + result.error);
        }
      });
    }

    // 广告跳过：高频轮询（200ms，确保片头/片中广告都被立刻跳过）
    setInterval(skipAds, 200);
    setInterval(disableAdsViaAPI, 1000);

    // 屏蔽首页推广内容
    setInterval(hidePromotions, 1000);

    // 评论区自动翻译 + 展开：轮询 + MutationObserver 监听动态加载
    setInterval(autoTranslateComments, 1000);
    setInterval(autoExpandComments, 1000);
    const commentObserver = new MutationObserver(() => {
      autoExpandComments();
      autoTranslateComments();
      hidePromotions();
    });
    const commentSection = document.getElementById('comments');
    if (commentSection) {
      commentObserver.observe(commentSection, { childList: true, subtree: true });
    }

    // 页面导航后重新打补丁 + 重置批量翻译状态（切换视频时重新捕获新视频的字幕）
    patchAdData();
    window.addEventListener('yt-navigate-finish', () => {
      patchAdData();
      disableAdsViaAPI();
      autoTranslateComments();
      autoExpandComments();
      hidePromotions();
      // 切到新视频：重置批量翻译状态，等新视频的 timedtext 请求被 hook 捕获
      const vid = getVideoId();
      if (vid && vid !== currentVideoId) {
        currentVideoId = vid;
        batchZhMap = {};
        batchState = 'idle';
        console.log('[字幕翻译] 切换到视频 ' + vid + '，等待捕获字幕');
      }
    });

    // 字幕翻译：启动轮询监听（不依赖播放器就绪时机，随时抓字幕）+ 自动开 CC
    startCaptionWatcher();
    setInterval(ensureCaptionsEnabled, 3000);

    // 批量翻译：通过 hook fetch/XHR 捕获 YouTube 的 timedtext 字幕响应
    // 字幕数据是提前完整下载的，捕获后批量翻译，播放时查表即时显示
    hookFetch();
    hookXHR();

    // 主进程 webRequest 捕获到的 timedtext 响应（更可靠，不依赖 renderer hook）
    if (window.ytNative && window.ytNative.onCaptionsCaptured) {
      window.ytNative.onCaptionsCaptured((payload) => {
        const xml = (payload && payload.xml) || payload;
        const vid = (payload && payload.videoId) || getVideoId();
        if (vid) currentVideoId = vid;
        handleCapturedCaptions(xml, vid);
      });
    }

    currentVideoId = getVideoId();
    console.log('[字幕翻译] 已安装字幕捕获 hook（fetch/XHR + 主进程 webRequest），当前视频 ' + currentVideoId);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
