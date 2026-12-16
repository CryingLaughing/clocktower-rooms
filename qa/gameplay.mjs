import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { browserQa, eventually } from './browser.mjs';

const origin = process.env.TEST_SITE || 'http://127.0.0.1:8797';
const browser = await browserQa();
const hostName = 'Rowan';
const names = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli', 'Finn', 'Gia', 'Hal'];
const roles = ['fortuneteller', 'washerwoman', 'librarian', 'chef', 'empath', 'drunk', 'spy', 'imp'];
const bluffIds = ['investigator', 'slayer', 'virgin'];
const choicePrompt = 'Choose two seats for the Fortune Teller.';
const captures = process.env.BROWSER_ARTIFACTS || process.env.NIGHT_GROUP_ARTIFACTS || 'qa-artifacts';
const openPages = new Map();
let endpoint;
let host;
let code;

async function api(path, { method = 'GET', member, body, status = 200 } = {}) {
  const headers = {};
  if (member) headers.Cookie = member.cookie;
  if (method !== 'GET') headers.Origin = origin;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const result = response.status === 204 ? null : await response.json();
  assert.equal(response.status, status, method + ' ' + (body?.type ?? path) + ' → ' + (result?.error ?? response.status));
  if (status === 201) {
    const cookie = response.headers.getSetCookie().find(value => value.startsWith('clocktower_room_'));
    assert.ok(cookie, 'The server did not issue a room cookie');
    result.cookie = cookie.split(';', 1)[0];
  }
  return result;
}

async function act(member, type, fields = {}) {
  return (await api(endpoint + '/action', { method: 'POST', member, body: { type, ...fields } })).room;
}

async function state(member) {
  return (await api(endpoint, { member })).room;
}

async function sendNightPrompt(fields) {
  const { gameId, day, members } = await state(host);
  const recipient = members.find(({ id }) => id === fields.playerId);
  assert.ok(recipient, 'The night prompt has a seated recipient');
  return act(host, 'nightPrompt', {
    ...fields, expectedGameId: gameId, expectedDay: day,
    expectedOccupancyId: recipient.occupancyId ?? recipient.id,
  });
}

async function openPage(member) {
  const page = await browser.page();
  openPages.set(member.name, page);
  const [name, value] = member.cookie.split('=', 2);
  await page.send('Network.setCookie', {
    name, value, url: origin + endpoint,
    path: endpoint, httpOnly: true, sameSite: 'Strict',
  });
  await page.goto(origin + '/room/' + code);
  await eventually(() => page.hasButton('Town Square'), member.name + ' to open the game');
  return page;
}

async function fill(page, label, value) {
  await eventually(() => page.evaluate((label, value) => {
    const field = Array.from(document.querySelectorAll('label.field')).find(element =>
      element.getClientRects().length && element.firstElementChild?.textContent.trim().startsWith(label));
    const control = field?.querySelector('input, select, textarea');
    if (!control) return false;
    if (control instanceof HTMLSelectElement && !Array.from(control.options).some(option => option.value === value)) return false;
    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
    control.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, label, value), 'the ' + label + ' field');
}

async function waitText(page, text) {
  await eventually(async () => (await page.text()).includes(text), text);
}

const chatPlaceholder = page => page.evaluate(() => document.querySelector('.chat-form textarea').placeholder);

async function clickInDialog(page, label) {
  await eventually(() => page.evaluate(label => {
    const button = Array.from(document.querySelectorAll('dialog[open] button')).find(candidate =>
      candidate.textContent.trim() === label && candidate.getClientRects().length && !candidate.disabled);
    if (!button) return false;
    button.click();
    return true;
  }, label), label + ' in the open dialog');
}

async function announce(page, text) {
  await page.click('Announce');
  await fill(page, 'Message to everyone', text);
  await clickInDialog(page, 'Send announcement');
}

async function expectAnnouncement(page, text) {
  await eventually(() => page.evaluate(text => {
    const rows = [...document.querySelectorAll('.messages > li')].filter(row => row.querySelector(':scope > p')?.textContent === text);
    return rows.length === 1 && rows[0].classList.contains('dawn-message')
      && rows[0].querySelector('.message-announcement')?.textContent === 'Announcement';
  }, text), 'one highlighted announcement: ' + text);
}

async function sortChat(page, label) {
  await page.click('Sort…');
  await eventually(() => page.evaluate(label => {
    const choice = [...document.querySelectorAll('.chat-sort-options button[aria-pressed]')]
      .find(button => button.getClientRects().length && button.textContent.trim() === label);
    if (!choice) return false;
    choice.click();
    return true;
  }, label), 'the ' + label + ' chat filter');
}

const currentChatDraft = page => page.evaluate(() => ({
  filter: document.querySelector('.chat-sort-current').textContent,
  destination: document.querySelector('.chat-form select').selectedOptions[0].textContent,
  text: document.querySelector('.chat-form textarea').value,
}));

const waitChatDestination = (page, destination) => eventually(async () =>
  (await currentChatDraft(page)).destination === destination, 'the chat composer to send to ' + destination);

async function openDisclosure(page, label) {
  await eventually(() => page.evaluate(label => {
    const summary = Array.from(document.querySelectorAll('details > summary')).find(candidate =>
      candidate.getClientRects().length && candidate.textContent.trim() === label);
    if (!summary) return false;
    if (!summary.parentElement.open) summary.click();
    return true;
  }, label), 'the ' + label + ' controls');
}

async function clickAccessible(page, label) {
  await eventually(() => page.evaluate(label => {
    const button = Array.from(document.querySelectorAll('button[aria-label]')).find(candidate =>
      candidate.getClientRects().length && candidate.getAttribute('aria-label') === label);
    if (!button) return false;
    button.click();
    return true;
  }, label), label);
}

async function holdRoomPolling(page) {
  await page.evaluate(path => new Promise(resolve => {
    const originalFetch = window.fetch;
    window.fetch = (url, options) => {
      const target = new URL(url, location.origin);
      if (target.pathname === path && target.searchParams.has('since') && target.searchParams.has('presence')) {
        resolve();
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return originalFetch(url, options);
    };
    window.restoreTestRoomPolling = () => {
      window.fetch = originalFetch;
      delete window.restoreTestRoomPolling;
    };
  }), endpoint);
  return () => page.evaluate(() => window.restoreTestRoomPolling());
}

async function delayChat(page) {
  await page.evaluate(() => {
    const originalFetch = window.fetch;
    window.fetch = (url, options) => {
      if (!String(url).endsWith('/action') || !options?.body || JSON.parse(options.body).type !== 'chat') {
        return originalFetch(url, options);
      }
      return new Promise(resolve => {
        window.releaseTestChat = () => {
          window.fetch = originalFetch;
          delete window.releaseTestChat;
          resolve(originalFetch(url, options));
        };
      });
    };
    document.querySelector('textarea[name=message]').value = 'Checking vote and chat together.';
  });
  await page.click('Send');
  await eventually(() => page.evaluate(() => typeof window.releaseTestChat === 'function'), 'the pending chat request');
}

async function delayVoteHand(page) {
  await page.evaluate(() => {
    const originalFetch = window.fetch;
    window.fetch = (url, options) => {
      if (!String(url).endsWith('/action') || !options?.body || JSON.parse(options.body).type !== 'vote') {
        return originalFetch(url, options);
      }
      return new Promise(resolve => {
        window.releaseTestVote = () => {
          window.fetch = originalFetch;
          delete window.releaseTestVote;
          resolve(originalFetch(url, options));
        };
      });
    };
  });
  await page.click('Raise hand');
  await eventually(() => page.evaluate(() => typeof window.releaseTestVote === 'function'), 'the delayed hand request');
}

async function verifyRoomActionFeedback(page) {
  const timerAction = await page.evaluate(() => {
    const originalFetch = window.fetch;
    const tabsTop = document.querySelector('.room-tabs').getBoundingClientRect().top;
    window.fetch = (url, options) => {
      if (!String(url).endsWith('/action') || !options?.body || JSON.parse(options.body).type !== 'timer') {
        return originalFetch(url, options);
      }
      return new Promise(resolve => {
        window.releaseTestTimer = accept => {
          window.fetch = originalFetch;
          delete window.releaseTestTimer;
          resolve(accept ? originalFetch(url, options) : Response.json(
            { error: 'Timer could not be saved. Try again.' }, { status: 409 }));
        };
      });
    };
    return { tabsTop };
  });

  await page.click('Start timer');
  await eventually(() => page.evaluate(() => typeof window.releaseTestTimer === 'function'), 'the pending timer request');
  await waitText(page, 'Saving room change…');
  assert.equal(await page.evaluate(() => document.querySelector('.room-tabs').getBoundingClientRect().top), timerAction.tabsTop);
  assert.deepEqual(await page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    return ['Start timer', 'Lock joining', 'Close room', 'Send'].map(label =>
      buttons.find(button => button.textContent.trim() === label)?.disabled);
  }), [true, true, true, false]);

  const message = 'Checking chat while a room change saves.';
  await page.evaluate(message => { document.querySelector('textarea[name=message]').value = message; }, message);
  await page.click('Send');
  await eventually(async () => (await state(host)).chat.some(entry => entry.text === message), 'chat to send while the timer is pending');
  await page.click('Grimoire');
  assert.equal(await page.hasButton('Save assignment'), false);
  await page.click('Town Square');
  assert.equal(await page.hasButton('Lock joining'), false);

  await page.evaluate(() => window.releaseTestTimer(false));
  await waitText(page, 'Timer could not be saved. Try again.');
  assert.equal((await state(host)).timerEndsAt, null);
  await page.click('Start timer');
  await eventually(async () => (await state(host)).timerEndsAt, 'the timer retry to save');
  await page.click('Lock joining');
  await eventually(async () => (await state(host)).locked, 'the next room action to save');
  await page.click('Unlock joining');
  await page.click('Clear timer');
  await eventually(async () => !(await state(host)).timerEndsAt, 'the timer to clear');
  console.log('Room action test passed: saving state survives tab changes, chat stays available, and a rejected action can be retried.');
}

async function screenshot(page, name) {
  await mkdir(captures, { recursive: true });
  const path = resolve(captures, name);
  if (name.endsWith('.png')) await page.fullPageScreenshot(path);
  else await page.screenshot(path);
}

function memberSession(result, name) {
  return { cookie: result.cookie, id: result.room.you.id, name };
}

async function join(name, spectator = false) {
  return memberSession(await api(endpoint + '/join', { method: 'POST', body: { name, spectator }, status: 201 }), name);
}

async function joinAssignedPlayer(index) {
  const player = await join(names[index]);
  await act(host, 'assign', {
    playerId: player.id,
    roleId: roles[index],
    ...(roles[index] === 'drunk' && { shownRoleId: 'undertaker' }),
  });
  return player;
}

async function verifyLockedResume(players, pages) {
  const [ada] = players;
  const [adaPage] = pages;
  const resumeLabel = 'Resume as ' + ada.name;
  const closedCode = code + 'OLD';
  await act(host, 'lock', { locked: true });
  await adaPage.evaluate((closedCode, name) => {
    const key = 'clocktower.recentRooms';
    const stored = JSON.parse(localStorage.getItem(key));
    stored[closedCode] = { name, kind: 'player', title: 'Closed game', until: Date.now() + 60000 };
    localStorage.setItem(key, JSON.stringify(stored));
  }, closedCode, ada.name);
  await adaPage.send('Page.bringToFront');
  await adaPage.goto(origin + '/');
  await eventually(() => adaPage.hasButton(resumeLabel), 'the verified home resume link');
  await eventually(() => adaPage.evaluate(closedCode =>
    !Object.hasOwn(JSON.parse(localStorage.getItem('clocktower.recentRooms')), closedCode), closedCode), 'the closed game to be removed from recent rooms');
  assert.equal(await adaPage.evaluate(closedCode => !!document.querySelector('a[href="/room/' + closedCode + '"]'), closedCode), false);
  await adaPage.clickAndNavigate(resumeLabel, origin + '/room/' + code);
  await eventually(() => adaPage.hasButton('Town Square'), 'the saved seat to reopen from home');

  await adaPage.goto(origin + '/join?code=' + code);
  await adaPage.clickAndNavigate(resumeLabel, origin + '/room/' + code);
  await eventually(() => adaPage.hasButton('Town Square'), 'the saved seat to reopen from the invite');
  assert.equal((await state(ada)).you.id, ada.id);
  await act(host, 'lock', { locked: false });
}

async function verifyVoiceSetup(page) {
  await page.goto(origin + '/');
  await eventually(() => page.evaluate(() => {
    const actions = [...document.querySelectorAll('.entry-form .actions > button')];
    return actions.map(button => button.textContent.trim()).join(',') === 'Join game,Host game'
      && actions[0].classList.contains('primary');
  }), 'Join game is first on the entry page');
  const assertEntryControls = async () => {
    assert.equal(await page.hasButton('Voice settings'), false);
    assert.equal(await page.evaluate(() => document.querySelector('input[name="spectator"]')), null);
  };
  await assertEntryControls();
  for (const route of ['/host', '/join?code=' + code]) {
    await page.goto(origin + route);
    await assertEntryControls();
  }
  await page.goto(origin + '/room/' + code);
  await waitText(page, 'Voice connected.');
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[aria-label="Voice controls"] button')]
    .filter(button => button.getClientRects().length).map(button =>
      [button.textContent.trim(), button.getAttribute('aria-pressed'), button.getAttribute('aria-expanded')])),
  [['Unmute mic', 'false', null], ['Turn camera on', 'false', null], ['Deafen', null, 'false']]);
  const voiceLayout = await page.evaluate(() => {
    const rooms = document.querySelector('#voice-rooms-heading');
    const group = document.querySelector('[aria-label="Voice controls"]');
    const rows = [...group.querySelectorAll('button')].filter(button => button.getClientRects().length)
      .map(button => Math.round(button.getBoundingClientRect().top));
    return { controlRows: new Set(rows).size, aboveRooms: group.getBoundingClientRect().bottom <= rooms.getBoundingClientRect().top };
  });
  assert.deepEqual(voiceLayout, { controlRows: 1, aboveRooms: true });
  await page.click('Settings');
  await page.click('Voice settings');
  await page.click('Test camera');
  await eventually(() => page.evaluate(() => document.querySelector('#room-voice-settings[open] video')?.readyState >= 2),
    'the in-room local camera preview');
  await page.evaluate(() => { window.testCameraTracks = document.querySelector('#room-voice-settings video').srcObject.getTracks(); });
  await clickInDialog(page, 'Cancel');
  await eventually(() => page.evaluate(() => !document.querySelector('#room-voice-settings[open]') &&
    window.testCameraTracks.every(track => track.readyState === 'ended')), 'the camera preview to stop');
  await clickInDialog(page, 'Close');
}

