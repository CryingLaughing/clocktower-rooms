import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { browserQa, eventually } from './browser.mjs';

const origin = process.env.TEST_SITE || 'http://127.0.0.1:8797';
const captures = process.env.BROWSER_ARTIFACTS || 'qa-artifacts';
const names = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli', 'Finn', 'Gia', 'Hal'];
const commonRoles = ['fortuneteller', 'washerwoman', 'librarian', 'chef', 'empath', 'saint', 'spy'];

async function request(path, { method = 'GET', cookie, body, status = 200 } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (method !== 'GET') headers.Origin = origin;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const data = status === 204 && response.status === 204 ? null : await response.json();
  assert.equal(response.status, status, method + ' ' + (body?.type ?? path) + ' → ' + (data?.error ?? response.status));
  return { data, cookie: response.headers.getSetCookie().find(value => value.startsWith('clocktower_room_'))?.split(';', 1)[0] };
}

async function withGame(browser, title, roles, play, prepare) {
  const { data, cookie } = await request('/api/rooms', { method: 'POST', body: { hostName: 'Rowan' }, status: 201 });
  const code = data.room.code;
  const endpoint = '/api/rooms/' + code;
  const pages = [];
  const act = async (type, fields = {}) =>
    (await request(endpoint + '/action', { method: 'POST', cookie, body: { type, ...fields } })).data.room;
  const state = async member => (await request(endpoint, { cookie: member.cookie })).data.room;
  const open = async member => {
    const page = await browser.page();
    pages.push({ name: member.name, page });
    const [name, value] = member.cookie.split('=', 2);
    await page.send('Network.setCookie', { name, value, url: origin + endpoint, path: endpoint, httpOnly: true, sameSite: 'Strict' });
    await page.goto(origin + '/room/' + code);
    await eventually(() => page.hasButton('Town Square'), member.name + ' to enter Town Square');
    return { ...member, page };
  };
  try {
    const storyteller = { name: 'Rowan', cookie, id: data.room.you.id };
    const seats = [];
    for (const name of names.slice(0, roles.length)) {
      const joined = await request(endpoint + '/join', { method: 'POST', body: { name }, status: 201 });
      const id = joined.data.room.you.id;
      seats.push({ name, cookie: joined.cookie, id });
    }
    let host;
    if (prepare) {
      host = await open(storyteller);
      await prepare(host.page);
    }
    for (const [index, roleId] of roles.entries()) await act('assign', { playerId: seats[index].id, roleId });
    host ??= await open(storyteller);
    const players = await Promise.all(seats.map(open));
    await play({ host, players, act, state });
  } catch (error) {
    await Promise.allSettled(pages.map(({ name, page }) => screenshot(page, title + '-failure-' + name, true)));
    throw error;
  } finally {
    await request(endpoint, { method: 'DELETE', cookie, status: 204 });
    await Promise.allSettled(pages.map(({ page }) => page.close()));
  }
}

async function screenshot(page, name, force = false) {
  if (!force && !process.env.BROWSER_ARTIFACTS) return;
  await mkdir(captures, { recursive: true });
  await page.screenshot(resolve(captures, name + '.jpg'));
}

async function waitText(page, label) {
  await eventually(async () => (await page.text()).includes(label), label);
}

async function useInstalledPreset(page, title) {
  await page.click('Grimoire');
  const { group } = await eventually(() => page.evaluate(title => {
    const picker = document.querySelector('select[name="preset"]');
    const option = Array.from(picker?.options ?? []).find(option => option.textContent.trim() === title);
    if (!option) return false;
    picker.value = option.value;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    return { group: option.closest('optgroup')?.label ?? '' };
  }, title), title + ' to be available in the Grimoire preset picker');
  assert.match(group, /custom/i);
  await page.click('Use preset');
  await page.click('Replace script');
  await waitText(page, 'Current script: ' + title);
}

async function prepareLilMonsta(page) {
  await useInstalledPreset(page, 'Deadly Penance Day');
  const bag = await eventually(() => page.evaluate(() => {
    const counts = document.querySelector('[aria-label="Lil’ Monsta bag counts for 8 players"]');
    const assignment = document.querySelector('select[name="roleId"]');
    if (!counts || !assignment) return false;
    return {
      counts: Array.from(counts.querySelectorAll('.tag'), count => count.textContent),
      slots: document.querySelectorAll('select[name="bagRole"]').length,
      canDealLilMonsta: Boolean(document.querySelector('select[name="bagRole"] option[value="lilmonsta"]')),
      canAssignLilMonsta: Boolean(assignment.querySelector('option[value="lilmonsta"]')),
    };
  }), 'the Lil’ Monsta role bag');
  assert.deepEqual(bag, {
    counts: ['5 Townsfolk', '1 Outsider', '2 Minions', '0 Demons'],
    slots: 8,
    canDealLilMonsta: false,
    canAssignLilMonsta: false,
  });
  await page.click('Town Square');
}

