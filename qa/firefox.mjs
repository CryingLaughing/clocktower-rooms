import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eventually } from './browser.mjs';

export async function firefoxQa({ fakeMedia = false, defaultAutoplay = false, reducedMotion } = {}) {
  const temp = await realpath(tmpdir());
  const profile = await mkdtemp(join(temp, 'clocktower-firefox-qa-'));
  await writeFile(join(profile, 'user.js'), [
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("network.captive-portal-service.enabled", false);',
    'user_pref("network.connectivity-service.enabled", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    ...(reducedMotion === undefined ? [] : [`user_pref("ui.prefersReducedMotion", ${Number(reducedMotion)});`]),
    ...(fakeMedia ? [
      'user_pref("media.navigator.streams.fake", true);',
      'user_pref("media.getusermedia.camera.fake.force", true);',
      'user_pref("media.navigator.permission.disabled", true);',
      ...(!defaultAutoplay ? ['user_pref("media.autoplay.default", 0);'] : []),
      'user_pref("media.peerconnection.ice.loopback", true);',
      'user_pref("media.peerconnection.ice.obfuscate_host_addresses", false);',
    ] : []),
  ].join('\n'));
  const executable = process.env.FIREFOX_PATH ?? (process.platform === 'win32'
    ? 'C:/Program Files/Mozilla Firefox/firefox.exe' : 'firefox');
  const processHandle = spawn(executable, ['--headless', '--no-remote', '--profile', profile,
    '--remote-debugging-port=0', 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const ended = new Promise(resolve => {
    processHandle.once('exit', code => resolve('Firefox exited with code ' + code));
    processHandle.once('error', error => resolve(error.message));
  });
  let socket;
  let stderr = '';
  let sequence = 0;
  const pending = new Map();
  const errors = [];
  processHandle.stderr.setEncoding('utf8').on('data', data => { stderr += data; });

  function command(method, params = {}, timeoutMs = 9_000) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Firefox command timed out: ' + method));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timeout });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async function close() {
    if (socket?.readyState === WebSocket.OPEN) {
      try { await command('session.end'); } catch { /* The debugger may close first. */ }
      socket.close();
    }
    if (processHandle.exitCode === null && processHandle.signalCode === null) processHandle.kill();
    await ended;
    assert.equal(dirname(await realpath(profile)), temp);
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  }

  try {
    const startup = new AbortController();
    const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(30_000)]);
    ended.then(message => startup.abort(new Error(message)));
    try {
      let address;
      while (!(address = stderr.match(/WebDriver BiDi listening on (ws:\/\/\S+)\s/)?.[1])) {
        await once(processHandle.stderr, 'data', { signal });
      }
      socket = new WebSocket(new URL('/session', address));
      socket.addEventListener('error', event => {
        startup.abort(new Error(event.message || 'WebSocket connection failed'));
      }, { once: true, signal });
      await once(socket, 'open', { signal });
    } catch (error) {
      socket?.close();
      const reason = signal.aborted ? signal.reason.message : error.message;
      throw new Error('Could not connect to the Firefox debugger: ' + reason
        + '\n' + (stderr.trim() || 'Firefox wrote no stderr.'), { cause: error });
    }
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      if (message.method === 'log.entryAdded' && message.params.level === 'error'
          && message.params.type === 'javascript') {
        errors.push(message.params.text.replace(/access_token=[^&\s]+/g, 'access_token=[redacted]'));
      }
      const current = pending.get(message.id);
      if (!current) return;
      clearTimeout(current.timeout);
      pending.delete(message.id);
      if (message.type === 'success') current.resolve(message.result);
      else current.reject(new Error(message.error + ': ' + message.message));
    });
    // The debugger socket can open before a fresh browser profile is ready.
    const { capabilities } = await command('session.new', { capabilities: { alwaysMatch: {} } }, 30_000);
    await command('session.subscribe', { events: ['log.entryAdded'] });

    async function page() {
      const { userContext } = await command('browser.createUserContext');
      const { context } = await command('browsingContext.create', { type: 'tab', userContext, background: true });
      const evaluate = async (fn, ...args) => {
        const expression = '(async () => JSON.stringify(await (' + fn.toString() + ')(...'
          + JSON.stringify(args) + ')))()';
        const result = await command('script.evaluate', { expression, target: { context }, awaitPromise: true,
          ...(fakeMedia && !defaultAutoplay && { userActivation: true }) });
        assert.equal(result.type, 'success', JSON.stringify(result.exceptionDetails));
        return result.result.value === undefined ? undefined : JSON.parse(result.result.value);
      };
      return {
        evaluate,
        goto: url => command('browsingContext.navigate', { context, url, wait: 'complete' }),
        activate: () => command('browsingContext.activate', { context }),
        viewport: (width, height) => command('browsingContext.setViewport', { context, viewport: { width, height } }),
        click: label => eventually(() => evaluate(label => {
          const target = [...document.querySelectorAll('button, [role="tab"], summary, a')].find(control =>
            control.textContent.trim() === label && control.getClientRects().length && !control.disabled);
          if (!target) return false;
          target.scrollIntoView({ block: 'nearest' });
          target.click();
          return true;
        }, label), 'Firefox to click ' + label),
        async trustedClick(label) {
          await command('browsingContext.activate', { context });
          const point = await eventually(() => evaluate(label => {
            const target = [...document.querySelectorAll('button, [role="tab"], summary, a')].find(control =>
              control.textContent.trim() === label && control.getClientRects().length && !control.disabled);
            if (!target) return false;
            target.scrollIntoView({ block: 'nearest' });
            const bounds = target.getBoundingClientRect();
            return { x: Math.round(bounds.left + bounds.width / 2), y: Math.round(bounds.top + bounds.height / 2) };
          }, label), 'Firefox to locate ' + label);
          await command('input.performActions', { context, actions: [{
            type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
            actions: [{ type: 'pointerMove', ...point }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }],
          }] });
        },
        capture: async path => {
          const { data } = await command('browsingContext.captureScreenshot', { context, origin: 'document' });
          await writeFile(path, Buffer.from(data, 'base64'));
        },
      };
    }
    return { page, close, errors, version: capabilities.browserVersion };
  } catch (error) {
    await close();
    throw error;
  }
}