async function verifyPlayerNotes(players, pages) {
  const [adaPage, benPage, caraPage] = pages;
  assert.equal(await adaPage.evaluate(() => document.querySelectorAll('.seat-medallion-blank').length), players.length - 1);
  assert.equal(await adaPage.evaluate(() => document.querySelector('[aria-label$="private guess for Ada"]')), null,
    'a player’s assigned character token cannot be changed');
  await clickAccessible(adaPage, 'Add private guess for Ben');
  await waitText(adaPage, 'Private guess for Ben');
  assert.equal(await adaPage.evaluate(() => Array.from(document.querySelector('dialog[open]').childNodes)
    .some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim())), false);
  await clickInDialog(adaPage, 'Close');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(adaPage, 'clocktower-unknown-seats.jpg');
  await clickAccessible(adaPage, 'Add notes for Ben');
  await fill(adaPage, 'Claimed character', 'chef');
  await fill(adaPage, 'Suspected character', 'imp');
  await fill(adaPage, 'Notes', 'Compare Ben’s claim at dawn.');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(adaPage, 'clocktower-private-claim.jpg');
  await adaPage.click('Save notes');
  const shownGuess = page => page.evaluate(() => document.querySelector('[aria-label$="private guess for Ben"] .seat-role-label')?.textContent);
  assert.equal(await shownGuess(adaPage), 'Imp');
  await clickAccessible(adaPage, 'Edit private guess for Ben');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(adaPage, 'clocktower-seat-character-picker.jpg');
  await fill(adaPage, 'Search characters', 'no matching role');
  await waitText(adaPage, 'No matching characters.');
  await fill(adaPage, 'Search characters', 'monk');
  assert.equal(await adaPage.evaluate(() => document.querySelectorAll('dialog[open] .seat-character-option').length), 1);
  await clickInDialog(adaPage, 'Monk');
  assert.equal(await shownGuess(adaPage), 'Monk', 'the role picker updates the seat immediately');
  assert.equal(await shownGuess(caraPage), undefined, 'the selected token is private to the player who chose it');
  await clickAccessible(adaPage, 'Add reminder to Ben');
  await waitText(adaPage, 'Favourite reminders (0/10)');
  await fill(adaPage, 'Search reminders', 'no matching token');
  assert.equal(await adaPage.evaluate(() => document.querySelector('dialog[open] select[name=reminderPreset]').options.length), 1);
  await fill(adaPage, 'Search reminders', 'poison');
  await eventually(() => adaPage.evaluate(() => {
    const select = document.querySelector('dialog[open] select[name="reminderPreset"]');
    const poisoned = select && [...select.options].find(option => option.textContent === 'Poisoned · Poisoner');
    if (!poisoned) return false;
    select.value = poisoned.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }), 'the Poisoner’s private reminder preset');
  await clickInDialog(adaPage, 'Add token');
  await eventually(() => adaPage.evaluate(() => [...document.querySelectorAll('dialog[open] .reminder-label strong')]
    .some(label => label.textContent === 'Poisoned')), 'the placed private preset');
  await fill(adaPage, 'Custom reminder', 'Ask about the pairing');
  await clickInDialog(adaPage, 'Save as favourite');
  await waitText(adaPage, 'Favourite reminders (1/10)');
  await clickInDialog(adaPage, 'Add favourite');
  await waitText(adaPage, 'Ask about the pairing');
  await clickInDialog(adaPage, 'Remove favourite');
  await waitText(adaPage, 'Favourite reminders (0/10)');
  await clickAccessible(adaPage, 'Mark suspected Evil');
  await waitText(adaPage, 'Suspected evil');
  await fill(adaPage, 'Custom reminder', 'Private alternative note');
  await adaPage.click('Add custom reminder');
  await waitText(adaPage, 'Private alternative note');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(adaPage, 'clocktower-private-reminders.jpg');
  await clickInDialog(adaPage, 'Done');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(adaPage, 'clocktower-private-seating.jpg');
  await adaPage.goto(origin + '/room/' + code);
  await clickAccessible(adaPage, 'Edit notes for Ben');
  assert.equal(await adaPage.evaluate(() => document.querySelector('dialog[open] textarea')?.value),
    'Compare Ben’s claim at dawn.');
  assert.deepEqual(await adaPage.evaluate(() => ['claim', 'suspect'].map(name =>
    document.querySelector('dialog[open] select[name="' + name + '"]').value)), ['chef', 'monk'],
  'Changing the private guess preserves the claim across reload');
  assert.ok(!(await benPage.text()).includes('Compare Ben’s claim at dawn.'));
  assert.ok(!JSON.stringify(await state(host)).includes('Compare Ben’s claim at dawn.'));
  assert.ok(!JSON.stringify(await state(players[0])).includes('Compare Ben’s claim at dawn.'));
  await adaPage.click('Cancel');
  await clickAccessible(adaPage, 'Add reminder to Ben');
  await waitText(adaPage, 'Ask about the pairing');
  assert.ok(await adaPage.evaluate(() => [...document.querySelectorAll('dialog[open] .reminder-label strong')]
    .some(label => label.textContent === 'Poisoned')));
  assert.ok(!JSON.stringify(await state(host)).includes('Ask about the pairing'));
  assert.equal(await benPage.evaluate(() => document.querySelector('.seat-reminder-tokens [title="Ask about the pairing"]')), null);
  assert.equal(await benPage.evaluate(() => document.querySelector('.seat-reminder-tokens [title="Poisoned"]')), null);
  await clickInDialog(adaPage, 'Done');
}

function snapshotSeats(page, modalClass) {
  return eventually(() => page.evaluate(modalClass => {
    const board = document.querySelector('dialog.' + modalClass + '[open] [aria-label="Grimoire snapshot seats"]');
    if (!board?.children.length) return false;
    return [...board.children].map(seat => ({
      name: seat.querySelector('.snapshot-seat-name')?.textContent.trim(),
      text: seat.innerText.replace(/\s+/gu, ' ').trim(),
    }));
  }, modalClass), 'the Grimoire snapshot seating');
}

function waitForSnapshotRemoval(page) {
  return eventually(() => page.evaluate(() =>
    !document.querySelector('dialog.night-card-review[open], dialog.night-card-review [aria-label="Grimoire snapshot seats"]')
      && ![...document.querySelectorAll('.night-card button')].some(button => button.textContent.trim() === 'View snapshot')),
  'the recipient snapshot to close and clear its contents');
}

async function verifyQuickCards(hostPage, players, pages) {
  const [ada, , , , , finn, gia, hal] = players;
  const giaPage = pages[6];
  await fill(hostPage, 'Night contact', gia.id);
  await openDisclosure(hostPage, 'Quick cards');
  await hostPage.click('Minion info');
  await waitText(hostPage, 'Minion info for Gia');
  await hostPage.click('Send card');
  await waitText(giaPage, 'Minion info');
  const minion = (await state(gia)).nightPrompts.find(prompt => prompt.card?.kind === 'minion');
  assert.deepEqual(minion.card.demons, [hal.name]);
  assert.deepEqual((await state(ada)).nightPrompts, []);
  await giaPage.click('Acknowledge');
  await waitText(hostPage, 'Acknowledged');
  const customText = 'Storyteller only snapshot note';
  await act(host, 'reminder', { playerId: ada.id, text: customText });
  await act(host, 'reminder', { playerId: ada.id, text: 'Townsfolk', sourceRoleId: 'washerwoman' });
  const withReminders = await act(host, 'reminder', { playerId: ada.id, text: 'Poisoned', sourceRoleId: 'poisoner' });
  const seededReminders = withReminders.reminders.filter(note => note.playerId === ada.id
    && [customText, 'Townsfolk', 'Poisoned'].includes(note.text));
  await waitText(hostPage, 'Ada · Fortune Teller · Poisoned');
  await hostPage.click('Show Grimoire');
  await waitText(hostPage, 'Grimoire snapshot for Gia');
  assert.deepEqual(await hostPage.evaluate(() => [...document.querySelectorAll('dialog[open] input[name=reminderId]')]
    .map(input => input.parentElement.textContent.trim())), ['Ada · Townsfolk', 'Ada · Poisoned']);
  await hostPage.evaluate((finnId, omittedReminderId) => {
    for (const input of document.querySelectorAll('dialog[open] input[name=playerId]')) {
      if (input.value === finnId) input.click();
    }
    [...document.querySelectorAll('dialog[open] input[name=reminderId]')]
      .find(input => input.value === omittedReminderId).click();
  }, finn.id, seededReminders.find(note => note.text === 'Townsfolk').id);
  const preview = await snapshotSeats(hostPage, 'night-card-snapshot');
  assert.deepEqual(preview.map(seat => seat.name), players.filter(player => player !== finn).map(player => player.name));
  assert.match(preview[0].text, /Fortune Teller.*Poisoned/u);
  assert.ok(preview.every(seat => !seat.text.includes(customText) && !seat.text.includes('Townsfolk')));
  await clickInDialog(hostPage, 'Send card');
  await waitText(giaPage, 'Grimoire snapshot');
  const snapshot = (await state(gia)).nightPrompts.find(prompt => prompt.card?.kind === 'grimoire');
  const shownAda = snapshot.card.players.find(player => player.name === ada.name);
  assert.equal(shownAda.roleId, 'fortuneteller');
  assert.deepEqual(shownAda.reminders.map(note => note.text), ['Poisoned']);
  assert.ok(!snapshot.card.players.some(player => player.name === finn.name));
  assert.deepEqual((await state(ada)).nightPrompts, []);
  assert.equal(await pages[0].hasButton('View snapshot'), false);

  await giaPage.click('Night History');
  assert.ok(await giaPage.evaluate(() => {
    const history = document.getElementById('room-view').innerText;
    return history.includes('Tonight’s prompts and replies will appear here after dawn.') &&
      !history.includes('Grimoire snapshot') && !history.includes('Minion info');
  }), 'The active cards remain in Tonight without duplicating them in Night History');
  await giaPage.click('Town Square');
  await giaPage.click('View snapshot');
  assert.deepEqual(await snapshotSeats(giaPage, 'night-card-review'), preview);
  await clickInDialog(giaPage, 'Acknowledge');
  await eventually(() => giaPage.evaluate(() =>
    document.querySelector('dialog.night-card-review[open]')?.innerText.includes('Acknowledged')),
  'the recipient review to remain open and confirm acknowledgement');

  const poison = seededReminders.find(note => note.text === 'Poisoned');
  const changed = await act(host, 'flipReminder', { id: poison.id });
  assert.equal(changed.reminders.find(note => note.id === poison.id).flipped, true);
  assert.deepEqual((await state(gia)).nightPrompts.find(prompt => prompt.id === snapshot.id).card, snapshot.card);
  assert.ok(await hostPage.hasButton('Remove snapshot'));
  assert.equal(await hostPage.hasButton('View sent snapshot'), false);
  await hostPage.click('Night History');
  await eventually(() => hostPage.evaluate(() => {
    const history = document.querySelector('.night-history');
    return [...(history?.querySelectorAll('button') ?? [])].some(button => button.textContent.trim() === 'View sent snapshot');
  }), 'the current snapshot review action inside Storyteller Night History');
  await hostPage.click('View sent snapshot');
  assert.deepEqual(await snapshotSeats(hostPage, 'night-card-review'), preview);
  assert.deepEqual(await snapshotSeats(giaPage, 'night-card-review'), preview);
  await clickInDialog(hostPage, 'Close');

  await hostPage.click('Grimoire');
  await fill(hostPage, 'Night contact', gia.id);
  await hostPage.click('Remove snapshot');
  await eventually(async () => !(await state(gia)).nightPrompts.some(prompt => prompt.card?.kind === 'grimoire'),
    'the Spy snapshot to be removed');
  await waitForSnapshotRemoval(giaPage);
  await hostPage.click('Night History');
  await eventually(() => hostPage.evaluate(() =>
    document.querySelector('.night-history')?.innerText.includes('Grimoire snapshot') === false),
  'the removed snapshot to disappear from Storyteller Night History');
  await hostPage.click('Grimoire');
  await fill(hostPage, 'Night contact', gia.id);
  await openDisclosure(hostPage, 'Quick cards');
  await hostPage.click('Show Grimoire');
  await clickInDialog(hostPage, 'Send card');
  const dawnSnapshot = await eventually(async () => (await state(gia)).nightPrompts
    .find(prompt => prompt.card?.kind === 'grimoire' && prompt.id !== snapshot.id), 'a second snapshot to keep until dawn');
  await giaPage.click('View snapshot');
  await clickInDialog(giaPage, 'Acknowledge');
  await eventually(async () => (await state(gia)).nightPrompts.some(prompt => prompt.id === dawnSnapshot.id && prompt.response !== null),
    'the second snapshot to be acknowledged before dawn');
  await clickInDialog(giaPage, 'Close');
  for (const { id } of seededReminders) await act(host, 'removeReminder', { id });

  await hostPage.click('Characters');
  await waitText(hostPage, 'Characters for Gia');
  assert.deepEqual(await hostPage.evaluate(() => Array.from(document.querySelectorAll('dialog[open] select'), control =>
    [control.labels[0]?.firstElementChild.textContent, control.options[0].textContent, control.required])), [
    ['Choose a player', 'Choose a player', true],
    ['Choose a role', 'Choose a role', true],
    ['Choose a second role (optional)', 'Choose a role', false],
  ]);
  assert.equal(await hostPage.evaluate(() => Array.from(document.querySelector('dialog[open]').childNodes)
    .some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim() === 'false')), false);
  await fill(hostPage, 'Choose a player', ada.id);
  await fill(hostPage, 'Choose a role', 'monk');
  if (process.env.BROWSER_ARTIFACTS) {
    await eventually(() => hostPage.evaluate(() => {
      const dialog = document.querySelector('dialog[open]');
      const preview = dialog?.querySelector('.night-card-preview')?.innerText ?? '';
      return preview.includes('Ada') && preview.includes('Monk') && dialog?.querySelectorAll('select')[2]?.value === '';
    }), 'the Characters preview with one role');
    await screenshot(hostPage, 'clocktower-character-card.jpg');
  }
  await clickInDialog(hostPage, 'Send card');
  const characters = await eventually(async () => (await state(gia)).nightPrompts.find(prompt =>
    prompt.card?.kind === 'characters' && prompt.card.playerName === ada.name && prompt.card.roleIds.join() === 'monk'),
  'the Characters card with one role and the selected player');
  await giaPage.send('Page.bringToFront');
  await eventually(() => giaPage.evaluate(promptId => {
    const acknowledge = document.getElementById('night-prompt-' + promptId + '-acknowledge');
    acknowledge?.focus();
    return document.activeElement === acknowledge;
  }, characters.id), 'keyboard focus on the Characters card acknowledgement');
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await giaPage.send('Input.dispatchKeyEvent', { ...enter, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
  await giaPage.send('Input.dispatchKeyEvent', { ...enter, type: 'keyUp' });
  await eventually(async () => (await state(gia)).nightPrompts.some(({ id, response }) =>
    id === characters.id && response !== null), 'the Characters card acknowledgement');
  await eventually(() => giaPage.evaluate(promptId => {
    const summary = document.getElementById('night-prompt-' + promptId + '-summary');
    return summary?.parentElement.open === false && document.activeElement === summary;
  }, characters.id), 'keyboard focus returning to the same Characters card summary');

  const queuePrompt = 'Additional night information for the queue. '.repeat(10).trim();
  const { nightPrompts } = await sendNightPrompt({ playerId: gia.id, text: queuePrompt });
  const queued = nightPrompts.find(({ text }) => text === queuePrompt);
  try {
    await eventually(() => giaPage.evaluate(promptId => {
      const queue = document.querySelector('[aria-label="Private night prompts"]');
      const snapshot = queue?.querySelector(':scope > .snapshot-notice');
      const button = snapshot?.querySelector('button');
      const pending = document.getElementById('night-prompt-' + promptId + '-acknowledge');
      if (!button || !pending || !queue.contains(pending) || queue.scrollHeight <= queue.clientHeight) return false;
      const pendingFirst = pending.compareDocumentPosition(snapshot) & Node.DOCUMENT_POSITION_FOLLOWING;
      const scroll = queue.scrollTop;
      queue.scrollTop = 0;
      const initialTop = button.getBoundingClientRect().top;
      queue.scrollTop = queue.scrollHeight;
      const after = button.getBoundingClientRect();
      const reachable = button.contains(document.elementFromPoint(after.x + after.width / 2, after.y + after.height / 2));
      const scrolled = queue.scrollTop;
      queue.scrollTop = scroll;
      return pendingFirst !== 0 && reachable && scrolled > 0
        && Math.abs(initialTop - after.top - scrolled) < 1;
    }, queued.id), 'the acknowledged snapshot scrolling in the shared queue after the pending prompt');
  } finally {
    await act(host, 'removeNightPrompt', { promptId: queued.id });
  }

  await fill(hostPage, 'Night contact', hal.id);
  await openDisclosure(hostPage, 'Quick cards');
  await sendNightPrompt({ playerId: hal.id, text: 'A second card to acknowledge in the same queue.' });
  await hostPage.click('Demon bluffs');
  for (const [index, id] of bluffIds.entries()) await fill(hostPage, 'Bluff ' + (index + 1), id);
  await clickInDialog(hostPage, 'Send card');
  await eventually(async () => (await state(hal)).nightPrompts.some(prompt => prompt.card?.kind === 'bluffs'),
    'the Demon to receive the first-night bluffs');
  await eventually(() => pages[7].evaluate(() => {
    const queue = document.querySelector('[aria-label="Private night prompts"]');
    return queue?.textContent.includes('2 actions pending') &&
      queue.querySelector('.night-card summary')?.textContent === 'Demon bluffs' &&
      queue.querySelectorAll('button:not([disabled])').length === 2 &&
      !document.querySelector('.seating-bluffs');
  }), 'both pending actions in Tonight');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(pages[7], 'clocktower-night-bluffs.jpg');
  await pages[7].click('Acknowledge');
  await waitText(pages[7], '1 action pending');
  await pages[7].click('Acknowledge');
  await waitText(pages[7], 'Caught up for now');
  await waitText(hostPage, 'Acknowledged');
  return dawnSnapshot.id;
}

async function verifyBluffsAfterDawn(hostPage, players, pages) {
  const hal = players[7];
  const halPage = pages[7];
  const expected = [{ playerId: hal.id, roleIds: bluffIds }];
  await halPage.goto(origin + '/room/' + code);
  await eventually(() => halPage.evaluate(() => {
    const bluffs = document.querySelector('.seating-bluffs')?.innerText ?? '';
    return ['Investigator', 'Slayer', 'Virgin'].every(name => bluffs.includes(name));
  }), 'the saved bluffs after refresh');
  assert.deepEqual((await state(hal)).bluffs, expected);
  assert.deepEqual((await state(host)).bluffs, expected);
  assert.equal((await state(players[0])).bluffs, undefined);
  assert.equal(await pages[0].hasButton('Bluffs'), false);
  await hostPage.click('Bluffs');
  await eventually(() => hostPage.evaluate(() => document.getElementById('room-view').innerText.includes('Hal')),
    'the Storyteller’s recipient list');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(halPage, 'clocktower-bluffs.jpg');
  await hostPage.click('Town Square');
}

async function verifyDawn(page, player, day, text) {
  await eventually(() => page.evaluate(text => Array.from(document.querySelectorAll('.messages .dawn-message'))
    .some(message => message.textContent.includes(text)), text), 'the dawn announcement for Day ' + day);
  const entries = (await state(player)).chat.filter(message => message.kind === 'dawn' && message.day === day);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, text);
}

