'use strict';

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function until(label, check, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('等待超时：' + label);
}

async function launchChrome(extensionPath) {
  const executable = process.env.CHROME_PATH;
  if (!executable) throw new Error('请设置 CHROME_PATH 指向 Chrome for Testing 可执行文件');
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'bpflow-chrome-'));
  const browser = spawn(executable, [
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--remote-debugging-port=0', '--user-data-dir=' + profile,
    '--disable-extensions-except=' + extensionPath, '--load-extension=' + extensionPath, 'about:blank'
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let browserError;
  let stderr = '';
  browser.on('error', (error) => { browserError = error; });
  browser.stderr.on('data', (data) => { stderr = (stderr + data).slice(-4000); });
  let socket;
  let send;

  async function close() {
    if (socket?.readyState === WebSocket.OPEN) {
      await send('Browser.close').catch(() => {});
      socket.close();
    }
    if (browser.pid && browser.exitCode === null) {
      const exited = once(browser, 'exit');
      if (await Promise.race([exited.then(() => false), delay(2000, true, { ref: false })])) {
        browser.kill();
        await exited;
      }
    }
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  try {
    const endpoint = await until('Chrome 调试端口', async () => {
      if (browserError) throw browserError;
      if (browser.exitCode !== null) throw new Error(stderr || 'Chrome 已退出');
      const file = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
      const [port, pathname] = file.trim().split(/\r?\n/);
      return port && pathname && `ws://127.0.0.1:${port}${pathname}`;
    }, 20000);
    socket = new WebSocket(endpoint);
    await once(socket, 'open');
    let id = 0;
    const pending = new Map();
    send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const commandId = ++id;
      const timer = setTimeout(() => {
        pending.delete(commandId);
        reject(new Error('CDP 命令超时：' + method));
      }, 10000);
      pending.set(commandId, { resolve, reject, timer, method });
      socket.send(JSON.stringify({ id: commandId, method, params, sessionId }));
    });
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      const command = pending.get(message.id);
      if (!command) return;
      pending.delete(message.id);
      clearTimeout(command.timer);
      if (message.error) command.reject(new Error(command.method + '：' + message.error.message));
      else command.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      for (const command of pending.values()) {
        clearTimeout(command.timer);
        command.reject(new Error(`Chrome 调试连接已关闭（${command.method}）\n${stderr}`));
      }
      pending.clear();
    });

    return {
      send, close, pid: browser.pid,
      async targets() { return (await send('Target.getTargets')).targetInfos; },
      async attach(targetId) {
        const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
        const command = (method, params) => send(method, params, sessionId);
        return {
          targetId, command,
          async eval(fn, ...args) {
            const expression = `(${fn})(...${JSON.stringify(args)})`;
            const { result, exceptionDetails } = await command('Runtime.evaluate', {
              expression, awaitPromise: true, returnByValue: true
            });
            if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
            return result.value;
          }
        };
      }
    };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { launchChrome, until };
