import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { eventually } from './browser.mjs';
import { firefoxQa } from './firefox.mjs';

const origin = process.env.TEST_SITE || 'http://127.0.0.1:8797';
assert.ok(['localhost', '127.0.0.1'].includes(new URL(origin).hostname), 'Use a local LiveKit QA server.');
const defaultAutoplay = process.env.FIREFOX_DEFAULT_AUTOPLAY !== '0';
const browser = await firefoxQa({ fakeMedia: true, defaultAutoplay });
let host;
let endpoint;
const waitText = (page, label) => eventually(() => page.evaluate(label => document.body.innerText.includes(label), label), label);
const state = page => page.evaluate(async () => {
  if (!location.pathname.startsWith('/room/')) return null;
  const response = await fetch(location.pathname.replace('/room/', '/api/rooms/'));
  return response.ok ? (await response.json()).room : null;
});
const audioReady = (page, selector) => page.evaluate(selector => {
  const audio = document.querySelector(selector);
  return Boolean(audio?.readyState >= 2 && audio.srcObject?.getAudioTracks().some(track => track.readyState === 'live'));
}, selector);
const audioPlaying = (page, selector) => page.evaluate(selector => {
  const audio = document.querySelector(selector);
  return Boolean(audio?.readyState >= 2 && !audio.paused && !audio.muted && audio.volume > 0 && audio.currentTime > 0);
}, selector);
const decodedCamera = page => page.evaluate(() => [...document.querySelectorAll('.seat-camera video')]
  .some(video => video.readyState >= 2 && video.videoWidth > 0));
const enterVoiceChannel = (page, channel) => eventually(() => page.evaluate(channel => {
  const control = document.querySelector('button[data-channel="' + channel + '"]');
  if (!control || control.disabled) return false;
  control.click();
  return true;
}, channel), 'the Firefox ' + channel + ' voice room button');

async function enter(path, name, action) {
  const page = await browser.page();
  await page.viewport(1920, 1080);
  await page.goto(origin + path);
  await eventually(() => page.evaluate(name => {
    const form = document.querySelector('.entry-form');
    if (!form) return false;
    form.querySelector('input[name="name"]').value = name;
    return true;
  }, name), name + ' entry form');
  await page.click(action);
  try {
    await eventually(() => state(page), name + ' to join');
  } catch (error) {
    const status = await page.evaluate(() => document.querySelector('.entry-form [role=status]')?.textContent
      || document.querySelector('.entry-form')?.innerText);
    throw new Error(name + ' could not enter: ' + status + '\n' + browser.errors.join('\n'), { cause: error });
  }
  return page;
}

