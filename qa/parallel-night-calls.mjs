import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { browserQa, eventually } from './browser.mjs';

const origin = process.env.TEST_SITE || 'http://127.0.0.1:8797';
let endpoint;

async function api(path, { member, body, status = 200 } = {}) {
  const headers = member ? { Cookie: member.cookie } : {};
  if (body) Object.assign(headers, { Origin: origin, 'Content-Type': 'application/json' });
  const response = await fetch(origin + path, {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  assert.equal(response.status, status, data.error || path);
  if (status === 201) {
    const cookie = response.headers.getSetCookie().find(value => value.startsWith('clocktower_room_'))?.split(';', 1)[0];
    assert.ok(cookie, 'The server issued a membership cookie.');
    return { ...data.room.you, code: data.room.code, cookie };
  }
  return data.room ?? data;
}

const state = member => api(endpoint, { member });
const act = (member, type, fields) => api(endpoint + '/action', { member, body: { type, ...fields } });
const waitText = (page, text) => eventually(async () => (await page.text()).includes(text), text);
const waitForMic = (page, label) => eventually(() => page.hasButton(label), label);
const ids = members => members.map(member => member.id).sort();

async function openPage(browser, member, observeMicrophone) {
  const page = await browser.page();
  if (observeMicrophone) {
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
      const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await capture(constraints);
        const [microphone] = stream.getAudioTracks();
        if (microphone) window.qaMic = microphone;
        return stream;
      };
    }` });
  }
  const [name, value] = member.cookie.split('=', 2);
  await page.send('Network.setCookie', { name, value, url: origin + endpoint, path: endpoint, httpOnly: true, sameSite: 'Strict' });
  await page.goto(origin + '/room/' + member.code);
  await waitText(page, 'Voice connected.');
  return page;
}

async function selectContact(page, player) {
  await eventually(() => page.evaluate(id => {
    const select = document.querySelector('select[name=nightRecipient]');
    if (!select || !Array.from(select.options).some(option => option.value === id)) return false;
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, player.id), 'the Night contact selector for ' + player.name);
}

async function waitForCall(members, label) {
  const roster = JSON.stringify(ids(members));
  return eventually(async () => {
    const views = await Promise.all(members.map(state));
    const voice = views[0].voice;
    if (!voice.mediaKey || !voice.nightChat?.id) return false;
    return views.every(({ voice: current }) => current.mediaKey === voice.mediaKey && current.nightChat?.id === voice.nightChat.id
      && JSON.stringify([...current.nightChat.memberIds].sort()) === roster) && voice;
  }, label);
}

async function sendChat(page, text) {
  await page.evaluate(text => {
    const form = document.querySelector('.chat-form');
    const destination = form.querySelector('select[name=recipient]');
    destination.value = '';
    destination.dispatchEvent(new Event('change', { bubbles: true }));
    form.querySelector('textarea[name=message]').value = text;
  }, text);
  await page.click('Send');
}

async function receivedOnly(text, recipients, excluded) {
  await eventually(async () => (await Promise.all(recipients.map(state))).every(view =>
    view.chat.some(message => message.text === text)), 'the private message to reach its call');
  for (const member of excluded) {
    assert.ok(!(await state(member)).chat.some(message => message.text === text), member.name + ' cannot read the other call’s message.');
  }
}

function callMedia(page) {
  return page.evaluate(() => {
    const videos = [...document.querySelectorAll('.seat-storyteller .seat-camera[data-frame-ready] video')]
      .filter(video => video.readyState >= 2 && getComputedStyle(video).opacity === '1');
    return {
      cameras: videos.map(video => video.closest('.seat-storyteller').querySelector('.seat-name').textContent.trim()),
      audio: [...document.querySelectorAll('.panel.voice audio')].filter(audio =>
        audio.srcObject?.getAudioTracks().some(track => track.readyState === 'live')).length,
    };
  });
}

async function rememberStorytellerTile(page, name) {
  await page.evaluate(name => {
    const seat = [...document.querySelectorAll('.seat-storyteller')]
      .find(seat => seat.querySelector('.seat-name').textContent === name);
    const token = seat.querySelector('.seat-token');
    window.storytellerTile = {
      token, name: seat.querySelector('.seat-name'), camera: token.querySelector('.seat-camera'),
      video: token.querySelector('video'), bounds: token.getBoundingClientRect().toJSON(),
    };
  }, name);
}

function unchangedStorytellerTile(page, { sameVideo = false } = {}) {
  return page.evaluate(sameVideo => {
    const { token, name, camera, video, bounds } = window.storytellerTile;
    const actual = token.getBoundingClientRect();
    return token.isConnected && name.isConnected && token.contains(camera)
      && token.hasAttribute('data-voice-peer') && (!sameVideo || camera.firstElementChild === video)
      && ['x', 'y', 'width', 'height'].every(key => Math.abs(bounds[key] - actual[key]) <= 1);
  }, sameVideo);
}

const browser = await browserQa();
let owner;
try {
  owner = await api('/api/rooms', { body: { hostName: 'Rowan' }, status: 201 });
  endpoint = '/api/rooms/' + owner.code;
  const join = (name, spectator = false) => api(endpoint + '/join', { body: { name, spectator }, status: 201 });
  const coHost = await join('Morgan', true);
  await act(owner, 'inviteStoryteller', { memberId: coHost.id });
  const invite = (await state(coHost)).storytellerInvite;
  await act(coHost, 'answerStorytellerInvite', { inviteId: invite.id, accept: true });
  assert.equal((await state(coHost)).you.kind, 'host');
  const players = [];
  for (const [name, roleId] of [['Ada', 'chef'], ['Ben', 'empath'], ['Cara', 'washerwoman'], ['Drew', 'imp'], ['Eli', 'poisoner']]) {
    const player = await join(name);
    await act(owner, 'assign', { playerId: player.id, roleId });
    players.push(player);
  }
  const [ada, ben, cara, drew, eli] = players;
  const [ownerPage, coHostPage, adaPage, benPage, caraPage, drewPage] = await Promise.all(
    [owner, coHost, ada, ben, cara, drew].map(member => openPage(browser, member, member === owner)));
  const pages = [ownerPage, coHostPage, adaPage, benPage, caraPage, drewPage];
  await act(owner, 'phase', { phase: 'day' });
  await Promise.all(pages.map(page => waitText(page, 'Day 1')));
  const unmutedByDay = [ownerPage, adaPage, caraPage];
  await ownerPage.send('Page.bringToFront');
  await ownerPage.click('Unmute mic');
  await waitForMic(ownerPage, 'Mute mic');
  const hasLiveAudio = page => page.evaluate(() => [...document.querySelectorAll('.panel.voice audio')].some(audio =>
    !audio.paused && !audio.muted && audio.currentTime > 0 && audio.srcObject?.getAudioTracks().some(track =>
      track.readyState === 'live' && track.enabled && !track.muted)));
  const { targetInfo: { browserContextId } } = await ownerPage.send('Target.getTargetInfo');
  const { targetId: backgroundTab } = await ownerPage.send('Target.createTarget', { url: 'about:blank', browserContextId });
  await ownerPage.send('Target.activateTarget', { targetId: backgroundTab });
  const simulatedFocus = await ownerPage.evaluate(() => !document.hidden && document.hasFocus());
  async function backgroundStoryteller() {
    if (!simulatedFocus) return ownerPage.send('Target.activateTarget', { targetId: backgroundTab });
    await ownerPage.evaluate(() => {
      // Headless targets do not always share their browser window's native focus.
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      window.dispatchEvent(new FocusEvent('blur'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }
  async function focusStoryteller() {
    await ownerPage.send('Page.bringToFront');
    if (simulatedFocus) await ownerPage.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new FocusEvent('focus'));
    });
  }
  await backgroundStoryteller();
  await eventually(() => hasLiveAudio(adaPage), 'the listener to keep receiving the backgrounded microphone');
  assert.equal(await ownerPage.evaluate(() => window.qaMic.enabled), true);
  await ownerPage.evaluate(() => {
    window.qaMic.enabled = false;
    window.qaMic.dispatchEvent(new Event('mute'));
  });
  await waitForMic(ownerPage, 'Unmute mic');
  await focusStoryteller();
  await waitForMic(ownerPage, 'Mute mic');
  assert.equal(await ownerPage.evaluate(() => window.qaMic.enabled), true, 'Focus recovers out-of-sync capture.');
  await ownerPage.click('Mute mic');
  await waitForMic(ownerPage, 'Unmute mic');
  await backgroundStoryteller();
  await focusStoryteller();
  assert.equal(await ownerPage.evaluate(() => window.qaMic.enabled), false, 'Focus preserves deliberate mute.');
  await ownerPage.send('Target.closeTarget', { targetId: backgroundTab });
  await ownerPage.click('Unmute mic');
  console.log('Microphone focus and visibility passed with ' + (simulatedFocus ? 'injected headless lifecycle events.' : 'a native tab switch.'));
  await Promise.all([adaPage, caraPage].map(async page => {
    await page.click('Unmute mic');
    await waitForMic(page, 'Mute mic');
  }));
  await act(owner, 'nominationAudio', { mode: 'zookeeper' });
  await act(owner, 'openNominations');
  await act(owner, 'nominate', { nominatorId: drew.id, playerId: ben.id });
  await Promise.all([adaPage, caraPage].map(page => waitText(page, 'Mic restricted')));
  await act(owner, 'cancelVote', { nominationId: (await state(owner)).nomination.id });
  await Promise.all(unmutedByDay.map(page => waitForMic(page, 'Mute mic')));

  await act(owner, 'phase', { phase: 'night' });
  await Promise.all(pages.map(async page => {
    await waitText(page, 'Mic off until call');
    await eventually(async () => (await callMedia(page)).audio === 0, 'no incoming audio in a solo cottage');
  }));
  const initialCottages = await Promise.all(players.map(state));
  const cottageOf = member => initialCottages.find(view => view.you.id === member.id).voice.channelId;
  await Promise.all([ownerPage, coHostPage].map(page => page.click('Grimoire')));

  await selectContact(ownerPage, ada);
  await ownerPage.click('Talk privately');
  const ownerCall = await waitForCall([owner, ada], 'Rowan and Ada to enter their night call');
  await Promise.all([ownerPage, adaPage].map(page => waitForMic(page, 'Mute mic')));
  await eventually(async () => (await callMedia(ownerPage)).audio === 1, 'the Storyteller to receive Ada’s inherited microphone');
  await selectContact(coHostPage, ada);
  await waitText(coHostPage, 'Ada is already in a private night chat.');
  assert.equal(await coHostPage.hasButton('Talk privately'), false, 'A second Storyteller cannot take over an occupied cottage.');
  await selectContact(coHostPage, ben);
  await coHostPage.click('Talk privately');
  const coHostCall = await waitForCall([coHost, ben], 'Morgan and Ben to enter a simultaneous night call');
  assert.notEqual(ownerCall.nightChat.id, coHostCall.nightChat.id);
  assert.notEqual(ownerCall.mediaKey, coHostCall.mediaKey);
  const ownerVoice = (await state(owner)).voice;
  const otherCottage = ownerVoice.channels.find(channel => channel.id === coHostCall.channelId);
  assert.equal(ownerVoice.mediaKey, ownerCall.mediaKey, 'Opening the second call leaves the first connection intact.');
  assert.ok(!otherCottage?.memberIds.includes(coHost.id), 'The other call’s roster is not exposed in the cottage directory.');
  for (const [member, otherKey] of [[owner, coHostCall.mediaKey], [ada, coHostCall.mediaKey], [ben, ownerCall.mediaKey], [cara, ownerCall.mediaKey]]) {
    await api(endpoint + '/voice?channel=' + encodeURIComponent(otherKey), { member, status: 409 });
  }
  assert.equal((await state(cara)).voice.nightChat, undefined);
  assert.equal((await state(drew)).voice.nightChat, undefined);

  await Promise.all([ownerPage, coHostPage].map(page => page.click('Turn camera on')));
  await coHostPage.click('Unmute mic');
  for (const [page, storyteller] of [[adaPage, owner], [benPage, coHost]]) {
    await eventually(async () => {
      const { cameras, audio } = await callMedia(page);
      return cameras.length === 1 && cameras[0] === storyteller.name && audio === 1;
    }, storyteller.name + ' to be the only decoded camera and microphone in the cottage');
  }
  assert.deepEqual(await callMedia(drewPage), { cameras: [], audio: 0 });
  await rememberStorytellerTile(adaPage, owner.name);
  await rememberStorytellerTile(benPage, coHost.name);
  await adaPage.click('Mute mic');
  await waitForMic(adaPage, 'Unmute mic');
  await sendChat(adaPage, 'The first cottage stays private.');
  await sendChat(benPage, 'The second cottage stays private.');
  await receivedOnly('The first cottage stays private.', [owner, ada], [coHost, ben, cara, drew, eli]);
  await receivedOnly('The second cottage stays private.', [coHost, ben], [owner, ada, cara, drew, eli]);

  // Hold the request after the browser has captured the intended audience.
  const staleText = 'This draft was only for Rowan and Ada.';
  await adaPage.evaluate(() => {
    const send = window.fetch;
    window.fetch = (input, options) => {
      if (!String(input).endsWith('/action') || !options?.body || JSON.parse(options.body).type !== 'chat') {
        return send(input, options);
      }
      return new Promise((resolve, reject) => {
        window.sendDelayedCottageChat = () => {
          window.fetch = send;
          delete window.sendDelayedCottageChat;
          send(input, options).then(resolve, reject);
        };
      });
    };
  });
  await sendChat(adaPage, staleText);
  await eventually(() => adaPage.evaluate(() => typeof window.sendDelayedCottageChat === 'function'),
    'the chat request to capture the original cottage audience');

  await ownerPage.click('Invite players');
  assert.equal(await ownerPage.evaluate(id => Boolean(document.getElementById('night-invite-player-' + id)), ben.id), false,
    'A player in the second call is omitted from the first call’s invitation picker.');
  await eventually(() => ownerPage.evaluate(id => {
    const checkbox = document.getElementById('night-invite-player-' + id);
    if (!checkbox || checkbox.disabled) return false;
    checkbox.click();
    return true;
  }, cara.id), 'Cara to be selectable for the first call');
  await ownerPage.click('Send invites');
  await waitText(caraPage, 'Rowan invited you to a private night chat.');
  assert.equal((await state(coHost)).voice.nightInvite, undefined);
  assert.equal((await state(drew)).voice.nightInvite, undefined);
  await adaPage.evaluate(() => {
    const send = window.fetch;
    window.fetch = (input, options) => {
      if (!String(input).includes('/voice?channel=')) return send(input, options);
      return new Promise((resolve, reject) => {
        window.releaseRotatedCredentials = () => {
          window.fetch = send;
          delete window.releaseRotatedCredentials;
          send(input, options).then(resolve, reject);
        };
      });
    };
  });
  await caraPage.click('Join chat');
  const expandedCall = await waitForCall([owner, ada, cara], 'Cara to join only the first night call');
  assert.notEqual(expandedCall.mediaKey, ownerCall.mediaKey);
  await eventually(() => adaPage.evaluate(() => typeof window.releaseRotatedCredentials === 'function'
    && !window.storytellerTile.camera.querySelector('video')
    && !window.storytellerTile.camera.hasAttribute('data-frame-ready')), 'Ada’s camera placeholder during scope rotation');
  assert.ok(await unchangedStorytellerTile(adaPage), 'An existing peer keeps the same tile and name while the camera reconnects.');
  assert.ok(await unchangedStorytellerTile(benPage, { sameVideo: true }), 'The separate cottage keeps the same video and tile.');
  await adaPage.evaluate(() => window.releaseRotatedCredentials());
  await eventually(async () => (await callMedia(adaPage)).cameras.includes(owner.name), 'Rowan’s video to resume');
  await waitForMic(caraPage, 'Mute mic');
  await waitForMic(adaPage, 'Unmute mic');
  await adaPage.evaluate(() => window.sendDelayedCottageChat());
  await waitText(adaPage, 'The cottage audience changed. Your message was not sent.');
  assert.equal(await adaPage.evaluate(() => document.querySelector('.chat-form textarea').value), '');
  for (const member of [owner, ada, cara, coHost, ben, drew, eli]) {
    assert.ok(!(await state(member)).chat.some(message => message.text === staleText),
      'The stale draft must never reach the changed audience.');
  }
  assert.equal((await state(coHost)).voice.mediaKey, coHostCall.mediaKey);
  assert.ok(!(await state(cara)).chat.some(message => message.text === 'The first cottage stays private.'),
    'A guest cannot read chat messages sent before joining.');
  await sendChat(caraPage, 'A guest can speak in their current cottage.');
  await receivedOnly('A guest can speak in their current cottage.', [owner, ada, cara], [coHost, ben, drew, eli]);
  if (process.env.BROWSER_ARTIFACTS) {
    await mkdir(process.env.BROWSER_ARTIFACTS, { recursive: true });
    await caraPage.fullPageScreenshot(resolve(process.env.BROWSER_ARTIFACTS, 'parallel-night-guest.png'));
  }
  await caraPage.click('Turn camera on');
  const guestCamera = (page, attached) => page.evaluate((id, attached) => {
    const tile = document.querySelector('[data-seat-slot="' + id + '"] .seat-token');
    return attached ? Boolean(tile?.querySelector('.seat-camera[data-frame-ready] video'))
      : tile?.dataset.media === 'away' && !tile.querySelector('video') && !tile.hasAttribute('data-voice-peer');
  }, cara.id, attached);
  await eventually(() => guestCamera(adaPage, true), 'Cara’s camera before leaving the call');
  await caraPage.click('Leave chat');
  await eventually(async () => {
    const { voice } = await state(cara);
    return voice.channelId === cottageOf(cara) && !voice.nightChat;
  }, 'Cara to return to her cottage');
  await waitText(caraPage, 'Mic off until call');
  await waitForCall([owner, ada], 'the first call to retain its host and owner');
  await eventually(() => guestCamera(adaPage, false), 'the departed guest’s camera and peer outline to clear');
  assert.ok(await unchangedStorytellerTile(adaPage), 'The remaining peer’s tile stays in place when a guest leaves.');
  assert.ok(await unchangedStorytellerTile(benPage, { sameVideo: true }), 'The separate cottage keeps its camera.');
  await ownerPage.click('End private chat');
  await eventually(async () => {
    const { voice } = await state(ada);
    return voice.channelId === cottageOf(ada) && !voice.nightChat;
  }, 'Ada to return to her cottage when the first call ends');
  assert.equal((await state(ben)).voice.mediaKey, coHostCall.mediaKey, 'Ending the first call does not interrupt the second.');
  await sendChat(benPage, 'Morgan and Ben are still connected.');
  await receivedOnly('Morgan and Ben are still connected.', [coHost, ben], [owner, ada, cara, drew, eli]);

  await ownerPage.click('Town Square');
  await ownerPage.click('Begin day');
  await eventually(async () => {
    const views = await Promise.all([owner, coHost, ...players].map(state));
    return views.every(view => view.phase === 'day' && view.voice.channelId === 'town-square'
      && !view.voice.nightChat && !view.voice.nightInvite && view.voice.mediaKey === views[0].voice.mediaKey);
  }, 'dawn to tear down both cottages and return everyone to Town Square');
  await api(endpoint + '/voice?channel=' + encodeURIComponent(coHostCall.mediaKey), { member: ben, status: 409 });
  await Promise.all(unmutedByDay.map(page => waitForMic(page, 'Mute mic')));
  await Promise.all([coHostPage, benPage, drewPage].map(page => waitForMic(page, 'Unmute mic')));
  assert.deepEqual(browser.errors, []);
  console.log('Parallel night calls passed: speech restriction and dawn restore, muted solo cottages, mic intent for Storytellers and invited players, scoped LiveKit audio and video, and private chat.');
} finally {
  try {
    if (owner) {
      const response = await fetch(origin + endpoint, {
        method: 'DELETE', headers: { Cookie: owner.cookie, Origin: origin }, signal: AbortSignal.timeout(8000),
      });
      assert.equal(response.status, 204, 'Delete the QA room.');
    }
  } finally {
    await browser.close();
  }
}
