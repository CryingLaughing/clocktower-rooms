import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAction, authenticate, createRoom, joinRoom } from '../lib/rooms.mjs';
import { getScripts } from '../lib/scripts.mjs';
import { createApp } from '../server.mjs';
import { browserQa, eventually } from './browser.mjs';

const viewports = [
  [1280, 720], [1366, 768], [1920, 1080], [1920, 1200], [2560, 1440], [3840, 2160],
];
const captures = process.env.BROWSER_ARTIFACTS;
const roles = [
  'fortuneteller', 'washerwoman', 'librarian', 'chef', 'empath', 'undertaker', 'monk',
  'ravenkeeper', 'virgin', 'slayer', 'soldier', 'mayor', 'saint', 'poisoner',
];

function makeTable(seatCount) {
  const { room, token: hostToken } = createRoom({ hostName: 'Rowan', script: getScripts()[0] });
  const host = authenticate(room, hostToken);
  const guests = Array.from({ length: seatCount }, (_, index) => {
    const { token } = joinRoom(room, { name: 'Player ' + (index + 1) });
    const player = authenticate(room, token);
    // Older saved rooms can still have names beyond the current entry limit.
    if (index % 4 === 2) player.name = 'Long Display Name at Seat ' + (index + 1);
    const roleId = index === seatCount - 1 ? 'imp' : roles[index];
    applyAction(room, host, { type: 'assign', playerId: player.id, roleId });
    return { token, player };
  });
  applyAction(room, host, { type: 'phase', phase: 'day' });
  applyAction(room, host, { type: 'alive', playerId: guests[2].player.id, alive: false });
  applyAction(room, host, { type: 'reminder', playerId: guests[2].player.id, text: 'Poisoned', sourceRoleId: 'poisoner' });
  return { room, seatCount, guests, viewers: [['Storyteller', hostToken], ['player', guests[0].token]] };
}

async function chooseMenu(page, label) {
  await page.click('Settings');
  await page.click(label);
}

function communicationsFit(minimumTranscript) {
  const issues = [];
  const sidebar = document.querySelector('.room-comms').getBoundingClientRect();
  for (const [label, selector] of [['Voice', '.voice'], ['chat transcript', '.chat .messages'], ['chat composer', '.chat-form']]) {
    const element = document.querySelector(selector);
    const rect = element.getBoundingClientRect();
    if (!rect.height || rect.top < sidebar.top - 1 || rect.bottom > Math.min(sidebar.bottom, innerHeight) + 1) {
      issues.push(label + ' does not fit vertically');
    }
    if (rect.left < sidebar.left - 1 || rect.right > sidebar.right + 1 || element.scrollWidth > element.clientWidth + 1) {
      issues.push(label + ' overflows horizontally');
    }
  }
  for (const list of document.querySelectorAll('.voice-rooms, .voice-requests')) {
    if (list.scrollWidth > list.clientWidth + 1) issues.push(list.className + ' overflows horizontally');
  }
  const transcriptHeight = document.querySelector('.chat .messages').clientHeight;
  if (transcriptHeight < minimumTranscript) issues.push('chat transcript has only ' + transcriptHeight + ' px');
  return issues;
}

const recallActions = ['Recall to Town Square', 'Recall and open nominations'];

async function verifyRecallControls(page, available) {
  const grouped = await page.evaluate(() => {
    const header = document.querySelector('.storyteller-controls-header');
    return header ? {
      heading: header.querySelector('h2')?.textContent,
      actions: [...header.querySelectorAll('button')].map(button => button.textContent.trim()),
    } : null;
  });
  if (available) assert.equal(grouped?.heading, 'Storyteller controls');
  assert.deepEqual(grouped?.actions ?? [], available ? recallActions : []);
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('.voice button')]
    .some(button => button.textContent.startsWith('Recall'))), false, 'Voice does not contain recall controls.');
  for (const label of recallActions) assert.equal(await page.hasButton(label), available, label);
}

async function verifyCommunications(page) {
  for (const [width, height, minimumTranscript] of [[1920, 1080, 220], [1280, 720, 64]]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.deepEqual(await page.evaluate(communicationsFit, minimumTranscript), [], width + '×' + height);
  }
}

function visibleAction(selector, label) {
  const button = [...document.querySelectorAll(selector)].find(button => button.getAttribute('aria-label') === label);
  if (!button || button.disabled) return false;
  const bounds = button.getBoundingClientRect();
  const point = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
  return button.contains(document.elementFromPoint(point.x, point.y)) && point;
}