async function sendChat(page, text) {
  await page.evaluate(text => { document.querySelector('textarea[name=message]').value = text; }, text);
  await page.click('Send');
}

async function sendNightChat(page, text) {
  await fill(page, 'Send to', '');
  await sendChat(page, text);
}

async function sendNightInvites(page, playerIds) {
  await page.click('Invite players');
  await eventually(() => page.evaluate(ids => {
    const inputs = ids.map(id => document.getElementById('night-invite-player-' + id));
    if (inputs.some(input => !input || input.disabled)) return false;
    for (const input of inputs) input.click();
    return true;
  }, playerIds), 'eligible night invitees');
  if (process.env.NIGHT_GROUP_ARTIFACTS && playerIds.length > 1) {
    await screenshot(page, 'group-night-storyteller-invite-picker.png');
  }
  await page.click('Send invites');
}

async function verifyNightGroup(hostPage, players, pages, publicChatBeforeNight) {
  const [ada, ben, cara, drew] = players;
  const [adaPage, benPage, caraPage, drewPage] = pages;
  const groupRoster = page => page.evaluate(() => document.querySelector('.voice-night-chat[data-group]')?.textContent);
  const countAudio = page => page.evaluate(() => document.querySelectorAll('.panel.voice audio').length);
  const countMutedPeers = page => page.evaluate(() =>
    document.querySelectorAll('[data-voice-peer] .seat-mute:not([hidden])').length);
  const countAwayBadges = page => page.evaluate(() =>
    document.querySelectorAll('[data-media="away"] .seat-mute:not([hidden])').length);
  const expectedSeats = [host.id, ada.id, ben.id].sort();
  const groupInviteText = hostName + ' invited you to a private night chat.';
  const previousMessage = 'Ada’s private conversation before anyone joined.';
  await sendNightChat(adaPage, previousMessage);
  await waitText(hostPage, previousMessage);
  await sendNightInvites(hostPage, [ben.id, cara.id, drew.id]);
  await Promise.all([benPage, caraPage, drewPage].map(page => waitText(page, groupInviteText)));
  assert.equal(await groupRoster(benPage), undefined);
  assert.notEqual((await state(ben)).voice.mediaKey, (await state(host)).voice.mediaKey);
  assert.ok(!(await state(ben)).chat.some(message => message.text === previousMessage));
  const sizes = [[1280, 720], [1920, 1080], [1920, 1200], [3840, 2160]];
  try {
    for (const [width, height] of sizes) {
      await benPage.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await eventually(() => benPage.evaluate(() => {
        const actions = Array.from(document.querySelectorAll('.voice-night-chat[data-invitation] button'));
        return actions.length === 2 && actions.every(button => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        });
      }), 'night invitation buttons reachable at ' + width + '×' + height);
    }
  } finally {
    await benPage.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  }
  if (process.env.NIGHT_GROUP_ARTIFACTS) await screenshot(benPage, 'group-night-player-invited.png');
  await clickAccessible(hostPage, 'Cancel invitation for Drew');
  await eventually(async () => !(await state(drew)).voice.nightInvite && !(await drewPage.hasButton('Join chat')), 'Drew’s cancelled invite');
  await caraPage.click('Decline');
  await eventually(async () => !(await state(cara)).voice.nightInvite, 'Cara’s declined invite');
  await benPage.click('Join chat');
  await eventually(async () => {
    const [storyteller, first, second] = await Promise.all([state(host), state(ada), state(ben)]);
    return [storyteller, first, second].every(view => view.voice.mediaKey === storyteller.voice.mediaKey &&
      JSON.stringify(view.voice.nightChat?.memberIds.slice().sort()) === JSON.stringify(expectedSeats));
  }, 'all three participants routed into the same night chat');
  await eventually(async () => {
    const roster = await groupRoster(benPage);
    return roster?.includes('Ada') && roster?.includes(hostName);
  }, 'Ben’s private night chat roster');
  await waitChatDestination(benPage, 'Private night chat');
  assert.equal(await chatPlaceholder(benPage), 'Write in this private night chat…');
  assert.equal((await state(drew)).voice.nightChat, undefined);
  assert.equal(await groupRoster(drewPage), undefined);
  assert.ok(!(await state(ben)).chat.some(message => message.text === previousMessage));
  await eventually(async () => (await countMutedPeers(benPage)) === 2,
    'both of Ben’s muted call partners show badges');
  assert.equal(await countAwayBadges(drewPage), 0);
  await eventually(() => benPage.evaluate(() => document.querySelector('.seat-storyteller video')?.readyState >= 2),
    'Storyteller webcam visible to Ben');
  await adaPage.click('Turn camera on');
  await adaPage.click('Unmute mic');
  await eventually(async () => (await countMutedPeers(benPage)) === 1, 'Ada’s mute badge disappears after unmuting');
  await eventually(() => benPage.evaluate(() => document.querySelectorAll('[data-voice-peer] video').length === 2),
    'both webcams visible to Ben');
  await eventually(async () => (await countAudio(benPage)) === 1, 'Ada’s microphone reaching Ben');
  assert.equal(await countAudio(drewPage), 0);
  assert.equal(await drewPage.evaluate(() => document.querySelectorAll('[data-voice-peer], .seat-storyteller video').length), 0);

  const groupMessage = 'This stays with the three people in the night chat.';
  await sendNightChat(benPage, groupMessage);
  await Promise.all([hostPage, adaPage, benPage].map(page => waitText(page, groupMessage)));
  const entry = (await state(ada)).chat.find(message => message.text === groupMessage);
  assert.equal(entry.channelName, 'Private night chat');
  assert.ok(!(await state(drew)).chat.some(message => message.text === groupMessage));
  const nightRoomFilter = 'Private night chat';
  await sortChat(benPage, nightRoomFilter);
  const nightDraft = 'An unfinished draft for the private night call.';
  await benPage.evaluate(text => { document.querySelector('.chat-form textarea').value = text; }, nightDraft);
  const nightAnnouncement = 'The Storyteller is about to finish the night.';
  await announce(hostPage, nightAnnouncement);
  await Promise.all([benPage, drewPage].map(page => expectAnnouncement(page, nightAnnouncement)));
  if (process.env.NIGHT_CHAT_ARTIFACTS) {
    await mkdir(process.env.NIGHT_CHAT_ARTIFACTS, { recursive: true });
    await drewPage.fullPageScreenshot(resolve(process.env.NIGHT_CHAT_ARTIFACTS, 'town-square-chat-read-only-at-night.png'));
  }
  assert.deepEqual(await currentChatDraft(benPage), { filter: nightRoomFilter, destination: 'Private night chat', text: nightDraft });
  assert.ok((await benPage.text()).includes(groupMessage));
  assert.ok(!(await benPage.text()).includes(publicChatBeforeNight));
  if (process.env.NIGHT_GROUP_ARTIFACTS) {
    await screenshot(hostPage, 'group-night-storyteller-in-call.png');
    await screenshot(benPage, 'group-night-player-in-call.png');
    await screenshot(drewPage, 'group-night-player-outside.png');
  }

  await sendNightInvites(hostPage, [cara.id]);
  await caraPage.click('Join chat');
  await eventually(async () => (await state(cara)).voice.nightChat?.memberIds.length === 4, 'Cara joins the same call');
  assert.ok(!(await state(cara)).chat.some(message => message.text === groupMessage));
  await clickAccessible(hostPage, 'Remove Ben from private night chat');
  await eventually(async () => {
    const [storyteller, guest, departed] = await Promise.all([state(host), state(cara), state(ben)]);
    return storyteller.voice.mediaKey === guest.voice.mediaKey && departed.voice.mediaKey !== guest.voice.mediaKey &&
      storyteller.voice.nightChat?.memberIds.length === 3 && departed.voice.nightChat === undefined &&
      departed.voice.channelId === 'cottage:' + ben.id;
  }, 'the Storyteller sends Ben to his cottage while Cara stays in the call');
  await eventually(() => benPage.evaluate(() => document.querySelectorAll('[data-voice-peer], .seat-storyteller video').length === 0),
    'Ben’s group video disconnected');
  await eventually(async () => (await chatPlaceholder(benPage)) === 'Write in your cottage…', 'Ben’s composer to follow him back to his cottage');
  assert.deepEqual(await currentChatDraft(benPage), { filter: nightRoomFilter, destination: 'Night', text: '' });
  await waitText(benPage, groupMessage);
  await expectAnnouncement(benPage, nightAnnouncement);
  assert.ok(!(await benPage.text()).includes(publicChatBeforeNight));
  await sortChat(benPage, 'All chat');
  await eventually(async () => (await countAudio(benPage)) === 0, 'Ben’s group audio disconnected');
  assert.equal(await countAwayBadges(benPage), 0);
  await eventually(() => caraPage.evaluate(() => document.querySelectorAll('[data-voice-peer] video').length === 2),
    'Cara still receives both cameras after Ben is removed');
  await eventually(async () => (await countAudio(caraPage)) === 1, 'Cara still receives Ada’s microphone');
  assert.ok((await state(ben)).chat.some(message => message.text === groupMessage));
  const afterRemoval = 'The call continues after Ben returns to his cottage.';
  await sendNightChat(adaPage, afterRemoval);
  await waitText(caraPage, afterRemoval);
  assert.ok(!(await state(ben)).chat.some(message => message.text === afterRemoval));
  await sendNightInvites(hostPage, [ben.id]);
  await benPage.click('Join chat');
  await eventually(async () => (await state(ben)).voice.nightChat?.memberIds.length === 4, 'Ben accepts a fresh invitation');
  assert.ok(!(await state(ben)).chat.some(message => message.text === afterRemoval));
  await benPage.click('Leave chat');
  await eventually(async () => (await state(ben)).voice.channelId === 'cottage:' + ben.id, 'Ben leaves voluntarily');
  await adaPage.click('Mute mic');
  await adaPage.click('Turn camera off');
  console.log('Group night chat passed: invites, cancellation, decline, late join, scoped video/audio/text, guest removal, and leaving.');
}

