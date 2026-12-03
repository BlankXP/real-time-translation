/* global AudioContext, document, startLiveForTab, sessions */
'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { launchChrome, until } = require('./chrome-cdp');
const { ROOT } = require('./helpers');
const manifest = require('../manifest.json');

const original = 'A browser integration fixture verifies that this page can be translated.';
const caption = 'Synthetic speech from the local transcription service.';
const translation = '本地测试译文';
const markerFrequencies = [800, 1000, 1200, 1400];
const exec = promisify(execFile);

// A continuous voiced tone passes local VAD. Short, cyclic markers reveal missing
// or duplicated samples independently of the response from the fake ASR service.
function playFixture(frequencies) {
  const audio = new AudioContext();
  const buffer = audio.createBuffer(1, audio.sampleRate * 40, audio.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let sample = 0; sample < samples.length; sample++) {
    const time = sample / buffer.sampleRate;
    const slot = Math.floor(time / 0.08);
    const marker = time - slot * 0.08 < 0.02 ? Math.sin(2 * Math.PI * frequencies[slot % frequencies.length] * time) * 0.12 : 0;
    samples[sample] = Math.sin(2 * Math.PI * 200 * time) * 0.25 + marker;
  }
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(audio.destination);
  source.start();
  return audio.resume().then(() => audio.state);
}

function wavFromUpload(body) {
  const start = body.indexOf('RIFF');
  assert.ok(start >= 0, 'multipart 上传应包含 WAV');
  const wav = body.subarray(start);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  const length = wav.readUInt32LE(40);
  assert.equal(wav.readUInt32LE(4), length + 36);
  assert.ok(wav.length >= length + 44);
  return wav.subarray(44, 44 + length);
}

function assertContinuousAudio(chunks) {
  const pcm = Buffer.concat(chunks);
  const seam = chunks[0].length;
  const margin = 320 * 32;
  const markers = [];
  for (let offset = seam - margin; offset + 160 <= seam + margin; offset += 160) {
    let strongest = 0;
    let marker = -1;
    for (const [index, frequency] of markerFrequencies.entries()) {
      let sine = 0;
      let cosine = 0;
      for (let i = 0; i < 80; i++) {
        const sample = pcm.readInt16LE(offset + 2 * i) / 32768;
        const phase = 2 * Math.PI * frequency * i / 16000;
        sine += sample * Math.sin(phase);
        cosine += sample * Math.cos(phase);
      }
      const power = sine * sine + cosine * cosine;
      if (power > strongest && power > 2) {
        strongest = power;
        marker = index;
      }
    }
    if (marker >= 0 && markers.at(-1)?.index !== marker) markers.push({ index: marker, ms: offset / 32 });
  }
  assert.ok(markers.length >= 7, '两片接缝前后都应捕获到标记');
  for (let i = 1; i < markers.length; i++) {
    const previous = markers[i - 1];
    const current = markers[i];
    const elapsed = current.ms - previous.ms;
    assert.ok(current.index === (previous.index + 1) % markerFrequencies.length && Math.abs(elapsed - 80) <= 15,
      `标记不连续：${previous.index}@${previous.ms}ms → ${current.index}@${current.ms}ms`);
  }
}

async function localService() {
  const uploads = [];
  const translations = [];
  const service = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<title>BPFlow integration</title><main><p id="fixture">${original}</p></main>`);
        return;
      }
      const body = [];
      for await (const chunk of req) body.push(chunk);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/audio/transcriptions') {
        uploads.push(Buffer.concat(body));
        res.end(JSON.stringify({ text: caption }));
      } else if (req.url === '/v1/chat/completions') {
        const { messages } = JSON.parse(Buffer.concat(body).toString());
        const texts = JSON.parse(messages.find(({ role }) => role === 'user').content);
        translations.push(...texts);
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(texts.map(() => translation)) } }] }));
      } else {
        res.writeHead(404).end();
      }
    } catch (error) {
      res.writeHead(500).end();
    }
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  return { uploads, translations, url: `http://127.0.0.1:${service.address().port}`,
    close: () => new Promise((resolve) => { service.close(resolve); service.closeAllConnections(); }) };
}

