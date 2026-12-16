import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createApp } from '../server.mjs';
import { eventually } from './browser.mjs';
import { firefoxQa } from './firefox.mjs';

const temporary = await realpath(tmpdir());
const data = await mkdtemp(join(temporary, 'clocktower-firefox-game-'));
const names = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli', 'Finn', 'Gia', 'Hal'];
const roles = ['chef', 'empath', 'monk', 'washerwoman', 'librarian', 'saint', 'poisoner', 'imp'];
const viewports = [[1280, 720], [1366, 768], [1920, 1080], [1920, 1200], [2560, 1440], [3840, 2160]];
let app;
let browser;

async function waitText(page, text) {
  return eventually(() => page.evaluate(text => document.body.innerText.includes(text), text), text);
}

async function clickLabel(page, label) {
  return eventually(() => page.evaluate(label => {
    const control = [...document.querySelectorAll('button[aria-label]')].find(button =>
      button.getAttribute('aria-label') === label && !button.disabled && button.getClientRects().length);
    if (!control) return false;
    control.scrollIntoView({ block: 'nearest' });
    control.click();
    return true;
  }, label), label);
}

async function fillName(page, name) {
  return eventually(() => page.evaluate(name => {
    const form = document.querySelector('.entry-form');
    if (!form) return false;
    form.querySelector('input[name="name"]').value = name;
    return true;
  }, name), 'the entry form');
}

async function state(page) {
  return page.evaluate(async () => {
    if (!location.pathname.startsWith('/room/')) return null;
    const endpoint = '/api/rooms/' + location.pathname.split('/').at(-1);
    const response = await fetch(endpoint);
    return response.ok ? (await response.json()).room : null;
  });
}

async function confirm(page, label) {
  return eventually(() => page.evaluate(label => {
    const control = [...document.querySelectorAll('dialog[open] button')].find(button =>
      button.textContent === label && !button.disabled);
    if (!control) return false;
    control.click();
    return true;
  }, label), label + ' confirmation');
}

async function dropSeat(page, source, target, mode, order) {
  const result = await page.evaluate((sourceId, targetId, mode) => {
    const seat = id => document.querySelector('[data-seat-slot="' + CSS.escape(id) + '"]');
    const handle = seat(sourceId).querySelector('.seat-edit');
    const zones = seat(targetId).querySelector('.seat-drop-zones');
    const center = rect => ({ clientX: Math.round(rect.x + rect.width / 2), clientY: Math.round(rect.y + rect.height / 2) });
    const dataTransfer = new DataTransfer();
    // Firefox headless BiDi does not reliably deliver the trusted drop after mouse release.
    const fire = (element, type, point) => element.dispatchEvent(new DragEvent(type, {
      bubbles: true, cancelable: true, dataTransfer, ...point,
    }));
    const start = center(handle.getBoundingClientRect());
    fire(handle, 'dragstart', start);
    try {
      const overlay = zones.getBoundingClientRect();
      const after = zones.querySelector('.seat-drop-after').getBoundingClientRect();
      const swap = zones.querySelector('.seat-drop-swap').getBoundingClientRect();
      const divider = (after.bottom + swap.top) / 2;
      const points = {
        after: center(after), swap: center(swap),
        divider: { clientX: center(overlay).clientX, clientY: Math.round(divider) },
      };
      function hover(point, drop = false) {
        const hit = document.elementFromPoint(point.clientX, point.clientY);
        if (!zones.contains(hit)) return { accepted: false, hit: hit?.className };
        fire(hit, 'dragenter', point);
        const accepted = !fire(hit, 'dragover', point);
        const highlighted = zones.querySelector('.seat-drop-active')?.textContent;
        if (drop && accepted) fire(hit, 'drop', point);
        return { accepted, highlighted, hit: hit.dataset.seatMove ?? 'divider' };
      }
      return {
        afterHeight: after.height, swapHeight: swap.height,
        dividerOffset: divider - (overlay.y + overlay.height / 2),
        after: hover(points.after), swap: hover(points.swap), divider: hover(points.divider),
        drop: hover(points[mode], true),
      };
    } finally {
      fire(handle, 'dragend', start);
    }
  }, source, target, mode);
  assert.ok(result.afterHeight > 0 && Math.abs(result.afterHeight - result.swapHeight) < .5,
    `The two drop targets are equally tall. Measured ${result.afterHeight}px and ${result.swapHeight}px.`);
  assert.ok(Math.abs(result.dividerOffset) < .5, 'The divider is centered on the target tile.');
  assert.deepEqual(result.after, { accepted: true, highlighted: 'Move after', hit: 'after' });
  assert.deepEqual(result.swap, { accepted: true, highlighted: 'Swap with', hit: 'swap' });
  assert.equal(result.divider.accepted, true);
  assert.equal(result.divider.highlighted, 'Move after');
  assert.ok(['after', 'divider'].includes(result.divider.hit),
    `The divider resolves to Move after or its container. Hit ${result.divider.hit}.`);
  assert.deepEqual(result.drop, result[mode]);
  const expected = JSON.stringify(order);
  await eventually(async () => JSON.stringify((await state(page)).seatSlots.map(({ id }) => id)) === expected,
    'Firefox to save the seat order after ' + result.drop.highlighted);
  await eventually(() => page.evaluate(expected => JSON.stringify([...document.querySelectorAll('.seats > .seat')]
    .map(element => element.dataset.seatSlot)) === expected, expected), 'Firefox to render the new seat order');
}