async function choose(page, label, value) {
  await eventually(() => page.evaluate((label, value) => {
    const field = Array.from(document.querySelectorAll('label')).find(labelElement =>
      labelElement.textContent.startsWith(label) && labelElement.getClientRects().length);
    const control = field?.querySelector('select');
    if (!control || !Array.from(control.options).some(option => option.value === value)) return false;
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, label, value), label);
}

async function point(page, name) {
  const label = 'Point at ' + name;
  await eventually(() => page.evaluate(label => {
    const seat = Array.from(document.querySelectorAll('button[aria-label]')).find(button =>
      button.getAttribute('aria-label') === label && !button.disabled && button.getClientRects().length);
    if (!seat) return false;
    const bounds = seat.getBoundingClientRect();
    const atCentre = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    if (!seat.contains(atCentre)) return false;
    seat.click();
    return true;
  }, label), label + ' to be visible and clickable');
}

async function waitForPointers(page, count) {
  await eventually(() => page.evaluate(count => {
    const arrows = document.querySelectorAll('.pointing-arrows [data-from][data-to]');
    return arrows.length === count && [...arrows].every(arrow => {
      const bounds = arrow.getBoundingClientRect();
      return bounds.width > 0 || bounds.height > 0;
    });
  }, count), count + ' visible pointing arrows');
  assert.equal(await page.evaluate(() => Array.from(document.querySelector('.official-pointing').childNodes)
    .some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())), false);
}

async function closePointing(host, state, winner) {
  await host.page.click('Close');
  // Closing the overlay returns the Storyteller to the Grimoire after the action response.
  await eventually(() => host.page.evaluate(() => [...document.querySelectorAll('.room-tabs button[aria-pressed="true"]')]
    .some(tab => tab.textContent.trim() === 'Grimoire')), 'the Storyteller to return to the Grimoire');
  const room = await state(host);
  assert.equal(room.pointingVote, undefined);
  assert.equal(room.winner, winner);
}

async function endAndReveal(host, player, state, winner) {
  await waitText(player.page, winner === 'good' ? 'Good wins' : 'Evil wins');
  assert.equal((await state(player)).rolesRevealed, false);
  await host.page.click('Town Square');
  await host.page.click('Reveal roles');
  await eventually(() => host.page.evaluate(() => {
    const reveal = Array.from(document.querySelectorAll('dialog[open] button')).find(button => button.textContent.trim() === 'Reveal all');
    reveal?.click();
    return Boolean(reveal);
  }), 'the explicit role reveal');
  await eventually(async () => (await state(player)).rolesRevealed, 'roles to be revealed');
}