async function clickVoiceAction(page, selector, label) {
  const point = await eventually(() => page.evaluate(visibleAction, selector, label), label + ' to be reachable');
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

async function verifyRoster(page, guests, coHostName) {
  const expected = ['Rowan (you)', ...guests.map(guest => guest.player.name), coHostName];
  const roster = '.voice-room:has([data-channel=town-square]) .voice-occupants';
  const geometry = await page.evaluate(selector => {
    const list = document.querySelector(selector);
    const room = list?.closest('.voice-room');
    const bounds = list?.getBoundingClientRect();
    return list && {
      names: [...list.children].map(item => item.textContent),
      rows: new Set([...list.children].map(item => Math.round(item.getBoundingClientRect().top))).size,
      belowRoom: bounds.top >= room.querySelector('[data-channel]').getBoundingClientRect().bottom - 1,
      scrolls: list.scrollWidth > list.clientWidth,
      tabStop: list.tabIndex >= 0,
      scrollbar: getComputedStyle(list).scrollbarWidth,
    };
  }, roster);
  assert.deepEqual(geometry, { names: expected, rows: 1, belowRoom: true, scrolls: true, tabStop: true, scrollbar: 'none' });
  assert.equal(await page.evaluate(() => document.querySelector('[data-channel-members]')), null);
  const position = () => page.evaluate(selector => document.querySelector(selector).scrollLeft, roster);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 100 });
  await page.evaluate(() => document.activeElement.blur());
  const startingPosition = await position();
  await eventually(async () => await position() !== startingPosition, 'Town Square names to scroll automatically');
  const end = await page.evaluate(selector => {
    const list = document.querySelector(selector);
    list.scrollLeft = list.scrollWidth;
    return list.scrollLeft;
  }, roster);
  await eventually(async () => await position() < end, 'Town Square names to reverse at the right edge');
  await page.evaluate(selector => {
    const list = document.querySelector(selector);
    list.focus();
    list.scrollLeft = 0;
  }, roster);
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.equal(await position(), 0, 'Automatic scrolling pauses while the roster has keyboard focus.');
  // Let the native keyboard scroll finish before resetting the roster position.
  await page.evaluate(selector => {
    const list = document.querySelector(selector);
    list.addEventListener('scrollend', () => { list.dataset.keyboardScrollEnded = ''; }, { once: true });
  }, roster);
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
  await eventually(() => page.evaluate(selector => {
    const list = document.querySelector(selector);
    return list.hasAttribute('data-keyboard-scroll-ended') && list.scrollLeft > 0;
  }, roster), 'the keyboard scroll in the Town Square roster to finish');
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.evaluate(selector => {
    const list = document.querySelector(selector);
    list.blur();
    list.scrollLeft = 0;
  }, roster);
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.equal(await position(), 0, 'Reduced motion disables automatic scrolling.');
  async function setScrolling(value) {
    await chooseMenu(page, 'Display settings');
    await page.evaluate(value => { document.querySelector('[name=scrollRoomNames]').value = value; }, value);
    await page.click('Save display settings');
    await page.click('Close');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('clocktower.display')).scrollRoomNames), value);
  }
  await setScrolling('always');
  await eventually(async () => await position() > 0, 'explicitly enabled scrolling with reduced motion');
  await setScrolling('never');
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  const stopped = await position();
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.equal(await position(), stopped, 'Turning room name scrolling off leaves the list still.');
  await page.send('Emulation.setEmulatedMedia', { features: [] });
}

