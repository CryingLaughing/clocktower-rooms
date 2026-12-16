import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '../server.mjs';
import { browserQa, eventually } from './browser.mjs';

const messenger = {
  id: 'messenger', name: 'Messenger', team: 'townsfolk', ability: 'Exchange a private signal.', firstNight: 3,
  special: [
    { type: 'signal', name: 'card', time: 'firstNight', value: 'The lantern is lit' },
    { type: 'signal', name: 'player', time: 'firstNight', value: 'Lantern received' },
  ],
};
const bag = ['messenger', 'baron', 'chef', 'empath', 'saint', 'butler', 'boomdandy', 'recluse'];
const script = [{ id: '_meta', name: 'Eight Player Lanterns', author: 'Rowan' },
  messenger, ...bag.slice(1), 'imp', 'lilmonsta'];
const names = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli', 'Finn', 'Gia', 'Hal'];
const temporary = await mkdtemp(join(tmpdir(), 'clocktower-roles-qa-'));
let app;
let browser;

async function choose(page, name, value) {
  await eventually(() => page.evaluate((name, value) => {
    const input = [...document.querySelectorAll('select')].find(select => select.name === name && select.getClientRects().length);
    if (!input || ![...input.options].some(option => option.value === value)) return false;
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, name, value), 'the ' + name + ' menu');
}

async function confirm(page, label) {
  await eventually(() => page.evaluate(label => {
    const control = [...document.querySelectorAll('dialog[open] button')].find(button => button.textContent === label && !button.disabled);
    if (!control) return false;
    control.click();
    return true;
  }, label), 'the ' + label + ' confirmation');
}

async function waitText(page, value) {
  await eventually(async () => (await page.text()).includes(value), value);
}

function hasScriptDownload(page) {
  return page.evaluate(() => Boolean(document.querySelector('a[download]')) || [...document.querySelectorAll('button, a')]
    .some(control => /^download.*(script|json)/i.test(control.textContent.trim())));
}

try {
  for (const key of ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) delete process.env[key];
  app = createApp({ dataDir: temporary, hostGamePassword: '', requireHostGamePassword: false });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  async function api(path, { cookie, body, status = 200 } = {}) {
    const response = await fetch(origin + path, { ...(body && { method: 'POST', body: JSON.stringify(body) }),
      headers: { ...(cookie && { Cookie: cookie }), ...(body && { Origin: origin, 'Content-Type': 'application/json' }) } });
    const json = await response.json();
    assert.equal(response.status, status, json.error);
    return { room: json.room, cookie: response.headers.getSetCookie().find(value => value.startsWith('clocktower_room_'))?.split(';')[0] };
  }

  const host = await api('/api/rooms', { body: { hostName: 'Rowan' }, status: 201 });
  const endpoint = '/api/rooms/' + host.room.code;
  const roomUrl = origin + '/room/' + host.room.code;
  const seats = [];
  for (const name of names) seats.push(await api(endpoint + '/join', { body: { name }, status: 201 }));
  const state = async member => (await api(endpoint, { cookie: member.cookie })).room;
  browser = await browserQa();
  const open = async member => {
    const page = await browser.page();
    const [name, value] = member.cookie.split('=', 2);
    await page.send('Network.setCookie', { name, value, url: origin + endpoint, path: endpoint, httpOnly: true, sameSite: 'Strict' });
    await page.goto(roomUrl);
    await eventually(() => page.hasButton('Town Square'), member.room.you.name + ' to join');
    return page;
  };
  const storyteller = await open(host);
  const players = await Promise.all(seats.map(open));
  const reference = await browser.page();
  await reference.goto(origin + '/scripts');
  await waitText(reference, 'Trouble Brewing');
  assert.equal(await hasScriptDownload(reference), false);
  await reference.goto(origin + '/resources');
  await waitText(reference, 'About this installation');
  assert.equal(await hasScriptDownload(reference), false);
  await reference.close();
  await storyteller.click('Grimoire');
  await waitText(storyteller, 'Upload Custom Script JSON');
  assert.equal(await hasScriptDownload(storyteller), false);
  await storyteller.evaluate(script => {
    const file = new File([JSON.stringify(script)], 'eight-player-lanterns.json', { type: 'application/json' });
    const input = document.querySelector('input[type="file"][name="script"]');
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, script);
  await confirm(storyteller, 'Replace script');
  await eventually(async () => (await state(host)).script.name === 'Eight Player Lanterns', 'the uploaded script to be installed');
  const installed = (await state(host)).script;
  assert.equal(installed.author, 'Rowan');
  assert.deepEqual(installed.roles.find(role => role.id === 'messenger').special, messenger.special);
  await choose(storyteller, 'setupDemon', 'lilmonsta');
  await eventually(async () => (await state(host)).setupDemon === 'lilmonsta', 'Lil’ Monsta to be selected');
  for (const npc of ['Gardener', 'Ferryman']) {
    await storyteller.click('Add NPCs');
    await storyteller.click(npc);
    await eventually(() => storyteller.evaluate(npc => {
      const active = document.getElementById(npc.toLowerCase() + '-npc');
      const picker = document.querySelector('dialog[aria-labelledby="npc-dialog-heading"]');
      return active?.textContent === npc && picker && !picker.open;
    }, npc), npc + ' to be in play and the picker to close');
    assert.ok((await state(host)).activeNpcs.some(role => role.name === npc));
  }
  assert.deepEqual(await storyteller.evaluate(() => {
    const select = document.querySelector('[data-bag-token="2"] select[name="bagRole"]');
    const slot = select.closest('[data-bag-token]');
    const grid = slot.parentElement;
    const position = [...grid.children].indexOf(slot);
    const label = select.closest('label').querySelector('span');
    return ['baron', ''].map(value => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return { value: select.value, label: label.textContent,
        samePosition: document.querySelector('[data-bag-token="2"] select[name="bagRole"]') === select
          && slot.parentElement === grid && grid.children[position] === slot };
    });
  }), [
    { value: 'baron', label: 'Townsfolk', samePosition: true },
    { value: '', label: 'Townsfolk', samePosition: true },
  ]);
  await eventually(() => storyteller.evaluate(bag => {
    if (document.querySelectorAll('.bag-grid [data-bag-token]').length !== bag.length) return false;
    for (const [index, roleId] of bag.entries()) {
      const select = document.querySelector('.bag-grid [data-bag-token="' + (index + 1) + '"] select[name="bagRole"]');
      select.value = roleId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }, bag), 'eight bag selections');
  assert.deepEqual(await storyteller.evaluate(() => ['good', 'evil', 'unselected'].map(group =>
    [...document.querySelectorAll('[data-bag-group="' + group + '"] [data-bag-token]')]
      .map(token => Number(token.dataset.bagToken)))), [[1, 2, 3, 4, 5, 6], [7, 8], []]);
  assert.deepEqual(await storyteller.evaluate(() => [...document.querySelectorAll('[aria-label="Lil’ Monsta bag counts for 8 players"] .tag')]
    .map(tag => tag.textContent)), ['3 Townsfolk', '3 Outsiders', '2 Minions', '0 Demons']);
  await storyteller.click('Shuffle characters');
  await eventually(async () => (await state(host)).roleDraft?.assignments.length === 8, 'eight private draft assignments');
  assert.deepEqual((await state(host)).roleDraft.selectedRoleIds, bag);
  for (const seat of seats) {
    const current = await state(seat);
    assert.equal(current.you.roleId, null);
    assert.equal(current.roleDraft, undefined);
  }
  await waitText(storyteller, '8 of 8 seats ready');
  if (process.env.BROWSER_ARTIFACTS) {
    await mkdir(process.env.BROWSER_ARTIFACTS, { recursive: true });
    await storyteller.fullPageScreenshot(resolve(process.env.BROWSER_ARTIFACTS, 'checkpoint-2-private-draft.png'));
  }
  await storyteller.goto(roomUrl);
  await storyteller.click('Grimoire');
  await waitText(storyteller, '8 of 8 seats ready');
  await storyteller.click('Edit character selection');
  await confirm(storyteller, 'Edit character selection');
  const restoredSelection = await eventually(() => storyteller.evaluate(count => {
    const tokens = [...document.querySelectorAll('#character-setup [data-bag-token]')];
    return tokens.length === count && tokens
      .sort((a, b) => Number(a.dataset.bagToken) - Number(b.dataset.bagToken))
      .map(token => token.querySelector('select[name="bagRole"]').value);
  }, bag.length), 'the original selection to return after a reload and review');
  assert.deepEqual(restoredSelection, bag);
  await storyteller.click('Shuffle characters');
  await waitText(storyteller, '8 of 8 seats ready');
  await storyteller.click('Send characters');
  await confirm(storyteller, 'Send characters');
  await eventually(async () => !(await state(host)).roleDraft, 'the reviewed roles to be sent');
  const dealt = await Promise.all(seats.map(state));
  assert.deepEqual(new Set(dealt.map(member => member.you.roleId)), new Set(bag));
  const recipientIndex = dealt.findIndex(member => member.you.roleId === 'messenger');
  const otherIndex = dealt.findIndex(member => member.you.roleId !== 'messenger');
  const recipient = players[recipientIndex];
  await recipient.click('Current Script');
  await waitText(recipient, 'NPCs in play');
  await recipient.click('Larger text');
  assert.equal(await recipient.evaluate(() => document.querySelector('details.script-card')?.classList.contains('script-reference-large')), true);
  assert.equal(await hasScriptDownload(recipient), false);
  assert.equal(await recipient.evaluate(() => [...document.querySelectorAll('.script-card a')].some(link =>
    link.href === 'https://wiki.bloodontheclocktower.com/Chef')), true);
  await recipient.click('Town Square');
  await storyteller.click('Town Square');
  await storyteller.click('Start first night');
  await waitText(recipient, 'Night 1');
  await waitText(recipient, 'Reply options available');
  await storyteller.click('Grimoire');
  await waitText(storyteller, 'Lil’ Monsta');
  await choose(storyteller, 'nightRecipient', seats[recipientIndex].room.you.id);
  await eventually(() => storyteller.evaluate(() => {
    const quick = document.querySelector('#night-quick-cards summary');
    if (!quick || !quick.getClientRects().length) return false;
    quick.click();
    return true;
  }), 'the Quick cards menu');
  await storyteller.click('Send The lantern is lit');
  await waitText(recipient, 'The lantern is lit');
  await recipient.click('Acknowledge');
  await eventually(() => recipient.evaluate(() => {
    const queue = document.querySelector('[aria-label="Private night prompts"]');
    const reply = queue.querySelector('#night-reply-0');
    const card = [...queue.querySelectorAll('section')].find(panel => panel.textContent.includes('The lantern is lit'));
    return queue.querySelector('.night-prompt-heading').textContent.includes('Reply options available') &&
      Boolean(reply && card && (reply.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING));
  }), 'available replies to appear before acknowledged night information');
  await recipient.click('Lantern received');
  await waitText(storyteller, 'Sent by player');
  assert.doesNotMatch(await players[otherIndex].text(), /The lantern is lit|Lantern received/);
  await storyteller.click('Begin day');
  await waitText(recipient, 'Day 1');
  await waitText(storyteller, 'Day 1');
  await storyteller.click('Grimoire');
  await storyteller.click('Ferryman');
  const ferrymanDialog = await storyteller.evaluate(() => ({
    name: document.querySelector('#npc-dialog-heading')?.textContent,
    buttons: [...document.querySelectorAll('dialog[open] button')].map(button => [button.textContent, button.disabled]),
    strayText: [...document.querySelector('dialog[open]').childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
      .map(node => node.textContent.trim()).filter(Boolean),
  }));
  assert.equal(ferrymanDialog.name, 'Ferryman', JSON.stringify(ferrymanDialog));
  assert.deepEqual(ferrymanDialog.strayText, []);
  assert.ok(ferrymanDialog.buttons.some(([name, disabled]) => name === 'Restore spent ghost votes' && !disabled),
    JSON.stringify(ferrymanDialog));
  await storyteller.click('Restore spent ghost votes');
  await confirm(storyteller, 'Restore spent ghost votes');
  await eventually(async () => (await state(host)).ferrymanDay === 1, 'the Ferryman action');

  const boomdandyIndex = dealt.findIndex(member => member.you.roleId === 'boomdandy');
  const boomdandyId = seats[boomdandyIndex].room.you.id;
  await storyteller.click('Town Square');
  await storyteller.click('Execution without a vote');
  await choose(storyteller, 'executionPlayer', boomdandyId);
  await storyteller.click('Execute player');
  await confirm(storyteller, 'Execute player');
  await eventually(async () => (await state(host)).lastExecution?.playerId === boomdandyId, 'the Boomdandy execution');
  await storyteller.click('Grimoire');
  const survivors = seats.map((_, index) => index).filter(index => index !== boomdandyIndex).slice(0, 3);
  for (const [index, member] of seats.entries()) {
    if (index === boomdandyIndex || survivors.includes(index)) continue;
    await choose(storyteller, 'player', member.room.you.id);
    await storyteller.click('Mark dead');
    await eventually(async () => !(await state(member)).you.alive, names[index] + ' to be marked dead');
  }
  await storyteller.click('Boomdandy · Choose Player');
  const target = survivors[0];
  const deadVoter = players[boomdandyIndex];
  await eventually(() => deadVoter.evaluate(name => {
    const button = [...document.querySelectorAll('button[aria-label]')].find(control =>
      control.getAttribute('aria-label') === 'Point at ' + name && control.getClientRects().length && !control.disabled);
    if (!button) return false;
    button.click();
    return true;
  }, names[target]), 'the dead Boomdandy to point at a survivor');
  await eventually(async () => (await state(host)).pointingVote?.choices.some(({ to }) => to === seats[target].room.you.id),
    'the shared Boomdandy pointer');
  await storyteller.click('Countdown');
  await eventually(async () => (await state(host)).pointingVote?.stage === 'locked', 'the Boomdandy countdown', 15_000);
  if (process.env.BROWSER_ARTIFACTS) {
    await storyteller.fullPageScreenshot(resolve(process.env.BROWSER_ARTIFACTS, 'checkpoint-2-boomdandy.png'));
  }
  await storyteller.click('Apply death');
  await eventually(async () => !(await state(seats[target])).you.alive, 'the chosen player to die');
  assert.deepEqual(browser.errors, []);
  console.log('Eight-player setup passed: custom script upload, script reference and zoom, NPC picker, combined counts, private draft and send, individual signals, Ferryman and Boomdandy.');
} finally {
  await browser?.close();
  if (app) await new Promise(resolve => app.close(resolve));
  await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
}
