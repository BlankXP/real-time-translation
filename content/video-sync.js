/* Delays video playback for one live caption session. */
(() => {
  'use strict';

  function createVideoSync({ findMainVideo, onError }) {
    const sync = {
      active: false,
      generation: 0,
      delayMs: 0,
      anchor: null, host: null, video: null,   // 覆盖层宿主与视频
      srcVideo: null, stream: null, rec: null, // 原视频与其媒体流、录制器
      queue: [],        // [{at, data}] 已录制、尚未放行的分片
      appendQueue: [],  // 待追加进 MSE 的分片
      appending: false,
      ms: null, sb: null, url: '',
      mime: '', appended: 0, appendRetries: 0,
      recStartWall: 0,  // 录制起点的墙钟时间（实测画面延迟 = now - (recStartWall + currentTime)）
      videoBps: 2500000, // 录制码率（按源分辨率动态设定）
      findRetries: 0,    // 「未找到视频元素」重试计数（日志节流用）
      pumpTimer: null, evictTimer: null, posTimer: null, stallTimer: null, retryTimer: null,
      ro: null,
      track: null,
      controller: null
    };

    /**
     * 选取 Recorder 与 MSE 均支持的视频编码（webm 容器）。
     * VP8 优先：软编码速度显著快于 VP9，长时间实时编码更稳（VP9 过载丢帧会引发卡顿）。
     */
    function pickSyncMime() {
      const cands = ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
      for (const m of cands) {
        try {
          if (MediaRecorder.isTypeSupported(m) && MediaSource.isTypeSupported(m)) return m;
        } catch (e) { /* noop */ }
      }
      return '';
    }

    /** 覆盖层视频对齐原视频矩形（相对宿主坐标系） */
    function positionSyncVideo() {
      if (!sync.active || !sync.host || !sync.srcVideo || !sync.video) return;
      try {
        const vr = sync.srcVideo.getBoundingClientRect();
        const hr = sync.host.getBoundingClientRect();
        const v = sync.video;
        v.style.left = (vr.left - hr.left) + 'px';
        v.style.top = (vr.top - hr.top) + 'px';
        v.style.width = vr.width + 'px';
        v.style.height = vr.height + 'px';
      } catch (e) { /* noop */ }
    }

    /** 确保 MSE 与 SourceBuffer 就绪（懒初始化，返回 Promise） */
    function ensureSyncMSE() {
      if (sync.sb) return Promise.resolve();
      if (!sync.ms) {
        const source = sync.ms = new MediaSource();
        source.addEventListener('sourceopen', () => {
          if (sync.ms !== source) return;
          try {
            sync.sb = source.addSourceBuffer(sync.mime);
            sync.sb.mode = 'segments';
          } catch (e) {
            failSync('无法初始化画面同步播放器');
          }
        }, { once: true });
        sync.url = URL.createObjectURL(source);
        sync.video.src = sync.url;
        sync.video.play().catch(() => {
          if (sync.ms === source) failSync('无法播放延迟画面');
        });
      }
      const signal = sync.controller.signal;
      return new Promise((resolve) => {
        const source = sync.ms;
        const ready = () => {
          clearTimeout(timer);
          source.removeEventListener('sourceopen', ready);
          signal.removeEventListener('abort', ready);
          resolve();
        };
        const timer = setTimeout(() => {
          ready();
          failSync('画面同步播放器初始化超时');
        }, 5000);
        source.addEventListener('sourceopen', ready, { once: true });
        signal.addEventListener('abort', ready, { once: true });
      });
    }

    /**
     * 追加一个分片到 SourceBuffer。
     * 关键：分片永不丢弃——SourceBuffer 正在更新（常见于 evict 的 remove 进行中）时
     * appendBuffer 会抛 InvalidStateError，若吞掉该分片将造成时间戳跳变 + 编码参考链
     * 断裂（后续 P 帧找不到参考帧 → 画面撕裂花屏）。此处返回 'retry' 由调用方重新入队。
     * @returns {Promise<'ok'|'retry'|'skip'>}
     */
    function appendSyncOne(blob) {
      return new Promise((resolve) => {
        const sb = sync.sb;
        if (!sb || !sync.active) { resolve('skip'); return; }
        const signal = sync.controller.signal;
        const busy = sb.updating;
        let settled = false;
        const finish = (r) => {
          if (settled) return;
          settled = true;
          sb.removeEventListener('updateend', onUpdateEnd);
          sb.removeEventListener('error', failed);
          signal.removeEventListener('abort', cancel);
          clearTimeout(timer);
          resolve(r);
        };
        const onUpdateEnd = () => finish(busy ? 'retry' : 'ok');
        const failed = () => finish('retry');
        const cancel = () => finish('skip');
        const timer = setTimeout(failed, busy ? 1000 : 3000);
        sb.addEventListener('updateend', onUpdateEnd);
        sb.addEventListener('error', failed);
        signal.addEventListener('abort', cancel, { once: true });
        if (busy) return;
        blob.arrayBuffer().then((buf) => {
          if (settled) return;
          try { sb.appendBuffer(buf); }
          catch (e) { failed(); }
        }).catch(failed);
      });
    }

    /** 串行消费追加队列（'retry' 的分片回到队首，等下一轮泵再试） */
    async function drainSyncAppends() {
      if (sync.appending || !sync.appendQueue.length) return;
      const generation = sync.generation;
      sync.appending = true;
      try {
        while (sync.appendQueue.length && sync.active) {
          await ensureSyncMSE();
          if (generation !== sync.generation || !sync.sb) return;
          const blob = sync.appendQueue.shift();
          const r = await appendSyncOne(blob);
          if (generation !== sync.generation) return;
          if (r === 'retry') {
            sync.appendQueue.unshift(blob); // 放回队首，保持顺序
            sync.appendRetries = (sync.appendRetries || 0) + 1;
            if (sync.appendRetries === 20 || sync.appendRetries % 200 === 0) {
              console.log('[LF-SYNC] appendBuffer 持续重试中（已 ' + sync.appendRetries + ' 次，分片未丢弃）');
            }
            break; // 本轮结束，等 pumpTimer 下个 tick 再试
          }
          sync.appended++;
        }
      } catch (error) {
        if (generation === sync.generation) failSync('画面同步播放器发生错误');
      } finally {
        if (generation === sync.generation) sync.appending = false;
      }
    }

    /**
     * 追加队列上限（片）。MSE 永久性失败（编码器异常 / 资源耗尽）时，appendBuffer 每轮只
     * 退一片、ondataavailable 却每秒灌一片，队列（每片 ~0.5-1MB）会无限膨胀。
     * 超限即熔断画面同步 —— 保住声音与字幕，好过把整个标签页拖到 OOM。
     */
    const SYNC_APPEND_MAX = 30;

    /** 定时泵：放行滞留满 N 秒的分片进 MSE（150ms 间隔，降低一次放行多片的突发） */
    function pumpSyncQueue() {
      if (!sync.active) return;
      const now = Date.now();
      while (sync.queue.length && now - sync.queue[0].at >= sync.delayMs) {
        sync.appendQueue.push(sync.queue.shift().data);
      }
      if (sync.appendQueue.length > SYNC_APPEND_MAX) {
        console.warn('[LF-SYNC] 追加队列积压 ' + sync.appendQueue.length + ' 片，判定 MSE 已不可用，停用画面同步');
        failSync('画面同步已停用（视频解码异常）');
        return;
      }
      drainSyncAppends();
    }

    /**
     * 定期回收已播放的缓冲（防 SourceBuffer 撑满）。
     * 与追加协调：追加队列为空时才执行 remove（remove 期间 updating 会阻塞 appendBuffer，
     * 虽有重试兜底，仍以不竞争为上）；删除幅度温和，保留最近 5 秒已播数据。
     */
    function evictSyncBuffer() {
      const sb = sync.sb;
      if (!sb || sb.updating || sync.appendQueue.length || sync.appending) return; // 追加优先
      if (!sync.video || !sync.video.currentTime) return;
      try { sb.remove(0, Math.max(0, sync.video.currentTime - 5)); } catch (e) { /* noop */ }
    }

    /**
     * stall 看门狗：覆盖层视频缓冲耗尽定格（readyState 低）且缓冲已有新数据 →
     * 跳到缓冲尾部附近恢复播放（丢 <1 秒内容，优于无限定格）；
     * 播放持续落后缓冲尾部（帧率抖动累积）→ 短时 1.02 倍速追赶，追上后回 1.0。
     */
    function watchSyncStall() {
      const v = sync.video;
      if (!sync.active || !v || !v.buffered || !v.buffered.length) return;
      const end = v.buffered.end(v.buffered.length - 1);
      if (v.readyState <= 2 && end - v.currentTime > 1.5) {
        // 缓冲就绪但播放停滞：跳到尾部前 0.3 秒恢复
        try {
          v.currentTime = Math.max(v.buffered.start(v.buffered.length - 1), end - 0.3);
          console.log('[LF-SYNC] stall 恢复：跳至 ' + v.currentTime.toFixed(1) + 's（缓冲尾部 ' + end.toFixed(1) + 's）');
        } catch (e) { /* noop */ }
      } else if (v.readyState >= 3 && end - v.currentTime > 2.5) {
        if (v.playbackRate === 1) {
          v.playbackRate = 1.02; // 微速追赶，避免停顿累积
          console.log('[LF-SYNC] 播放落后缓冲 ' + (end - v.currentTime).toFixed(1) + 's，1.02x 追赶中');
        }
      } else if (v.playbackRate !== 1) {
        v.playbackRate = 1; // 追上了，恢复正常速
      }
    }

    /** 视频轨道结束（换清晰度/换元素）→ 重建同步链路（保留当前实际队列延迟） */
    function rebuildSync() {
      if (!sync.active) return;
      console.log('[LF-SYNC] 视频轨道结束（换源/换清晰度），2 秒后重建画面同步');
      const delay = sync.delayMs; // 已含 trim 的实际队列延迟，重建时沿用
      stopSyncVideo();
      scheduleRetry(delay);
    }

    function scheduleRetry(baseDelayMs, trimMs) {
      clearTimeout(sync.retryTimer);
      sync.retryTimer = setTimeout(() => startSyncVideo(baseDelayMs, trimMs), 2000);
    }

    function failSync(message) {
      stopSyncVideo();
      onError(message);
    }

    /**
     * 启动画面同步：captureStream → MediaRecorder(1s 分片) → N 秒队列 → MSE 覆盖层重放。
     * @param {number} baseDelayMs 基础延迟毫秒数（= playbackDelayMs）
     * @param {number} [trimMs] 画面延迟微调（videoDelayTrimMs，±3s）：
     *                          画面链路固有延迟比声音链路多，负值让画面提前补偿
     */
    function startSyncVideo(baseDelayMs, trimMs) {
      // 队列延迟 = 基础延迟 + 微调；下限 1s（MSE 1 秒分片的最小可行缓冲）
      const delayMs = Math.max(1000, baseDelayMs + (trimMs || 0));
      if (sync.active || !(baseDelayMs > 0)) return;
      clearTimeout(sync.retryTimer);
      const v = findMainVideo();
      if (!v) {
        // 深查也未见（closed Shadow Root / 跨域 iframe / 尚未加载）：日志节流，避免每 2 秒刷屏
        sync.findRetries = (sync.findRetries || 0) + 1;
        if (sync.findRetries <= 3 || sync.findRetries % 15 === 0) {
          console.log('[LF-SYNC] 未找到视频元素（第 ' + sync.findRetries + ' 次，可能位于受保护的播放器内或尚未加载），'
            + '2 秒后重试；声音与字幕不受影响');
        }
        scheduleRetry(baseDelayMs, trimMs);
        return;
      }
      sync.findRetries = 0;
      const anchor = v.parentElement;
      const mime = pickSyncMime();
      if (!anchor || !mime) {
        failSync('当前播放器或浏览器不支持画面同步');
        return;
      }
      let stream = null;
      try {
        const cap = v.captureStream || v.webkitCaptureStream;
        if (!cap) throw new Error('浏览器不支持 captureStream');
        stream = cap.call(v);
      } catch (e) {
        failSync('无法捕获播放器画面');
        return;
      }
      const track = stream && stream.getVideoTracks()[0];
      if (!track) {
        console.log('[LF-SYNC] 视频流无视频轨，2 秒后重试');
        stream?.getTracks().forEach((item) => item.stop());
        scheduleRetry(baseDelayMs, trimMs);
        return;
      }

      sync.active = true;
      sync.controller = new AbortController();
      sync.delayMs = delayMs;
      sync.srcVideo = v;
      sync.stream = stream;
      sync.mime = mime;
      sync.track = track;
      sync.recStartWall = Date.now();

      // 覆盖层宿主：挂在原视频的父元素、紧随其后插入。
      // 关键：不靠 z-index 压制（Twitch 等站点的控制条 z-index 为 auto/0，若覆盖层用更高
      // z-index 会视觉遮挡控制条）；同层级下 DOM 顺序后者绘制在上——紧随原视频即可盖住它，
      // 而控制条等后续兄弟元素仍在覆盖层之上。z-index 与原视频取同值（同值时 DOM 序决胜）。
      const host = document.createElement('div');
      host.id = 'lf-sync-host';
      host.setAttribute('data-lf-skip', '1');
      host.style.position = 'absolute';
      host.style.inset = '0';
      try {
        const vz = getComputedStyle(v).zIndex;
        if (vz && vz !== 'auto') host.style.zIndex = vz; // 同值 + DOM 序在后 → 必盖住原视频
      } catch (e) { /* noop */ }
      host.style.pointerEvents = 'none';
      host.style.overflow = 'hidden';
      host.style.visibility = 'hidden';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `
        <style>
          video { position: absolute; object-fit: contain; background: #000; }
        </style>
        <video id="sv" muted autoplay playsinline></video>
      `;
      anchor.insertBefore(host, v.nextSibling);
      sync.anchor = anchor;
      sync.host = host;
      sync.video = root.getElementById('sv');
      sync.video.addEventListener('playing', () => { host.style.visibility = ''; }, { once: true });

      // 轨道结束（换源）→ 重建
      track.addEventListener('ended', rebuildSync);

      // 仅录制视频轨（声音由 offscreen 延迟回放，避免双声）
      const vOnly = new MediaStream();
      vOnly.addTrack(track);
      // 码率按源分辨率动态设定：1080p≈8Mbps / 720p≈3.5Mbps（覆盖 60fps 高运动画面，
      // 码率不足会产生块效应——高运动场景的"撕裂感"多源于此）；上限 10Mbps
      const vw = v.videoWidth || 1280, vh = v.videoHeight || 720;
      sync.videoBps = Math.min(10000000, Math.max(2500000, Math.round(vw * vh * 3.8)));
      try {
        sync.rec = new MediaRecorder(vOnly, { mimeType: mime, videoBitsPerSecond: sync.videoBps });
        sync.rec.ondataavailable = (e) => {
          if (e.data?.size) sync.queue.push({ at: Date.now(), data: e.data });
        };
        sync.rec.onerror = () => failSync('画面录制发生错误');
        sync.rec.start(1000);
      } catch (e) {
        failSync('无法启动画面录制');
        return;
      }

      // 泵 / 缓冲回收 / stall 看门狗 / 位置跟随
      sync.pumpTimer = setInterval(pumpSyncQueue, 150);
      sync.evictTimer = setInterval(evictSyncBuffer, 15000);
      sync.stallTimer = setInterval(watchSyncStall, 1000);
      positionSyncVideo();
      try {
        sync.ro = new ResizeObserver(positionSyncVideo);
        sync.ro.observe(v);
        if (anchor !== document.body) sync.ro.observe(anchor);
      } catch (e) { /* noop */ }
      window.addEventListener('resize', positionSyncVideo);
      document.addEventListener('fullscreenchange', positionSyncVideo);
      sync.posTimer = setInterval(positionSyncVideo, 2000); // 兜底轮询

      const trimInfo = (trimMs || 0) ? '，微调 ' + ((trimMs > 0 ? '+' : '') + (trimMs / 1000) + 's') : '';
      console.log('[LF-SYNC] 画面同步已启动：画面队列延迟 ' + (delayMs / 1000) + 's' + trimInfo
        + '（声音延迟 ' + (baseDelayMs / 1000) + 's；对照口型可调「画面延迟微调」）');
    }

    /** 停止画面同步并清理（原视频全程未被修改，移除覆盖层即恢复） */
    function stopSyncVideo() {
      clearTimeout(sync.retryTimer);
      sync.findRetries = 0; // 重置「未找到视频」重试计数（下次启动从头计）
      if (!sync.active) return;
      sync.active = false;
      sync.generation++;
      sync.controller.abort();
      sync.controller = null;
      clearInterval(sync.pumpTimer); clearInterval(sync.evictTimer); clearInterval(sync.posTimer);
      clearInterval(sync.stallTimer);
      if (sync.ro) { try { sync.ro.disconnect(); } catch (e) { /* noop */ } sync.ro = null; }
      window.removeEventListener('resize', positionSyncVideo);
      document.removeEventListener('fullscreenchange', positionSyncVideo);
      if (sync.rec) {
        sync.rec.ondataavailable = sync.rec.onerror = null;
        try { if (sync.rec.state !== 'inactive') sync.rec.stop(); } catch (error) { /* 录制器可能刚结束 */ }
      }
      sync.track?.removeEventListener('ended', rebuildSync);
      sync.track = null;
      if (sync.stream) sync.stream.getTracks().forEach((track) => track.stop());
      try { if (sync.video && sync.video.playbackRate !== 1) sync.video.playbackRate = 1; } catch (e) { /* noop */ }
      try { if (sync.sb) sync.sb.abort(); } catch (e) { /* noop */ }
      try { if (sync.ms) sync.ms.endOfStream(); } catch (e) { /* noop */ }
      if (sync.url) { try { URL.revokeObjectURL(sync.url); } catch (e) { /* noop */ } }
      if (sync.host) { try { sync.host.remove(); } catch (e) { /* noop */ } }
      sync.host = null; sync.video = null; sync.srcVideo = null; sync.stream = null;
      sync.rec = null; sync.ms = null; sync.sb = null; sync.url = '';
      sync.queue = []; sync.appendQueue = []; sync.appending = false; sync.appended = 0; sync.appendRetries = 0;
      console.log('[LF-SYNC] 画面同步已停止');
    }

    function status() { return {
      active: sync.active,
      delayMs: sync.delayMs,
      queued: sync.queue.length,
      appending: sync.appendQueue.length,
      appended: sync.appended,
      appendRetries: sync.appendRetries, // appendBuffer 冲突重试次数（非零属正常，分片未丢）
      videoBps: sync.videoBps,
      // 实测画面延迟：now - (录制起点 + 播放位置) = 分片滞留 + 链路固有延迟（分片/MSE/解码）
      // 与声音延迟相减即「画面-声音」偏差，可直接作为「画面延迟微调」的参考值
      measuredVideoDelayMs: (sync.active && sync.video && sync.recStartWall)
        ? Math.round(Date.now() - (sync.recStartWall + sync.video.currentTime * 1000))
        : null,
      overlayVideo: sync.video ? {
        readyState: sync.video.readyState,
        paused: sync.video.paused,
        currentTime: +sync.video.currentTime.toFixed(1),
        buffered: (sync.video.buffered && sync.video.buffered.length)
          ? [+(sync.video.buffered.start(0)).toFixed(1), +(sync.video.buffered.end(0)).toFixed(1)]
          : null
      } : null,
      srcVideo: sync.srcVideo ? {
        readyState: sync.srcVideo.readyState,
        paused: sync.srcVideo.paused,
        currentTime: +sync.srcVideo.currentTime.toFixed(1)
      } : null
    }; }


    return { start: startSyncVideo, stop: stopSyncVideo, status };
  }

  globalThis.LF_CREATE_VIDEO_SYNC = createVideoSync;
})();
