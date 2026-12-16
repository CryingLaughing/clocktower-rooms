import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { browserQa, eventually } from './browser.mjs';

const origin = process.env.TEST_SITE || 'http://127.0.0.1:8797';
const browser = await browserQa();
let endpoint;
let host;

async function api(path, { method = 'GET', member, body, expected = 200 } = {}) {
  const headers = method === 'GET' ? {} : { Origin: origin, 'Content-Type': 'application/json' };
  if (member) headers.Cookie = member.cookie;
  const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  if (response.status === 204 && expected === 204) return;
  const result = await response.json();
  assert.equal(response.status, expected, result.error || path);
  if (expected === 201) return { id: result.room.you.id, code: result.room.code,
    cookie: response.headers.getSetCookie().find(value => value.startsWith('clocktower_room_')).split(';', 1)[0] };
  return result.room ?? result;
}

const act = (member, type, fields) => api(endpoint + '/action', { method: 'POST', member, body: { type, ...fields } });
const state = member => api(endpoint, { member });
const waitText = (page, label) => eventually(async () => (await page.text()).includes(label), label);
async function settings(page) {
  await page.click('Settings');
  await page.click('Voice settings');
}

async function closeSettings(page) {
  await page.click('Save voice settings');
  await eventually(() => page.evaluate(() => document.querySelector('.room-settings-dialog[open]')
    ?.contains(document.activeElement) && document.activeElement.textContent === 'Voice settings'), 'Voice settings to return to Settings');
  await page.click('Close');
}