async function verifyRequests(page, playerPage, origin, path, guests) {
  const firstRequests = guests.slice(3, 6);
  const moreRequests = guests.slice(6, 11);
  const cookieName = 'clocktower_room_' + path.split('/').at(-1);
  const requestActions = '.voice-request button';
  async function requestLibrary(token) {
    const response = await fetch(origin + path + '/action', { method: 'POST',
      headers: { Origin: origin, Cookie: cookieName + '=' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'voiceEnterRoom', channelId: 'library' }) });
    assert.equal(response.status, 200, await response.text());
  }
  const countRequests = (viewer, count) => eventually(() => viewer.evaluate(count =>
    document.querySelectorAll('.voice-request').length === count
      && document.querySelector('.voice-request-count').textContent === String(count), count), count + ' pending Library requests');

  await page.send('Page.bringToFront');
  await verifyRoster(page, guests, 'Morgan');
  await page.evaluate(() => document.querySelector('button[data-channel=library]').click());
  await eventually(() => page.evaluate(() => document.querySelector('[data-channel=library]')?.getAttribute('aria-current') === 'location'),
    'the Storyteller to join the Library');
  assert.deepEqual(await page.evaluate(() => [...document.querySelector('.chat-form select').options]
    .filter(option => !option.hidden).slice(0, 2).map(option => option.textContent)), ['Library', 'Town Square']);
  const library = viewer => viewer.evaluate(() => {
    const list = document.querySelector('.voice-room:has([data-channel=library]) .voice-occupants');
    return { visible: Boolean(list.getClientRects().length), names: [...list.children].map(item => item.textContent) };
  });
  assert.deepEqual(await library(page), { visible: true, names: ['Rowan (you)'] });
  await countRequests(page, 0);
  await verifyCommunications(page);
  await playerPage.send('Page.bringToFront');
  await playerPage.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  await eventually(() => playerPage.evaluate(() => {
    const library = document.querySelector('button[data-channel=library]');
    return library?.querySelector('small').textContent === 'Join'
      && library.parentElement.querySelector('.voice-occupants')?.textContent === 'Rowan';
  }), 'the first player to see Join while the Storyteller is alone');
  await playerPage.evaluate(() => document.querySelector('button[data-channel=library]').click());
  await eventually(async () => (await library(playerPage)).names.includes(guests[0].player.name + ' (you)'), 'the first player to enter');
  for (const [width, height] of [[1920, 1080], [1280, 720]]) {
    await playerPage.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const rows = await playerPage.evaluate(() => [...document.querySelectorAll('.voice-room')].map(row => ({
      height: row.getBoundingClientRect().height,
      fits: row.getBoundingClientRect().bottom <= row.parentElement.getBoundingClientRect().bottom,
      names: row.querySelector('.voice-occupants')?.textContent,
      placeholder: row.querySelector('.voice-occupants-empty')?.textContent ?? null,
    })));
    assert.equal(rows.length, 5);
    assert.equal(rows.filter(row => row.placeholder === 'Empty').length, 3);
    assert.ok(rows.every(row => row.names && row.fits && Math.abs(row.height - rows[1].height) <= 1));
  }
  for (const guest of firstRequests) await requestLibrary(guest.token);
  await countRequests(playerPage, 3);
  await countRequests(page, 0);
  await verifyCommunications(playerPage);
  for (const { player } of firstRequests) {
    for (const action of ['Accept', 'Deny']) {
      const label = action + ' ' + player.name;
      assert.ok(await playerPage.evaluate(visibleAction, requestActions, label), label + ' is reachable without scrolling');
    }
  }

  for (const guest of moreRequests) await requestLibrary(guest.token);
  await countRequests(playerPage, 8);
  await verifyCommunications(playerPage);
  const last = moreRequests.at(-1).player.name;
  const wheelPoint = await playerPage.evaluate(() => {
    const list = document.querySelector('.voice-requests');
    const { x, y, width, height } = list.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2, scrolls: list.scrollHeight > list.clientHeight };
  });
  assert.equal(wheelPoint.scrolls, true, 'The long request list scrolls independently.');
  const { x, y } = wheelPoint;
  await playerPage.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 720 });
  await clickVoiceAction(playerPage, requestActions, 'Deny ' + last);
  await countRequests(playerPage, 7);
  const previous = moreRequests.at(-2).player.name;
  await clickVoiceAction(playerPage, requestActions, 'Accept ' + previous);
  await countRequests(playerPage, 6);
  await eventually(async () => (await library(page)).names.includes(previous), 'accepted player to appear in the Library');
  assert.deepEqual(await library(page), { visible: true, names: ['Rowan (you)', guests[0].player.name, previous] });
}

