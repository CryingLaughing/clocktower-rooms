import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const navigationTransition = error => /^Runtime\.evaluate: (Inspected target navigated or closed|Execution context was destroyed|Cannot find context)/i.test(error.message);

export async function eventually(check, label, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(75);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

class ChromiumDebuggerTimeout extends Error {}

async function startChromium(browserPath, desktopPointer) {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'clocktower-browser-qa-'));
  // The local MXC launcher isolates the browser together with the test server.
  const sandboxFlags = process.env.CHROMIUM_USE_OUTER_SANDBOX === '1' ? ['--no-sandbox'] : [];
  // Chromium pointer bit values: fine = 4, hover = 2. Linux headless may otherwise report no pointer.
  const pointerFlags = desktopPointer
    ? ['--blink-settings=availablePointerTypes=4,primaryPointerType=4,availableHoverTypes=2,primaryHoverType=2'] : [];
  const child = spawn(browserPath, [
    '--headless=new', ...sandboxFlags, ...pointerFlags, '--remote-debugging-port=0', '--user-data-dir=' + directory,
    '--enable-logging=stderr',
    '--no-first-run', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-dev-shm-usage', '--no-default-browser-check',
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--mute-audio',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  let address;
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-8192);
    address ??= stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/\S+)\r?\n/)?.[1];
  });
  const ended = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve(new Error('Chromium exited with ' + (signal || 'code ' + code))));
    child.once('error', resolve);
  });
  const stderrEnded = new Promise(resolve => {
    child.stderr.once('close', resolve);
    child.stderr.once('error', resolve);
  });
  async function stop() {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
    // A child process may still hold a copy of Chromium’s stderr pipe open.
    await Promise.race([stderrEnded, delay(150)]);
    child.stderr.destroy();
    assert.equal(dirname(await realpath(directory)), temp);
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }

  const startup = new AbortController();
  const { signal } = startup;
  const deadline = setTimeout(() => startup.abort(new ChromiumDebuggerTimeout(
    'Chromium’s debugger did not connect within 30 seconds.')), 30_000);
  void ended.then(error => startup.abort(error));
  let socket;
  try {
    const portFile = join(directory, 'DevToolsActivePort');
    while (!address) {
      signal.throwIfAborted();
      const file = await readFile(portFile, { encoding: 'utf8', signal }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      const [port, path] = file?.trim().split(/\r?\n/) ?? [];
      if (/^\d+$/.test(port ?? '') && path?.startsWith('/devtools/browser/')) {
        address ??= 'ws://127.0.0.1:' + port + path;
      }
      if (!address) await delay(75, undefined, { signal });
    }
    signal.throwIfAborted();
    socket = new WebSocket(address);
    await Promise.race([
      once(socket, 'open', { signal }),
      once(socket, 'error', { signal }).then(([event]) => {
        throw event.error ?? new Error(event.message || 'Chromium’s debugger connection failed.');
      }),
    ]);
    return { socket, stop };
  } catch (error) {
    const cause = signal.reason ?? error;
    socket?.close();
    const cleanup = await stop().catch(error => error);
    const failure = new Error('Could not start Chromium (' + browserPath + '): ' + cause.message
      + '\n' + (stderr.trim() || 'Chromium wrote no startup output.'), { cause });
    if (cleanup) throw new AggregateError([failure, cleanup], failure.message + '\nChromium cleanup failed: ' + cleanup.message);
    throw failure;
  } finally {
    clearTimeout(deadline);
    startup.abort();
  }
}