async function toggleLive(chrome, page) {
  await page.command('Page.bringToFront');
  if (process.platform === 'win32') {
    await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$app = New-Object -ComObject WScript.Shell; if (!$app.AppActivate([int]$env:BPFLOW_CHROME_PID)) { throw 'Test Chrome window not found' }; $app.SendKeys('%+l')"],
    { env: { ...process.env, BPFLOW_CHROME_PID: String(chrome.pid) }, windowsHide: true, timeout: 5000 });
  } else {
    const { stdout } = await exec('xdotool', ['search', '--onlyvisible', '--pid', String(chrome.pid)]);
    await exec('xdotool', ['windowfocus', '--sync', stdout.trim().split('\n')[0], 'key', '--clearmodifiers', 'alt+shift+l'], { timeout: 5000 });
  }
}

test('Chrome 安装、设置迁移、网页翻译、音频捕获和 Worker 重启', { timeout: 90000 }, async (t) => {
  const service = await localService();
  t.after(service.close);
  const chrome = await launchChrome(process.env.CHROME_EXTENSION_PATH || ROOT);
  t.after(chrome.close);
  const version = await chrome.send('Browser.getVersion');
  const major = Number(version.product.match(/\/(\d+)/)[1]);
  assert.ok(major >= Number(manifest.minimum_chrome_version));
  if (process.env.CHROME_EXPECTED_VERSION) assert.equal(version.product.split('/')[1], process.env.CHROME_EXPECTED_VERSION);
  console.log(version.product);

  const getTarget = (suffix) => until(suffix, async () => (await chrome.targets()).find((target) => target.url.endsWith(suffix)));
  const open = async (url) => chrome.attach((await chrome.send('Target.createTarget', { url })).targetId);
  const manager = await open('chrome://extensions/');
  const installed = await until('加载扩展', () => manager.eval(async (name) => (await chrome.developerPrivate
    .getExtensionsInfo({ includeDisabled: true, includeTerminated: true })).find((entry) => entry.name === name), manifest.name).catch(() => false));
  assert.equal(installed.state, 'ENABLED');
  assert.deepEqual(installed.installWarnings, []);
  const extension = 'chrome-extension://' + installed.id;
  const options = await open(extension + '/options/options.html');
  const readSettings = () => options.eval(() => chrome.runtime.sendMessage({ type: 'lf:getEditableSettings' }));
  await until('设置页加载', () => options.eval(() => !!chrome.runtime?.id).catch(() => false));
  const initialSettings = await readSettings();
  assert.equal(initialSettings.ok, true, initialSettings.error);
  const initialWorker = await getTarget('/background/background.js');
  let worker = await chrome.attach(initialWorker.targetId);
  assert.equal(await worker.eval(() => chrome.runtime.getManifest().version), manifest.version);
  assert.equal(await worker.eval(async () => (await chrome.commands.getAll()).find((entry) => entry.name === 'live-captions').shortcut), 'Alt+Shift+L');

  const token = 'integration-test-token';
  await worker.eval((baseUrl, apiKey) => chrome.storage.sync.set({ settings: {
    displayMode: 'replace', targetLang: 'zh-CN', activeProviderId: 'local-integration',
    providers: [{ id: 'local-integration', type: 'openai', name: 'Local', enabled: true, model: 'test', baseUrl, apiKey }],
    voice: { engine: 'openai', openai: { baseUrl, model: 'test-asr', apiKey: '' } }
  } }), service.url + '/v1', token);
  const migrated = await until('设置迁移', async () => (await readSettings())?.settings);
  assert.equal(migrated.providers[0].apiKey, token);
  const stored = await options.eval(async () => ({ sync: await chrome.storage.sync.get('settings'),
    local: await chrome.storage.local.get('lf:secrets'), restrictedLocal: typeof chrome.storage.local.setAccessLevel === 'function' }));
  assert.ok(!JSON.stringify(stored.sync).includes(token));
  assert.equal(JSON.stringify(stored.local).includes(token), stored.restrictedLocal);

  const page = await open(service.url + '/fixture');
  await until('测试网页', () => page.eval(() => !!document.getElementById('fixture')));
  const tabId = await worker.eval(async (url) => (await chrome.tabs.query({ active: true })).find((tab) => tab.url === url).id, service.url + '/fixture');
  const sendPage = (msg) => worker.eval((id, message) => chrome.tabs.sendMessage(id, message), tabId, msg);
  await until('内容脚本注入', () => sendPage({ type: 'lf:status' }).catch(() => false));
  assert.equal((await sendPage({ type: 'lf:toggle', value: true })).ok, true);
  await until('网页译文', () => page.eval((text) => document.querySelector('#fixture').innerText === text, translation));
  assert.ok(service.translations.includes(original));
  assert.equal((await sendPage({ type: 'lf:toggle', value: false })).ok, true);
  await until('还原网页原文', () => page.eval((text) => document.querySelector('#fixture').innerText === text, original));

  await page.eval(() => {
    const main = document.querySelector('main');
    const interactive = document.createElement('p');
    interactive.innerHTML = 'Read <a href="#details">more details</a> <button>Apply</button>';
    interactive.id = 'interactive';
    main.appendChild(interactive);
    const collapsed = document.createElement('section');
    collapsed.id = 'collapsed';
    collapsed.hidden = true;
    collapsed.innerHTML = '<p>Newly visible content.</p>';
    main.appendChild(collapsed);
  });
  assert.equal((await sendPage({ type: 'lf:toggle', value: true })).ok, true);
  await until('替换模式保留网页按钮和链接', () => page.eval(() => {
    const paragraph = document.querySelector('#interactive');
    return paragraph.nextElementSibling?.tagName === 'LF-TRANSLATION'
      && Array.from(paragraph.querySelectorAll('a,button')).every((control) => control.checkVisibility());
  }));
  await page.eval(() => { document.querySelector('#collapsed').hidden = false; });
  await until('展开容器后自动补译', () => page.eval(() => !!document.querySelector('#collapsed lf-text')));
  await sendPage({ type: 'lf:toggle', value: false });

  // Confirm Chrome rejects capture before the real extension keyboard shortcut grants activeTab.
  assert.equal((await worker.eval((id) => startLiveForTab(id), tabId)).code, 'needInvocation');
  const { result: audio } = await page.command('Runtime.evaluate', {
    expression: `(${playFixture})(${JSON.stringify(markerFrequencies)})`, userGesture: true, awaitPromise: true, returnByValue: true
  });
  assert.equal(audio.value, 'running');
  await toggleLive(chrome, page);
  const readLive = () => options.eval(async (id) => (await chrome.storage.session.get('lf:live'))['lf:live']?.[id], tabId);
  const live = await until('键盘快捷键启动标签页捕获', readLive);
  let offscreen = await chrome.attach((await getTarget('/offscreen/offscreen.html')).targetId);
  const rememberTrack = () => offscreen.eval((id) => { globalThis.testTrack = sessions.get(id).stream.getAudioTracks()[0]; }, tabId);
  const trackState = () => offscreen.eval(() => globalThis.testTrack.readyState);
  await rememberTrack();
  assert.equal(await trackState(), 'live');
  await until('收到两段录音', () => service.uploads.length >= 2, 22000);
  const parts = service.uploads.slice(0, 2).map(wavFromUpload);
  assert.deepEqual(parts.map((part) => part.length / 2), [80000, 80000]);
  assertContinuousAudio(parts);
  await until('转写译文', () => service.translations.includes(caption));
  await until('网页直播字幕', () => page.eval((text) => document.querySelector('#lf-video-host')?.shadowRoot
    .getElementById('lv-stack').textContent.includes(text), translation));

  await options.eval(async () => chrome.tabs.update((await chrome.tabs.getCurrent()).id, { active: true }));
  assert.equal(await worker.eval(async (id) => (await chrome.tabs.get(id)).active, tabId), false);
  const backgroundUploads = service.uploads.length;
  await until('背景标签页继续上传音频', () => service.uploads.length > backgroundUploads);

  await worker.eval(() => { globalThis.testWorkerStarted = true; });
  assert.equal((await chrome.send('Target.closeTarget', { targetId: initialWorker.targetId })).success, true);
  await until('旧 Worker 退出', async () => !(await chrome.targets()).some(({ targetId }) => targetId === initialWorker.targetId));
  assert.equal((await readSettings()).settings.providers[0].apiKey, token);
  worker = await chrome.attach((await getTarget('/background/background.js')).targetId);
  assert.equal(await worker.eval(() => globalThis.testWorkerStarted), undefined);
  assert.equal((await readLive()).gen, live.gen);
  assert.equal(await trackState(), 'live');

  const stopPoint = await page.eval(() => {
    const button = document.querySelector('#lf-video-host').shadowRoot.getElementById('lv-stop');
    const rect = button.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, button: 'left', clickCount: 1 };
  });
  await page.command('Input.dispatchMouseEvent', { ...stopPoint, type: 'mousePressed' });
  await page.command('Input.dispatchMouseEvent', { ...stopPoint, type: 'mouseReleased' });
  await until('停止后释放捕获轨道及会话', async () => await trackState() === 'ended' && !await readLive());
  const stoppedUploads = service.uploads.length;
  await delay(5500);
  assert.equal(service.uploads.length, stoppedUploads);

  const baseline = (await readSettings()).settings;
  const withDelay = { ...baseline, voice: { ...baseline.voice, playbackDelayMs: 1000, syncVideo: true } };
  const saved = await options.eval((before, settings) => chrome.runtime.sendMessage({
    type: 'lf:saveSettings', baseline: before, settings
  }), baseline, withDelay);
  assert.equal(saved.ok, true);
  await page.eval(async () => {
    const player = document.createElement('div');
    player.style.position = 'relative';
    const video = document.createElement('video');
    video.muted = true;
    video.width = 480;
    video.height = 270;
    player.appendChild(video);
    document.body.appendChild(player);
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 270;
    const drawing = canvas.getContext('2d');
    let frame = 0;
    const paint = () => {
      drawing.fillStyle = frame++ % 2 === 0 ? '#ddd' : '#333';
      drawing.fillRect(0, 0, 480, 270);
    };
    paint();
    video.srcObject = canvas.captureStream(10);
    setInterval(paint, 100);
    await video.play();
  });
  await options.eval((id) => chrome.tabs.update(id, { active: true }), tabId);
  await toggleLive(chrome, page);
  const delayed = await until('重新开始捕获', readLive);
  if (delayed.playbackDelayMs > 0) {
    assert.equal(delayed.playbackDelayMs, 1000);
    await until('延迟画面实际播放', () => page.eval(() => document.querySelector('#lf-sync-host')
      ?.shadowRoot.querySelector('video').currentTime > 0), 15000);
    console.log('已验证音频延迟和延迟画面播放');
  } else {
    assert.equal(await page.eval(() => !!document.querySelector('#lf-sync-host')), false);
    console.log('已验证音频直通时不启动延迟画面');
  }
  offscreen = await chrome.attach((await getTarget('/offscreen/offscreen.html')).targetId);
  await rememberTrack();
  await page.command('Page.navigate', { url: service.url + '/fixture-next' });
  await until('完整导航后释放捕获轨道及会话', async () => await trackState() === 'ended' && !await readLive());
  await until('导航后新页面内容脚本就绪', async () => (await sendPage({ type: 'lf:status' }).catch(() => null))?.ok);
  await toggleLive(chrome, page);
  await until('导航后重新开始捕获', readLive);
  await rememberTrack();
  await chrome.send('Target.closeTarget', { targetId: page.targetId });
  await until('关闭标签页后释放捕获轨道及会话', async () => await trackState() === 'ended' && !await readLive());
});