async function verifyReferencePanel(page, width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await eventually(() => page.hasButton('Settings'), 'Settings');
  const layout = () => page.evaluate(() => {
    const panelState = selector => {
      const panel = document.querySelector(selector);
      return { display: getComputedStyle(panel).display, hasBox: panel.getClientRects().length > 0 };
    };
    const board = document.querySelector('.room-board').getBoundingClientRect();
    return {
      chat: panelState('.room-comms .chat'), voice: panelState('.room-comms .voice'),
      reference: panelState('.room-reference'), boardWidth: board.width, boardHeight: board.height,
    };
  });
  const viewport = width + '×' + height;
  const hidden = { display: 'none', hasBox: false };
  const initial = await layout();
  assert.equal(initial.chat.hasBox && initial.voice.hasBox && initial.reference.hasBox, true, viewport + ' panels start visible');
  assert.equal(await page.hasButton('Hide chat'), false, viewport + ' chat has no hide control');
  assert.equal(await page.hasButton('Show chat'), false, viewport + ' chat has no show control');
  await chooseMenu(page, 'Hide character sheet');
  const withoutReference = await layout();
  assert.deepEqual(withoutReference.reference, hidden, viewport + ' reference is hidden');
  assert.equal(withoutReference.chat.hasBox && withoutReference.voice.hasBox, true, viewport + ' chat and voice stay visible');
  assert.ok(withoutReference.boardWidth > initial.boardWidth, viewport + ' board widens when reference is hidden');
  assert.ok(withoutReference.boardHeight >= initial.boardHeight - 1, viewport + ' board keeps its height when reference is hidden');
  assert.deepEqual(await page.evaluate(inspectSquare, 15, width, height), []);
  await chooseMenu(page, 'Show character sheet');
  assert.deepEqual(await layout(), initial, viewport + ' original panels and board width are restored');
}

async function verifyCompactVote(browser, origin, table) {
  const { room, viewers, guests } = table;
  const page = await browser.page();
  const recallPages = [];
  try {
    const path = '/api/rooms/' + room.code;
    await page.send('Network.setCookie', {
      name: 'clocktower_room_' + room.code, value: viewers[0][1], url: origin + path, path, httpOnly: true, sameSite: 'Strict',
    });
    await page.goto(origin + '/room/' + room.code);
    // Check the CSS threshold without treating this as a mobile layout suite.
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1060, height: 720, deviceScaleFactor: 1, mobile: false });
    await page.click('Settings');
    assert.equal(await page.hasButton('Display settings'), true);
    assert.equal(await page.hasButton('Voice settings'), true);
    assert.equal(await page.hasButton('Hide character sheet'), false);
    await page.click('Close');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1061, height: 720, deviceScaleFactor: 1, mobile: false });
    await page.click('Settings');
    assert.equal(await page.hasButton('Hide character sheet'), true);
    await page.click('Close');
    await verifyReferencePanel(page, 1920, 1080);
    await verifyReferencePanel(page, 1280, 720);
    await verifyRecallControls(page, true);
    for (const [token, canRecall] of [[viewers[1][1], false], [table.spectatorToken, false], [table.coHostToken, true]]) {
      const other = await browser.page();
      recallPages.push(other);
      await other.send('Network.setCookie', {
        name: 'clocktower_room_' + room.code, value: token, url: origin + path, path, httpOnly: true, sameSite: 'Strict',
      });
      await other.goto(origin + '/room/' + room.code);
      await eventually(() => other.hasButton('Town Square'), 'other room member to join');
      await verifyRecallControls(other, canRecall);
    }
    const [controllerPage] = recallPages;
    await verifyRequests(page, controllerPage, origin, path, guests);
    await controllerPage.click('Settings');
    await controllerPage.click('Hide character sheet');
    assert.equal(await controllerPage.evaluate(() => document.querySelectorAll('.voice-request').length), 6);
    await chooseMenu(page, 'Hide character sheet');
    assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('.voice-request').length,
      Boolean(document.querySelector('.room-comms .chat').getClientRects().length)]), [0, true]);
    await chooseMenu(page, 'Display settings');
    await page.evaluate(() => {
      const dialog = document.querySelector('dialog[open]');
      dialog.querySelector('select[name=stacking]').value = 'never';
      dialog.querySelector('select[name=camera]').value = '0.8';
    });
    await page.click('Save display settings');
    await eventually(() => page.evaluate(() => Boolean(document.querySelector('.room-settings-dialog[open]'))), 'Settings to reopen');
    await page.click('Close');
    assert.equal(await page.evaluate(() => document.querySelector('.room-view').hasAttribute('data-reminder-unstacked')), true);
    assert.deepEqual(await page.evaluate(inspectSquare, 15, 1280, 720), []);
    await page.click('Recall to Town Square');
    await eventually(() => page.evaluate(() => document.querySelectorAll('.voice-request').length === 0
      && document.querySelector('[data-channel=town-square]')?.getAttribute('aria-current') === 'location'),
      'recall to clear requests and return the Storyteller to Town Square');
    await verifyRecallControls(page, true);
    assert.equal(await page.evaluate(() => Boolean(document.querySelector('select[name=nominator]'))), false,
      'Recalling alone leaves nominations closed.');
    await page.evaluate(() => document.querySelector('button[data-channel=library]').click());
    await eventually(() => page.evaluate(() => document.querySelector('[data-channel=library]')?.getAttribute('aria-current') === 'location'),
      'the Storyteller to return to the Library before opening nominations');
    await page.click('Recall and open nominations');
    await eventually(() => page.evaluate(() => document.querySelectorAll('.voice-request').length === 0
      && document.querySelector('[data-channel=town-square]')?.getAttribute('aria-current') === 'location'
      && document.querySelector('select[name=nominator]')), 'room requests cleared when nominations open');
    await verifyRecallControls(page, false);
    await eventually(async () => !await recallPages.at(-1).hasButton('Recall to Town Square'), 'co-Storyteller recall to close');
    await verifyRecallControls(recallPages.at(-1), false);
    await page.evaluate(() => {
      document.querySelector('select[name=nominator]').selectedIndex = 1;
      document.querySelector('select[name=nominee]').selectedIndex = 2;
    });
    await page.click('Start nomination');
    await eventually(() => page.evaluate(() => {
      const button = document.querySelector('.vote-start-form button[type=submit]');
      if (!button || button.disabled) return false;
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), 'Start voting visible at 720p without scrolling');
    await page.click('Start voting');
    await eventually(() => page.evaluate(() => {
      const control = document.querySelector('.vote-clock-actions button');
      if (!control) return false;
      const { x, y, width, height } = control.getBoundingClientRect();
      return control.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), 'vote controls visible at 720p without scrolling');
    assert.equal(await page.evaluate(() => /\b(?:undefined|NaN)\b|\[object Object\]/u.test(document.body.innerText)), false);
    if (captures) {
      await page.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await mkdir(captures, { recursive: true });
      await page.fullPageScreenshot(join(captures, 'compact-drawers-voting.png'));
    }
    await page.click('Pause voting');
    await page.click('Resume voting');
    await page.click('Cancel ballot');
    await chooseMenu(page, 'Show character sheet');
    console.log('15-seat compact test passed: scrollable room names, taller transcript, three visible requests, eight-request actions, and distinct recall controls.');
  } finally {
    await Promise.all([page, ...recallPages].map(viewer => viewer.close()));
  }
}

