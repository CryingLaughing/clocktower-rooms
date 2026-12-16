import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAction, authenticate, createRoom, joinRoom } from '../lib/rooms.mjs';
import { normalizeScript } from '../lib/scripts.mjs';
import { createApp } from '../server.mjs';
import { browserQa, eventually } from './browser.mjs';

for (const key of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) delete process.env[key];

function seed() {
  const core = { Ada: 'chef', Bea: 'banshee', Cal: 'monk', Dev: 'organgrinder', Eli: 'imp' };
  const travellers = { Faye: 'bureaucrat', Gia: 'voudon', Hal: 'butcher' };
  const script = normalizeScript([...Object.values(core), ...Object.values(travellers)]);
  const { room, token } = createRoom({ hostName: 'Rowan', script });
  const host = authenticate(room, token);
  const act = (type, fields) => applyAction(room, host, { type, ...fields });
  const clients = {};
  function join(name, spectator = false) {
    const { token } = joinRoom(room, { name, spectator });
    const { id } = authenticate(room, token);
    clients[name] = { token, id };
    return id;
  }
  for (const [name, roleId] of Object.entries(core)) act('assign', { playerId: join(name), roleId });
  for (const [name, roleId] of Object.entries(travellers)) act('seatTraveller', { playerId: join(name, true), roleId, alignment: 'good' });
  act('phase', { phase: 'day' });
  act('alive', { playerId: clients.Bea.id, alive: false });
  const triple = script.roles.find(role => role.id === 'bureaucrat').reminders[0];
  act('reminder', { playerId: clients.Gia.id, sourceRoleId: 'bureaucrat', text: triple });
  return { room, owner: { token }, clients };
}

