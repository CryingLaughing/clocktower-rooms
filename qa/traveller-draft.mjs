import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { browserQa, eventually } from './browser.mjs';

// The draft fixture uses text chat and runs independently of the LiveKit test stack.
delete process.env.LIVEKIT_URL;
delete process.env.LIVEKIT_API_KEY;
delete process.env.LIVEKIT_API_SECRET;
const directory = await mkdtemp(join(tmpdir(), 'clocktower-traveller-qa-'));
const app = createApp({ dataDir: directory, hostGamePassword: '', requireHostGamePassword: false });
let browser;

try {
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  const request = async (url, { cookie, body, status = 200 } = {}) => {
    const headers = cookie ? { Cookie: cookie } : {};
    if (body) Object.assign(headers, { Origin: origin, 'Content-Type': 'application/json' });
    const response = await fetch(origin + url, { method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, data.error);
    return {
      room: data.room, error: data.error,
      cookie: response.headers.getSetCookie().find(header => header.startsWith('clocktower_room_'))?.split(';', 1)[0],
    };
  };
  const host = await request('/api/rooms', { body: { hostName: 'Rowan' }, status: 201 });
  const endpoint = '/api/rooms/' + host.room.code;
  const guest = (name, spectator = false) => request(endpoint + '/join', { body: { name, spectator }, status: 201 });
  const action = (actor, type, fields = {}, status = 200) =>
    request(endpoint + '/action', { cookie: actor.cookie, body: { type, ...fields }, status });
  const ada = await guest('Ada');
  const ben = await guest('Ben');
  const legacyGuest = await guest('Cara', true);
  const ivy = await guest('Ivy', true);
  const jules = await guest('Jules', true);
  await action(ivy, 'requestTraveller', { roleId: 'thief' });
  await action(jules, 'requestTraveller', { roleId: 'bureaucrat' });
  browser = await browserQa();

  const open = async actor => {
    const page = await browser.page();
    const [name, value] = actor.cookie.split('=', 2);
    await page.send('Network.setCookie', { name, value, url: origin + endpoint, path: endpoint, httpOnly: true, sameSite: 'Strict' });
    await page.goto(origin + '/room/' + host.room.code);
    return page;
  };
  const hostPage = await open(host);
  const julesPage = await open(jules);
  const legacyGuestPage = await open(legacyGuest);
  const values = () => hostPage.evaluate(() => Object.fromEntries(
    [...document.querySelectorAll('select[name^=traveller]')].map(control => [control.name, control.value])));
  const choose = (name, value, focus = false) => eventually(() => hostPage.evaluate((name, value, focus) => {
    const control = document.getElementsByName(name)[0];
    if (!control || ![...control.options].some(option => option.value === value)) return false;
    if (focus) control.focus();
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, name, value, focus), name);
  const waitText = (page, text) => eventually(async () => (await page.text()).includes(text), text);

  await legacyGuestPage.click('Take a seat');
  await eventually(async () => {
    const { room } = await request(endpoint, { cookie: legacyGuest.cookie });
    return room.you.kind === 'player' && room.seats.at(-1) === legacyGuest.room.you.id && room.seatSlots === undefined;
  }, 'Cara to claim the next seat in the legacy room');

  async function moveLegacySeat(label, names) {
    await eventually(() => hostPage.evaluate(label => {
      const button = [...document.querySelectorAll('.seat-order button')].find(button =>
        button.getAttribute('aria-label') === label && !button.disabled);
      if (!button) return false;
      button.click();
      return true;
    }, label), label);
    await eventually(() => hostPage.evaluate(names => [...document.querySelectorAll('.seat-order-row > span')]
      .map(seat => seat.textContent).join(',') === names.join(','), names), 'legacy order ' + names.join(', '));
  }
  await hostPage.click('Grimoire');
  await moveLegacySeat('Move Cara earlier', ['Ada', 'Cara', 'Ben']);
  await moveLegacySeat('Move Cara later', ['Ada', 'Ben', 'Cara']);
  assert.equal((await request(endpoint, { cookie: host.cookie })).room.seatSlots, undefined);

  await hostPage.click('Town Square');
  await hostPage.click('Traveller requests');
  assert.deepEqual(await hostPage.evaluate(() => ({
    view: document.querySelector('.room-tabs [aria-pressed=true]')?.textContent,
    focus: document.activeElement.id,
  })), { view: 'Grimoire', focus: 'seat-traveller' });
  await choose('travellerPlayer', jules.room.you.id);
  await choose('travellerRole', 'beggar');
  await choose('travellerAlignment', 'evil');
  await choose('travellerPosition', ada.room.you.id, true);
  const draft = await values();
  const late = await guest('Late arrival', true);
  await action(late, 'requestTraveller', { roleId: 'gunslinger' });
  await waitText(hostPage, 'Late arrival · requested Gunslinger');
  assert.deepEqual(await values(), draft, 'A new spectator and request must preserve all four selections.');
  assert.equal(await hostPage.evaluate(() => document.activeElement.name), 'travellerPosition', 'The focused field stays focused.');

  await julesPage.click('Cancel request');
  await waitText(hostPage, 'Jules withdrew their Traveller request.');
  assert.deepEqual(await values(), draft, 'A withdrawn request stays visible for review without replacing the draft.');
  assert.equal(await hostPage.hasButton('Seat Traveller'), false, 'The old request cannot be approved.');
  const stale = await action(host, 'seatTraveller', {
    playerId: jules.room.you.id, roleId: draft.travellerRole, alignment: draft.travellerAlignment,
    afterId: draft.travellerPosition, expectedRequest: 'bureaucrat',
  }, 409);
  assert.match(stale.error, /Traveller request changed/i);
  await hostPage.click('Choose role manually');
  assert.equal((await values()).travellerRole, '', 'Manual seating after withdrawal asks for a new role selection.');
  await choose('travellerRole', 'beggar');
  await hostPage.click('Seat Traveller');
  await eventually(async () => {
    const { room } = await request(endpoint, { cookie: jules.cookie });
    return room.you.traveller && room.you.roleId === 'beggar' && room.you.alignment === 'evil'
      && room.seats.indexOf(room.you.id) === room.seats.indexOf(ada.room.you.id) + 1;
  }, 'Jules to be deliberately seated after Ada');

  const corePlayers = [ada, ben, legacyGuest, await guest('Drew'), await guest('Eli')];
  const coreRoles = ['washerwoman', 'chef', 'empath', 'poisoner', 'imp'];
  for (const [index, player] of corePlayers.entries()) {
    await action(host, 'assign', { playerId: player.room.you.id, roleId: coreRoles[index] });
  }
  await action(host, 'seatTraveller', { playerId: ivy.room.you.id, roleId: 'thief', alignment: 'good', expectedRequest: 'thief' });
  await action(host, 'phase', { phase: 'day' });
  await waitText(hostPage, 'Day 1');
  await hostPage.click('Town Square');
  await eventually(() => hostPage.evaluate(() => {
    const token = document.querySelector('[aria-label="Edit Traveller Jules"]');
    if (!token) return false;
    token.click();
    return true;
  }), 'the Traveller role token to open its Grimoire assignment');
  const travellerEditor = await hostPage.evaluate(() => {
    const field = document.querySelector('#traveller-edit-character');
    return {
      focused: field === document.activeElement,
      chosen: field.value,
      options: [...field.options].map(option => option.value),
      group: [...field.options].find(option => option.value === 'bureaucrat').parentElement.label,
    };
  });
  assert.equal(travellerEditor.focused, true);
  assert.equal(travellerEditor.chosen, 'beggar');
  assert.equal(travellerEditor.group, 'Other Travellers');
  assert.ok(!travellerEditor.options.includes('thief'), 'An already-seated Traveller character is unavailable.');
  assert.ok(!travellerEditor.options.includes(''), 'An active Traveller seat cannot become unassigned.');
  await choose('roleId', 'bureaucrat');
  await hostPage.click('Save assignment');
  await eventually(async () => {
    const { room } = await request(endpoint, { cookie: jules.cookie });
    return room.you.roleId === 'bureaucrat' && room.you.alignment === 'evil';
  }, 'the new Traveller role with unchanged private alignment');
  const publicView = await request(endpoint, { cookie: ada.cookie });
  const publicTraveller = publicView.room.members.find(member => member.id === jules.room.you.id);
  assert.equal(publicTraveller.roleId, 'bureaucrat');
  assert.equal(publicTraveller.alignment, undefined);
  await julesPage.click('Travel out');
  const confirmation = await julesPage.evaluate(() =>
    document.querySelector('dialog[open][aria-labelledby=room-confirm-heading]')?.textContent);
  assert.match(confirmation, /Travel out and return to spectating\?/);
  assert.doesNotMatch(confirmation, /undefined/);
  const captures = process.env.BROWSER_ARTIFACTS;
  if (captures) {
    await mkdir(captures, { recursive: true });
    await julesPage.fullPageScreenshot(join(captures, 'travel-out-confirmation.png'));
  }
  await julesPage.evaluate(() => {
    const dialog = document.querySelector('dialog[open][aria-labelledby=room-confirm-heading]');
    [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Travel out').click();
  });
  await eventually(async () => {
    const { room } = await request(endpoint, { cookie: jules.cookie });
    return room.you.kind === 'spectator' && !room.seats.includes(room.you.id);
  }, 'Jules to return to spectating after confirming Travel out');
  assert.deepEqual(browser.errors, []);
  console.log('Legacy seat claim and reordering, Traveller requests focus, draft, private alignment, and Travel out passed.');
} finally {
  await browser?.close();
  const closed = once(app, 'close');
  app.close();
  app.closeAllConnections();
  await closed;
  await rm(directory, { recursive: true, force: true });
}
