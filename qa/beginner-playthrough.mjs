import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { browserQa, eventually } from './browser.mjs';

const site = new URL(process.env.TEST_SITE || 'http://127.0.0.1:8799');
assert.ok(['127.0.0.1', 'localhost'].includes(site.hostname), 'Use a local playtest server.');
const browser = await browserQa();
const captures = process.env.BROWSER_ARTIFACTS;
const names = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli', 'Finn', 'Gia', 'Hal'];
const editions = [
  { name: 'Trouble Brewing', demon: 'imp', roles: [
    'washerwoman', 'librarian', 'investigator', 'chef', 'empath', 'butler', 'poisoner', 'imp',
  ] },
  { name: 'Bad Moon Rising', demon: 'shabaloth', roles: [
    'grandmother', 'sailor', 'chambermaid', 'exorcist', 'innkeeper', 'goon', 'devilsadvocate', 'shabaloth',
  ] },
  { name: 'Sects & Violets', demon: 'nodashii', roles: [
    'clockmaker', 'dreamer', 'snakecharmer', 'mathematician', 'flowergirl', 'mutant', 'cerenovus', 'nodashii',
  ] },
];

async function fill(page, selector, value) {
  await eventually(() => page.evaluate((selector, value) => {
    const field = document.querySelector(selector);
    if (!field || field.disabled || !field.getClientRects().length) return false;
    if (field instanceof HTMLSelectElement && !Array.from(field.options).some(option => option.value === value)) return false;
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, selector, value), selector);
}

async function accessibleButton(page, label) {
  await eventually(() => page.evaluate(label => {
    const target = Array.from(document.querySelectorAll('button[aria-label]')).find(button =>
      button.getAttribute('aria-label') === label && !button.disabled && button.getClientRects().length);
    if (!target) return false;
    target.click();
    return true;
  }, label), label);
}

async function dialogButton(page, label) {
  await eventually(() => page.evaluate(label => {
    const target = Array.from(document.querySelectorAll('dialog[open] button')).find(button =>
      button.textContent.trim() === label && !button.disabled && button.getClientRects().length);
    if (!target) return false;
    target.click();
    return true;
  }, label), label + ' in the dialog');
}

const waitText = (page, text) => eventually(async () => (await page.text()).includes(text), text, 20_000);

async function readRoom(page) {
  const { status, payload } = await page.evaluate(async () => {
    const code = location.pathname.split('/').at(-1);
    const response = await fetch('/api/rooms/' + code, { cache: 'no-store' });
    return { status: response.status, payload: await response.json() };
  });
  assert.equal(status, 200, payload.error);
  return payload.room;
}

function waitRoom(page, check, label, timeout = 12_000) {
  return eventually(async () => {
    const room = await readRoom(page);
    return check(room) && room;
  }, label, timeout);
}

async function createGame(host) {
  await host.goto(new URL('/host', site).href);
  await fill(host, '.entry-form input[name=name]', 'Rowan');
  await host.click('Host game');
  return eventually(async () => {
    try {
      return await host.evaluate(() => document.readyState === 'complete' && /^\/room\/([A-Z0-9]+)$/u.exec(location.pathname)?.[1]);
    } catch (error) {
      if (!/context.*(destroyed|not found)|navigated|Cannot find context/iu.test(error.message)) throw error;
      return false;
    }
  }, 'the hosted room');
}

async function prepareSeats(host, code, edition, pages) {
  if ((await readRoom(host)).script.name !== edition.name) {
    await host.click('Grimoire');
    const preset = await eventually(() => host.evaluate(name => {
      return Array.from(document.querySelector('#installed-preset')?.options ?? [])
        .find(option => option.textContent.trim() === name)?.value;
    }, edition.name), 'the ' + edition.name + ' preset');
    await fill(host, '#installed-preset', preset);
    await host.click('Use preset');
    await dialogButton(host, 'Replace script');
    await waitRoom(host, room => room.script.name === edition.name, 'the edition change');
    await host.click('Town Square');
  }
  for (let count = 1; count <= names.length; count++) {
    await host.click('Add Seat');
    await waitRoom(host, room => room.seatSlots?.length === count, count + ' lobby seats');
  }
  await Promise.all(pages.map(async (page, index) => {
    await page.goto(new URL('/join?code=' + code, site).href);
    await fill(page, '.entry-form input[name=name]', names[index]);
    await page.clickAndNavigate('Join game', new URL('/room/' + code, site).href);
    await accessibleButton(page, 'Claim seat ' + (index + 1));
    await waitRoom(page, room => room.you.kind === 'player', names[index] + ' in their claimed seat');
  }));
  const seated = await waitRoom(host, room => room.seats.length === names.length, 'eight claimed seats');
  assert.deepEqual(seated.seats.map(id => seated.members.find(member => member.id === id).name), names);
  assert.equal(seated.voice.enabled, true, 'Start the local LiveKit test stack before this fixture.');
  await Promise.all([host, ...pages].map(page => waitText(page, 'Voice connected.')));
}

async function deal(host, edition, pages) {
  await host.click('Grimoire');
  for (const [index, roleId] of edition.roles.entries()) {
    await fill(host, '.bag-grid [data-bag-token="' + (index + 1) + '"] select[name="bagRole"]', roleId);
  }
  await host.click('Shuffle characters');
  const review = await waitRoom(host, room => room.roleDraft?.assignments.length === 8, 'eight characters to review');
  assert.ok(review.members.every(member => member.kind !== 'player' || member.roleId === null));
  await host.click('Send characters');
  await dialogButton(host, 'Send characters');
  const dealt = await waitRoom(host, room => room.members.filter(member => member.kind === 'player' && member.roleId).length === 8,
    'reviewed characters to reach eight players');
  const players = await Promise.all(pages.map(async (page, index) => {
    const room = await waitRoom(page, state => state.you.roleId, names[index] + ' to receive a private character');
    const character = room.script.roles.find(role => role.id === room.you.roleId);
    await eventually(() => page.evaluate(name => document.querySelector('.your-role h2')?.textContent.trim() === name,
      character.name), names[index] + ' to see their character panel');
    assert.equal(room.members.filter(member => member.kind === 'player' && member.roleId).length, 1);
    return room.you;
  }));
  assert.deepEqual(players.map(player => player.roleId).sort(), edition.roles.toSorted());
  assert.equal(dealt.members.find(member => member.roleId === edition.demon).kind, 'player');
  return players;
}

async function playNightAndDay(host, pages, players, edition) {
  const [ada, ben, cara] = pages;
  const [first] = players;
  await host.click('Town Square');
  await host.click('Start first night');
  await waitRoom(host, room => room.phase === 'night', 'the first night');
  await Promise.all([host, ...pages].map(async page => {
    await waitText(page, 'Night 1');
    await waitText(page, 'Voice connected.');
  }));
  await host.click('Night order');
  await fill(host, '#night-player', first.id);
  const prompt = 'A practice night prompt for ' + first.name + '.';
  await fill(host, '#night-prompt-text', prompt);
  await host.click('Send night prompt');
  await waitText(ada, prompt);
  assert.equal((await ben.text()).includes(prompt), false);
  // Hold the host's background poll so Begin day must check the current replies itself.
  await host.evaluate(() => {
    const roomPath = '/api' + location.pathname;
    const fetchRoom = window.fetch;
    window.fetch = (input, options) => {
      const url = new URL(input, location.origin);
      if (url.pathname === roomPath && url.searchParams.has('since')) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return fetchRoom(input, options);
    };
    window.restoreRoomPolling = () => {
      window.fetch = fetchRoom;
      delete window.restoreRoomPolling;
    };
  });
  try {
    await ada.click('Acknowledge');
    await waitRoom(host, room => room.nightPrompts?.some(entry => entry.text === prompt && entry.response !== null),
      'the private acknowledgement');
    await host.click('Town Square');
    await host.click('Begin day');
    await waitRoom(ada, room => room.phase === 'day' && room.day === 1, 'first dawn');
  } finally {
    await host.evaluate(() => window.restoreRoomPolling());
  }
  await Promise.all([host, ...pages].map(async page => {
    await waitText(page, 'Day 1');
    await waitText(page, 'Voice connected.');
  }));

  const claimId = edition.roles[0];
  await accessibleButton(ada, 'Add notes for Ben');
  await fill(ada, 'dialog[open] select[name=claim]', claimId);
  await fill(ada, 'dialog[open] textarea[name=note]', 'Ask Ben again before voting.');
  await ada.click('Save notes');
  const label = page => page.evaluate(() => document.querySelector('[aria-label$="private guess for Ben"] .seat-role-label')?.textContent);
  assert.equal(await label(ada), (await readRoom(ada)).script.roles.find(role => role.id === claimId).name);
  assert.equal(await label(cara), undefined);
  const discussion = 'Can we hear Ben’s first-day claim?';
  await fill(ada, '.chat-form textarea', discussion);
  await ada.click('Send');
  await Promise.all([host, ben, cara].map(page => waitText(page, discussion)));
}

async function voteAndReveal(host, pages, players, edition, code) {
  const demon = players.find(player => player.roleId === edition.demon);
  const nominator = players.find(player => player.id !== demon.id);
  await host.click('Recall and open nominations');
  await waitRoom(host, room => room.nominationsOpen, 'open nominations');
  await fill(host, '.square-vote-controls select[name=nominator]', nominator.id);
  await fill(host, '.square-vote-controls select[name=nominee]', demon.id);
  await host.click('Start nomination');
  const nominated = await waitRoom(host, room => room.nomination?.stage === 'defence', 'the Demon’s defence');
  await Promise.all(pages.slice(0, 5).map(page => page.click('Raise hand')));
  await Promise.all(pages.slice(0, 5).map(page => waitRoom(page, room => room.nomination?.handRaised, 'a raised hand')));
  await fill(host, '.vote-start-form input[type=number]', '1');
  await host.click('Start voting');
  const tallied = await waitRoom(host, room => room.ballotHistory.some(ballot => ballot.id === nominated.nomination.id),
    'the clockwise vote to finish', 25_000);
  assert.equal(tallied.ballotHistory.at(-1).votes, 5);
  assert.equal(tallied.block.playerId, demon.id);
  await host.click('Resolve day');
  await dialogButton(host, 'Execute');
  await waitRoom(host, room => room.lastExecution?.playerId === demon.id && room.dayClosed, 'the Demon’s execution');
  await host.click('End game');
  await dialogButton(host, 'Good wins');
  const observer = pages[players.findIndex(player => player.id !== demon.id)];
  await waitText(observer, 'Good wins');
  const ended = await readRoom(observer);
  assert.equal(ended.rolesRevealed, false);
  assert.equal(ended.members.find(member => member.id === demon.id).roleId, undefined);
  await host.click('Reveal roles');
  await fill(host, 'dialog[open] select[name=revealPlayer]', demon.id);
  await dialogButton(host, 'Reveal selected seat');
  const partial = await waitRoom(observer, room => room.revealedSeatIds?.includes(demon.id), 'the staged Demon reveal');
  assert.equal(partial.members.filter(member => member.kind === 'player' && member.roleId).length, 2);
  await dialogButton(host, 'Cancel');
  await observer.goto(new URL('/room/' + code, site).href);
  const observerName = players.find(player => player.id !== demon.id).name;
  const resume = 'Resume as ' + observerName;
  await eventually(async () => (await observer.hasButton(resume)) || (await observer.text()).includes('Good wins'),
    'the observer to reopen the revealed room');
  if (await observer.hasButton(resume)) await observer.clickAndNavigate(resume, new URL('/room/' + code, site).href);
  await waitText(observer, 'Good wins');
  assert.deepEqual((await readRoom(observer)).revealedSeatIds, [demon.id]);
  await host.click('Reveal roles');
  await dialogButton(host, 'Reveal all');
  const revealed = await waitRoom(observer, room => room.rolesRevealed, 'all eight public roles');
  assert.equal(revealed.members.filter(member => member.kind === 'player' && member.roleId).length, 8);
  if (captures && edition.name === 'Trouble Brewing') {
    await eventually(() => observer.evaluate(() => document.querySelectorAll('.seats .seat-role-label').length === 8),
      'the eight revealed tokens');
    await mkdir(captures, { recursive: true });
    await observer.fullPageScreenshot(resolve(captures, 'beginner-eight-player-reveal.png'));
  }
}

async function playSecondNight(host, pages) {
  await host.click('Begin night');
  await dialogButton(host, 'Begin night without execution');
  await waitRoom(host, room => room.phase === 'night' && room.day === 1 && room.dayClosed, 'second night after no execution');
  await Promise.all([host, ...pages].map(page => waitText(page, 'Voice connected.')));
  await host.click('Begin day');
  await waitRoom(host, room => room.phase === 'day' && room.day === 2 && !room.dayClosed, 'second dawn');
  await Promise.all([host, ...pages].map(async page => {
    await waitText(page, 'Day 2');
    await waitText(page, 'Voice connected.');
  }));
  await accessibleButton(pages[0], 'Edit notes for Ben');
  assert.equal(await pages[0].evaluate(() => document.querySelector('dialog[open] textarea[name=note]').value),
    'Ask Ben again before voting.');
  await dialogButton(pages[0], 'Cancel');
}

async function play(edition) {
  const host = await browser.page();
  const pages = [];
  try {
    console.log('Playing ' + edition.name + ' with eight player browsers.');
    const code = await createGame(host);
    for (let index = 0; index < names.length; index++) pages.push(await browser.page());
    await prepareSeats(host, code, edition, pages);
    const players = await deal(host, edition, pages);
    await playNightAndDay(host, pages, players, edition);
    await playSecondNight(host, pages);
    await voteAndReveal(host, pages, players, edition, code);
    await host.click('Close room');
    await dialogButton(host, 'Close room');
    await waitText(host, 'The Storyteller closed this room.');
    console.log(edition.name + ' passed with eight player browsers through joining, voice, private roles and prompts, '
      + 'two nights, no execution on day one, retained notes, timed execution, and staged reveal.');
  } catch (error) {
    const details = await host.evaluate(() => ({
      dialogs: [...document.querySelectorAll('dialog[open]')].map(dialog => dialog.innerText),
      notices: [...document.querySelectorAll('[role="status"], [role="alert"]')]
        .map(notice => notice.innerText).filter(Boolean),
    })).catch(() => null);
    if (captures) {
      await mkdir(captures, { recursive: true });
      await host.fullPageScreenshot(resolve(captures, edition.name.toLowerCase().replaceAll(' ', '-') + '-failure.png'))
        .catch(() => {});
    }
    throw new Error(edition.name + ' playthrough failed.' + (details ? ' ' + JSON.stringify(details) : ''), { cause: error });
  } finally {
    await Promise.allSettled([host, ...pages].map(page => page.close()));
  }
}

try {
  for (const edition of editions) await play(edition);
  assert.deepEqual(browser.errors, []);
} finally {
  await browser.close();
}