async function verifyNight(hostPage, players, pages) {
  const [ada, ben, cara, , , finn] = players;
  const [adaPage, benPage, , drewPage, , finnPage, giaPage] = pages;
  const observer = await join('Night Guest', true);
  const observerPage = await openPage(observer);
  await Promise.all([hostPage, adaPage].map(async page => {
    await page.click('Night History');
    await waitText(page, 'The game hasn’t started yet.');
    await page.click('Town Square');
  }));
  assert.equal(await observerPage.hasButton('Night History'), false);
  console.log('Pre-game Night History passed for the Storyteller and a seated player. Spectators have no tab.');
  const publicChatBeforeNight = 'See you in Town Square at dawn.';
  const publicChatAfterDawn = 'Good morning, Town Square.';
  await fill(drewPage, 'Send to', 'town-square');
  await sendChat(drewPage, publicChatBeforeNight);
  await waitText(benPage, publicChatBeforeNight);
  await eventually(() => drewPage.evaluate(() => document.querySelector('.chat-form textarea').value === ''),
    'the sent message to clear from the composer');
  await drewPage.evaluate(text => { document.querySelector('.chat-form textarea').value = text; }, publicChatAfterDawn);
  await hostPage.click('Start first night');
  await waitText(adaPage, 'Night 1');
  await waitText(drewPage, 'Night 1');
  await fill(hostPage, 'Send to', 'town-square');
  await eventually(() => hostPage.evaluate(() => {
    const form = document.querySelector('.chat-form');
    const message = form.querySelector('textarea');
    return form.querySelector('select').value === 'town-square' && message.disabled
      && form.querySelector('button[type=submit]').disabled && message.placeholder === 'Use Announce to message everyone at night.';
  }), 'the Storyteller’s Town Square composer to direct public messages to Announce');
  assert.ok(await hostPage.hasButton('Announce'));
  await fill(hostPage, 'Send to', '');
  await fill(drewPage, 'Send to', 'town-square');
  await sortChat(drewPage, 'Town Square');
  assert.deepEqual(await drewPage.evaluate(() => {
    const form = document.querySelector('.chat-form');
    const message = form.querySelector('textarea');
    return {
      recipient: form.querySelector('select').value,
      messageDisabled: message.disabled,
      sendDisabled: form.querySelector('button[type=submit]').disabled,
      placeholder: message.matches(':placeholder-shown') ? message.placeholder : null,
    };
  }), { recipient: 'town-square', messageDisabled: true, sendDisabled: true, placeholder: 'Public chat reopens at dawn.' });
  assert.ok(await drewPage.evaluate(text => document.querySelector('.messages').innerText.includes(text), publicChatBeforeNight));
  assert.ok(await drewPage.evaluate(() => document.querySelector('.room-board .square-panel')?.getClientRects().length),
    'The Town Square board remains visible at night.');
  assert.equal(await chatPlaceholder(adaPage), 'Write in your cottage…');
  const recipients = page => page.evaluate(() => [...document.querySelector('select[name=recipient]').options]
    .filter(option => !option.hidden).map(({ value, disabled }) => [value, disabled]));
  assert.deepEqual(await recipients(adaPage), [
    ['', false],
    ['town-square', false],
    [host.id, false],
    ...players.filter(player => player !== ada).map(player => [player.id, true]),
  ]);
  const storytellerRecipients = await recipients(hostPage);
  assert.ok(storytellerRecipients.some(([id, disabled]) => id === ada.id && !disabled));
  assert.ok(storytellerRecipients.some(([id, disabled]) => id === ben.id && !disabled));
  const benChatBeforeWhisper = (await state(ben)).chat;
  const whisper = 'A private night question for the Storyteller.';
  await fill(adaPage, 'Send to', host.id);
  assert.equal(await chatPlaceholder(adaPage), 'Write a private message…');
  await sendChat(adaPage, whisper);
  await waitText(hostPage, whisper);
  const whisperReply = 'I can answer that privately.';
  await fill(hostPage, 'Send to', ada.id);
  await sendChat(hostPage, whisperReply);
  await waitText(adaPage, whisperReply);
  await fill(hostPage, 'Send to', '');
  assert.deepEqual((await state(ben)).chat, benChatBeforeWhisper);
  assert.ok(!(await benPage.text()).includes(whisper));
  assert.ok(!(await benPage.text()).includes(whisperReply));
  assert.equal(await benPage.evaluate(() => document.querySelector('.messages .whisper-notice') === null), true);
  if (process.env.BROWSER_ARTIFACTS) {
    await waitText(adaPage, whisper);
    await waitText(benPage, 'Night 1');
    await screenshot(adaPage, 'clocktower-night-whisper-sender.jpg');
    await screenshot(benPage, 'clocktower-night-whisper-bystander.jpg');
  }
  await fill(adaPage, 'Send to', '');
  await hostPage.click('Night order');
  await eventually(() => hostPage.evaluate(() => document.querySelector('#night-player')?.value === ''),
    'the Storyteller to choose a night contact manually');
  const checklist = await hostPage.evaluate(() =>
    [...document.querySelectorAll('.night-order > li strong')].map(label => label.textContent));
  assert.equal(checklist[0], 'Dusk');
  assert.equal(checklist.at(-1), 'Dawn');
  assert.ok(checklist.indexOf('Minion info') > 0);
  assert.ok(checklist.indexOf('Demon info') > checklist.indexOf('Minion info'));
  assert.ok(checklist.some(label => label.startsWith('Ada · Fortune Teller')));
  if (process.env.PARITY_ARTIFACTS) {
    await mkdir(process.env.PARITY_ARTIFACTS, { recursive: true });
    await hostPage.fullPageScreenshot(resolve(process.env.PARITY_ARTIFACTS, 'night-checklist.png'));
  }
  const snapshotId = await verifyQuickCards(hostPage, players, pages);

  const hasNightCondition = (page, text) => page.evaluate(text =>
    document.querySelector('.night-contact-conditions')?.textContent.includes(text) ?? false, text);
  await fill(hostPage, 'Night contact', finn.id);
  await eventually(() => hasNightCondition(hostPage, 'Drunk'), 'the Storyteller’s Drunk condition');
  assert.equal(await hasNightCondition(finnPage, 'Drunk'), false);
  assert.equal((await state(finn)).you.roleId, 'undertaker');

  await fill(hostPage, 'Night contact', ada.id);
  const poisoned = await act(host, 'reminder', { playerId: ada.id, text: 'Poisoned', sourceRoleId: 'poisoner' });
  await eventually(() => hasNightCondition(hostPage, 'Poisoned'), 'the Storyteller’s Poisoned condition');
  assert.equal(await hasNightCondition(adaPage, 'Poisoned'), false);
  assert.equal((await state(ada)).reminders, undefined);
  assert.equal((await state(ada)).nightOrder, undefined);
  const poisonReminder = poisoned.reminders.find(reminder => reminder.sourceRoleId === 'poisoner');
  await act(host, 'removeReminder', { id: poisonReminder.id });
  await eventually(async () => !(await hasNightCondition(hostPage, 'Poisoned')), 'the removed poison condition to clear');

  await fill(hostPage, 'Players to choose', 2);
  await fill(hostPage, 'Prompt', choicePrompt);
  await hostPage.click('Send night prompt');
  await waitText(adaPage, choicePrompt);
  for (const [i, page] of pages.entries()) {
    if (i === 0) continue;
    assert.ok(!(await page.text()).includes(choicePrompt));
    assert.ok(!(await state(players[i])).nightPrompts?.some(prompt => prompt.text === choicePrompt));
  }
  assert.equal((await state(ada)).members.find(member => member.id === finn.id).roleId, undefined);
  try {
    for (const [width, height] of [[1280, 720], [1920, 1080], [3840, 2160]]) {
      await adaPage.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      assert.ok(await adaPage.evaluate(() => {
        const choices = document.querySelector('.night-selection-choices');
        const submit = document.querySelector('.night-selection-form button[type="submit"]');
        const { x, y, width, height } = submit.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        return choices.clientHeight > 0 && choices.contains(choices.querySelector('input')) && submit.contains(hit);
      }), 'The night selection submit button is usable without scrolling at ' + width + '×' + height);
    }
  } finally {
    await adaPage.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  }
  await adaPage.evaluate(ids => {
    for (const input of document.querySelectorAll('input[type=checkbox]')) {
      if (ids.includes(input.value)) input.click();
    }
  }, [ben.id, cara.id]);
  await adaPage.click('Send selection');
  await waitText(hostPage, 'Selected: Ben, Cara');
  await waitText(adaPage, 'Selection sent · Ben, Cara');

  const otherPlayerPrompt = 'Choose another player for this check.';
  await fill(hostPage, 'Players to choose', 1);
  await fill(hostPage, 'Prompt', otherPlayerPrompt);
  await hostPage.evaluate(() => document.querySelector('#night-exclude-self').click());
  await hostPage.click('Send night prompt');
  const restricted = await eventually(async () => (await state(ada)).nightPrompts.find(({ text }) =>
    text === otherPlayerPrompt), 'a night prompt with the recipient excluded');
  assert.equal(restricted.excludeSelf, true);
  await eventually(() => adaPage.evaluate(id => {
    const form = document.querySelector('.night-selection-form');
    const ownSeat = [...(form?.querySelectorAll('input[name="nightPlayer"]') ?? [])].find(input => input.value === id);
    return ownSeat?.disabled && ownSeat.parentElement.textContent.includes('(you)');
  }, ada.id), 'the recipient’s disabled seat');
  await act(host, 'removeNightPrompt', { promptId: restricted.id });

  await openDisclosure(hostPage, 'Quick cards');
  await hostPage.click('Yes or no');
  await fill(hostPage, 'Card title', 'Fortune Teller check');
  await fill(hostPage, 'Context', 'Your choices were Ben and Cara.');
  await fill(hostPage, 'Answer', 'no');
  assert.ok(await hostPage.evaluate(() => {
    const preview = document.querySelector('dialog[open] .night-card-preview').innerText;
    return preview.includes('Fortune Teller check') && preview.includes('Your choices were Ben and Cara.') && preview.includes('No');
  }));
  await clickInDialog(hostPage, 'Send card');
  await waitText(adaPage, 'Your choices were Ben and Cara.');
  await adaPage.click('Acknowledge');
  await act(host, 'nightDone', { playerId: ada.id, done: true });
  await Promise.all([adaPage, benPage].map(page => waitText(page, 'Voice connected.')));
  const adaPrivate = (await state(ada)).voice.mediaKey;
  const benPrivate = (await state(ben)).voice.mediaKey;
  assert.notEqual(adaPrivate, benPrivate);
  await hostPage.click('Talk privately');
  await eventually(async () => {
    const [storyteller, selected, other] = await Promise.all([state(host), state(ada), state(ben)]);
    return storyteller.voice.mediaKey === selected.voice.mediaKey &&
      other.voice.mediaKey === benPrivate &&
      !other.voice.channels.some(channel => channel.memberIds.includes(host.id));
  }, 'private voice routing');
  await waitText(adaPage, 'The Storyteller is here.');
  await waitText(hostPage, 'Voice connected.');
  await waitText(adaPage, 'Voice connected.');
  await eventually(() => adaPage.evaluate(() => document.querySelectorAll('[data-voice-peer]').length === 1
    && Boolean(document.querySelector('.seat-storyteller [data-voice-peer]'))), 'the private call partner’s highlighted tile');
  assert.equal(await benPage.evaluate(() => document.querySelectorAll('[data-voice-peer]').length), 0);
  if (process.env.BROWSER_ARTIFACTS) {
    await screenshot(adaPage, 'clocktower-night-voice-peer.jpg');
    await screenshot(benPage, 'clocktower-night-voice-outside.jpg');
  }
  await hostPage.click('Turn camera on');
  await eventually(() => adaPage.evaluate(() => document.querySelector('.seat-storyteller video')?.readyState >= 2),
    'Storyteller webcam in the selected player’s room');
  assert.equal(await benPage.evaluate(() => !!document.querySelector('.seat-storyteller video')), false);
  assert.ok(!(await benPage.text()).includes('Night cottages'));
  if (process.env.BROWSER_ARTIFACTS) await screenshot(hostPage, 'clocktower-night-order.jpg');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(adaPage, 'clocktower-night-card.jpg');
  await verifyNightGroup(hostPage, players, pages, publicChatBeforeNight);
  await hostPage.click('End private chat');
  await eventually(async () => {
    const [storyteller, owner, guest] = await Promise.all([state(host), state(ada), state(cara)]);
    return new Set([storyteller, owner, guest].map(view => view.voice.mediaKey)).size === 3 &&
      guest.voice.nightChat === undefined;
  }, 'ending the private call returns every participant to their cottage');
  await waitText(adaPage, 'No Storyteller in your voice room.');
  assert.equal(await adaPage.evaluate(() => !!document.querySelector('.seat-storyteller video')), false);
  assert.equal(await adaPage.evaluate(() => document.querySelectorAll('[data-voice-peer]').length), 0);
  await act(host, 'alive', { playerId: ben.id, alive: false });
  await act(host, 'alive', { playerId: players[6].id, alive: false });
  await act(host, 'alive', { playerId: players[6].id, alive: true });
  assert.equal((await state(ada)).members.find(member => member.id === ben.id).alive, true);
  assert.ok(!(await state(ada)).chat.some(message => message.kind === 'dawn'));
  await fill(hostPage, 'Night contact', ben.id);
  await eventually(() => hasNightCondition(hostPage, 'Dead'), 'the Storyteller’s Dead condition');
  assert.equal(await hasNightCondition(benPage, 'Dead'), false);
  if (process.env.BROWSER_ARTIFACTS) await screenshot(hostPage, 'clocktower-night-contact.jpg');
  const deathWakePrompt = 'The Storyteller is checking in after your death.';
  await fill(hostPage, 'Prompt', deathWakePrompt);
  await hostPage.click('Send night prompt');
  await waitText(benPage, deathWakePrompt);
  assert.ok(!(await state(ada)).nightPrompts.some(prompt => prompt.text === deathWakePrompt));

  await hostPage.click('Town Square');
  await hostPage.click('Begin day');
  await waitText(hostPage, 'Some night prompts are unanswered');
  await clickInDialog(hostPage, 'Cancel');
  assert.equal((await state(host)).phase, 'night');
  assert.ok((await state(ben)).nightPrompts.some(prompt => prompt.text === deathWakePrompt && prompt.response === null));
  await hostPage.click('Begin day');
  await waitText(hostPage, 'One prompt is still awaiting a reply.');
  const laterPrompt = 'A second Storyteller tab sent this prompt.';
  await sendNightPrompt({ playerId: ben.id, text: laterPrompt });
  await clickInDialog(hostPage, 'Begin day');
  await eventually(() => hostPage.evaluate(() => document.querySelector('dialog[open] .confirmation-feedback')
    ?.textContent.includes('Another night prompt is awaiting a reply.')), 'the changed night warning inside the open confirmation');
  assert.equal((await state(host)).phase, 'night');
  await clickInDialog(hostPage, 'Cancel');
  await hostPage.click('Night order');
  await fill(hostPage, 'Night contact', ben.id);
  await waitText(hostPage, laterPrompt);
  await hostPage.click('Talk privately');
  await sendNightInvites(hostPage, [cara.id]);
  await eventually(async () => (await state(cara)).voice.nightInvite, 'Cara’s pending invitation before dawn');
  assert.ok((await state(players[6])).nightPrompts.some(prompt => prompt.id === snapshotId && prompt.card?.kind === 'grimoire'),
    'The Spy still has the live Grimoire snapshot immediately before dawn.');
  await giaPage.click('View snapshot');
  await snapshotSeats(giaPage, 'night-card-review');
  await fill(hostPage, 'Prompt', 'An unsent draft from the first night.');
  await hostPage.click('Town Square');
  await hostPage.click('Begin day');
  await waitText(hostPage, '2 prompts are still awaiting replies.');
  await clickInDialog(hostPage, 'Begin day');
  await waitText(adaPage, 'Day 1');
  await waitText(drewPage, 'Day 1');
  await waitForSnapshotRemoval(giaPage);
  await eventually(() => drewPage.evaluate(draft => {
    const form = document.querySelector('.chat-form');
    const message = form.querySelector('textarea');
    return form.querySelector('select').value === 'town-square' && !message.disabled
      && !form.querySelector('button[type=submit]').disabled && message.placeholder === 'Write a public message…'
      && message.value === draft;
  }, publicChatAfterDawn), 'the Town Square composer and draft to return at dawn');
  await drewPage.click('Send');
  await Promise.all([adaPage, drewPage].map(page => waitText(page, publicChatAfterDawn)));
  await sortChat(drewPage, 'All chat');
  assert.equal((await state(ben)).nightPrompts, undefined);
  assert.equal((await state(cara)).voice.nightInvite, undefined);
  await verifyNightHistory({ hostPage, players, pages, observer, observerPage, deathWakePrompt, snapshotId });
  await verifyDawn(adaPage, ada, 1, 'Ben died overnight.');
  await waitText(benPage, 'Washerwoman - You are dead');
  assert.ok(await benPage.evaluate(() => Boolean(document.querySelector('.seat.dead .seat-shroud:not(.seat-shroud-spent)'))));
  if (process.env.BROWSER_ARTIFACTS) await screenshot(adaPage, 'clocktower-dawn.jpg');
  const [storyteller, first, second] = await Promise.all([state(host), state(ada), state(ben)]);
  assert.equal(storyteller.voice.mediaKey, first.voice.mediaKey);
  assert.equal(storyteller.voice.mediaKey, second.voice.mediaKey);
  await Promise.all([hostPage, adaPage, benPage].map(page => waitText(page, 'Voice connected.')));
  if (process.env.BROWSER_ARTIFACTS || process.env.PARITY_ARTIFACTS) {
    await benPage.click('Turn camera on');
    await eventually(() => benPage.evaluate(() => {
      const video = document.querySelector('.seat.dead .seat-camera video');
      return video?.readyState >= 2 && getComputedStyle(video).filter === 'none';
    }), 'the dead player’s camera staying in colour');
    if (process.env.BROWSER_ARTIFACTS) await screenshot(benPage, 'clocktower-ghost-vote-available.jpg');
    if (process.env.PARITY_ARTIFACTS) {
      await mkdir(process.env.PARITY_ARTIFACTS, { recursive: true });
      await benPage.fullPageScreenshot(resolve(process.env.PARITY_ARTIFACTS, 'dead-camera-colour.png'));
    }
  }
  await verifyBluffsAfterDawn(hostPage, players, pages);
  console.log('Night test passed with eight players: read-only public chat, private Storyteller whispers, public announcements, private cards and calls, and chat reopening at dawn.');
}