function inspectSquare(seatCount, width, height) {
  const issues = [];
  const stage = document.querySelector('.seating-stage');
  const pane = document.querySelector('.room-board');
  const seats = [...stage.querySelectorAll('.seats > .seat')];
  const tolerance = 2;
  const bounds = element => element.getBoundingClientRect();
  const fits = (rect, outer) => rect.width > 0 && rect.height > 0
    && rect.left >= outer.left - tolerance && rect.top >= outer.top - tolerance
    && rect.right <= outer.right + tolerance && rect.bottom <= outer.bottom + tolerance;
  const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > tolerance
    && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > tolerance;
  const hit = element => {
    const rect = bounds(element);
    return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  };
  const names = seats.map(seat => seat.querySelector('.seat-name').textContent);
  const cameraNames = [...names, 'Storyteller'];
  const cameras = [...seats, stage.querySelector('.seat-storyteller')].map(seat => bounds(seat.querySelector('.seat-token')));
  const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const stageBounds = bounds(stage);
  const paneBounds = bounds(pane);

  if (innerWidth !== width || innerHeight !== height) issues.push('Incorrect browser viewport');
  if (seats.length !== seatCount) issues.push('Incorrect seat count');
  if (document.documentElement.scrollWidth > innerWidth + tolerance
      || document.documentElement.scrollHeight > innerHeight + tolerance) issues.push('Page overflows the viewport');
  if (!fits(stageBounds, paneBounds) || !fits(stageBounds, viewport)) issues.push('Seating stage is clipped');
  if (!fits(bounds(stage.querySelector('.town-board')), stageBounds)) issues.push('Town Square is clipped');
  for (const [index, camera] of cameras.entries()) {
    if (!fits(camera, stageBounds)) issues.push(cameraNames[index] + ' camera is clipped');
    if (Math.abs(camera.width - camera.height) > 1) issues.push(cameraNames[index] + ' camera is not square');
    for (const [offset, other] of cameras.slice(index + 1).entries()) {
      if (overlaps(camera, other)) issues.push(cameraNames[index] + ' camera overlaps ' + cameraNames[index + offset + 1]);
    }
  }
  for (const [index, seat] of seats.entries()) {
    for (const [selector, description] of [['.seat-name', 'nameplate'], ['.seat-medallion', 'role token']]) {
      const item = seat.querySelector(selector);
      if (!fits(bounds(item), stageBounds)) issues.push(names[index] + ' ' + description + ' is clipped');
      if (item instanceof HTMLButtonElement && !hit(item)) issues.push(names[index] + ' ' + description + ' is blocked');
    }
  }
  return issues;
}

