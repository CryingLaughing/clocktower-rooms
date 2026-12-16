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

// This fixture verifies the handoff UI independently of the LiveKit test stack.
delete process.env.LIVEKIT_URL;
delete process.env.LIVEKIT_API_KEY;
delete process.env.LIVEKIT_API_SECRET;

function seedGame() {
  const { room, token: hostToken } = createRoom({ hostName: 'Rowan', script: getDefaultScript(), manualSeating: true });
  const host = authenticate(room, hostToken);
  const act = (member, type, fields) => applyAction(room, member, { type, ...fields });
  const players = [
    ['Ada', 'drunk', 'washerwoman'], ['Ben', 'chef'], ['Cara', 'empath'], ['Drew', 'slayer'],
    ['Eli', 'monk'], ['Finn', 'saint'], ['Gia', 'poisoner'], ['Hal', 'imp'],
  ].map(([name, roleId, shownRoleId]) => {
    const { token } = joinRoom(room, { name });
    const player = authenticate(room, token);
    act(host, 'addSeat');
    act(player, 'sit', { seatId: room.seatSlots.at(-1).id });
    act(host, 'assign', { playerId: player.id, roleId, shownRoleId });
    return { token, player };
  });
  const { token: guestToken } = joinRoom(room, { name: 'Ivy', spectator: true });
  const guest = authenticate(room, guestToken);
  act(host, 'reminder', { playerId: players[0].player.id, text: 'Private Storyteller note' });
  act(host, 'phase', { phase: 'day' });
  act(host, 'lock', { locked: true });
  return { room, hostToken, guestToken, guest, outgoing: players[0], next: players[1].player };
}

async function clickByLabel(page, label) {
  await eventually(() => page.evaluate(label => {
    const button = [...document.querySelectorAll('button[aria-label]')].find(element =>
      element.getAttribute('aria-label') === label && !element.disabled && element.getClientRects().length);
    if (!button) return false;
    button.click();
    return true;
  }, label), label);
}

async function confirm(page, label) {
  await eventually(() => page.evaluate(label => {
    const button = [...document.querySelectorAll('dialog[open] button')].find(element =>
      element.textContent.trim() === label && !element.disabled && element.getClientRects().length);
    if (!button) return false;
    button.click();
    return true;
  }, label), label + ' in the confirmation');
}

async function ownCharacter(page, name) {
  await eventually(() => page.evaluate(name => document.querySelector('.your-role h2')?.textContent === name, name),
    'the private character ' + name);
}

async function checkClaimLayout(page, width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await eventually(() => page.evaluate((width, height) => {
    const button = document.querySelector('button[aria-label="Claim seat 1"]');
    if (!button || innerWidth !== width || innerHeight !== height) return false;
    const bounds = button.getBoundingClientRect();
    return bounds.width > 0 && Math.abs(bounds.width - bounds.height) <= 1
      && bounds.left >= 0 && bounds.right <= width && bounds.top >= 0 && bounds.bottom <= height
      && button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
  }, width, height), 'the square claim control to fit and accept clicks at ' + width + '×' + height);
}

const directory = await mkdtemp(join(tmpdir(), 'clocktower-seat-handoff-qa-'));
let app;
let browser;
try {
  const fixture = seedGame();
  const { room, hostToken, guestToken, guest, outgoing, next } = fixture;
  await writeFile(join(directory, 'rooms.json'), JSON.stringify({ version: 1, rooms: [room] }));
  app = createApp({ dataDir: directory, hostGamePassword: '', requireHostGamePassword: false });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  const endpoint = '/api/rooms/' + room.code;
  browser = await browserQa();

  async function open(token) {
    const page = await browser.page();
    await page.send('Network.setCookie', {
      name: 'clocktower_room_' + room.code, value: token, url: origin + endpoint,
      path: endpoint, httpOnly: true, sameSite: 'Strict',
    });
    await page.goto(origin + '/room/' + room.code);
    await eventually(() => page.hasButton('Town Square'), 'Town Square to load');
    return page;
  }
  async function state(page) {
    const response = await page.evaluate(async endpoint => {
      const response = await fetch(endpoint);
      return { status: response.status, ...await response.json() };
    }, endpoint);
    assert.equal(response.status, 200, response.error);
    return response.room;
  }
  async function expectSpectator(page, memberId) {
    await eventually(() => page.evaluate(() => document.querySelector('.room-role')?.textContent === 'Spectator'
      && !document.querySelector('.your-role')), 'the former player to be shown as a spectator');
    const { you } = await state(page);
    assert.equal(you.id, memberId);
    assert.equal(you.roleId, null);
  }

  const [hostPage, outgoingPage, guestPage] = await Promise.all([open(hostToken), open(outgoing.token), open(guestToken)]);
  await ownCharacter(outgoingPage, 'Washerwoman');
  await expectSpectator(guestPage, guest.id);

  await clickByLabel(hostPage, 'Edit Ada in the Grimoire');
  await hostPage.click('Empty Seat');
  await confirm(hostPage, 'Empty Seat');
  await expectSpectator(outgoingPage, outgoing.player.id);
  await eventually(() => guestPage.evaluate(() => Boolean(document.querySelector('button[aria-label="Claim seat 1"]'))),
    'the claimable first seat');
  const vacantView = await state(guestPage);
  const vacancy = vacantView.seats[0];
  assert.equal(vacantView.members.find(({ id }) => id === vacancy).vacant, true);
  for (const [width, height] of [[1280, 720], [1920, 1200], [1920, 1080]]) {
    await checkClaimLayout(guestPage, width, height);
  }
  if (captures) {
    await mkdir(captures, { recursive: true });
    await guestPage.fullPageScreenshot(join(captures, 'active-seat-claim.png'));
  }

  await clickByLabel(guestPage, 'Claim seat 1');
  await ownCharacter(guestPage, 'Washerwoman');
  const claimed = await state(guestPage);
  assert.equal(claimed.you.id, guest.id);
  assert.equal(claimed.you.roleId, 'washerwoman');
  assert.equal(claimed.you.shownRoleId, undefined);
  assert.equal(claimed.reminders, undefined);
  assert.deepEqual(claimed.seats.slice(0, 2), [guest.id, next.id]);
  assert.ok(!claimed.members.some(({ id }) => id === vacancy));
  const hostAfter = await state(hostPage);
  assert.equal(hostAfter.members.find(({ id }) => id === guest.id).roleId, 'drunk');
  assert.equal(hostAfter.reminders[0].playerId, guest.id);
  if (captures) await guestPage.fullPageScreenshot(join(captures, 'replacement-role.png'));

  await guestPage.click('Settings');
  await guestPage.click('Vacate seat');
  await confirm(guestPage, 'Vacate seat');
  await expectSpectator(guestPage, guest.id);
  await guestPage.click('Settings');
  assert.equal(await guestPage.hasButton('Display settings'), true);
  assert.equal(await guestPage.hasButton('Vacate seat'), false, 'A spectator does not have a seat to vacate.');
  await confirm(guestPage, 'Close');
  await clickByLabel(outgoingPage, 'Claim seat 1');
  await ownCharacter(outgoingPage, 'Washerwoman');
  assert.equal((await state(outgoingPage)).you.id, outgoing.player.id);
  assert.deepEqual(browser.errors, []);
  console.log('Browser handoff passed: confirmed Storyteller removal, spectator claim, private role transfer, and confirmed self-vacate.');
} finally {
  await browser?.close();
  if (app?.listening) {
    const closed = once(app, 'close');
    app.close();
    app.closeAllConnections();
    await closed;
  }
  await rm(directory, { recursive: true, force: true });
}
