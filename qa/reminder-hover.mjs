import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAction, authenticate, createRoom, joinRoom } from '../lib/rooms.mjs';
import { getDefaultScript } from '../lib/scripts.mjs';
import { createApp } from '../server.mjs';
import { browserQa, eventually } from './browser.mjs';

const captures = process.env.BROWSER_ARTIFACTS;

// This fixture uses private player notes and runs independently of LiveKit.
delete process.env.LIVEKIT_URL;
delete process.env.LIVEKIT_API_KEY;
delete process.env.LIVEKIT_API_SECRET;

function seedGame() {
  const { room, token: hostToken } = createRoom({ hostName: 'Rowan', script: getDefaultScript() });
  const host = authenticate(room, hostToken);
  const players = [
    ['Ada', 'washerwoman'], ['Ben', 'chef'], ['Cara', 'empath'], ['Drew', 'slayer'],
    ['Eli', 'monk'], ['Finn', 'saint'], ['Gia', 'poisoner'], ['Hal', 'imp'],
  ].map(([name, roleId]) => {
    const { token } = joinRoom(room, { name });
    const player = authenticate(room, token);
    applyAction(room, host, { type: 'assign', playerId: player.id, roleId });
    return { token, player };
  });
  applyAction(room, host, { type: 'phase', phase: 'day' });
  const [{ token, player: viewer }, , , , , { player: finn }, { player: gia }] = players;
  const key = 'clocktower.notes.' + room.code + '.' + viewer.id;
  const notes = { gameId: room.gameId, notes: {}, reminders: [
    { id: 'finn-poisoned', playerId: finn.id, text: 'Poisoned', sourceRoleId: 'poisoner' },
    { id: 'finn-pairing', playerId: finn.id, text: 'Check pairing' },
    { id: 'gia-wrong', playerId: gia.id, text: 'Wrong', sourceRoleId: 'librarian' },
  ] };
  return { room, token, key, notes };
}

async function center(page, name, selector) {
  return page.evaluate((name, selector) => {
    const seat = [...document.querySelectorAll('.seats > .seat')].find(element =>
      element.querySelector('.seat-name').textContent.trim() === name);
    const { x, y, width, height } = seat.querySelector(selector).getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  }, name, selector);
}

function moveMouse(page, point) {
  return page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
}

async function clickAt(page, point) {
  await moveMouse(page, point);
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
}

async function pressKey(page, key, virtualKeyCode) {
  const data = { key, code: key, windowsVirtualKeyCode: virtualKeyCode };
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyDown', ...data, ...(key === 'Enter' && { text: '\r', unmodifiedText: '\r' }),
  });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...data });
}

async function visibleAddButtons(page) {
  return page.evaluate(() => [...document.querySelectorAll('.reminder-add')]
    .filter(button => getComputedStyle(button).opacity === '1')
    .map(button => button.getAttribute('aria-label')));
}

async function visibleReminders(page, name) {
  return page.evaluate(name => {
    const seat = [...document.querySelectorAll('.seats > .seat')].find(element =>
      element.querySelector('.seat-name').textContent.trim() === name);
    return [...seat.querySelectorAll('.seat-reminder-item > .reminder-disc')]
      .map(disc => disc.title);
  }, name);
}