async function verifyNightHistory({ hostPage, players, pages, observer, observerPage, deathWakePrompt, snapshotId }) {
  const [ada, , , , , , gia] = players;
  const [adaPage, benPage, , , , , giaPage] = pages;
  const viewers = [hostPage, adaPage, benPage, giaPage];
  const historyText = async page => {
    await page.click('Night History');
    return eventually(() => page.evaluate(() => {
      const entries = document.querySelector('.night-history-entries[aria-label="Night 1"]');
      return entries && [...entries.children].map(entry => entry.innerText);
    }), 'the Night 1 history');
  };
  const [hostRows, adaRows, benRows, giaRows] = await Promise.all(viewers.map(historyText));
  assert.ok(await adaPage.evaluate(() => {
    const header = document.querySelector('.night-history > .section-head');
    return [...header.children].some(element => element.textContent.trim() === 'Night 1')
      && !header.querySelector('button, select');
  }), 'A single recorded night uses a plain label.');
  const includesReply = row => row.includes(choicePrompt) && row.includes('Reply · Ben, Cara');
  assert.ok(hostRows.some(row => includesReply(row) && row.includes('To Ada')));
  assert.ok(adaRows.some(includesReply));
  assert.ok(adaRows.some(row => row.includes('Fortune Teller check') && row.includes('Your choices were Ben and Cara.')
    && row.includes('No') && row.includes('Acknowledged')));
  assert.ok(!benRows.some(row => row.includes('Fortune Teller check')));
  assert.ok(await hostPage.evaluate(() => [...document.querySelectorAll('.night-history-checklist li')]
    .some(row => row.textContent.trim() === 'Ada · Done')));
  assert.equal(await adaPage.evaluate(() => Boolean(document.querySelector('.night-history-checklist'))), false);
  assert.ok(!benRows.some(row => row.includes(choicePrompt)));
  assert.ok(benRows.some(row => row.includes(deathWakePrompt) && row.includes('No reply recorded')));
  const charactersCard = row => row.includes('Characters') && row.includes('Ada') && row.includes('Monk')
    && row.includes('Acknowledged');
  assert.ok(hostRows.some(row => charactersCard(row) && row.includes('To Gia')));
  assert.ok(giaRows.some(charactersCard));
  assert.ok(!adaRows.some(charactersCard));
  for (const rows of [hostRows, giaRows]) assert.ok(!rows.some(row => row.includes('Grimoire snapshot')));
  assert.equal(await hostPage.hasButton('View sent snapshot'), false);

  const [hostView, adaView, giaView, observerView] = await Promise.all([state(host), state(ada), state(gia), state(observer)]);
  assert.ok(hostView.nightHistory.find(({ night }) => night === 1).wakes
    .some(wake => wake.recipientName === 'Ada' && wake.status === 'done'));
  assert.equal(adaView.nightHistory.find(({ night }) => night === 1).wakes, undefined);
  for (const view of [hostView, giaView]) {
    assert.equal(view.nightPrompts, undefined);
    assert.ok(view.nightHistory.flatMap(night => night.prompts)
      .every(prompt => prompt.id !== snapshotId && prompt.card?.kind !== 'grimoire'));
  }
  await waitText(observerPage, 'Day 1');
  assert.equal(await observerPage.hasButton('Night History'), false);
  assert.equal(observerView.nightHistory, undefined);
  assert.ok(!(await observerPage.text()).includes(choicePrompt));

  await Promise.all(viewers.map(page => page.click('Town Square')));
  await observerPage.goto(origin + '/');
  await observerPage.close();
  openPages.delete(observer.name);
  await act(host, 'removeMember', { playerId: observer.id });
  console.log('Night History passed: private prompt, reply, and ordinary card history after dawn, without snapshots or spectator access.');
}