function inspectSquare(width, height) {
  const board = document.querySelector('.town-board');
  const seats = [...document.querySelectorAll('.seats > .seat')];
  const problems = [];
  if (innerWidth !== width || innerHeight !== height) problems.push('viewport dimensions');
  if (document.documentElement.scrollWidth > width + 2 || document.documentElement.scrollHeight > height + 2) {
    problems.push('page scrolling');
  }
  if (seats.length !== 8 || !board) return [...problems, 'board or seats missing'];
  const cameras = [...seats, document.querySelector('.seat-storyteller')].map(seat =>
    seat.querySelector('.seat-token').getBoundingClientRect());
  const overlaps = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2
    && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2;
  for (const [index, camera] of cameras.entries()) {
    if (Math.abs(camera.width - camera.height) > 1 || camera.width === 0) problems.push('non-square camera ' + index);
    if (camera.left < -2 || camera.top < -2 || camera.right > width + 2 || camera.bottom > height + 2) {
      problems.push('camera clipped ' + index);
    }
    if (cameras.slice(index + 1).some(other => overlaps(camera, other))) problems.push('camera overlap ' + index);
  }
  return problems;
}

try {
  for (const key of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) delete process.env[key];
  app = createApp({ dataDir: data, hostGamePassword: '', requireHostGamePassword: false });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  browser = await firefoxQa({ reducedMotion: true });
  const host = await browser.page();
  await host.viewport(1280, 720);
  await host.goto(origin + '/host');
  await fillName(host, 'Rowan');
  await host.click('Host game');
  const room = await eventually(() => state(host), 'host to enter the room');
  for (let count = 1; count <= names.length; count++) {
    await host.click('Add Seat');
    await eventually(async () => (await state(host)).seatSlots.length === count, 'seat ' + count);
  }

  async function joinRoom(name, seat) {
    const page = await browser.page();
    await page.viewport(1920, 1080);
    await page.goto(origin + '/join?code=' + room.code);
    await fillName(page, name);
    await page.click('Join game');
    await eventually(async () => (await state(page))?.you.kind === 'spectator', name + ' to enter as a spectator');
    if (seat !== undefined) {
      await clickLabel(page, 'Claim seat ' + seat);
      await eventually(async () => (await state(page))?.you.kind === 'player', name + ' to claim a seat');
    }
    return page;
  }

  const watcher = await joinRoom('Observer');
  const players = [];
  for (const [index, name] of names.entries()) players.push(await joinRoom(name, index + 1));
  console.log('Firefox joined eight player seats and one spectator through the room UI.');
  assert.equal((await state(watcher)).you.roleId, null);
  const [first, second, third, fourth, ...remaining] = (await state(host)).seatSlots.map(({ id }) => id);
  await dropSeat(host, first, second, 'after', [second, first, third, fourth, ...remaining]);
  await host.viewport(1920, 1080);
  await eventually(() => host.evaluate(() => innerWidth === 1920 && innerHeight === 1080), 'Firefox to resize for the seat swap');
  await dropSeat(host, first, fourth, 'swap', [second, fourth, third, first, ...remaining]);
  await host.click('Settings');
  await host.click('Room members');
  await eventually(() => host.evaluate(() =>
    document.querySelector('dialog.room-users-drawer[open]')?.innerText.includes('Observer')), 'spectator in Room members drawer');
  await confirm(host, 'Close');
  await host.click('Grimoire');
  await host.click('Add NPCs');
  await host.click('Ferryman');
  await eventually(() => host.evaluate(() => Boolean(document.getElementById('ferryman-npc')
    && !document.querySelector('dialog[aria-labelledby="npc-dialog-heading"][open]'))), 'the Firefox NPC picker to close');
  assert.ok((await state(host)).activeNpcs.some(role => role.id === 'ferryman'));
  await eventually(() => host.evaluate(roles => {
    if (document.querySelectorAll('.bag-grid [data-bag-token]').length !== roles.length) return false;
    for (const [index, roleId] of roles.entries()) {
      const choice = document.querySelector('.bag-grid [data-bag-token="' + (index + 1) + '"] select[name="bagRole"]');
      choice.value = roleId;
      choice.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }, roles), 'the eight role bag choices');
  await host.click('Shuffle characters');
  await waitText(host, '8 of 8 seats ready');
  assert.equal((await state(players[0])).you.roleId, null);
  await host.click('Send characters');
  await confirm(host, 'Send characters');
  await eventually(async () => Boolean((await state(players[0])).you.roleId), 'private roles delivered');
  assert.equal((await state(watcher)).roleDraft, undefined);
  await host.click('Town Square');
  const publicMessage = 'See you in Town Square at dawn.';
  await players[0].evaluate(text => { document.querySelector('.chat-form textarea').value = text; }, publicMessage);
  await players[0].click('Send');
  await waitText(players[1], publicMessage);
  await host.click('Start first night');
  await waitText(players[0], 'Night 1');
  await players[0].evaluate(() => {
    const recipient = document.querySelector('.chat-form select');
    recipient.value = 'town-square';
    recipient.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await eventually(() => players[0].evaluate(text => {
    const form = document.querySelector('.chat-form');
    const message = form.querySelector('textarea');
    return message.disabled && message.matches(':placeholder-shown') && message.placeholder === 'Public chat reopens at dawn.'
      && form.querySelector('button[type=submit]').disabled
      && document.querySelector('.messages').innerText.includes(text);
  }, publicMessage), 'the night notice in the disabled Town Square message box');
  await host.click('Begin day');
  await waitText(players[0], 'Day 1');
  await waitText(host, 'Day 1');
  await eventually(() => players[0].evaluate(() => {
    const form = document.querySelector('.chat-form');
    const message = form.querySelector('textarea');
    return !message.disabled && message.placeholder === 'Write a public message…'
      && !form.querySelector('button[type=submit]').disabled;
  }), 'Town Square chat to reopen in Firefox');
  await eventually(() => players[0].evaluate(() => {
    const library = document.querySelector('button[data-channel="library"]');
    if (!library || library.disabled) return false;
    library.click();
    return true;
  }), 'the player to enter the empty Library');
  const messageText = 'This is for the Library only.';
  await eventually(() => players[0].evaluate(text => {
    const form = document.querySelector('.chat-form');
    const message = form.querySelector('textarea');
    if (form.querySelector('select').value !== '' || message.placeholder !== 'Write in the Library…') return false;
    message.value = text;
    return true;
  }, messageText), 'the private composer to replace the selected public one');
  await players[0].click('Send');
  await waitText(players[0], messageText);
  assert.ok(!(await state(players[1])).chat.some(entry => entry.text === messageText));
  await host.click('Recall to Town Square');
  await eventually(() => players[0].evaluate(() => document.querySelector('.chat-form select').value === 'town-square'),
    'the Town Square composer after recall');
  console.log('Firefox completed Room members, NPCs, private role draft, night chat, and private side-room chat after a public selection.');

  for (const [width, height] of viewports) {
    for (const [label, page] of [['Storyteller', host], ['Player', players[0]]]) {
      await page.viewport(width, height);
      await eventually(() => page.evaluate((width, height) => innerWidth === width && innerHeight === height, width, height),
        label + ' to resize in Firefox');
      assert.deepEqual(await page.evaluate(inspectSquare, width, height), [], label + ' at ' + width + '×' + height);
    }
  }
  console.log('Firefox Town Square fits the Storyteller and player across all six desktop viewports.');
  await host.viewport(1920, 1080);
  await players[0].viewport(1920, 1080);
  await players[0].click('Settings');
  await waitText(players[0], 'Vacate seat');
  await players[0].click('Display settings');
  await confirm(players[0], 'Save display settings');
  await eventually(() => players[0].evaluate(() => document.querySelector('.room-settings-dialog[open]')
    ?.contains(document.activeElement) && document.activeElement.textContent === 'Display settings'), 'return to Settings from Display');
  await players[0].click('Voice settings');
  await waitText(players[0], 'Microphone');
  await confirm(players[0], 'Save voice settings');
  await eventually(() => players[0].evaluate(() => document.querySelector('.room-settings-dialog[open]')
    ?.contains(document.activeElement) && document.activeElement.textContent === 'Voice settings'), 'return to Settings from Voice');
  await confirm(players[0], 'Close');
  await clickLabel(players[0], 'Add private guess for Ben');
  await eventually(() => players[0].evaluate(() => Boolean(document.querySelector('dialog[open] #seat-character-heading'))),
    'Ben’s private character picker');
  await confirm(players[0], 'Close');
  await players[0].click('Current Script');
  await players[0].click('Larger text');
  assert.equal(await players[0].evaluate(() => document.querySelector('details.script-card')?.classList.contains('script-reference-large')), true);
  await players[0].click('Town Square');

  await host.click('Recall and open nominations');
  await eventually(() => host.evaluate(() => {
    const nominator = document.querySelector('select[name="nominator"]');
    const nominee = document.querySelector('select[name="nominee"]');
    if (!nominator || !nominee) return false;
    nominator.selectedIndex = 1;
    nominee.selectedIndex = 2;
    return true;
  }), 'nomination fields');
  await host.click('Start nomination');
  await host.click('Start voting');
  await players[0].click('Raise hand');
  await eventually(() => players[0].evaluate(() => Boolean(document.querySelector('.seat-vote-mark[data-state="raised"]'))),
    'raised hand marker in Firefox');
  await players[0].activate();
  await eventually(() => players[0].evaluate(() => document
    .querySelector('.square-vote-hub[data-stage="voting"] .vote-clock-countdown')?.textContent === ''),
    'the voting sweep to begin');
  const sweep = await players[0].evaluate(async () => {
    const angles = [];
    for (let frame = 0; frame < 24; frame++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const hand = document.querySelector('.vote-clock-hand:not([hidden])');
      if (!hand) break;
      const { a, b } = new DOMMatrixReadOnly(getComputedStyle(hand).transform);
      angles.push(Math.atan2(b, a) * 180 / Math.PI);
    }
    const changes = angles.slice(1).map((angle, index) => (angle - angles[index] + 360) % 360);
    return { reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, changes };
  });
  assert.equal(sweep.reduced, true, 'Firefox is reporting reduced motion in this fixture');
  assert.ok(sweep.changes.filter(change => change > .05).length >= 10,
    'The voting hand still shows time continuously when Firefox reports reduced motion');
  assert.ok(sweep.changes.every(change => change < 12), 'The rendered Firefox hand makes no whole-seat jumps');
  if (process.env.BROWSER_ARTIFACTS) {
    await mkdir(process.env.BROWSER_ARTIFACTS, { recursive: true });
    await players[0].capture(resolve(process.env.BROWSER_ARTIFACTS, 'checkpoint-2-firefox-town-square.png'));
  }
  await host.click('Pause voting');
  await waitText(players[0], 'Paused');
  await host.click('Resume voting');
  await host.click('Cancel ballot');
  await eventually(async () => !(await state(host)).nomination, 'the ballot to close');
  assert.deepEqual(browser.errors, []);
  console.log('Firefox ' + browser.version + ' eight-player gameplay passed: UI join, equal seat drop targets, spectator and Room members, NPCs, private draft, six desktop viewports, player menus, reference, and the rendered vote sweep.');
} finally {
  await browser?.close();
  if (app) {
    app.closeAllConnections();
    await new Promise(resolve => app.close(resolve));
  }
  assert.equal(dirname(await realpath(data)), temporary);
  await rm(data, { recursive: true, force: true, maxRetries: 5 });
}