const directory = await mkdtemp(join(tmpdir(), 'clocktower-reminder-hover-qa-'));
let app;
let browser;
try {
  const { room, token, key, notes } = seedGame();
  await writeFile(join(directory, 'rooms.json'), JSON.stringify({ version: 1, rooms: [room] }));
  app = createApp({ dataDir: directory, hostGamePassword: '', requireHostGamePassword: false });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  const endpoint = '/api/rooms/' + room.code;
  browser = await browserQa({ desktopPointer: true });
  const page = await browser.page();
  async function openFixture(page) {
    await page.send('Network.setCookie', {
      name: 'clocktower_room_' + room.code, value: token, url: origin + endpoint,
      path: endpoint, httpOnly: true, sameSite: 'Strict',
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'if (location.origin === ' + JSON.stringify(origin) + ') localStorage.setItem(' + JSON.stringify(key)
        + ', ' + JSON.stringify(JSON.stringify(notes)) + ')',
    });
    await page.goto(origin + '/room/' + room.code);
    await eventually(() => page.evaluate(() => Boolean(document.querySelector('[aria-label="Add reminder to Finn"]'))),
      'the player’s reminder controls');
  }
  await openFixture(page);
  await page.send('Page.bringToFront');
  assert.equal(await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches), true,
    'Desktop reminder checks require a fine, hover-capable pointer.');

  const offBoard = { x: 4, y: 4 };
  const finnAdd = 'Add reminder to Finn';
  const expectVisible = async (expected, description) => {
    assert.deepEqual(await visibleAddButtons(page), expected, description);
  };
  assert.deepEqual(await visibleReminders(page, 'Finn'), ['Poisoned', 'Check pairing']);
  assert.deepEqual(await visibleReminders(page, 'Gia'), ['Wrong']);
  await moveMouse(page, offBoard);
  await expectVisible([], 'No Add control is visible away from the seats');
  await moveMouse(page, await center(page, 'Eli', '.reminder-add'));
  await expectVisible([], 'An inactive Add control in empty space cannot trigger its own seat hover');
  await moveMouse(page, await center(page, 'Finn', '.seat-token'));
  await expectVisible([finnAdd], 'Hovering the camera reveals only that seat’s Add control');
  await moveMouse(page, await center(page, 'Finn', '.seat-name'));
  await expectVisible([finnAdd], 'Moving onto the name keeps the same seat active');
  const medallion = await center(page, 'Finn', '.seat-medallion');
  await moveMouse(page, medallion);
  await expectVisible([finnAdd], 'Moving onto the role token keeps the same seat active');
  const firstReminder = await center(page, 'Finn', '.reminder-disc[title="Poisoned"]');
  for (const progress of [.25, .5, .75, 1]) {
    await moveMouse(page, {
      x: medallion.x + (firstReminder.x - medallion.x) * progress,
      y: medallion.y + (firstReminder.y - medallion.y) * progress,
    });
    await expectVisible([finnAdd], 'The space from the role token into its reminder row keeps the seat active');
  }
  await moveMouse(page, await center(page, 'Finn', '.reminder-disc[title="Check pairing"]'));
  await expectVisible([finnAdd], 'Moving onto a filled reminder keeps that seat’s Add control visible');
  await eventually(() => page.evaluate(() => {
    const actions = document.querySelector('.reminder-disc[title="Check pairing"] .reminder-token-actions');
    return actions && getComputedStyle(actions).opacity === '1';
  }), 'the filled reminder’s edit actions');
  await moveMouse(page, await center(page, 'Finn', '[aria-label="Edit reminder Check pairing"]'));
  await expectVisible([finnAdd], 'Hovering an edit control keeps the Add token visible');
  if (captures) {
    await mkdir(captures, { recursive: true });
    await page.fullPageScreenshot(join(captures, 'reminder-hover.png'));
  }

  await moveMouse(page, await center(page, 'Finn', '.seat-medallion'));
  await clickAt(page, await center(page, 'Finn', '.reminder-add'));
  await eventually(() => page.evaluate(() => {
    const heading = document.querySelector('dialog[open] #reminder-dialog-heading');
    return heading?.textContent === 'Finn’s reminders' && heading.closest('dialog').textContent.includes('Only you can see these reminders.');
  }), 'Finn’s private reminder dialog');
  await page.evaluate(() => document.querySelector('dialog[open] input[name=reminder]').focus());
  await page.send('Input.insertText', { text: 'Protected tonight' });
  await pressKey(page, 'Enter', 13);
  await eventually(() => page.evaluate(() => [...document.querySelectorAll('dialog[open] .reminder-label strong')]
    .some(label => label.textContent === 'Protected tonight')), 'the newly saved reminder');
  await pressKey(page, 'Escape', 27);
  const addHasFocus = () => page.evaluate(label => document.activeElement?.getAttribute('aria-label') === label, finnAdd);
  await eventually(addHasFocus, 'the closed dialog to restore focus to its Add reminder');
  await moveMouse(page, await center(page, 'Finn', '.seat-token'));
  await expectVisible([finnAdd], 'Returning from the dialog to the player keeps that seat active');
  await moveMouse(page, await center(page, 'Gia', '.seat-token'));
  await expectVisible(['Add reminder to Gia'], 'Pointer movement selects the neighboring seat despite restored focus');
  await moveMouse(page, offBoard);
  await expectVisible([], 'Leaving the seats hides Add after keyboard input and dialog dismissal');
  assert.equal(await addHasFocus(), true, 'Moving the pointer does not discard the restored keyboard focus.');
  if (captures) await page.fullPageScreenshot(join(captures, 'reminder-pointer-away.png'));
  await page.evaluate(() => document.querySelector('[aria-label="Remove reminder Protected tonight"]').focus({ preventScroll: true }));
  await pressKey(page, 'Tab', 9);
  await eventually(addHasFocus, 'keyboard Tab to reach the Add reminder control');
  await expectVisible([finnAdd], 'Keyboard navigation can still reveal Add while the pointer is away');
  assert.deepEqual(await visibleReminders(page, 'Finn'), ['Poisoned', 'Check pairing', 'Protected tonight']);
  assert.deepEqual(await visibleReminders(page, 'Gia'), ['Wrong'], 'The neighboring seat keeps its own visible reminder.');
  assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).reminders.map(note => note.text), key),
    ['Poisoned', 'Check pairing', 'Wrong', 'Protected tonight']);
  await moveMouse(page, await center(page, 'Finn', '.seat-token'));
  await expectVisible([finnAdd], 'The edited seat still owns the one visible Add token');
  for (const [name, label] of [['Finn', 'Poisoned'], ['Finn', 'Check pairing'], ['Finn', 'Protected tonight'], ['Gia', 'Wrong']]) {
    const point = await center(page, name, '.reminder-disc[title="' + label + '"]');
    assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.reminder-disc')?.title, point),
      label, 'Each note is individually reachable when the edited seat is hovered.');
  }
  if (captures) await page.fullPageScreenshot(join(captures, 'reminder-neighbors.png'));

  await moveMouse(page, await center(page, 'Finn', '.seat-medallion'));
  await clickAt(page, await center(page, 'Finn', '.reminder-add'));
  for (const label of ['First night', 'Second night', 'Third night', 'Fourth night']) {
    await page.evaluate(label => {
      document.querySelector('dialog[open] input[name=reminder]').value = label;
    }, label);
    await page.click('Add custom reminder');
  }
  await page.click('Done');
  await moveMouse(page, await center(page, 'Finn', '.seat-token'));
  const lane = '.seat-reminder-tokens[data-scroll] > .seat-reminder-list';
  await eventually(() => page.evaluate(lane => {
    const list = document.querySelector(lane);
    return list?.scrollWidth > list?.clientWidth;
  }, lane), 'the long reminder row to be scrollable');
  const measureLane = () => page.evaluate(lane => {
    const list = document.querySelector(lane);
    const visible = [];
    const partial = [];
    for (const disc of list.querySelectorAll('.reminder-disc')) {
      const { left, right, top, bottom, width, height } = disc.getBoundingClientRect();
      const x = left + width / 2;
      const y = top + height / 2;
      const probes = [[x, y], [left + 1.5, y], [right - 1.5, y], [x, top + 1.5], [x, bottom - 1.5]];
      const hits = probes.filter(([px, py]) => document.elementsFromPoint(px, py).some(node => disc.contains(node)));
      if (hits.length === probes.length) visible.push(disc.title);
      else if (hits.length > 0) partial.push(disc.title);
    }
    return {
      visible, partial, columns: Number(list.parentElement.dataset.scroll),
      pitch: (list.lastElementChild.offsetLeft - list.firstElementChild.offsetLeft) / (list.childElementCount - 1),
      hiddenScrollbar: getComputedStyle(list).scrollbarWidth === 'none' && list.clientWidth === list.offsetWidth,
      fitsHeight: list.scrollHeight === list.clientHeight,
    };
  }, lane);
  const labels = await visibleReminders(page, 'Finn');
  const start = await measureLane();
  assert.equal(start.hiddenScrollbar, true, 'The diagonal row has no visible scrollbar or reserved gutter.');
  assert.equal(start.fitsHeight, true, 'Counter-rotated disc corners do not create vertical overflow.');
  assert.deepEqual(start.visible, labels.slice(0, start.columns));
  assert.deepEqual(start.partial, [], 'Every visible reminder starts out as a complete disc.');
  const point = await center(page, 'Finn', lane);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: start.pitch + 1, deltaY: 0 });
  await eventually(async () => (await measureLane()).visible[0] === labels[1], 'a single whole reminder step');
  const stepped = await measureLane();
  assert.deepEqual(stepped.visible, labels.slice(1, start.columns + 1));
  assert.deepEqual(stepped.partial, [], 'A wheel step stops between discs.');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: 600 });
  await eventually(async () => (await measureLane()).visible.at(-1) === labels.at(-1), 'the final whole reminder');
  const end = await measureLane();
  assert.deepEqual(end.visible, labels.slice(-start.columns));
  assert.deepEqual(end.partial, [], 'The final visible reminders are complete discs.');
  const last = await center(page, 'Finn', '.reminder-disc[title="Fourth night"]');
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.reminder-disc')?.title, last),
    'Fourth night', 'A long stack’s last reminder remains reachable.');
  await expectVisible([finnAdd], 'Add stays visible while the notes scroll');
  if (captures) {
    await moveMouse(page, last);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.fullPageScreenshot(join(captures, 'reminder-scroll.png'));
  }
  await moveMouse(page, offBoard);
  await page.evaluate(() => document.querySelector('[aria-label="Remove reminder Third night"]').focus({ preventScroll: true }));
  await pressKey(page, 'Tab', 9);
  await eventually(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Edit reminder Fourth night'),
    'keyboard focus on the final reminder');
  const keyboard = await measureLane();
  assert.deepEqual(keyboard.visible, labels.slice(-start.columns), 'Keyboard focus scrolls the last reminder fully into view.');
  assert.deepEqual(keyboard.partial, []);

  const touchPage = await browser.page();
  try {
    await touchPage.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await openFixture(touchPage);
    await touchPage.send('Page.bringToFront');
    assert.equal(await touchPage.evaluate(() => matchMedia('(hover: none) and (pointer: coarse)').matches), true,
      'Touch reminder checks require a coarse, non-hover pointer.');
    assert.ok((await visibleAddButtons(touchPage)).includes(finnAdd), 'Add stays visible without a hover-capable pointer.');
    const point = await center(touchPage, 'Finn', '.reminder-add');
    assert.equal(await touchPage.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.getAttribute('aria-label'), point), finnAdd,
      'Add is a hit target without hover.');
    await touchPage.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await touchPage.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await eventually(() => touchPage.evaluate(() => document.querySelector('dialog[open] #reminder-dialog-heading')
      ?.textContent === 'Finn’s reminders'), 'a touch tap to open the reminder dialog without hover');
  } finally {
    await touchPage.close();
  }
  assert.deepEqual(browser.errors, []);
  console.log('Reminder hover stays scoped to its seat, and saving an additional reminder preserves the existing and neighboring tokens.');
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
    await rm(directory, { recursive: true, force: true });
  }
}