async function verifyRoomChat(hostPage, players, pages) {
  const [ada, , cara, drew] = players;
  const [adaPage, , caraPage, drewPage] = pages;
  const history = page => page.evaluate(() => document.querySelector('.messages').textContent);
  const see = (page, message) => eventually(async () => (await history(page)).includes(message), message);
  const draft = page => page.evaluate(() => document.querySelector('textarea[name=message]').value);
  const write = (page, message) => page.evaluate(message => {
    document.querySelector('textarea[name=message]').value = message;
  }, message);
  const enterLibrary = page => eventually(() => page.evaluate(() => {
    const button = document.querySelector('button[data-channel="library"]');
    if (!button) return false;
    button.click();
    return true;
  }), 'the Library button');
  const idleRequests = page => page.evaluate(() => {
    const list = document.querySelector('.voice-requests');
    return list.getClientRects().length > 0 && list.textContent === 'No join requests' &&
      !list.querySelector('button') && document.querySelector('.voice-request-count').textContent === '0';
  });
  const requestLayout = page => page.evaluate(() => ['.voice-rooms', '.voice-requests'].map(selector => {
    const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
    return { x, y, width, height };
  }));
  function assertStableRequestLayout(actual, before) {
    for (const [index, bounds] of actual.entries()) {
      for (const [key, value] of Object.entries(bounds)) {
        assert.ok(Math.abs(value - before[index][key]) <= 1, 'A request does not resize or move either list.');
      }
    }
  }
  const requestActions = page => page.evaluate(() => [...document.querySelectorAll('.voice-request button')]
    .map(button => button.getAttribute('aria-label')));
  const send = async (page, message) => {
    await write(page, message);
    await page.click('Send');
    await see(page, message);
  };

  await Promise.all([caraPage, drewPage].map(page => waitText(page, 'Voice connected.')));
  assert.ok(await caraPage.hasButton('Unmute mic') && await drewPage.hasButton('Unmute mic'));
  await enterLibrary(caraPage);
  await waitChatDestination(caraPage, 'Library');
  assert.equal(await caraPage.evaluate(() => document.getElementById('room-chat-heading').textContent), 'Chat');
  await waitText(caraPage, 'Voice connected.');
  assert.equal(await chatPlaceholder(caraPage), 'Write in the Library…');
  assert.ok(await idleRequests(caraPage), 'The empty request list stays visible without actions');
  const [roomBounds, requestBounds] = await requestLayout(caraPage);
  assert.equal(requestBounds.y, roomBounds.y);
  assert.ok(requestBounds.x > roomBounds.x + roomBounds.width);
  assert.ok(roomBounds.width + 1 >= requestBounds.width, 'The room list has at least as much space as the request list.');
  assert.equal(requestBounds.height, roomBounds.height);
  const townOccupants = () => caraPage.evaluate(() => [...document.querySelectorAll('#voice-occupants-town-square li')]
    .map(item => item.textContent));
  assert.ok((await townOccupants()).includes(ada.name), 'The room list shows who is in Town Square.');
  assert.deepEqual(await caraPage.evaluate(() => [...document.querySelector('select[name=recipient]').options]
    .filter(option => !option.hidden).map(option => [option.value, option.textContent, option.disabled])), [
    ['', 'Library', false],
    ['town-square', 'Town Square', false],
    ...[host, ...players].filter(member => member !== cara).map(member => [member.id, 'Whisper to ' + member.name, false]),
  ]);
  const beforeEntry = 'The Library was quiet when I got here.';
  await send(caraPage, beforeEntry);
  const idleRequestLayout = await requestLayout(caraPage);
  const roomScroll = await caraPage.evaluate(() => {
    const rooms = document.querySelector('.voice-rooms');
    rooms.scrollTop = rooms.scrollHeight;
    return rooms.scrollTop;
  });
  await enterLibrary(drewPage);
  await eventually(() => caraPage.evaluate(name => {
    const request = document.querySelector('.voice-requests[data-pending]');
    const comms = request?.closest('.room-comms').getBoundingClientRect();
    const voice = request?.closest('.voice').getBoundingClientRect();
    const buttons = [...(request?.querySelectorAll('button') ?? [])];
    return request?.querySelector('strong').textContent === name
      && buttons.length === 2 && buttons.every(button => {
        const { top, bottom } = button.getBoundingClientRect();
        return !button.disabled && top >= Math.max(0, voice.top, comms.top) && bottom <= Math.min(innerHeight, voice.bottom, comms.bottom);
      });
  }, drew.name), 'both approval buttons visible beside the scrolled rooms list');
  assertStableRequestLayout(await requestLayout(caraPage), idleRequestLayout);
  assert.equal(await caraPage.evaluate(() => document.querySelector('.voice-rooms').scrollTop), roomScroll);
  assert.ok((await townOccupants()).includes(drew.name), 'A pending request keeps the requester in their original room.');
  assert.ok(await idleRequests(adaPage), 'Players outside the Library see only their own empty request list');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(caraPage, 'clocktower-room-join-request.jpg');
  await clickAccessible(caraPage, 'Deny ' + drew.name);
  await eventually(() => drewPage.evaluate(() =>
    document.querySelector('[data-channel="library"] small')?.textContent === 'Request to join'),
  'the denied request to clear for the requester');
  assert.equal((await state(drew)).voice.channelId, 'town-square', 'Deny leaves the requester in Town Square');
  await eventually(() => idleRequests(caraPage), 'the list to return to its empty state after denial');
  await enterLibrary(adaPage);
  await eventually(() => caraPage.evaluate(() => document.querySelector('.voice-request-count').textContent === '1'),
    'the first request to appear');
  await enterLibrary(drewPage);
  await eventually(() => caraPage.evaluate(() => document.querySelector('.voice-request-count').textContent === '2'),
    'both requests to appear');
  assert.deepEqual(await requestActions(caraPage), ['Accept ' + ada.name, 'Deny ' + ada.name, 'Accept ' + drew.name, 'Deny ' + drew.name]);
  await clickAccessible(caraPage, 'Accept ' + drew.name);
  await waitChatDestination(drewPage, 'Library');
  await eventually(async () => (await requestActions(caraPage)).length === 2, 'only the earlier request to remain');
  await clickAccessible(caraPage, 'Deny ' + ada.name);
  await eventually(() => idleRequests(caraPage), 'the list to return to its empty state after both requests clear');
  assertStableRequestLayout(await requestLayout(caraPage), idleRequestLayout);
  assert.equal((await state(ada)).voice.channelId, 'town-square');
  assert.ok(!(await history(drewPage)).includes(beforeEntry), 'A late arrival cannot read the Library’s earlier messages');
  const afterEntry = 'Welcome to the Library.';
  await send(caraPage, afterEntry);
  await see(drewPage, afterEntry);
  assert.ok(!(await history(adaPage)).includes(afterEntry));
  assert.ok((await history(drewPage)).includes('Library'));

  const staleLibraryDraft = 'I drafted this for the Library before Ada joined.';
  await enterLibrary(adaPage);
  await eventually(() => caraPage.evaluate(() => document.querySelector('.voice-request-count').textContent === '1'),
    'Ada’s new request to appear');
  await write(caraPage, staleLibraryDraft);
  const restoreLibraryPolling = await holdRoomPolling(caraPage);
  try {
    await act(cara, 'voiceRespond', { requestId: (await state(cara)).voice.incoming[0].id, accept: true });
    await waitChatDestination(adaPage, 'Library');
    await caraPage.click('Send');
    await waitText(caraPage, 'The private room audience changed. Your message was not sent.');
    assert.equal(await draft(caraPage), staleLibraryDraft);
    assert.ok(!(await history(adaPage)).includes(staleLibraryDraft), 'A stale draft cannot reach the newly joined guest');
  } finally {
    await restoreLibraryPolling();
  }
  await eventually(async () => (await draft(caraPage)) === '', 'the new Library audience to have its own draft');
  await eventually(() => adaPage.evaluate(() => {
    const town = document.querySelector('button[data-channel="town-square"]');
    if (!town || town.disabled) return false;
    town.click();
    return true;
  }), 'Ada to return to Town Square');
  await waitChatDestination(adaPage, 'Town Square');
  await eventually(() => caraPage.evaluate(name => ![...document.querySelectorAll('#voice-occupants-library li')]
    .some(item => item.textContent === name), ada.name), 'the Library composer to receive the new room audience');

  const publicChat = 'Hello Town Square from the Library.';
  const roomDraft = 'This draft is for the Library.';
  await write(caraPage, roomDraft);
  await fill(caraPage, 'Send to', 'town-square');
  assert.equal(await chatPlaceholder(caraPage), 'Write a public message…');
  assert.ok(await caraPage.evaluate(() => document.querySelector('#chat-destination').classList.contains('sr-only')));
  assert.equal(await draft(caraPage), '');
  await send(caraPage, publicChat);
  await Promise.all([see(adaPage, publicChat), see(hostPage, publicChat), see(drewPage, publicChat)]);
  assert.equal((await state(ada)).chat.find(entry => entry.text === publicChat).channelName, 'Town Square');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(caraPage, 'clocktower-library-global-chat.jpg');

  await fill(caraPage, 'Send to', '');
  await sortChat(caraPage, 'Library');
  assert.equal(await caraPage.evaluate(() => document.getElementById('room-chat-heading').textContent), 'Library messages');
  const daytimeAnnouncement = 'Two minutes left. Get ready for nominations.';
  await announce(hostPage, daytimeAnnouncement);
  await expectAnnouncement(caraPage, daytimeAnnouncement);
  assert.deepEqual(await currentChatDraft(caraPage), { filter: 'Library', destination: 'Library', text: roomDraft });
  assert.ok((await history(caraPage)).includes(afterEntry));
  assert.ok(!(await history(caraPage)).includes(publicChat));
  for (const filter of ['Whispers', 'Town Square', 'All chat']) {
    await sortChat(caraPage, filter);
    await expectAnnouncement(caraPage, daytimeAnnouncement);
    assert.deepEqual(await currentChatDraft(caraPage), { filter, destination: 'Library', text: roomDraft });
    if (filter === 'Whispers') {
      assert.ok(!(await history(caraPage)).includes(publicChat));
      assert.ok(!(await history(caraPage)).includes(afterEntry));
    }
  }

  const whisper = 'Can we compare what you learned last night?';
  const notice = `${cara.name} whispered to ${ada.name}.`;
  const bystanders = players.flatMap((member, index) => member === ada || member === cara ? [] : [{ member, page: pages[index] }]);
  await fill(caraPage, 'Send to', ada.id);
  assert.equal(await chatPlaceholder(caraPage), 'Write a private message…');
  assert.equal(await caraPage.evaluate(() => document.getElementById('room-chat-heading').textContent), 'Chat');
  await send(caraPage, whisper);
  await Promise.all([see(adaPage, whisper), see(hostPage, whisper), ...bystanders.map(({ page }) =>
    eventually(() => page.evaluate(notice => Array.from(document.querySelectorAll('.messages .whisper-notice'))
      .some(entry => entry.textContent.trim() === notice), notice), notice))]);
  assert.equal(await adaPage.evaluate(whisper => [...document.querySelectorAll('.messages .direct-whisper')]
    .some(row => row.querySelector('p')?.textContent === whisper
      && row.querySelector('.message-whisper')?.textContent === 'Whisper to you'), whisper), true);
  for (const { member, page } of bystanders) {
    assert.ok(!(await history(page)).includes(whisper), member.name + ' cannot read the whisper');
  }
  for (const page of [caraPage, adaPage, hostPage]) {
    assert.ok(!(await history(page)).includes(notice), 'Whisper readers do not see the public notice');
  }

  const storytellerWhisper = 'I can answer that after nominations.';
  const storytellerNotice = `${host.name} whispered to ${cara.name}.`;
  await fill(hostPage, 'Send to', cara.id);
  await send(hostPage, storytellerWhisper);
  await see(caraPage, storytellerWhisper);
  const otherChat = (await state(ada)).chat;
  assert.ok(!otherChat.some(entry => entry.text === storytellerWhisper || entry.text === storytellerNotice),
    'Storyteller whispers do not create a public notice');
  await fill(hostPage, 'Send to', 'town-square');

  const libraryDraft = 'I drafted this before the recall.';
  await fill(caraPage, 'Send to', '');
  assert.equal(await chatPlaceholder(caraPage), 'Write in the Library…');
  assert.equal(await draft(caraPage), roomDraft);
  await write(caraPage, libraryDraft);
  const restorePolling = await holdRoomPolling(caraPage);
  try {
    await hostPage.click('Recall to Town Square');
    await waitChatDestination(drewPage, 'Town Square');
    await waitChatDestination(caraPage, 'Library');
    await caraPage.click('Send');
    await waitText(caraPage, 'Your room changed. Check the destination before sending.');
    assert.equal(await draft(caraPage), libraryDraft);
    assert.ok(!(await state(ada)).chat.some(message => message.text === libraryDraft));
  } finally {
    await restorePolling();
  }
  await waitChatDestination(caraPage, 'Town Square');
  assert.equal(await chatPlaceholder(caraPage), 'Write a public message…');
  assert.equal(await draft(caraPage), '');
  const townDraft = 'An unfinished Town Square message while reading old Library chat.';
  await write(caraPage, townDraft);
  await sortChat(caraPage, 'Library');
  assert.deepEqual(await currentChatDraft(caraPage), { filter: 'Library', destination: 'Town Square', text: townDraft });
  assert.ok((await history(caraPage)).includes(beforeEntry));
  assert.ok((await history(caraPage)).includes(afterEntry));
  assert.ok(!(await history(caraPage)).includes(publicChat));
  await expectAnnouncement(caraPage, daytimeAnnouncement);
  await sortChat(adaPage, 'Library');
  assert.ok(!(await history(adaPage)).includes(beforeEntry));
  assert.ok(!(await history(adaPage)).includes(afterEntry));
  await expectAnnouncement(adaPage, daytimeAnnouncement);
  await sortChat(adaPage, 'All chat');
  await fill(caraPage, 'Send to', 'town-square');
  await enterLibrary(caraPage);
  await waitChatDestination(caraPage, 'Library');
  assert.equal(await chatPlaceholder(caraPage), 'Write in the Library…', 'Entering a side room selects its private composer.');
  assert.equal(await draft(caraPage), '', 'The Town Square draft is not carried into the side room.');
  await enterLibrary(adaPage);
  await eventually(async () => (await state(ada)).voice.outgoing.length === 1, 'Ada’s pending request');
  await drewPage.evaluate(() => {
    const send = window.fetch;
    window.fetch = (input, options) => {
      if (!String(input).endsWith('/action') || !options?.body || JSON.parse(options.body).type !== 'voiceEnterRoom') {
        return send(input, options);
      }
      window.fetch = send;
      return new Promise(resolve => { window.releaseRoomRequest = () => resolve(send(input, options)); });
    };
  });
  await enterLibrary(drewPage);
  await eventually(() => drewPage.evaluate(() => Boolean(window.releaseRoomRequest)), 'Drew’s delayed join request');
  await act(cara, 'voiceEnterRoom', { channelId: 'town-square' });
  assert.deepEqual((await state(ada)).voice.outgoing, []);
  assert.equal((await state(ada)).voice.channelId, 'town-square', 'A pending requester stays put when the room empties.');
  await drewPage.evaluate(() => window.releaseRoomRequest());
  await waitText(drewPage, 'This room is now open. Select Join to enter.');
  assert.equal((await state(drew)).voice.channelId, 'town-square', 'A delayed request cannot turn into a direct join.');
  await enterLibrary(drewPage);
  await waitChatDestination(drewPage, 'Library');
  await hostPage.click('Recall to Town Square');
  await waitChatDestination(caraPage, 'Town Square');
  assert.deepEqual(await currentChatDraft(caraPage), { filter: 'Library', destination: 'Town Square', text: townDraft });
  await write(caraPage, '');
  await sortChat(caraPage, 'All chat');
  assert.ok((await history(caraPage)).includes(beforeEntry));
  assert.ok((await history(drewPage)).includes(afterEntry));
  assert.ok(!(await history(drewPage)).includes(beforeEntry));
  if (process.env.BROWSER_ARTIFACTS) await screenshot(drewPage, 'clocktower-chat-after-recall.jpg');
  console.log('Room chat passed: side-room approval, late-entry privacy, whisper visibility, and stale draft protection on recall.');
}