export async function browserQa({ desktopPointer = false } = {}) {
  const browserPath = process.env.CHROMIUM_PATH || (process.platform === 'win32'
    ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : 'google-chrome');
  const { socket, stop } = await startChromium(browserPath, desktopPointer).catch(error => {
    if (!(error.cause instanceof ChromiumDebuggerTimeout)) throw error;
    console.warn(error.message + '\nRetrying Chromium startup with a fresh profile.');
    return startChromium(browserPath, desktopPointer);
  });
  const pending = new Map();
  const pageLoads = new Map();
  let sequence = 0;
  const errors = [];

  async function close() {
    if (socket.readyState === WebSocket.OPEN) {
      try { await command('Browser.close'); } catch { /* Chromium may close the connection first. */ }
      socket.close();
    }
    await stop();
  }

  function command(method, params = {}, sessionId) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('DevTools command timed out: ' + method));
      }, 8_000);
      pending.set(id, { resolve, reject, timer, method });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  try {
    socket.addEventListener('message', event => {
      const data = JSON.parse(event.data);
      if (data.method === 'Runtime.exceptionThrown') {
        const { text, exception } = data.params.exceptionDetails;
        errors.push(exception?.description ?? text);
      }
      if (data.method === 'Page.lifecycleEvent' && data.params.name === 'load') {
        pageLoads.get(data.sessionId)?.add(data.params.loaderId);
      }
      const callback = pending.get(data.id);
      if (!callback) return;
      pending.delete(data.id);
      clearTimeout(callback.timer);
      if (data.error) callback.reject(new Error(callback.method + ': ' + data.error.message));
      else callback.resolve(data.result);
    });
    socket.addEventListener('close', () => {
      for (const callback of pending.values()) {
        clearTimeout(callback.timer);
        callback.reject(new Error('DevTools disconnected'));
      }
      pending.clear();
    });
    if (process.env.GITHUB_ACTIONS === 'true') {
      const { product } = await command('Browser.getVersion');
      console.log('Browser tests are using ' + product + ' (' + browserPath + ').');
    }
  } catch (error) {
    await close();
    throw error;
  }

  async function page() {
    const { browserContextId } = await command('Target.createBrowserContext');
    const { targetId } = await command('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => command(method, params, sessionId);
    const loaded = new Set();
    pageLoads.set(sessionId, loaded);
    await send('Page.enable');
    await send('Page.setLifecycleEventsEnabled', { enabled: true });
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    const evaluate = async (fn, ...args) => {
      const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    };
    const button = (label, action) => evaluate((label, action) => {
      const element = Array.from(document.querySelectorAll('button, [role="tab"], a[href], summary')).find(button =>
        button.textContent.trim() === label && button.getClientRects().length && !button.disabled);
      if (element && action) element.click();
      return !!element;
    }, label, action);
    const click = label => eventually(() => button(label, true), 'the ' + label + ' button');
    const waitForPage = async (url, loaderId) => {
      const viewport = await eventually(async () => {
        if (loaderId && !loaded.has(loaderId)) return false;
        try {
          return await evaluate(url => location.href === url && document.readyState === 'complete'
            && [innerWidth, innerHeight], url);
        } catch (error) {
          if (!navigationTransition(error)) throw error;
          return false;
        }
      }, 'page load at ' + url);
      assert.deepEqual(viewport, [1920, 1080]);
    };
    return {
      evaluate, send,
      goto: async url => {
        loaded.clear();
        const { loaderId, errorText } = await send('Page.navigate', { url });
        if (errorText) throw new Error('Could not navigate to ' + url + ': ' + errorText);
        await waitForPage(url, loaderId);
      },
      click,
      clickAndNavigate: async (label, url) => {
        try { await click(label); }
        catch (error) { if (!navigationTransition(error)) throw error; }
        await waitForPage(url);
      },
      hasButton: label => button(label, false),
      text: () => evaluate(() => document.body.innerText),
      screenshot: async path => {
        const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 90 });
        await writeFile(path, Buffer.from(data, 'base64'));
      },
      fullPageScreenshot: async path => {
        const { cssContentSize } = await send('Page.getLayoutMetrics');
        const { data } = await send('Page.captureScreenshot', {
          format: 'png', captureBeyondViewport: true, clip: { ...cssContentSize, scale: 1 },
        });
        await writeFile(path, Buffer.from(data, 'base64'));
      },
      close: () => {
        pageLoads.delete(sessionId);
        return command('Target.disposeBrowserContext', { browserContextId });
      },
    };
  }

  return { page, close, errors };
}