const directory = await mkdtemp(join(tmpdir(), 'clocktower-desktop-qa-'));
let app;
let browser;
try {
  const tables = Array.from({ length: 11 }, (_, index) => makeTable(index + 5));
  const compact = makeTable(15);
  const owner = authenticate(compact.room, compact.viewers[0][1]);
  const { token: spectatorToken } = joinRoom(compact.room, { name: 'Observer', spectator: true });
  const { token: coHostToken } = joinRoom(compact.room, { name: 'Morgan', spectator: true });
  const coHost = authenticate(compact.room, coHostToken);
  applyAction(compact.room, owner, { type: 'inviteStoryteller', memberId: coHost.id });
  applyAction(compact.room, coHost, { type: 'answerStorytellerInvite', inviteId: coHost.storytellerInvite.id, accept: true });
  Object.assign(compact, { spectatorToken, coHostToken });
  await writeFile(join(directory, 'rooms.json'), JSON.stringify({ version: 1, rooms: [...tables, compact].map(({ room }) => room) }));
  // This loopback fixture checks the board layout without connecting to a media service.
  delete process.env.LIVEKIT_URL;
  delete process.env.LIVEKIT_API_KEY;
  delete process.env.LIVEKIT_API_SECRET;
  app = createApp({ dataDir: directory, hostGamePassword: '', requireHostGamePassword: false });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  browser = await browserQa();

  const failures = [];
  for (const { room, seatCount, viewers } of tables) {
    for (const [viewer, token] of viewers) {
      const page = await browser.page();
      try {
        const path = '/api/rooms/' + room.code;
        await page.send('Network.setCookie', {
          name: 'clocktower_room_' + room.code, value: token,
          url: origin + path, path, httpOnly: true, sameSite: 'Strict',
        });
        await page.goto(origin + '/room/' + room.code);
        await eventually(() => page.evaluate(() => Boolean(document.querySelector('.seating-stage'))), 'Town Square');
        for (const [width, height] of viewports) {
          await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
          const issues = await page.evaluate(inspectSquare, seatCount, width, height);
          if (issues.length) {
            failures.push(seatCount + ' seats, ' + viewer + ', ' + width + '×' + height + ' — ' + issues.join(', '));
          } else if (captures && seatCount === 12 && viewer === 'Storyteller' && width === 1920 && height === 1200) {
            await mkdir(captures, { recursive: true });
            await page.fullPageScreenshot(join(captures, 'town-square-12-seats-storyteller-1920x1200.png'));
          }
        }
        if (seatCount === 8) {
          await chooseMenu(page, 'Display settings');
          await page.evaluate(() => { document.querySelector('select[name=camera]').value = '1.08'; });
          await page.click('Save display settings');
          await page.click('Close');
          for (const [width, height] of viewports) {
            await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
            await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
            const issues = await page.evaluate(inspectSquare, seatCount, width, height);
            if (issues.length) failures.push('Large cameras, ' + viewer + ', ' + width + '×' + height + ' — ' + issues.join(', '));
          }
        }
      } finally {
        await page.close();
      }
    }
  }
  assert.deepEqual(browser.errors, []);
  assert.equal(failures.length, 0, '\n' + failures.join('\n'));
  console.log('Town Square fits 5–15 seats across six desktop viewports for players and the Storyteller.');
  await verifyCompactVote(browser, origin, compact);
  assert.deepEqual(browser.errors, []);
} finally {
  try {
    await browser?.close();
  } finally {
    if (app?.listening) {
      const closed = once(app, 'close');
      app.close();
      app.closeAllConnections();
      await closed;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