try {
  host = await enter('/host', 'Rowan', 'Host game');
  const code = (await state(host)).code;
  endpoint = '/api/rooms/' + code;
  const invite = '/join?code=' + code;
  const player = await enter(invite, 'Ada', 'Join game');
  const watcher = await enter(invite, 'Mira', 'Join game');
  const act = async (type, data) => {
    const result = await host.evaluate(async (path, action) => {
      const response = await fetch(path + '/action', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
      });
      return { status: response.status, body: await response.json() };
    }, endpoint, { type, ...data });
    assert.equal(result.status, 200, result.body.error);
  };
  for (let index = 0; index < 8; index++) await act('addSeat');
  await eventually(() => player.evaluate(() => {
    const claim = document.querySelector('button[aria-label="Claim seat 1"]');
    if (!claim || claim.disabled) return false;
    claim.click();
    return true;
  }), 'the Firefox player to claim the first seat');
  await eventually(async () => (await state(player))?.you.kind === 'player', 'the first seat to be occupied');
  const slots = (await state(host)).seatSlots;
  for (const [index, name] of ['Ben', 'Cara', 'Drew', 'Eli', 'Finn', 'Gia', 'Hal'].entries()) {
    const response = await fetch(origin + endpoint + '/join', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    });
    assert.equal(response.status, 201);
    const cookie = response.headers.getSetCookie().find(value => value.startsWith('clocktower_room_')).split(';', 1)[0];
    await response.body.cancel();
    const seated = await fetch(origin + endpoint + '/action', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ type: 'sit', seatId: slots[index + 1].id }),
    });
    assert.equal(seated.status, 200);
    await seated.body.cancel();
  }
  const seats = (await state(host)).seats;
  assert.equal(seats.length, 8);
  const roles = ['chef', 'empath', 'monk', 'washerwoman', 'librarian', 'saint', 'poisoner', 'imp'];
  for (const [index, playerId] of seats.entries()) await act('assign', { playerId, roleId: roles[index] });
  await act('phase', { phase: 'day' });
  try {
    await waitText(player, 'Voice connected.');
  } catch (error) {
    const status = await player.evaluate(() => document.querySelector('.voice p[role=status]')?.textContent);
    throw new Error('Firefox voice status: ' + status + '\n' + browser.errors.join('\n'), { cause: error });
  }
  await host.click('Unmute mic');
  await player.activate();
  if (defaultAutoplay) {
    await waitText(player, 'Click in the game to hear others.');
    await player.trustedClick('Town Square');
  }
  await eventually(() => audioPlaying(player, '.voice audio'), 'Firefox player to play the Storyteller microphone');
  await player.evaluate(() => document.querySelector('.voice audio').pause());
  await player.trustedClick('Town Square');
  await eventually(() => audioPlaying(player, '.voice audio'),
    'Firefox player to recover an individually paused Storyteller microphone');
  if (defaultAutoplay) await watcher.trustedClick('Listen to Town Square');
  else await watcher.click('Listen to Town Square');
  await watcher.activate();
  await eventually(() => audioPlaying(watcher, '.spectator-playback audio'),
    'Firefox spectator to play the Storyteller microphone');
  await watcher.evaluate(() => document.querySelector('.spectator-playback audio').pause());
  await watcher.trustedClick('Town Square');
  await eventually(() => audioPlaying(watcher, '.spectator-playback audio'),
    'Firefox spectator to recover an individually paused Storyteller broadcast');
  await host.click('Mute mic');
  await eventually(async () => !await audioReady(watcher, '.spectator-playback audio'),
    'Storyteller mute to stop the spectator relay');
  await player.click('Unmute mic');
  await player.click('Turn camera on');
  await host.activate();
  await eventually(() => decodedCamera(host), 'Firefox to decode the remote camera');
  await eventually(() => audioReady(host, '.voice audio'), 'Firefox to receive the remote microphone');
  await watcher.activate();
  await eventually(() => audioReady(watcher, '.spectator-playback audio'), 'Firefox spectator public audio');
  const watcherVoice = (await state(watcher)).voice;
  assert.equal(watcherVoice.channelId, 'spectators-voice');
  assert.notEqual(watcherVoice.mediaKey, (await state(player)).voice.mediaKey);
  assert.equal(await watcher.evaluate(() => document.querySelectorAll('.seat-camera video').length), 0);
  if (process.env.BROWSER_ARTIFACTS) {
    await mkdir(process.env.BROWSER_ARTIFACTS, { recursive: true });
    await host.activate();
    await host.capture(resolve(process.env.BROWSER_ARTIFACTS, 'checkpoint-2-firefox-livekit.png'));
  }
  await player.click('Mute mic');
  await eventually(async () => !await audioReady(watcher, '.spectator-playback audio'), 'spectator relay to stop at mute');
  await player.click('Unmute mic');
  await eventually(() => audioReady(watcher, '.spectator-playback audio'), 'spectator audio to resume before night');
  await host.activate();
  await host.click('Settings');
  await host.click('Voice settings');
  await host.click('Camera display');
  assert.ok(await host.evaluate(() => {
    const setting = [...document.querySelectorAll('#room-voice-settings label')]
      .find(label => label.textContent.trim() === 'Show cameras in Town Square')?.querySelector('input');
    if (!setting?.checked) return false;
    setting.click();
    return true;
  }));
  await host.click('Save voice settings');
  await host.click('Close');
  await eventually(async () => !await decodedCamera(host), 'Firefox to hide the camera in Town Square');
  await enterVoiceChannel(player, 'library');
  await eventually(async () => (await state(player))?.voice.channelId === 'library', 'Firefox player to enter the Library');
  await enterVoiceChannel(host, 'library');
  await eventually(async () => (await state(host))?.voice.channelId === 'library' && await decodedCamera(host),
    'Firefox to show the remote camera in the Library');
  if (process.env.BROWSER_ARTIFACTS) {
    await host.capture(resolve(process.env.BROWSER_ARTIFACTS, 'library-camera.png'));
  }
  await enterVoiceChannel(host, 'town-square');
  await enterVoiceChannel(player, 'town-square');
  await eventually(async () => (await state(player))?.voice.channelId === 'town-square'
    && await audioReady(host, '.voice audio') && !await decodedCamera(host), 'Firefox to hide the camera after returning to Town Square');
  await act('phase', { phase: 'night' });
  await eventually(async () => !(await state(watcher)).voice.broadcastKey
    && !await audioReady(watcher, '.spectator-playback audio'), 'spectator audio and scope to close at night');
  await act('voiceVisitCottage', { playerId: (await state(player)).you.id });
  await eventually(async () => Boolean((await state(host))?.voice.nightChat) && await decodedCamera(host),
    'Firefox to show the remote camera in a private night call');
  const applicationErrors = browser.errors.filter(message => !(message.includes('/media/rtc')
    && (/^Firefox can.t establish a connection/.test(message) || /was interrupted while the page was loading/.test(message))));
  assert.deepEqual(applicationErrors, []);
  console.log('Firefox ' + browser.version + ' LiveKit passed: eight seats, Storyteller and player microphones, decoded camera and visibility by room, spectator audio isolation, mute, and night teardown.');
} finally {
  try {
    if (endpoint) {
      const status = await host.evaluate(async path => (await fetch(path, { method: 'DELETE' })).status, endpoint);
      assert.equal(status, 204);
    }
  } finally {
    await browser.close();
  }
}