async function fill(page, selector, value) {
  await eventually(() => page.evaluate((selector, value) => {
    const input = document.querySelector(selector);
    if (!input || input.disabled || !input.getClientRects().length) return false;
    if (input instanceof HTMLSelectElement && ![...input.options].some(option => option.value === value)) return false;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, selector, value), selector);
}

async function clickLabel(page, label) {
  await eventually(() => page.evaluate(label => {
    const button = [...document.querySelectorAll('button[aria-label]')].find(element =>
      element.getAttribute('aria-label') === label && !element.disabled && element.getClientRects().length);
    if (!button) return false;
    button.click();
    return true;
  }, label), label);
}

const waitText = (page, text) => eventually(async () => (await page.text()).includes(text), text);

const directory = await mkdtemp(join(tmpdir(), 'clocktower-advanced-voting-'));
let app;
let browser;
try {
  const { room, owner, clients } = seed();
  await writeFile(join(directory, 'rooms.json'), JSON.stringify({ version: 1, rooms: [room] }));
  app = createApp({ dataDir: directory, hostGamePassword: '', requireHostGamePassword: false });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  const endpoint = '/api/rooms/' + room.code;
  browser = await browserQa();

  async function open({ token }) {
    const page = await browser.page();
    await page.send('Network.setCookie', { name: 'clocktower_room_' + room.code, value: token,
      url: origin + endpoint, path: endpoint, httpOnly: true, sameSite: 'Strict' });
    await page.goto(origin + '/room/' + room.code);
    await eventually(() => page.hasButton('Town Square'), 'Town Square to load');
    return page;
  }
  async function waitRoom(page, check, label, timeout = 12_000) {
    return eventually(async () => {
      const view = await page.evaluate(async endpoint => (await (await fetch(endpoint)).json()).room, endpoint);
      return view && check(view) && view;
    }, label, timeout);
  }

  const [host, ada, banshee, cal, voudon, butcher] = await Promise.all([
    owner, clients.Ada, clients.Bea, clients.Cal, clients.Gia, clients.Hal,
  ].map(open));
  async function nominate(nominator, nominee) {
    await fill(host, 'select[name=nominator]', clients[nominator].id);
    await fill(host, 'select[name=nominee]', clients[nominee].id);
    await host.click('Start nomination');
    await waitRoom(host, view => view.nomination?.stage === 'defence', 'nomination to open');
  }
  async function startVote() {
    await fill(host, '.vote-start-form input[type=number]', '1');
    await host.click('Start voting');
  }
  async function finishVote(number) {
    return waitRoom(host, view => view.ballotHistory.length === number && !view.nomination, 'the ballot to finish', 16_000);
  }
  async function stage(page, label, check) {
    await page.click(label);
    await waitRoom(page, view => check(view.nomination), label + ' to register');
  }

  await host.click('Recall and open nominations');
  await nominate('Ada', 'Eli');
  await host.click('Vote options');
  await host.click('Use suggested effects');
  assert.deepEqual(await host.evaluate(() => {
    const dialog = document.querySelector('dialog[open]');
    const checks = [...dialog.querySelectorAll('input[type=checkbox]')];
    const weight = [...dialog.querySelectorAll('label.field')].find(label => label.textContent.startsWith('Vote weight for Gia'));
    return [checks.map(input => input.checked), weight.querySelector('input').valueAsNumber,
      dialog.querySelector('.vote-options').open];
  }), [[true, true], 3, true]);
  await host.click('Save vote options');
  await startVote();
  await waitRoom(ada, view => view.nomination?.canRaiseHand === false && view.nomination?.secret, 'secret Voudon rules for a living player');
  await waitText(ada, 'Only the Voudon and dead players can vote.');
  assert.equal(await ada.hasButton('Raise hand'), false);
  await stage(banshee, 'Raise hand', ballot => ballot?.handRaised);
  await stage(voudon, 'Raise hand', ballot => ballot?.handRaised);
  const suggested = await finishVote(1);
  assert.equal(suggested.ballotHistory[0].votes, 4);
  assert.deepEqual(suggested.ballotHistory[0].ballots.find(ballot => ballot.playerId === clients.Gia.id),
    { playerId: clients.Gia.id, yes: true, weight: 3 });
  assert.equal(suggested.ballotHistory[0].secret, true);
  assert.equal(suggested.ballotHistory[0].threshold, 1);
  assert.equal(suggested.members.find(member => member.id === clients.Bea.id).deadVote, true);
  console.log('Suggested effects passed: secret ballot, Bureaucrat weight, Voudon eligibility and threshold.');

  await clickLabel(host, 'Edit Bea in the Grimoire');
  await host.click('Confirm Banshee ability');
  await host.click('Confirm Banshee');
  await waitText(ada, 'Bea was the Banshee and now has their ability.');
  await host.click('Town Square');
  await nominate('Bea', 'Cal');
  assert.equal(await ada.hasButton('Raise two votes'), false);
  await stage(banshee, 'Raise two votes', ballot => ballot?.handRaised && ballot.ownDouble);
  await startVote();
  const double = await finishVote(2);
  assert.deepEqual(double.ballotHistory[1].ballots.find(ballot => ballot.playerId === clients.Bea.id),
    { playerId: clients.Bea.id, yes: true, weight: 2 });
  assert.equal(double.members.find(member => member.id === clients.Bea.id).deadVote, true);
  await cal.click('Night History');
  await nominate('Bea', 'Dev');
  await eventually(() => cal.evaluate(() => {
    const button = document.querySelector('.room-ballot-notice:not([hidden]) button');
    button?.focus();
    return button && document.activeElement === button;
  }), 'the live vote notice button to receive focus from Night History');
  await host.click('Cancel nomination');
  await waitRoom(host, view => !view.nomination, 'second Banshee nomination to cancel');
  await eventually(() => cal.evaluate(() => document.querySelector('.room-ballot-notice').hidden
    && document.activeElement.matches('.room-tabs button[aria-pressed="true"]')
    && document.activeElement.textContent === 'Night History'), 'focus to return to Night History when the ballot notice closes');
  await cal.click('Town Square');
  console.log('Banshee controls passed: confirmation, public announcement, double vote and another nomination.');

  await host.click('Resolve day');
  await host.click('Execute');
  const resolved = await waitRoom(host, view => view.dayClosed && view.lastExecution?.playerId === clients.Eli.id, 'ordinary execution');
  assert.equal(resolved.lastExecution.died, true);
  await host.click('Open Butcher nomination');
  await host.click('Open nomination');
  await waitRoom(host, view => view.butcher?.playerId === clients.Hal.id, 'Butcher nomination to open');
  assert.deepEqual(await host.evaluate(() => [...document.querySelector('select[name=nominator]').options]
    .filter(option => option.value).map(option => option.textContent)), ['Hal']);
  await nominate('Hal', 'Dev');
  await stage(butcher, 'Raise hand', ballot => ballot?.handRaised);
  await startVote();
  const extra = await finishVote(3);
  assert.equal(extra.butcher.used, true);
  assert.equal(extra.lastExecution.playerId, clients.Eli.id);
  assert.equal(extra.ballotHistory[2].nominatorId, clients.Hal.id);
  assert.equal(await host.hasButton('Start nomination'), false);
  console.log('Butcher control passed: the sole extra nomination kept the first execution and history.');

  await ada.click('Traveller exile');
  await fill(ada, 'select[name=traveller]', clients.Faye.id);
  await ada.click('Call for exile');
  await waitRoom(host, view => view.nomination?.kind === 'exile', 'Traveller exile to open');
  for (const page of [ada, banshee, cal, voudon]) await stage(page, 'Support exile', ballot => ballot?.handRaised);
  await startVote();
  await waitRoom(host, view => view.nomination?.stage === 'exile-result', 'exile to qualify', 16_000);
  await host.click('Traveller survives');
  const exile = await finishVote(4);
  assert.equal(exile.ballotHistory[3].exileOutcome, 'survived');
  assert.equal(exile.members.find(member => member.id === clients.Faye.id).alive, true);
  assert.equal(exile.lastExecution.playerId, clients.Eli.id);
  await waitRoom(ada, view => view.latestBallot?.exileOutcome === 'survived', 'public exile survival');
  const result = await eventually(() => ada.evaluate(() => {
    const hub = document.querySelector('.square-vote-hub[data-stage=result]');
    return hub?.querySelector('.square-vote-title')?.textContent.includes('Faye') && hub.querySelector('.vote-hand-note').textContent;
  }), 'Traveller survival result on Town Square');
  await ada.click('Traveller exile');
  assert.equal(await ada.evaluate(id => [...document.querySelector('select[name=traveller]').options]
    .some(option => option.value === id), clients.Faye.id), false);
  assert.deepEqual(browser.errors, []);
  assert.equal(result, 'Traveller survives exile');
  console.log('Traveller control passed: the survivor stays alive, retains the result and cannot be retried the same day.');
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