async function openPage(member, connectsVoice = true, observeMicrophone = false) {
  const page = await browser.page();
  if (observeMicrophone) {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      const devices = navigator.mediaDevices;
      const capture = devices.getUserMedia.bind(devices);
      window.qaAudioCaptures = [];
      window.qaAudioTracks = [];
      devices.getUserMedia = async constraints => {
        const stream = await capture(constraints);
        const [track] = stream.getAudioTracks();
        if (track) {
          window.qaAudioCaptures.push(track.getSettings());
          window.qaAudioTracks.push(track);
        }
        return stream;
      };
    }` });
  }
  const [name, value] = member.cookie.split('=', 2);
  await page.send('Network.setCookie', { name, value, url: origin + endpoint, path: endpoint, httpOnly: true, sameSite: 'Strict' });
  await page.goto(origin + '/room/' + member.code);
  if (connectsVoice) await waitText(page, 'Voice connected.');
  else await eventually(() => page.hasButton('Town Square'), 'spectator view');
  return page;
}

async function choose(page, name, value) {
  await eventually(() => page.evaluate((name, value) => {
    const input = document.querySelector('#room-voice-settings [name="' + name + '"]');
    if (!input?.getClientRects().length || input.disabled || !Array.from(input.options).some(option => option.value === value)) return false;
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, name, value), name + ' settings field');
}

async function toggle(page, label) {
  await eventually(() => page.evaluate(label => {
    const row = Array.from(document.querySelectorAll('#room-voice-settings label.check'))
      .find(row => row.getClientRects().length && row.textContent.trim() === label);
    if (!row || row.querySelector('input').disabled) return false;
    row.querySelector('input').click();
    return true;
  }, label), label + ' setting');
}

const preferences = (page, key, value) => eventually(() => page.evaluate((key, value) =>
  JSON.parse(localStorage.getItem('clocktower.voicePreferences') || '{}')[key] === value, key, value), key + ' to be saved');

async function key(page, letter, type) {
  await page.send('Input.dispatchKeyEvent', { type, code: 'Key' + letter, key: letter.toLowerCase(), windowsVirtualKeyCode: letter.charCodeAt(0) });
}

async function captureShortcut(page, name, letter) {
  const point = await eventually(() => page.evaluate(name => {
    const control = document.querySelector('#room-voice-settings[open] button[name="' + name + '"]');
    if (!control?.getClientRects().length || control.disabled) return false;
    control.scrollIntoView({ block: 'nearest' });
    const { left, top, width, height } = control.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  }, name), name + ' key capture button');
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  await key(page, letter, 'keyDown');
  await key(page, letter, 'keyUp');
  assert.equal(await page.evaluate(name =>
    document.querySelector('#room-voice-settings[open] button[name="' + name + '"]')?.textContent, name), letter);
}

const micPressed = page => page.evaluate(() =>
  document.querySelector('.voice [aria-label="Voice controls"] button')?.getAttribute('aria-pressed') === 'true');
const liveMicrophoneCapture = page => page.evaluate(() =>
  window.qaAudioTracks.some(track => track.enabled && track.readyState === 'live' && !track.muted));
const seatBadge = (page, name, badge) => page.evaluate((name, badge) => {
  const seat = [...document.querySelectorAll('.seat')].find(seat => seat.querySelector('.seat-name')?.textContent === name);
  const icon = seat?.querySelector('.seat-' + badge);
  return icon ? Boolean(icon.getClientRects().length) : null;
}, name, badge);

async function selectDeafen(page, mode, previous) {
  await page.click('Deafen');
  await eventually(() => page.evaluate(() => document.querySelector('.voice-deafen-toggle[aria-controls="voice-deafen-options"]')
    ?.getAttribute('aria-expanded') === 'true' && Boolean(document.querySelector('#voice-deafen-options:popover-open'))), 'Deafen menu to open');
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#voice-deafen-options button')]
    .map(button => [button.textContent.trim(), button.getAttribute('aria-pressed')]).sort()),
  ['Deafen all', 'Deafen players only', 'Undeafen'].map(label => [label, String(label === previous)]));
  await page.click(mode);
  await eventually(() => page.evaluate(() => document.querySelector('.voice-deafen-toggle')
    ?.getAttribute('aria-expanded') === 'false' && !document.querySelector('#voice-deafen-options:popover-open')), 'Deafen menu to close');
}

const microphoneCaptureCount = page => page.evaluate(() => window.qaAudioCaptures.length);
const waitMicrophoneCapture = (page, count, settings) => eventually(() => page.evaluate((count, expected) => {
  const captures = window.qaAudioCaptures;
  return captures.length > count && Object.entries(expected).every(([key, value]) => captures.at(-1)[key] === value);
}, count, settings), 'the browser microphone settings to match ' + JSON.stringify(settings));
const videos = page => page.evaluate(() => [...document.querySelectorAll('.seat-camera video')].filter(video => video.readyState >= 2).length);
const listeningAudio = page => page.evaluate(() => Boolean(document.querySelector('.spectator-playback audio')?.srcObject?.getAudioTracks().length));
const decodeGrant = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).video;
const enterVoiceChannel = (page, channel) => eventually(() => page.evaluate(channel => {
  const control = document.querySelector('button[data-channel="' + channel + '"]');
  if (!control || control.disabled) return false;
  control.click();
  return true;
}, channel), 'the ' + channel + ' voice room button');

try {
  host = await api('/api/rooms', { method: 'POST', body: { hostName: 'Rowan' }, expected: 201 });
  endpoint = '/api/rooms/' + host.code;
  const players = [];
  for (const [name, roleId] of [['Ada', 'fortuneteller'], ['Ben', 'washerwoman'], ['Cara', 'chef'], ['Drew', 'imp'], ['Eli', 'spy']]) {
    const player = await api(endpoint + '/join', { method: 'POST', body: { name }, expected: 201 });
    await act(host, 'assign', { playerId: player.id, roleId });
    players.push(player);
  }
  const [ada, ben] = players;
  const spectator = await api(endpoint + '/join', { method: 'POST', body: { name: 'Mira', spectator: true }, expected: 201 });
  const [hostPage, adaPage] = await Promise.all([openPage(host), openPage(ada, true, true)]);
  let spectatorPage = await openPage(spectator, false);
  await waitText(spectatorPage, 'Voice connected.');
  const spectatorVoiceLayout = () => spectatorPage.evaluate(() => {
    const header = document.querySelector('.voice-header');
    const mic = header.querySelector('.voice-controls button');
    const deafen = header.querySelector('.voice-deafen-toggle');
    const headerTop = header.getBoundingClientRect().top;
    return {
      text: mic.textContent,
      description: mic.getAttribute('aria-description'),
      disabled: mic.disabled,
      sameRow: mic.getBoundingClientRect().top === deafen.getBoundingClientRect().top,
      rooms: document.querySelector('#voice-rooms-heading').getBoundingClientRect().top - headerTop,
      requests: document.querySelector('#voice-requests-heading').getBoundingClientRect().top - headerTop,
    };
  });
  for (const width of [320, 360, 440]) {
    await spectatorPage.evaluate(width => { document.querySelector('.voice-header').style.inlineSize = width + 'px'; }, width);
    const spectatorLayout = await spectatorVoiceLayout();
    assert.equal(spectatorLayout.text, 'Unmute mic');
    assert.equal(spectatorLayout.sameRow, true, `Spectator voice buttons share a row at ${width}px.`);
    assert.ok(spectatorLayout.rooms > 0 && spectatorLayout.requests > 0, 'Lobby voice headings are visible.');
    await selectDeafen(spectatorPage, 'Deafen all', 'Undeafen');
    const deafenedLayout = { ...spectatorLayout, text: 'Mic off', description: 'Mic is off while deafened', disabled: true };
    assert.deepEqual(await spectatorVoiceLayout(), deafenedLayout, `Voice headings stay in place when deafening everyone at ${width}px.`);
    await selectDeafen(spectatorPage, 'Deafen players only', 'Deafen all');
    assert.deepEqual(await spectatorVoiceLayout(), deafenedLayout, `Voice headings stay in place when deafening players at ${width}px.`);
    await selectDeafen(spectatorPage, 'Undeafen', 'Deafen players only');
    assert.deepEqual(await spectatorVoiceLayout(), spectatorLayout, `Undeafen restores the initial microphone control at ${width}px.`);
  }
  await spectatorPage.evaluate(() => { document.querySelector('.voice-header').style.removeProperty('inline-size'); });
  await settings(adaPage);
  const processing = [];
  await adaPage.click('Microphone processing');
  await adaPage.click('Test microphone');
  await waitText(adaPage, 'Speak and check that the level moves.');
  for (const [key, label] of [
    ['autoGainControl', 'Automatic microphone gain'],
    ['echoCancellation', 'Echo cancellation'],
    ['noiseSuppression', 'Noise suppression'],
  ]) {
    if (!await adaPage.evaluate(key => navigator.mediaDevices.getSupportedConstraints()[key], key)) continue;
    const count = await microphoneCaptureCount(adaPage);
    await toggle(adaPage, label);
    processing.push([key, label]);
    await waitMicrophoneCapture(adaPage, count, Object.fromEntries(processing.map(([key]) => [key, false])));
  }
  const captureDevice = await adaPage.evaluate(() => Array.from(document.querySelector('select[name="audioinput"]').options)
    .find(option => option.value !== 'default')?.value);
  if (captureDevice) {
    const count = await microphoneCaptureCount(adaPage);
    await choose(adaPage, 'audioinput', captureDevice);
    await waitMicrophoneCapture(adaPage, count, { deviceId: captureDevice });
  }
  await adaPage.click('Test camera');
  await waitText(adaPage, 'Local preview is on.');
  await adaPage.click('Play test tone');
  await waitText(adaPage, 'If you heard the tone, your speaker output works.');
  for (const name of ['audiooutput', 'videoinput']) {
    const device = await adaPage.evaluate(name => {
      const selector = document.querySelector('select[name="' + name + '"]');
      return !selector.disabled && Array.from(selector.options).find(option => option.value !== 'default')?.value;
    }, name);
    if (!device) continue;
    await choose(adaPage, name, device);
  }
  if (!await adaPage.hasButton('Stop camera test')) {
    await adaPage.click('Test camera');
    await waitText(adaPage, 'Local preview is on.');
  }
  assert.equal(await micPressed(adaPage), false);
  assert.equal(await videos(hostPage), 0, 'The local device tests never publish a camera.');
  if (process.env.BROWSER_ARTIFACTS) {
    await mkdir(process.env.BROWSER_ARTIFACTS, { recursive: true });
    await adaPage.fullPageScreenshot(resolve(process.env.BROWSER_ARTIFACTS, 'checkpoint-2-voice-settings.png'));
  }

  await adaPage.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  assert.deepEqual(await adaPage.evaluate(() => {
    const dialog = document.querySelector('#room-voice-settings');
    const sections = [...dialog.querySelectorAll('details')];
    const openStates = sections.map(section => section.open);
    for (const section of sections) section.open = true;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    const body = dialog.querySelector('.voice-check-content');
    const header = dialog.querySelector('.settings-dialog-heading');
    const headerTop = header.getBoundingClientRect().top;
    body.scrollTop = body.scrollHeight;
    const result = {
      centered: Math.abs(left + right - innerWidth) < 1 && Math.abs(top + bottom - innerHeight) < 1,
      fits: top >= 0 && bottom <= innerHeight && dialog.scrollWidth === dialog.clientWidth,
      scrolls: body.scrollTop > 0 && header.getBoundingClientRect().top === headerTop,
    };
    for (const [index, section] of sections.entries()) section.open = openStates[index];
    body.scrollTop = 0;
    return result;
  }), { centered: true, fits: true, scrolls: true });
  await adaPage.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });

  await adaPage.send('Page.bringToFront');
  await adaPage.click('Shortcuts and sounds');
  await captureShortcut(adaPage, 'pushKey', 'B');
  await captureShortcut(adaPage, 'voteKey', 'B');
  await adaPage.click('Save voice settings');
  await waitText(adaPage, 'Use a different key for voting and push-to-talk.');
  assert.equal(await adaPage.evaluate(() => localStorage.getItem('clocktower.voicePreferences')), null);
  await captureShortcut(adaPage, 'voteKey', 'K');
  await toggle(adaPage, 'Use push-to-talk');
  await toggle(adaPage, 'Play a sound when discussion time ends');
  await closeSettings(adaPage);
  for (const [key, value] of [['pushKey', 'KeyB'], ['voteKey', 'KeyK'], ['pushToTalk', true], ['timerSound', true],
    ...processing.map(([key]) => [key, false])]) await preferences(adaPage, key, value);
  if (captureDevice) await preferences(adaPage, 'audioinput', captureDevice);
  await adaPage.send('Page.bringToFront');
  await adaPage.evaluate(() => document.querySelector('.room-board').focus());
  const beforePushCapture = await microphoneCaptureCount(adaPage);
  await key(adaPage, 'B', 'keyDown');
  await eventually(() => micPressed(adaPage), 'hold key to enable the microphone');
  await waitMicrophoneCapture(adaPage, beforePushCapture, Object.fromEntries(processing.map(([key]) => [key, false])));
  await key(adaPage, 'B', 'keyUp');
  await eventually(async () => !await micPressed(adaPage), 'release key to mute the microphone');

  await settings(adaPage);
  await toggle(adaPage, 'Use push-to-talk');
  await closeSettings(adaPage);
  assert.equal(await micPressed(adaPage), false, 'Disabling push-to-talk restores the previous manual mute.');
  await adaPage.click('Unmute mic');
  await eventually(() => micPressed(adaPage), 'manual unmute');
  await settings(adaPage);
  for (const [, label] of processing) await toggle(adaPage, label);
  await toggle(adaPage, 'Use push-to-talk');
  const beforeLiveRestart = await microphoneCaptureCount(adaPage);
  await closeSettings(adaPage);
  if (processing.length) {
    await waitMicrophoneCapture(adaPage, beforeLiveRestart, Object.fromEntries(processing.map(([key]) => [key, true])));
  }
  await eventually(async () => !await micPressed(adaPage), 'turning on push-to-talk immediately mutes the mic');
  await settings(adaPage);
  await toggle(adaPage, 'Use push-to-talk');
  await closeSettings(adaPage);
  await eventually(() => micPressed(adaPage), 'disabling push-to-talk restores manual unmute');
  await adaPage.click('Mute mic');
  await eventually(async () => !await micPressed(adaPage), 'manual mute');
  await settings(adaPage);
  await toggle(adaPage, 'Use push-to-talk');
  await closeSettings(adaPage);
  console.log('Browser microphone settings verified for local preview, push-to-talk capture, and live restart. Push-to-talk restored both manual mic states.');

  await adaPage.click('Turn camera on');
  await eventually(async () => await videos(adaPage) === 1 && await videos(hostPage) === 1, 'camera in both rooms');
  await settings(adaPage);
  await adaPage.click('Camera display');
  await toggle(adaPage, 'Mirror my own camera preview');
  await toggle(adaPage, 'Hide my own camera preview');
  assert.equal(await videos(adaPage), 1, 'Unsaved camera changes leave the live preview alone.');
  await closeSettings(adaPage);
  await eventually(async () => await videos(adaPage) === 0, 'hide local preview');
  assert.equal(await videos(hostPage), 1, 'Hiding the preview preserves the remote camera.');
  await settings(adaPage);
  await toggle(adaPage, 'Hide my own camera preview');
  await closeSettings(adaPage);
  await eventually(() => adaPage.evaluate(() => Boolean(document.querySelector('.seat-camera .voice-camera-mirror'))), 'mirror local preview');
  await act(host, 'phase', { phase: 'day' });
  await settings(adaPage);
  await toggle(adaPage, 'Show cameras in Town Square');
  await closeSettings(adaPage);
  await eventually(async () => await videos(adaPage) === 0 && await videos(hostPage) === 1,
    'hide Town Square cameras locally after the phase change reconnects voice');
  await enterVoiceChannel(adaPage, 'library');
  await eventually(async () => (await state(ada)).voice.channelId === 'library' && await videos(adaPage) === 1,
    'camera preview to remain visible in the Library');
  await enterVoiceChannel(adaPage, 'town-square');
  await eventually(async () => (await state(ada)).voice.channelId === 'town-square' && await videos(adaPage) === 0,
    'camera preview to hide again in Town Square');
  await settings(adaPage);
  await toggle(adaPage, 'Show cameras in Town Square');
  await toggle(adaPage, 'Show cameras during the reveal');
  await closeSettings(adaPage);
  await hostPage.click('Unmute mic');
  await eventually(() => adaPage.evaluate(() => Boolean(document.querySelector('.voice audio'))), 'incoming microphone track');
  await adaPage.click('Settings');
  await adaPage.click('Room members');
  await eventually(() => adaPage.evaluate(() => {
    const drawer = document.querySelector('.room-users-drawer[open]');
    const slider = drawer?.querySelector('input[aria-label="Volume for Rowan"]');
    if (!slider || drawer.querySelector('.room-user button')) return false;
    slider.value = '35';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }), 'player to adjust a member’s volume');
  await eventually(() => adaPage.evaluate(() => document.querySelector('.voice audio')?.volume === .35),
    'Room members volume to apply to live playback');
  await adaPage.click('Close');
  const benPage = await openPage(ben);
  await benPage.click('Unmute mic');
  const playback = () => adaPage.evaluate(() => [...document.querySelectorAll('.voice audio')]
    .map(audio => [audio.muted, audio.volume]).sort((left, right) => left[1] - right[1]));
  const expectPlayback = (values, label) => eventually(async () =>
    JSON.stringify(await playback()) === JSON.stringify(values), label);
  await expectPlayback([[false, .35], [false, 1]], 'Storyteller and player audible at their own volume');
  await settings(adaPage);
  await adaPage.click('Listening');
  await toggle(adaPage, 'Use push-to-talk');
  assert.equal(await adaPage.evaluate(() => {
    const row = [...document.querySelectorAll('.voice-volume')].find(row => row.firstElementChild.textContent === 'Rowan');
    const range = row?.querySelector('input[type=range]');
    if (range?.value !== '35') return false;
    range.value = '45';
    range.dispatchEvent(new Event('input'));
    range.dispatchEvent(new Event('change'));
    return true;
  }), true);
  assert.deepEqual(await playback(), [[false, .35], [false, 1]], 'Listening changes wait for Save');
  await closeSettings(adaPage);
  await expectPlayback([[false, .45], [false, 1]], 'the updated Storyteller volume');
  const expectMicrophone = (live, label) => eventually(async () => {
    const [pressed, capturing, localMute, remoteMute] = await Promise.all([
      micPressed(adaPage), liveMicrophoneCapture(adaPage), seatBadge(adaPage, 'Ada', 'mute'), seatBadge(hostPage, 'Ada', 'mute'),
    ]);
    return pressed === live && capturing === live && localMute === !live && remoteMute === !live;
  }, label);
  await adaPage.click('Unmute mic');
  await expectMicrophone(true, 'Ada’s manual microphone to open');
  assert.equal(await seatBadge(adaPage, 'Ada', 'deafen'), false);
  await selectDeafen(adaPage, 'Deafen players only', 'Undeafen');
  await expectPlayback([[true, 0], [false, .45]], 'deafen the player and keep the Storyteller audible');
  await preferences(adaPage, 'deafenPlayers', true);
  await preferences(adaPage, 'deafenStorytellers', false);
  await expectMicrophone(false, 'players-only deafen to stop Ada’s mic locally and remotely');
  assert.equal(await seatBadge(adaPage, 'Ada', 'deafen'), true, 'Players-only deafen also shows the local badge.');
  await selectDeafen(adaPage, 'Deafen all', 'Deafen players only');
  await expectPlayback([[true, 0], [true, 0]], 'deafen both participants');
  await preferences(adaPage, 'deafenStorytellers', true);
  await expectMicrophone(false, 'Ada’s mic to remain off when deafening everyone');
  assert.equal(await seatBadge(adaPage, 'Ada', 'deafen'), true, 'The deafened player sees their own deafen icon.');
  assert.equal(await seatBadge(hostPage, 'Ada', 'deafen'), null, 'Other players cannot see the deafen icon.');
  assert.equal(await adaPage.evaluate(() => {
    const deafen = document.querySelector('.seat-deafen:not([hidden])');
    const mute = deafen.closest('.seat-token').querySelector('.seat-mute');
    const a = deafen.getBoundingClientRect();
    const b = mute.getBoundingClientRect();
    return a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
  }), true, 'The deafen and mute icons do not overlap.');
  await selectDeafen(adaPage, 'Undeafen', 'Deafen all');
  await expectPlayback([[false, .45], [false, 1]], 'restore individual volumes when undeafened');
  await preferences(adaPage, 'deafenPlayers', false);
  await preferences(adaPage, 'deafenStorytellers', false);
  await expectMicrophone(true, 'undeafen to restore Ada’s previously unmuted mic');
  assert.equal(await seatBadge(adaPage, 'Ada', 'deafen'), false);

  await adaPage.click('Mute mic');
  await expectMicrophone(false, 'Ada’s manual mute');
  await selectDeafen(adaPage, 'Deafen all', 'Undeafen');
  await expectPlayback([[true, 0], [true, 0]], 'deafen with a previously muted mic');
  await selectDeafen(adaPage, 'Undeafen', 'Deafen all');
  await expectPlayback([[false, .45], [false, 1]], 'undeafen with a previously muted mic');
  await eventually(() => adaPage.hasButton('Unmute mic'), 'the microphone control to finish undeafening');
  await expectMicrophone(false, 'undeafen to preserve Ada’s manual mute');
  await settings(adaPage);
  await toggle(adaPage, 'Use push-to-talk');
  await closeSettings(adaPage);
  await benPage.goto(origin + '/');
  await benPage.close();

  await spectatorPage.click('Listen to Town Square');
  await eventually(() => listeningAudio(spectatorPage), 'spectator public audio');
  await selectDeafen(spectatorPage, 'Deafen players only', 'Undeafen');
  await eventually(() => spectatorPage.evaluate(() => document.querySelector('.spectator-playback audio')?.muted === false),
    'keep the Storyteller audible on the daytime spectator feed');
  await selectDeafen(spectatorPage, 'Deafen all', 'Deafen players only');
  await eventually(() => spectatorPage.evaluate(() => document.querySelector('.spectator-playback audio')?.muted),
    'deafen the daytime spectator feed');
  await selectDeafen(spectatorPage, 'Undeafen', 'Deafen all');
  await eventually(() => spectatorPage.evaluate(() => document.querySelector('.spectator-playback audio')?.muted === false),
    'restore the Storyteller on the spectator feed');
  await waitText(hostPage, '1 spectator listening');
  // Navigate normally to let pagehide close the relay before disposing the browser context.
  await spectatorPage.goto(origin + '/');
  await spectatorPage.close();
  await eventually(async () => !(await hostPage.text()).includes('spectator listening'),
    'the live spectator count to disappear when the listener closes their tab');
  assert.equal((await state(spectator)).voice.spectatorListening, true, 'The opt-in persists across a closed tab.');
  spectatorPage = await openPage(spectator, false);
  await eventually(() => spectatorPage.hasButton('Stop listening'), 'the spectator listening opt-in to resume');
  await eventually(() => listeningAudio(spectatorPage), 'spectator public audio after resuming');
  await waitText(hostPage, '1 spectator listening');
  assert.equal(await videos(spectatorPage), 0, 'Spectators do not receive published cameras.');
  assert.equal(await spectatorPage.hasButton('Turn camera on'), false);
  const spectatorVoice = (await state(spectator)).voice;
  const hostVoice = (await state(host)).voice;
  assert.equal(spectatorVoice.channelId, 'spectators-voice');
  assert.notEqual(spectatorVoice.mediaKey, hostVoice.mediaKey);
  assert.equal(spectatorVoice.broadcastKey, hostVoice.broadcastKey);
  await api(endpoint + '/voice?channel=' + encodeURIComponent(hostVoice.mediaKey), { member: spectator, expected: 409 });
  const listenerGrant = decodeGrant((await api(endpoint + '/voice?channel=' + encodeURIComponent(spectatorVoice.broadcastKey),
    { member: spectator })).token);
  const speakerGrant = decodeGrant((await api(endpoint + '/voice?channel=' + encodeURIComponent(hostVoice.broadcastKey),
    { member: host })).token);
  assert.equal(listenerGrant.canSubscribe, true);
  assert.equal(listenerGrant.canPublish, false);
  assert.equal(speakerGrant.canSubscribe, false);
  assert.ok(speakerGrant.canPublishSources.includes('microphone') || speakerGrant.canPublishSources.includes(2));
  assert.ok(!speakerGrant.canPublishSources.includes('camera') && !speakerGrant.canPublishSources.includes(1));
  await hostPage.click('Mute mic');
  await eventually(async () => !await listeningAudio(spectatorPage), 'spectator microphone copy to stop on mute');
  await hostPage.click('Unmute mic');
  await eventually(() => listeningAudio(spectatorPage), 'spectator microphone copy to resume with live mic');
  await enterVoiceChannel(hostPage, 'library');
  await eventually(async () => !(await state(host)).voice.broadcastKey && !await listeningAudio(spectatorPage),
    'the broadcaster to leave spectator audio on entering a side room');
  await enterVoiceChannel(hostPage, 'town-square');
  await eventually(() => listeningAudio(spectatorPage), 'public audio to resume after returning to Town Square');
  await act(host, 'timer', { seconds: 1 });
  await waitText(adaPage, 'Time up');
  await act(host, 'openNominations');
  const openScope = (await state(ada)).voice.mediaKey;
  await settings(hostPage);
  await hostPage.click('Nomination audio');
  await choose(hostPage, 'nominationAudio', 'baker');
  assert.equal((await state(host)).voice.nominationAudio ?? 'open', 'open');
  await closeSettings(hostPage);
  await act(host, 'nominate', { nominatorId: players[2].id, playerId: ben.id });
  await waitText(adaPage, 'Baker is focused on Ben.');
  assert.equal((await state(ada)).voice.mediaKey, openScope);

  await settings(hostPage);
  await choose(hostPage, 'nominationAudio', 'zookeeper');
  await closeSettings(hostPage);
  await waitText(adaPage, 'Mic restricted');
  const restricted = (await state(ada)).voice;
  assert.notEqual(restricted.mediaKey, openScope);
  assert.equal(restricted.canSpeak, false);
  const { token } = await api(endpoint + '/voice?channel=' + encodeURIComponent(restricted.mediaKey), { member: ada });
  const claim = decodeGrant(token);
  assert.ok(claim.canPublishSources.includes('camera') || claim.canPublishSources.includes(1));
  assert.ok(!claim.canPublishSources.includes('microphone') && !claim.canPublishSources.includes(2));
  await adaPage.send('Page.bringToFront');
  await adaPage.evaluate(() => document.querySelector('.room-board').focus());
  await key(adaPage, 'K', 'keyDown');
  await key(adaPage, 'K', 'keyUp');
  await eventually(async () => (await state(ada)).nomination.handRaised, 'the remapped vote key');
  await act(host, 'cancelVote', { nominationId: (await state(host)).nomination.id });
  await waitText(adaPage, 'Hold B to talk');
  await act(host, 'phase', { phase: 'ended', winner: 'good' });
  await eventually(async () => !(await state(spectator)).voice.broadcastKey
    && !await listeningAudio(spectatorPage), 'spectator audio to end with the game');
  await waitText(adaPage, 'Good wins');
  await eventually(async () => await videos(adaPage) === 1, 'camera before the explicit reveal');
  await act(host, 'revealSeat', { playerId: ben.id });
  await eventually(async () => await videos(adaPage) === 0, 'the separate reveal camera setting');
  assert.deepEqual(browser.errors, []);
  console.log('Media settings passed: local device checks, camera display, volume, deafen, push-to-talk, timer expiry, vote shortcuts, Baker, Zookeeper, and isolated spectator audio.');
} finally {
  try {
    if (endpoint) await api(endpoint, { method: 'DELETE', member: host, expected: 204 });
  } finally {
    await browser.close();
  }
}