async function verifyFiddler({ host, players, act, state }) {
  const [ada, ben, , , eli, , , demon] = players;
  await host.page.click('Grimoire');
  await host.page.click('Add NPCs');
  assert.equal(await host.page.evaluate(() => Array.from(document.querySelector('dialog[open]').childNodes)
    .some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())), false);
  await host.page.click('Fiddler');
  await eventually(async () => (await state(ada)).fiddlerEnabled, 'Fiddler to be visible to the players');
  await host.page.click('Town Square');
  await host.page.click('Start first night');
  await waitText(ada.page, 'Night 1');
  await act('alive', { playerId: eli.id, alive: false });
  await host.page.click('Grimoire');
  await choose(host.page, 'Night contact', demon.id);
  await host.page.evaluate(() => {
    const prompt = document.getElementById('night-prompt-text');
    prompt.value = 'Choose an opposing player to challenge.';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    const count = document.getElementById('night-choice-count');
    count.value = '1';
    count.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await host.page.click('Send night prompt');
  await waitText(demon.page, 'Choose an opposing player to challenge.');
  assert.ok(!(await ben.page.text()).includes('Choose an opposing player to challenge.'));
  await demon.page.evaluate(id => document.querySelector('input[name="nightPlayer"][value="' + id + '"]').click(), ada.id);
  await demon.page.click('Send selection');
  await waitText(host.page, 'Selected: ' + ada.name);
  await screenshot(demon.page, 'fiddler-private-challenge');
  await host.page.click('Town Square');
  await host.page.click('Begin day');
  await waitText(ada.page, 'Day 1');
  await ben.page.click('Current Script');
  await host.page.click('Grimoire');
  await host.page.click('Fiddler');
  await screenshot(host.page, 'fiddler-choose-player');
  await host.page.click('Choose Player');
  await eventually(async () => (await state(ada)).pointingVote?.stage === 'vote', 'the public Fiddler vote');
  assert.deepEqual((await state(ben)).pointingVote.candidateIds, players.map(({ id }) => id));
  await waitText(ben.page, 'Choose Player');
  assert.equal(await ben.page.hasButton('Vote history'), false);
  await host.page.click('Grimoire');
  await host.page.click('Vote history');
  await host.page.click('Go to live vote');
  if (process.env.BROWSER_ARTIFACTS) {
    for (const { name, page } of [host, ada, demon]) {
      await page.send('Page.bringToFront');
      await page.click('Turn camera on');
      await eventually(() => page.hasButton('Turn camera off'), name + ' to publish their camera');
    }
    await ben.page.send('Page.bringToFront');
    await eventually(() => ben.page.evaluate(() => [...document.querySelectorAll('.town-board video, .seat-storyteller video')]
      .filter(video => video.readyState >= 2).length >= 3), 'the Storyteller and both candidates’ cameras in Town Square');
    await screenshot(ben.page, 'fiddler-town-square-cameras');
  }
  await Promise.all(players.map((player, index) => point(player.page, index < 5 ? ada.name : demon.name)));
  await waitForPointers(ada.page, players.length);
  await screenshot(ada.page, 'fiddler-player-vote');
  await ada.page.evaluate(() => {
    const originalFetch = window.fetch;
    window.fetch = (url, options) => {
      if (!String(url).endsWith('/action') || !options?.body || JSON.parse(options.body).type !== 'pointAtPlayer') {
        return originalFetch(url, options);
      }
      return new Promise(resolve => {
        window.releaseTestPointing = () => {
          window.fetch = originalFetch;
          delete window.releaseTestPointing;
          resolve(originalFetch(url, options));
        };
      });
    };
  });
  await point(ada.page, demon.name);
  await eventually(() => ada.page.evaluate(() => typeof window.releaseTestPointing === 'function'),
    'the delayed pointing request');
  await host.page.click('Countdown');
  await eventually(async () => (await state(host)).pointingVote?.stage === 'locked', 'the locked Fiddler result');
  await ada.page.evaluate(() => window.releaseTestPointing());
  await eventually(() => ada.page.evaluate(() => document
    .querySelector('.official-pointing .pointing-feedback')?.textContent === 'Selections are frozen.'
      && !document.querySelector('.room-notice')?.textContent), 'the late pointing error to stay inside Choose Player');
  await waitForPointers(host.page, players.length);
  assert.ok(await host.page.hasButton('Close'));
  assert.equal(await host.page.hasButton('Declare winner'), false);
  await screenshot(host.page, 'fiddler-storyteller-result');
  await closePointing(host, state, null);
  assert.equal((await state(host)).phase, 'day');
  await host.page.click('Town Square');
  await host.page.click('End game');
  await host.page.click('Good wins');
  await endAndReveal(host, ada, state, 'good');
  assert.equal((await state(eli)).you.deadVote, true);
  await screenshot(ada.page, 'fiddler-final-reveal');
  console.log('Fiddler game passed: Fabled entry, private challenge, shared pointers, dead voter and manual result.');
}

async function openLilMonsta(page, player) {
  await page.click('Town Square');
  await eventually(() => page.evaluate(name => {
    const marker = [...document.querySelectorAll('.seat-medallion[aria-label]')]
      .find(button => button.getAttribute('aria-label').startsWith('Manage reminders for ' + name + ' ('));
    marker?.click();
    return Boolean(marker);
  }, player.name), 'the Minion’s token menu');
  await screenshot(page, 'lil-monsta-choose-player');
  await page.click('Lil’ Monsta · Choose Player');
}

async function markBabysitter(host, state, player) {
  await host.page.click('Grimoire');
  await choose(host.page, 'Seated player', player.id);
  const placement = await eventually(() => host.page.evaluate(() => {
    const picker = document.querySelector('select[name="reminderPreset"]');
    const option = [...(picker?.options ?? [])].find(entry => entry.textContent.startsWith('Is The Demon · '));
    if (!option) return false;
    picker.value = option.value;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    return picker.form.querySelector('button[type="submit"]').textContent;
  }), 'the Lil’ Monsta reminder');
  await host.page.click(placement);
  const reminders = await eventually(async () => {
    const notes = (await state(host)).reminders.filter(note => note.sourceRoleId === 'lilmonsta' && note.text === 'Is The Demon');
    return notes.some(note => note.playerId === player.id) ? notes : null;
  }, 'the Storyteller’s placed babysitter reminder');
  assert.equal(reminders.length, 1);
}

async function verifyLilMonsta({ host, players, act, state }) {
  const [ada, ben, , , , , gia, hal] = players;
  await host.page.click('Start first night');
  await waitText(ada.page, 'Night 1');
  await gia.page.click('Current Script');
  await openLilMonsta(host.page, gia);
  await eventually(async () => (await state(gia)).pointingVote?.canPoint && (await state(hal)).pointingVote?.canPoint,
    'both Minions to receive the night choice');
  assert.equal((await state(ada)).pointingVote, undefined);
  assert.equal((await state(ben)).pointingVote, undefined);
  assert.equal(await ada.page.evaluate(() => !!document.querySelector('button[aria-label^="Point at "]:not([hidden])')), false);
  await waitText(gia.page, 'Choose Player');
  await Promise.all([point(gia.page, gia.name), point(hal.page, gia.name)]);
  await waitForPointers(gia.page, 2);
  assert.deepEqual((await state(gia)).pointingVote.choices.map(({ from, to }) => from + ':' + to).sort(),
    [gia.id + ':' + gia.id, hal.id + ':' + gia.id].sort());
  assert.equal(await ada.page.evaluate(() => document.querySelectorAll('.pointing-arrows [data-from]').length), 0);
  await screenshot(gia.page, 'lil-monsta-minion-choice');
  await screenshot(ada.page, 'lil-monsta-bystander');
  await host.page.click('Countdown');
  await eventually(async () => (await state(host)).pointingVote?.stage === 'locked', 'the locked Minion choices');
  await waitForPointers(host.page, 2);
  assert.equal(await host.page.hasButton('Confirm babysitter'), false);
  await screenshot(host.page, 'lil-monsta-frozen-selection');
  await closePointing(host, state, null);
  assert.equal((await state(host)).pointingOptions.lilMonstaBabysitterId, null);
  await markBabysitter(host, state, gia);
  assert.equal((await state(host)).pointingOptions.lilMonstaBabysitterId, gia.id);
  assert.equal((await state(gia)).you.roleId, 'spy');
  assert.equal((await state(ada)).members.find(member => member.id === gia.id).roleId, undefined);
  await host.page.click('Town Square');
  await host.page.click('Begin day');
  await waitText(ada.page, 'Day 1');
  await act('phase', { phase: 'night' });
  await waitText(ada.page, 'Night 2');
  await openLilMonsta(host.page, gia);
  await Promise.all([point(gia.page, gia.name), point(hal.page, hal.name)]);
  await waitForPointers(host.page, 2);
  await host.page.click('Countdown');
  await eventually(async () => (await state(host)).pointingVote?.stage === 'locked', 'the split decision to freeze');
  await closePointing(host, state, null);
  await markBabysitter(host, state, hal);
  await eventually(async () => (await state(host)).pointingOptions?.lilMonstaBabysitterId === hal.id, 'the Storyteller’s decision when the Minions disagree');
  assert.equal((await state(ada)).reminders, undefined);
  await host.page.click('Town Square');
  await host.page.click('Begin day');
  await waitText(ada.page, 'Day 2');
  await act('executePlayer', { playerId: hal.id });
  await host.page.click('End game');
  await eventually(() => host.page.evaluate(() => {
    const good = Array.from(document.querySelectorAll('dialog[open] button')).find(button => button.textContent.trim() === 'Good wins');
    good?.click();
    return Boolean(good);
  }), 'the Storyteller to end the game');
  await endAndReveal(host, ada, state, 'good');
  await screenshot(ada.page, 'lil-monsta-final-reveal');
  console.log('Lil’ Monsta game passed: Minion token entry, private shared arrows, countdown and manual babysitter reminder.');
}

const browser = await browserQa();
try {
  await withGame(browser, 'fiddler', [...commonRoles, 'imp'], verifyFiddler);
  const lilRoles = ['investigator', 'chef', 'sailor', 'preacher', 'cultleader', 'saint', 'spy', 'assassin'];
  await withGame(browser, 'lil-monsta', lilRoles, verifyLilMonsta, prepareLilMonsta);
  assert.deepEqual(browser.errors, []);
} finally {
  await browser.close();
}