async function verifyVoting(hostPage, players, pages) {
  const [ada, ben, cara, drew, eli] = players;
  const [adaPage, benPage, caraPage, drewPage, eliPage, finnPage] = pages;
  await hostPage.click('Recall and open nominations');
  await eventually(() => adaPage.evaluate(() => Boolean(document.querySelector('.square-vote-controls:not([hidden])'))),
    'nominations to open in Town Square for players');
  assert.equal(await adaPage.hasButton('Start nomination'), false);
  if (await hostPage.hasButton('Turn camera on')) await hostPage.click('Turn camera on');
  await eventually(() => adaPage.evaluate(() => document.querySelector('.seat-storyteller .seat-camera video')?.readyState >= 2),
    'a decoded Storyteller camera before the nomination');
  await adaPage.evaluate(() => {
    window.testVoteCamera = document.querySelector('.seat-storyteller .seat-token');
    window.testVoteVideo = window.testVoteCamera.querySelector('video');
  });
  await Promise.all([benPage.click('Night History'), finnPage.click('Current Script')]);
  await finnPage.send('Emulation.setDeviceMetricsOverride',
    { width: 1024, height: 640, deviceScaleFactor: 1, mobile: false });
  await eventually(() => finnPage.evaluate(() => {
    window.scrollTo(0, 600);
    return window.scrollY > 200;
  }), 'Script to be scrolled on a narrow desktop window');
  await fill(hostPage, 'Nominator', ada.id);
  await fill(hostPage, 'Nominee', cara.id);
  await hostPage.click('Start nomination');
  const nomination = await eventually(async () => {
    const { nomination } = await state(host);
    return nomination?.stage === 'defence' && nomination;
  }, 'nomination defence');
  await eventually(() => finnPage.evaluate(() => {
    const banner = document.querySelector('.room-ballot-notice');
    const button = banner.querySelector('button');
    const { left, top, width, height } = button.getBoundingClientRect();
    return !banner.hidden && window.scrollY > 200 &&
      document.elementFromPoint(left + width / 2, top + height / 2)?.closest('button') === button;
  }), 'the vote notice to remain usable while Script is scrolled on desktop');
  await finnPage.send('Emulation.setDeviceMetricsOverride',
    { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await eventually(() => benPage.evaluate(({ nominator, nominee }) => {
    const banner = document.querySelector('.room-ballot-notice:not([hidden])');
    return banner?.textContent.includes('Defence · ' + nominator + ' nominates ' + nominee)
      && document.querySelector('.room-tabs button[aria-pressed="true"]')?.textContent === 'Night History';
  }, { nominator: ada.name, nominee: cara.name }), 'a nomination notice to appear without changing the Night History tab');
  await benPage.click('Go to vote');
  assert.ok(await benPage.evaluate(() =>
    document.activeElement.matches('.square-vote-hub:not([hidden])')
    && document.querySelector('.room-ballot-notice').hidden), 'The notice opens and focuses the Town Square ballot');
  assert.equal(await benPage.hasButton('Vote history'), false);
  assert.equal(await hostPage.hasButton('Vote history'), false);
  await hostPage.click('Grimoire');
  await hostPage.click('Vote history');
  await waitText(hostPage, 'The live vote is in Town Square.');
  await hostPage.click('Go to live vote');
  await eventually(() => hostPage.hasButton('Start voting'), 'Vote history to return the Storyteller to the live vote');
  await eventually(() => adaPage.evaluate(() => {
    const hub = document.querySelector('.square-vote-hub[data-stage="defence"]');
    return hub?.querySelector('.vote-clock-countdown')?.textContent === 'Defence'
      && /votes? needed$/.test(hub.querySelector('.square-vote-tally').textContent)
      && hub.querySelector('.vote-hand-note').textContent === 'Hand down. Leave it down to pass.';
  }), 'the defence ballot to show the threshold and explain how to pass before counting');
  assert.equal(await hostPage.hasButton('Raise hand'), false);
  await caraPage.click('Raise hand');
  await eventually(async () => (await state(cara)).nomination?.handRaised === true, 'a hand to be staged during the defence');
  await waitText(caraPage, 'Hand raised. It counts when the clock reaches your seat.');
  assert.equal((await state(host)).nomination.handRaised, undefined);
  assert.equal((await state(ada)).nomination.handRaised, false);
  assert.equal(await adaPage.evaluate(() => Boolean(document.querySelector('.seat-vote-mark[data-state="raised"]:not([hidden])'))), false);
  await fill(hostPage, 'Seconds per seat', 2);
  await hostPage.click('Start voting');
  await hostPage.click('Reset count');
  const reset = await eventually(async () => {
    const { nomination } = await state(host);
    return nomination?.stage === 'defence' && nomination.countId && nomination;
  }, 'the count to reset');
  assert.equal(reset.id, nomination.id);
  assert.equal(reset.clock, undefined);
  assert.equal((await state(cara)).nomination.handRaised, false);
  await eventually(() => caraPage.evaluate(() => document.querySelector('.square-vote-hub[data-stage="defence"] .vote-hand')
    ?.getAttribute('aria-pressed') === 'false'), 'the reset to lower the original hand and show the ready state');
  await caraPage.click('Raise hand');
  await eventually(async () => (await state(cara)).nomination?.handRaised === true, 'the hand to be raised again after reset');
  if (process.env.BROWSER_ARTIFACTS) {
    await screenshot(hostPage, 'clocktower-vote-ready-storyteller.jpg');
    await screenshot(adaPage, 'clocktower-vote-ready-player.jpg');
  }
  await delayChat(adaPage);
  await hostPage.click('Start voting');
  await Promise.all([adaPage, benPage, eliPage].map(page => page.click('Raise hand')));
  await eventually(async () => (await state(host)).nomination?.clock.raisedHands.includes(ada.id),
    'the hand to be counted while chat is pending');
  await adaPage.evaluate(() => window.releaseTestChat());
  await drewPage.click('Raise hand');
  await eventually(() => drewPage.evaluate(() => document.querySelector('.vote-hand')?.getAttribute('aria-pressed') === 'true'), 'raised hand');
  await drewPage.evaluate(() => document.querySelector('.room-board').focus({ preventScroll: true }));
  await drewPage.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space' });
  await drewPage.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space' });
  await eventually(async () => !(await state(host)).nomination?.clock.raisedHands.includes(drew.id),
    'the lowered hand to reach the server');
  await delayVoteHand(drewPage);
  const begun = (await state(host)).nomination;
  assert.deepEqual(begun.order, [...players.slice(3), ...players.slice(0, 3)].map(player => player.id));
  assert.ok(begun.clock.raisedHands.includes(cara.id), 'The ready hand carried into the public count');
  await eventually(async () => {
    const nomination = (await state(host)).nomination;
    return nomination?.ballots.some(vote => vote.playerId === drew.id && !vote.yes);
  }, 'the first seat to pass automatically');
  await waitText(drewPage, 'Your seat passed.');
  assert.equal(await drewPage.hasButton('Raise hand'), false);
  await drewPage.evaluate(() => window.releaseTestVote());
  await eventually(() => drewPage.evaluate(() =>
    document.querySelector('.square-vote-hub .vote-hand-feedback')?.textContent === 'The clock has already passed your seat.'
      && document.querySelector('.square-vote-hub .vote-hand-note')?.textContent === 'Your seat passed.'
      && !document.querySelector('.room-notice')?.textContent),
  'the late hand error and counted receipt to appear together in the ballot');
  await hostPage.click('Pause voting');
  const paused = await eventually(async () => {
    const ballot = (await state(host)).nomination;
    return ballot?.clock.pausedAt != null ? ballot : null;
  }, 'the voting clock to pause');
  await eventually(() => finnPage.evaluate(() =>
    document.querySelector('.room-ballot-notice:not([hidden]) strong')?.textContent === 'Count paused'),
  'the paused vote to remain visible from Script');
  const pausedAngle = () => adaPage.evaluate(() =>
    document.querySelector('.square-vote-hub[data-paused]') &&
    document.querySelector('.town-board .vote-clock-hand')?.style.getPropertyValue('--vote-sweep-angle'));
  const angle = await eventually(pausedAngle, 'the hand to freeze on the player’s clock');
  await delay(2300);
  assert.deepEqual((await state(host)).nomination.ballots, paused.ballots);
  assert.equal(await pausedAngle(), angle);
  if (process.env.BROWSER_ARTIFACTS) await screenshot(hostPage, 'clocktower-vote-paused.jpg');
  const restorePolling = await holdRoomPolling(hostPage);
  let voted;
  try {
    await hostPage.click('Resume voting');
    assert.ok(await adaPage.evaluate(() => {
      const dial = document.querySelector('.square-vote-hub').getBoundingClientRect();
      const panel = document.querySelector('.town-board').getBoundingClientRect();
      return Math.abs(dial.left + dial.width / 2 - panel.left - panel.width / 2) < 5;
    }), 'The ballot controls are centred on the Town Square board');
    if (process.env.BROWSER_ARTIFACTS) {
      await eventually(() => adaPage.evaluate(() => Boolean(document.querySelector('.square-vote-hub[data-stage="voting"]:not([data-paused])'))),
        'the player clock to resume for the active vote capture');
      await screenshot(adaPage, 'clocktower-voting-clock.jpg');
    }
    voted = await eventually(async () => {
      const game = await state(host);
      return !game.nomination && game.ballotHistory.at(-1) ? game : null;
    }, 'the full sweep', 25_000);
    assert.ok(await hostPage.evaluate(() => Boolean(document.querySelector('.square-vote-hub[data-stage="voting"]:not([hidden])'))),
      'The Storyteller still sees the active ballot after the server finishes it');
    await hostPage.click('Reset count');
    await eventually(() => hostPage.evaluate(() =>
      document.querySelector('.square-vote-controls .vote-control-feedback')?.textContent === 'That vote is no longer active.'
        && !document.querySelector('.room-notice')?.textContent),
    'the stale Reset count error to appear in the Storyteller ballot controls');
    await hostPage.click('Begin night');
    await eventually(() => hostPage.evaluate(name => {
      const dialog = document.querySelector('dialog[open]');
      return dialog?.querySelector('h2')?.textContent === 'Resolve the day and begin night'
        && dialog.querySelector('p')?.textContent === name + ' is on the block with 4 votes.';
    }, cara.name), 'execution confirmation with the completed ballot result');
    assert.ok(await hostPage.evaluate(() => Array.from(document.querySelectorAll('.room-tabs button')).some(tab =>
      tab.textContent === 'Town Square' && tab.getAttribute('aria-pressed') === 'true')),
    'The confirmation opens from Town Square');
    await clickInDialog(hostPage, 'Cancel');
  } finally {
    await restorePolling();
  }
  assert.equal(voted.ballotHistory.at(-1).votes, 4);
  await eventually(() => finnPage.evaluate(() => document.querySelector('.room-ballot-notice').hidden),
    'the vote notice to clear after the count');
  await finnPage.click('Town Square');
  assert.equal(voted.block.playerId, cara.id);
  assert.equal((await state(ben)).you.deadVote, false);
  const playerResult = await state(ben);
  assert.deepEqual(playerResult.ballotHistory, []);
  assert.equal(playerResult.latestBallot.votes, 4);
  assert.equal(playerResult.latestBallot.ballots, undefined);
  await eventually(() => adaPage.evaluate(name => {
    const result = name + ' is on the block with 4 votes.';
    return document.querySelector('.square-vote-hub[data-stage="result"] .vote-hand-note')?.textContent === result
      && document.querySelector('.square-vote-block')?.textContent === result;
  }, cara.name), 'the completed ballot and execution block to agree');
  assert.ok(await adaPage.evaluate(() => {
    const camera = document.querySelector('.seat-storyteller .seat-token');
    return camera === window.testVoteCamera && camera.querySelector('video') === window.testVoteVideo;
  }), 'The same camera tile and video survive the nomination and tally');
  assert.ok(await adaPage.evaluate(() => document.querySelector('.room-tabs button[aria-pressed="true"]')?.textContent === 'Town Square'));
  await eventually(() => benPage.evaluate(() => Boolean(document.querySelector('.seat.dead .seat-shroud-spent'))),
    'the spent ghost vote cutout');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(benPage, 'clocktower-ghost-vote-spent.jpg');

  await fill(hostPage, 'Nominator', ada.id);
  await fill(hostPage, 'Nominee', drew.id);
  await hostPage.click('Start nomination');
  await eventually(() => hostPage.evaluate(() => {
    const feedback = document.querySelector('.square-vote-controls .nomination-feedback');
    return feedback?.textContent === 'That player has already nominated today.' && feedback.getClientRects().length > 0
      && feedback.previousElementSibling?.textContent === 'Start nomination'
      && !document.querySelector('.room-notice')?.textContent;
  }), 'the duplicate-nominator error next to Start nomination, with no header notice');
  assert.ok(!(await state(host)).nomination);
  await fill(hostPage, 'Nominator', eli.id);
  await eventually(() => hostPage.evaluate(() =>
    document.querySelector('.square-vote-controls .nomination-feedback')?.textContent === ''),
  'nomination feedback to clear when selecting a different nominator');
  await hostPage.click('Start nomination');
  await eventually(async () => {
    const { nomination } = await state(host);
    return nomination?.stage === 'defence' && nomination.nominatorId === eli.id && nomination.nomineeId === drew.id;
  }, 'the corrected nomination to start');
  await hostPage.click('Cancel nomination');
  await eventually(async () => !(await state(host)).nomination, 'the corrected nomination to close');

  console.log('Voting test passed: Storyteller nomination, stationary start and pause, clockwise order, ghost vote spend, and Begin night with a stale ballot view.');
  console.log('Nomination feedback passed: duplicate-nominator errors stay beside Start nomination and clear after correction.');
  return voted.block;
}

async function verifyExile(hostPage, players, pages, block) {
  const [ada, ben, cara, , , finn] = players;
  const [adaPage, benPage, caraPage, , , finnPage, giaPage] = pages;
  await act(host, 'alive', { playerId: finn.id, alive: false });
  const late = await join('Ivy');
  const latePage = await openPage(late);
  assert.equal((await state(late)).you.kind, 'spectator');
  await latePage.click('Request to travel in');
  await fill(latePage, 'Traveller character', 'gunslinger');
  await latePage.click('Request seat');
  await eventually(async () => (await state(host)).members.find(member => member.id === late.id)?.travellerRequest === 'gunslinger',
    'the private Traveller request');
  assert.equal((await state(ada)).members.find(member => member.id === late.id), undefined);
  await hostPage.click('Grimoire');
  await fill(hostPage, 'Spectator', late.id);
  await fill(hostPage, 'Traveller character', 'gunslinger');
  await fill(hostPage, 'Private alignment', 'evil');
  await hostPage.click('Seat Traveller');
  const lateState = await eventually(async () => {
    const game = await state(late);
    return game.you.kind === 'player' ? game : null;
  }, 'the approved Traveller seat');
  assert.equal(lateState.you.roleId, 'gunslinger');
  assert.equal(lateState.you.alignment, 'evil');
  const publicTraveller = (await state(ada)).members.find(member => member.id === late.id);
  assert.equal(publicTraveller.roleId, 'gunslinger');
  assert.equal(publicTraveller.alignment, undefined);
  await benPage.click('Town Square');
  await openDisclosure(benPage, 'Traveller exile');
  await fill(benPage, 'Traveller', late.id);
  await benPage.click('Call for exile');
  const called = await eventually(async () => {
    const current = (await state(host)).nomination;
    return current?.kind === 'exile' ? current : null;
  }, 'the exile call');
  assert.equal(called.threshold, 5);
  assert.equal(called.nominatorId, ben.id);
  await hostPage.click('Town Square');
  await waitText(hostPage, 'Ben calls to exile Ivy');
  await fill(hostPage, 'Seconds per seat', 1);
  await hostPage.click('Start voting');
  await Promise.all([adaPage, benPage, caraPage, finnPage, giaPage].map(page => page.click('Support exile')));
  await eventually(async () => (await state(host)).nomination?.ballots.length > 0, 'the first exile seat to count');
  if (process.env.BROWSER_ARTIFACTS) await screenshot(benPage, 'clocktower-traveller-exile.jpg');
  await hostPage.click('Confirm exile and death');
  const result = await eventually(async () => {
    const game = await state(host);
    return game.ballotHistory.at(-1)?.kind === 'exile' ? game : null;
  }, 'confirmed exile');
  assert.equal(result.ballotHistory.at(-1).votes, 5);
  assert.equal(result.ballotHistory.at(-1).exileOutcome, 'died');
  assert.equal(result.members.find(member => member.id === late.id).alive, false);
  assert.deepEqual(result.block, block);
  assert.equal(result.lastExecution, null);
  assert.equal((await state(ben)).you.deadVote, false);
  assert.equal((await state(finn)).you.deadVote, true);
  console.log('Traveller test passed: late seating, public character, private alignment, exile supported by both kinds of ghosts, unchanged execution block.');
}

async function verifyScapegoat(hostPage, players) {
  const cara = players[2];
  const substitute = await join('Jules');
  await act(host, 'seatTraveller', { playerId: substitute.id, roleId: 'scapegoat', alignment: 'good' });
  await hostPage.click('Town Square');
  await eventually(() => hostPage.evaluate(() => Array.from(document.querySelectorAll('.seat-name')).some(name =>
    name.textContent === 'Jules')), 'the Scapegoat to appear in the Storyteller’s seating');
  await hostPage.click('Begin night');
  await waitText(hostPage, 'Resolve the day and begin night');
  await fill(hostPage, 'Scapegoat substitute', substitute.id);
  await hostPage.click('Execute and begin night');
  const after = await eventually(async () => {
    const game = await state(host);
    return game.phase === 'night' ? game : null;
  }, 'night to start with the recorded execution');
  assert.equal(after.lastExecution.playerId, substitute.id);
  assert.equal(after.lastExecution.died, true);
  assert.equal(after.members.find(member => member.id === cara.id).alive, true);
  assert.equal(after.members.find(member => member.id === substitute.id).alive, false);
  console.log('Day resolution test passed: Begin night recorded a Scapegoat substitution and preserved the original nominee.');
}

async function verifySecretWeightedVote(hostPage, players, pages) {
  const [ada, ben, , , , finn, , hal] = players;
  const [adaPage, benPage, , , , finnPage] = pages;
  await hostPage.click('Night order');
  await fill(hostPage, 'Night contact', ben.id);
  assert.equal(await hostPage.evaluate(() => document.getElementById('night-prompt-text')?.value), '',
    'An unsent prompt cannot carry into a later night');
  await hostPage.click('Town Square');
  const secondNightPrompt = 'A second-night message for the Fortune Teller.';
  const { nightPrompts } = await sendNightPrompt({ playerId: ada.id, text: secondNightPrompt });
  const prompt = nightPrompts.find(({ text }) => text === secondNightPrompt);
  await act(ada, 'answerNightPrompt', { promptId: prompt.id, playerIds: [] });
  await hostPage.click('Begin day');
  await waitText(hostPage, 'Day 2');
  await verifyDawn(adaPage, ada, 2, 'Nobody died overnight.');
  await verifyNightHistorySelection(hostPage, adaPage, secondNightPrompt);
  await hostPage.click('Recall and open nominations');
  await fill(hostPage, 'Nominator', ada.id);
  await fill(hostPage, 'Nominee', hal.id);
  await hostPage.click('Start nomination');
  await hostPage.click('Vote options');
  await hostPage.evaluate(() => {
    const label = Array.from(document.querySelectorAll('label.check')).find(label => label.textContent.trim() === 'Secret ballot');
    label.querySelector('input').click();
  });
  await openDisclosure(hostPage, 'Vote weights');
  await fill(hostPage, 'Vote weight for Ada', 3);
  await clickInDialog(hostPage, 'Save vote options');
  await fill(hostPage, 'Seconds per seat', 1);
  await hostPage.click('Start voting');
  await Promise.all([adaPage, finnPage].map(page => page.click('Raise hand')));
  const active = await state(ben);
  assert.equal(active.nomination.secret, true);
  assert.equal(active.nomination.votes, undefined);
  assert.equal(active.nomination.ballots, undefined);
  assert.equal(active.nomination.clock.raisedHands, undefined);
  await waitText(benPage, 'Secret ballot');
  assert.ok(await benPage.evaluate(name => Array.from(document.querySelectorAll('.seat-vote-mark:not([hidden])'))
    .filter(mark => mark.dataset.state !== 'waiting')
    .every(mark => mark.getAttribute('aria-label')?.startsWith(name + ' · ')), ben.name),
  'The player board never shows other players’ secret hand states');
  if (process.env.BROWSER_ARTIFACTS) {
    await waitText(adaPage, 'Secret ballot');
    await screenshot(adaPage, 'clocktower-secret-vote-player.jpg');
    await eventually(() => hostPage.evaluate(() => Array.from(document.querySelectorAll('.seat-vote-mark[data-state="yes"]'))
      .some(mark => mark.textContent === '+3')), 'the Storyteller’s weighted vote');
    await screenshot(hostPage, 'clocktower-secret-vote-storyteller.jpg');
  }
  const hostResult = await eventually(async () => {
    const game = await state(host);
    return !game.nomination && game.ballotHistory.at(-1)?.secret ? game : null;
  }, 'the secret ballot to finish', 20_000);
  assert.equal(hostResult.ballotHistory.at(-1).votes, 4);
  assert.equal(hostResult.block.playerId, hal.id);
  const playerResult = await state(ben);
  assert.deepEqual(playerResult.ballotHistory, []);
  assert.equal(playerResult.latestBallot.secret, true);
  assert.equal(playerResult.latestBallot.votes, undefined);
  assert.equal(playerResult.latestBallot.ballots, undefined);
  assert.equal(playerResult.block, null);
  assert.equal(playerResult.members.find(member => member.id === finn.id).deadVote, true);
  console.log('Secret ballot test passed: weights counted, and the tally, block, and ghost vote stayed private.');
}

async function verifyNightHistorySelection(hostPage, adaPage, secondNightPrompt) {
  const viewers = [hostPage, adaPage];
  const expectNight = (page, night, visibleText, hiddenText) => eventually(() => page.evaluate((night, visibleText, hiddenText) => {
    const panel = document.querySelector('.night-history');
    if (!panel) return false;
    const options = [...panel.querySelectorAll('button[data-history-night]')];
    const records = panel.querySelectorAll('.night-history-entries');
    return options.length === 2 && options.every(option =>
      option.textContent.trim() === 'Night ' + option.dataset.historyNight
      && option.getAttribute('aria-pressed') === String(option.dataset.historyNight === night))
      && records.length === 1 && records[0].getAttribute('aria-label') === 'Night ' + night
      && records[0].innerText.includes(visibleText) && !records[0].innerText.includes(hiddenText);
  }, night, visibleText, hiddenText), 'Night ' + night + ' to be selected with its own recorded messages');
  await Promise.all(viewers.map(async page => {
    await page.click('Night History');
    await expectNight(page, '2', secondNightPrompt, choicePrompt);
    await page.click('Night 1');
    await expectNight(page, '1', choicePrompt, secondNightPrompt);
  }));
  if (process.env.NIGHT_HISTORY_ARTIFACTS) {
    const directory = process.env.NIGHT_HISTORY_ARTIFACTS;
    await mkdir(directory, { recursive: true });
    await Promise.all([
      hostPage.fullPageScreenshot(resolve(directory, 'night-history-storyteller.png')),
      adaPage.fullPageScreenshot(resolve(directory, 'night-history-player.png')),
    ]);
  }
  await Promise.all(viewers.map(async page => {
    await page.click('Night 2');
    await expectNight(page, '2', secondNightPrompt, choicePrompt);
    await page.click('Town Square');
  }));
  console.log('Night History selector passed: both views switch between two archived nights.');
}

async function verifyWinnerAndReveal(hostPage, players, pages) {
  const [ada, , , , , finn, , hal] = players;
  await hostPage.click('Town Square');
  await hostPage.click('End game');
  await clickInDialog(hostPage, 'Good wins');
  await waitText(pages[0], 'Good wins');
  const ended = await state(ada);
  assert.equal(ended.winner, 'good');
  assert.equal(ended.rolesRevealed, false);
  assert.equal(ended.members.find(member => member.id === finn.id).roleId, undefined);
  await hostPage.click('Reveal roles');
  await fill(hostPage, 'Seat to reveal', finn.id);
  await clickInDialog(hostPage, 'Reveal selected seat');
  await eventually(async () => (await state(ada)).revealedSeatIds?.includes(finn.id), 'one public seat at the staged reveal');
  const partial = await state(ada);
  assert.equal(partial.rolesRevealed, false);
  assert.equal(partial.members.find(member => member.id === finn.id).roleId, 'drunk');
  assert.equal(partial.members.find(member => member.id === hal.id).roleId, undefined);
  await clickInDialog(hostPage, 'Cancel');
  assert.deepEqual((await state(ada)).revealedSeatIds, [finn.id]);
  await hostPage.click('Reveal roles');
  await clickInDialog(hostPage, 'Reveal all');
  const revealed = await eventually(async () => {
    const game = await state(ada);
    return game.rolesRevealed ? game : null;
  }, 'the explicit end-game role reveal');
  assert.equal(revealed.members.find(member => member.id === finn.id).roleId, 'drunk');
  assert.equal(revealed.bluffs, undefined);
  assert.equal(await pages[0].hasButton('Bluffs'), false);
  assert.deepEqual((await state(hal)).bluffs, [{ playerId: hal.id, roleIds: bluffIds }]);
  if (process.env.BROWSER_ARTIFACTS) {
    await pages[0].click('Town Square');
    await screenshot(pages[0], 'clocktower-result.jpg');
  }
  if (process.env.PARITY_ARTIFACTS) {
    await mkdir(process.env.PARITY_ARTIFACTS, { recursive: true });
    await pages[0].fullPageScreenshot(resolve(process.env.PARITY_ARTIFACTS, 'checkpoint-2-role-reveal.png'));
  }
  console.log('Game result test passed: Good wins appeared before the explicit role reveal, and bluffs stayed private.');
}

try {
  const created = await api('/api/rooms', { method: 'POST', body: { hostName }, status: 201 });
  host = memberSession(created, hostName);
  code = created.room.code;
  endpoint = '/api/rooms/' + code;
  const players = [];
  for (let i = 0; i < 4; i++) players.push(await joinAssignedPlayer(i));
  const hostPage = await openPage(host);
  assert.ok(await hostPage.evaluate(() => Array.from(document.querySelectorAll('p')).some(message =>
    message.textContent === 'Seat at least 5 players before starting.')));
  assert.deepEqual(await hostPage.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    return ['Start first night', 'Begin day'].map(label => buttons.find(button => button.textContent === label)?.disabled);
  }), [true, true]);
  players.push(await joinAssignedPlayer(4));
  await eventually(() => hostPage.hasButton('Start first night'), 'starting with five assigned players');
  for (let i = players.length; i < names.length; i++) players.push(await joinAssignedPlayer(i));
  const pages = await Promise.all(players.map(openPage));
  await verifyRoomActionFeedback(hostPage);
  await verifyLockedResume(players, pages);
  await verifyVoiceSetup(pages[0]);
  await verifyPlayerNotes(players, pages);
  await verifyNight(hostPage, players, pages);
  await verifyRoomChat(hostPage, players, pages);
  const block = await verifyVoting(hostPage, players, pages);
  await verifyExile(hostPage, players, pages, block);
  await verifyScapegoat(hostPage, players);
  await verifySecretWeightedVote(hostPage, players, pages);
  await announce(hostPage, 'The Storyteller is ready to reveal the game.');
  await sortChat(pages[0], 'Town Square');
  await expectAnnouncement(pages[0], 'The Storyteller is ready to reveal the game.');
  assert.equal((await state(players[0])).chat.at(-1).kind, 'announcement');
  await sortChat(pages[0], 'All chat');
  await verifyWinnerAndReveal(hostPage, players, pages);
  await hostPage.click('Clear Grimoire');
  await clickInDialog(hostPage, 'Clear Grimoire');
  await waitText(pages[0], 'Pre-Game');
  await waitText(pages[7], 'Pre-Game');
  assert.equal((await state(players[0])).winner, null);
  assert.ok((await state(players[0])).chat.some(entry => entry.kind === 'announcement'));
  assert.equal((await state(players[7])).bluffs, undefined);
  assert.equal(await pages[7].hasButton('Bluffs'), false);
  await pages[0].click('Town Square');
  await clickAccessible(pages[0], 'Add notes for Ben');
  assert.equal(await pages[0].evaluate(() => document.querySelector('dialog[open] textarea')?.value), '');
  assert.deepEqual(browser.errors, []);
} catch (error) {
  await Promise.allSettled(Array.from(openPages, ([name, page]) => screenshot(page, 'failure-' + name + '.jpg')));
  throw error;
} finally {
  if (host) await api(endpoint, { method: 'DELETE', member: host, status: 204 }).catch(() => {});
  await browser.close();
}
