import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyAction, authenticate, createRoom, joinRoom } from '../lib/rooms.mjs';
import { getDefaultScript } from '../lib/scripts.mjs';
import { createApp } from '../server.mjs';
import { browserQa, eventually } from './browser.mjs';

delete process.env.LIVEKIT_URL;
delete process.env.LIVEKIT_API_KEY;
delete process.env.LIVEKIT_API_SECRET;

function seed() {
  const { room, token: owner } = createRoom({ hostName: 'Rowan', script: getDefaultScript(), manualSeating: true });
  const host = authenticate(room, owner);
  const seats = [['Ada', 'chef'], ['Ben', 'empath'], ['Cara', 'monk'], ['Drew', 'poisoner'], ['Eli', 'imp']];
  const players = seats.map(([name, roleId]) => {
    const { token } = joinRoom(room, { name });
    const player = authenticate(room, token);
    applyAction(room, host, { type: 'addSeat' });
    applyAction(room, player, { type: 'sit', seatId: room.seatSlots.at(-1).id });
    applyAction(room, host, { type: 'assign', playerId: player.id, roleId });
    return { token, id: player.id };
  });
  const { token: guest } = joinRoom(room, { name: 'Ivy', spectator: true });
  return { room, owner, players, guest };
}

const waitText = (page, text) => eventually(async () => (await page.text()).includes(text), text);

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

async function clickLabel(page, label) {
  await eventually(() => page.evaluate(label => {
    const target = [...document.querySelectorAll('button[aria-label]')].find(button =>
      button.getAttribute('aria-label') === label && !button.disabled && button.getClientRects().length);
    if (!target) return false;
    target.click();
    return true;
  }, label), label);
}

async function confirm(page, label) {
  await eventually(() => page.evaluate(label => {
    const dialog = document.querySelector('dialog[open]:focus-within') ?? document.querySelector('dialog[open]');
    const target = [...(dialog?.querySelectorAll('button') ?? [])].find(button =>
      button.textContent === label && !button.disabled && button.getClientRects().length);
    if (!target) return false;
    target.click();
    return true;
  }, label), label + ' in the dialog');
}

async function fill(page, selector, value) {
  await eventually(() => page.evaluate((selector, value) => {
    const field = document.querySelector(selector);
    if (!field || field.disabled || !field.getClientRects().length) return false;
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, selector, value), selector);
}

async function key(page, key, windowsVirtualKeyCode, code = key) {
  const options = { key, code, windowsVirtualKeyCode };
  await page.send('Input.dispatchKeyEvent', { ...options, type: 'keyDown', ...(key === 'Enter' && { text: '\r' }) });
  await page.send('Input.dispatchKeyEvent', { ...options, type: 'keyUp' });
}

async function checkClipboard(page, code, invite) {
  // Exercise both button outcomes without writing to the machine clipboard.
  await page.evaluate(() => {
    window.copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      async writeText(text) { window.copied.push(text); },
    } });
  });
  await page.click('Copy code');
  await waitText(page, 'Room code copied.');
  await page.click('Copy invite');
  await waitText(page, 'Invite link copied.');
  assert.deepEqual(await page.evaluate(() => window.copied), [code, invite]);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException('Clipboard unavailable', 'NotAllowedError'); };
  });
  await page.click('Copy code');
  await waitText(page, 'Share this room code: ' + code);
  await page.click('Copy invite');
  await waitText(page, 'Share this invite link: ' + invite);
}

const menuSettings = ['Display settings', 'Voice settings', 'Keyboard shortcuts'];
const menuCommands = page => page.evaluate(() => [...document.querySelectorAll('.room-settings-dialog[open] .room-settings-actions button')]
  .filter(button => button.getClientRects().length).map(button => button.textContent.trim()));

async function assertMenu(page, options) {
  assert.deepEqual(await menuCommands(page), [], 'The Settings dialog starts closed.');
  await page.click('Settings');
  assert.deepEqual(await menuCommands(page), options);
  await confirm(page, 'Close');
  assert.deepEqual(await menuCommands(page), []);
  await menuFocus(page);
}

async function chooseMenu(page, label) {
  await page.click('Settings');
  await page.click(label);
  assert.deepEqual(await menuCommands(page), [], 'Choosing ' + label + ' closes Settings.');
}

const menuFocus = page => eventually(() => page.evaluate(() =>
  document.activeElement === document.querySelector('.room-settings-toggle')), 'focus to return to the Settings button');

const submenuFocus = (page, label) => eventually(() => page.evaluate(label => {
  const open = [...document.querySelectorAll('dialog[open]')];
  return open.length === 1 && open[0].matches('.room-settings-dialog:modal')
    && open[0].contains(document.activeElement) && document.activeElement.textContent === label;
}, label), 'Settings to reopen with focus on ' + label);

async function returnFromSubmenu(page, action, label) {
  const state = await page.evaluate(action => {
    const active = document.querySelector('dialog:modal');
    if (action === 'Escape') {
      const cancel = new Event('cancel', { cancelable: true });
      if (active.dispatchEvent(cancel)) throw new Error('The submenu must handle Escape directly.');
    } else {
      const button = [...active.querySelectorAll('button')].find(button => button.textContent === action);
      button.click();
    }
    // Observe the handoff before the browser can paint a frame or dispatch a queued close event.
    return {
      modals: [...document.querySelectorAll('dialog:modal')].map(dialog => dialog.querySelector('h2').textContent),
      focus: document.activeElement.textContent,
    };
  }, action);
  assert.deepEqual(state, { modals: ['Settings'], focus: label });
}

async function checkShortcuts(page, voteKey, pushKey, pushToTalk) {
  const shortcuts = await page.evaluate(() => {
    const dialog = document.querySelector('dialog:modal');
    const actions = Object.fromEntries([...dialog.querySelectorAll('dt')].map(term => {
      const value = term.nextElementSibling;
      return [term.textContent.trim(), {
        keys: [...value.querySelectorAll('kbd')].map(key => key.textContent.trim()),
        off: [...value.children].some(child => child.textContent.trim() === 'Off'),
      }];
    }));
    return { title: dialog.querySelector('h2').textContent, actions };
  });
  assert.equal(shortcuts.title, 'Keyboard shortcuts');
  assert.deepEqual(shortcuts.actions['Raise or lower voting hand'], { keys: [voteKey], off: false });
  assert.deepEqual(shortcuts.actions['Hold to talk'], { keys: [pushKey], off: !pushToTalk });
  assert.deepEqual(shortcuts.actions['Send chat message'].keys, ['Enter']);
  assert.deepEqual(shortcuts.actions['New line in chat'].keys, ['Shift', 'Enter']);
}

async function openShortcutSettings(page) {
  await page.click('Voice settings');
  const isOpen = await page.evaluate(() => [...document.querySelectorAll('#room-voice-settings summary')]
    .find(summary => summary.textContent.trim() === 'Shortcuts and sounds').parentElement.open);
  if (!isOpen) await page.click('Shortcuts and sounds');
}

async function beginShortcutCapture(page, name) {
  await page.evaluate(name => {
    document.querySelector('#room-voice-settings button[name="' + name + '"]').focus();
  }, name);
  await key(page, 'Enter', 13);
  assert.equal(await shortcutName(page, name), 'Press a key…');
}

const shortcutName = (page, name) => page.evaluate(name =>
  document.querySelector('#room-voice-settings button[name="' + name + '"]').textContent.trim(), name);

async function captureShortcut(page, name, character) {
  const code = (/^[0-9]$/.test(character) ? 'Digit' : 'Key') + character;
  await beginShortcutCapture(page, name);
  await key(page, character.toLowerCase(), character.charCodeAt(0), code);
  assert.equal(await shortcutName(page, name), character);
}

async function checkDisplay(page, roomUrl) {
  const expected = { stacking: 'never', tiles: false, camera: 0.8, character: 1.08, reminder: 0.8,
    duplicates: true, reference: true, scrollRoomNames: 'auto', favorites: ['Remember the old preference'] };
  await page.evaluate(legacy => localStorage.setItem('clocktower.display', JSON.stringify(legacy)),
    { ...expected, locked: true, comms: true });
  await page.goto(roomUrl);
  await eventually(() => page.hasButton('Settings'), 'restored display settings');
  const visiblePanels = () => page.evaluate(() => Object.fromEntries([
    ['chat', '.room-comms .chat'], ['voice', '.room-comms .voice'], ['reference', '.room-reference'],
  ].map(([name, selector]) => {
    const panel = document.querySelector(selector);
    return [name, panel.getClientRects().length > 0];
  })));
  assert.deepEqual(await visiblePanels(), { chat: true, voice: true, reference: false });
  assert.equal(await page.hasButton('Hide chat'), false);
  assert.equal(await page.hasButton('Show chat'), false);
  assert.deepEqual(await page.evaluate(() => {
    const view = document.querySelector('.room-view');
    return [view.hasAttribute('data-token-only'), view.hasAttribute('data-reminder-unstacked'),
      ...['camera', 'character', 'reminder'].map(name => view.style.getPropertyValue('--' + name + '-scale'))];
  }), [true, true, '0.8', '1.08', '0.8']);

  await chooseMenu(page, 'Show character sheet');
  await menuFocus(page);
  assert.deepEqual(await visiblePanels(), { chat: true, voice: true, reference: true });
  await page.goto(roomUrl);
  await eventually(() => page.hasButton('Settings'), 'the room to load after showing the character sheet');
  assert.deepEqual(await visiblePanels(), { chat: true, voice: true, reference: true });
  await chooseMenu(page, 'Hide character sheet');
  await menuFocus(page);
  await page.goto(roomUrl);
  await eventually(() => page.hasButton('Settings'), 'the room to load after hiding the character sheet');
  assert.deepEqual(await visiblePanels(), { chat: true, voice: true, reference: false });

  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('clocktower.display')));
  assert.deepEqual(saved, expected, 'Saving reference migrates old drawer keys and preserves the other preferences.');
  await chooseMenu(page, 'Display settings');
  assert.equal(await page.evaluate(() => document.querySelector('dialog[open] h2')?.textContent), 'Display settings');
  assert.deepEqual(await page.evaluate(() => {
    const fields = [...document.querySelectorAll('dialog[open] input[type=checkbox]')];
    return Object.fromEntries(fields.map(field => [field.parentElement.textContent.trim(), field.checked]));
  }), { 'Show camera tiles': false, 'Allow duplicate presets in my private notes': true });
  await fill(page, 'dialog[open] select[name=stacking]', 'auto');
  await returnFromSubmenu(page, 'Cancel', 'Display settings');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('clocktower.display'))), saved);
  await page.click('Display settings');
  await fill(page, 'dialog[open] select[name=stacking]', 'auto');
  await key(page, 'Escape', 27);
  await submenuFocus(page, 'Display settings');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('clocktower.display'))), saved);
  await page.click('Display settings');
  await returnFromSubmenu(page, 'Escape', 'Display settings');
  await page.click('Display settings');
  for (const name of ['camera', 'character', 'reminder']) await fill(page, 'dialog[open] select[name=' + name + ']', '1');
  await fill(page, 'dialog[open] select[name=stacking]', 'always');
  await page.evaluate(() => {
    for (const checkbox of document.querySelectorAll('dialog[open] input[type=checkbox]')) checkbox.click();
  });
  await returnFromSubmenu(page, 'Save display settings', 'Display settings');
  await page.click('Show character sheet');
  assert.deepEqual(await visiblePanels(), { chat: true, voice: true, reference: true });
  assert.equal(await page.evaluate(() => document.querySelector('.room-view').hasAttribute('data-reminder-unstacked')), false);
  await page.click('View Full Script');
  assert.equal(await page.evaluate(() => {
    const card = document.querySelector('.script-card');
    const title = card.querySelector('summary strong').getBoundingClientRect();
    const count = card.querySelector('summary .tag:last-child').getBoundingClientRect();
    const zoom = card.querySelector('.script-card-zoom').getBoundingClientRect();
    const centre = box => box.top + box.height / 2;
    const style = getComputedStyle(card);
    const contentEnd = card.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
    return title.right < count.left && count.right < zoom.left
      && Math.abs(contentEnd - zoom.right) < 2
      && Math.abs(centre(title) - centre(count)) < 2 && Math.abs(centre(count) - centre(zoom)) < 2;
  }), true, 'The text size control is right-aligned on the title row.');
  await page.click('Larger text');
  assert.ok(await page.evaluate(() => Boolean(document.querySelector('.script-reference-large[open]'))));
  await page.click('Larger text');
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('.script-reference-large'))), false);
  await page.click('Close Full Script');
  assert.equal(await page.evaluate(() => document.querySelector('.room-tabs [aria-pressed=true]').textContent), 'Town Square');
}

async function checkNotes(page) {
  const fields = () => page.evaluate(() => [...document.querySelectorAll('dialog[open] select, dialog[open] textarea')]
    .map(field => field.value));
  const selectedGuess = () => page.evaluate(() =>
    document.querySelector('dialog[open] .seat-character-option[aria-pressed="true"]')?.lastElementChild.textContent);
  await clickLabel(page, 'Add notes for Ben');
  await fill(page, 'dialog[open] select[name=claim]', 'washerwoman');
  await fill(page, 'dialog[open] select[name=suspect]', 'librarian');
  await fill(page, 'dialog[open] textarea[name=note]', 'A private observation.');
  await confirm(page, 'Save notes');
  await clickLabel(page, 'Edit private guess for Ben');
  assert.equal(await selectedGuess(), 'Librarian');
  await confirm(page, 'Clear guess');

  await clickLabel(page, 'Edit notes for Ben');
  assert.deepEqual(await fields(), ['washerwoman', '', 'A private observation.']);
  await confirm(page, 'Cancel');
  const claimOnly = () => page.evaluate(() =>
    document.querySelector('[aria-label="Add private guess for Ben"]')?.getAttribute('aria-description'));
  assert.equal(await claimOnly(), 'Claimed character: Washerwoman');
  await clickLabel(page, 'Add private guess for Ben');
  assert.equal(await selectedGuess(), undefined);
  assert.equal(await page.hasButton('Clear guess'), false);
  await confirm(page, 'Monk');

  await clickLabel(page, 'Edit notes for Ben');
  assert.deepEqual(await fields(), ['washerwoman', 'monk', 'A private observation.']);
  await confirm(page, 'Clear notes');
  await clickLabel(page, 'Add notes for Ben');
  assert.equal(await page.hasButton('Clear notes'), false);
  await confirm(page, 'Cancel');
}

const directory = await mkdtemp(join(tmpdir(), 'clocktower-room-controls-'));
let app;
let browser;
try {
  const { room, owner, players, guest } = seed();
  await writeFile(join(directory, 'rooms.json'), JSON.stringify({ version: 1, rooms: [room] }));
  app = createApp({ dataDir: directory, hostGamePassword: '', requireHostGamePassword: false });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  const endpoint = '/api/rooms/' + room.code;
  const roomUrl = origin + '/room/' + room.code;
  browser = await browserQa();
  async function open(token) {
    const page = await browser.page();
    await page.send('Network.setCookie', { name: 'clocktower_room_' + room.code, value: token,
      url: origin + endpoint, path: endpoint, httpOnly: true, sameSite: 'Strict' });
    await page.goto(roomUrl);
    await eventually(() => page.hasButton('Town Square'), 'Town Square to load');
    return page;
  }
  async function waitRoom(page, check, label) {
    return eventually(async () => {
      const view = await page.evaluate(async endpoint => (await (await fetch(endpoint)).json()).room, endpoint);
      return view && check(view) && view;
    }, label);
  }
  const [host, player, spectator] = await Promise.all([owner, players[0].token, guest].map(open));
  await player.evaluate(() => {
    window.firstSeatTile = [...document.querySelectorAll('.seats > .seat:first-child :is(.seat-token, .seat-name)')];
  });
  await spectator.evaluate(() => document.querySelector('button[data-channel="library"]').click());
  const lobbyMembers = page => page.evaluate(async endpoint => (await (await fetch(endpoint)).json()).room.members, endpoint);
  await eventually(async () => !(await lobbyMembers(player)).some(({ name }) => name === 'Ivy'),
    'the spectator to leave the player’s lobby voice roster');
  await eventually(() => player.evaluate(() => !document.querySelector('#voice-occupants-town-square')?.textContent.includes('Ivy')),
    'the voice directory to reflect the spectator leaving');
  assert.ok(await player.evaluate(() => window.firstSeatTile.every(element => element.isConnected)),
    'Moving a spectator out of lobby voice keeps the name and webcam tile mounted.');
  await spectator.evaluate(() => document.querySelector('button[data-channel="town-square"]').click());
  await eventually(() => player.evaluate(() => document.querySelector('#voice-occupants-town-square')?.textContent.includes('Ivy')),
    'the voice directory to reflect the spectator returning');
  assert.ok(await player.evaluate(() => window.firstSeatTile.every(element => element.isConnected)),
    'Returning a spectator to lobby voice keeps the name and webcam tile mounted.');
  await host.send('Page.bringToFront');
  await checkClipboard(host, room.code, origin + '/join?code=' + room.code);
  for (const page of [host, player, spectator]) {
    assert.equal(await page.hasButton('Settings'), true);
    for (const label of ['Main Menu', 'Display', ...menuSettings, 'Room members',
      'Hide reference', 'Show reference', 'Hide character sheet', 'Show character sheet']) {
      assert.equal(await page.hasButton(label), false, label + ' must not be a standalone control.');
    }
  }
  await host.evaluate(() => document.querySelector('.room-settings-toggle').focus());
  await key(host, 'Enter', 13);
  await eventually(() => host.hasButton('Room members'), 'keyboard to open Settings');
  const modal = await host.evaluate(() => {
    const dialog = document.querySelector('.room-settings-dialog[open]');
    const { left, top, width, height } = dialog.getBoundingClientRect();
    return { title: dialog.querySelector('h2')?.textContent, modal: dialog.matches(':modal'),
      centered: Math.abs(left + width / 2 - innerWidth / 2) < 2 && Math.abs(top + height / 2 - innerHeight / 2) < 2 };
  });
  assert.deepEqual(modal, { title: 'Settings', modal: true, centered: true });
  assert.deepEqual(await menuCommands(host), [...menuSettings, 'Hide character sheet', 'Room members']);
  await key(host, 'Escape', 27);
  await menuFocus(host);
  assert.deepEqual(await menuCommands(host), []);
  await chooseMenu(host, 'Room members');
  assert.equal(await host.evaluate(() => document.querySelector('.room-users-drawer[open] h2')?.textContent), 'Room members');
  await waitText(host, 'Room owner');
  await key(host, 'Escape', 27);
  await eventually(() => host.evaluate(() => !document.querySelector('.room-users-drawer[open]')
    && document.activeElement === document.querySelector('.room-settings-toggle')), 'Room members to close and restore focus');

  for (const page of [player, spectator]) {
    assert.equal(await page.hasButton('Grimoire'), false);
    assert.equal(await page.hasButton('Close room'), false);
    assert.equal(await page.evaluate(async endpoint => (await fetch(endpoint + '/users')).status, endpoint), 200);
    await chooseMenu(page, 'Room members');
    await waitText(page, 'Room owner');
    assert.equal(await page.evaluate(() => document.querySelectorAll('.room-user button').length), 0);
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('.room-user')]
      .find(row => row.querySelector('strong').textContent.endsWith(' (you)'))?.querySelector('input[type=range]')), null);
    await confirm(page, 'Close');
    await menuFocus(page);
  }
  await assertMenu(player, [...menuSettings, 'Hide character sheet', 'Vacate seat', 'Room members']);
  await assertMenu(spectator, [...menuSettings, 'Hide character sheet', 'Room members']);
  await chooseMenu(player, 'Keyboard shortcuts');
  await checkShortcuts(player, 'Space', 'V', false);
  await returnFromSubmenu(player, 'Back', 'Keyboard shortcuts');
  await openShortcutSettings(player);
  await captureShortcut(player, 'voteKey', '2');
  await beginShortcutCapture(player, 'voteKey');
  await key(player, ' ', 32, 'Space');
  assert.equal(await shortcutName(player, 'voteKey'), 'Space', 'Space binds without activating the button again.');
  await captureShortcut(player, 'voteKey', 'K');
  await captureShortcut(player, 'pushKey', 'B');
  await beginShortcutCapture(player, 'voteKey');
  await key(player, 'Escape', 27);
  assert.equal(await shortcutName(player, 'voteKey'), 'K', 'Escape keeps the previous unsaved key.');
  assert.ok(await player.evaluate(() => document.activeElement.matches('#room-voice-settings button[name=voteKey]')
    && document.querySelector('#room-voice-settings').open), 'Escape ends capture and keeps focus in Voice settings.');
  await player.evaluate(() => {
    const row = [...document.querySelectorAll('#room-voice-settings label.check')]
      .find(label => label.textContent.trim() === 'Use push-to-talk');
    row.querySelector('input').click();
  });
  await confirm(player, 'Save voice settings');
  await submenuFocus(player, 'Voice settings');
  await player.click('Keyboard shortcuts');
  await checkShortcuts(player, 'K', 'B', true);
  await key(player, 'Escape', 27);
  await submenuFocus(player, 'Keyboard shortcuts');

  await openShortcutSettings(player);
  await player.click('Reset shortcuts to defaults');
  assert.equal(await shortcutName(player, 'voteKey'), 'Space');
  assert.equal(await shortcutName(player, 'pushKey'), 'V');
  await returnFromSubmenu(player, 'Cancel', 'Voice settings');
  await player.click('Keyboard shortcuts');
  await checkShortcuts(player, 'K', 'B', true);
  await returnFromSubmenu(player, 'Back', 'Keyboard shortcuts');

  await openShortcutSettings(player);
  await player.click('Reset shortcuts to defaults');
  await confirm(player, 'Save voice settings');
  await submenuFocus(player, 'Voice settings');
  await player.click('Keyboard shortcuts');
  await checkShortcuts(player, 'Space', 'V', true);
  await returnFromSubmenu(player, 'Back', 'Keyboard shortcuts');

  await openShortcutSettings(player);
  await captureShortcut(player, 'voteKey', 'K');
  await captureShortcut(player, 'pushKey', 'B');
  await confirm(player, 'Save voice settings');
  await submenuFocus(player, 'Voice settings');
  await confirm(player, 'Close');
  const secondPlayer = await open(players[1].token);
  await chooseMenu(secondPlayer, 'Keyboard shortcuts');
  await checkShortcuts(secondPlayer, 'Space', 'V', false);
  await secondPlayer.close();

  await chooseMenu(spectator, 'Voice settings');
  assert.equal(await spectator.evaluate(() => document.querySelector('dialog[open] h2')?.textContent), 'Voice settings');
  await returnFromSubmenu(spectator, 'Cancel', 'Voice settings');
  await spectator.click('Voice settings');
  await returnFromSubmenu(spectator, 'Escape', 'Voice settings');
  await spectator.click('Voice settings');
  await key(spectator, 'Escape', 27);
  await submenuFocus(spectator, 'Voice settings');
  await key(spectator, 'Escape', 27);
  await menuFocus(spectator);

  // Model a browser that exposes an output only after the native picker grants access.
  await spectator.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
    let granted = false;
    const output = { kind: 'audiooutput', deviceId: 'qa-headphones', label: 'USB headphones' };
    navigator.mediaDevices.enumerateDevices = async () => granted ? [output] : [];
    navigator.mediaDevices.selectAudioOutput = async () => {
      if (!granted) {
        granted = true;
        return output;
      }
      throw new DOMException('Dismissed', 'NotAllowedError');
    };
  }` });
  await spectator.goto(origin + '/room/' + room.code);
  await chooseMenu(spectator, 'Voice settings');
  const speakerOptions = () => spectator.evaluate(() => [...document.querySelectorAll('[name=audiooutput] option')]
    .map(option => [option.value, option.textContent]));
  assert.deepEqual(await speakerOptions(), [['default', 'System default']]);
  await waitText(spectator, 'Use Choose speaker to give this site access');
  await confirm(spectator, 'Choose speaker…');
  await eventually(() => spectator.evaluate(() => document.querySelector('[name=audiooutput]').value === 'qa-headphones'),
    'the newly authorized output to be selected');
  assert.deepEqual(await speakerOptions(), [['default', 'System default'], ['qa-headphones', 'USB headphones']]);
  await confirm(spectator, 'Choose speaker…');
  await waitText(spectator, 'No speaker selected.');
  assert.equal(await spectator.evaluate(() => document.querySelector('[name=audiooutput]').value), 'qa-headphones');
  const savedSpeaker = () => spectator.evaluate(() =>
    JSON.parse(localStorage.getItem('clocktower.voicePreferences') || '{}').audiooutput);
  assert.equal(await savedSpeaker(), undefined);
  await returnFromSubmenu(spectator, 'Cancel', 'Voice settings');
  await spectator.click('Voice settings');
  assert.equal(await spectator.evaluate(() => document.querySelector('[name=audiooutput]').value), 'default');
  await fill(spectator, '[name=audiooutput]', 'qa-headphones');
  assert.equal(await savedSpeaker(), undefined);
  await confirm(spectator, 'Save voice settings');
  await submenuFocus(spectator, 'Voice settings');
  assert.equal(await savedSpeaker(), 'qa-headphones');
  await spectator.click('Voice settings');
  await fill(spectator, '[name=audiooutput]', 'default');
  await returnFromSubmenu(spectator, 'Escape', 'Voice settings');
  assert.equal(await savedSpeaker(), 'qa-headphones');
  await confirm(spectator, 'Close');

  await host.click('Settings');
  await host.click('Room members');
  await clickLabel(host, 'Invite Ivy as co-Storyteller');
  await waitText(spectator, 'invited you to co-tell this game');
  await clickLabel(host, 'Cancel invitation for Ivy');
  await waitRoom(spectator, view => !view.storytellerInvite, 'invitation cancellation');
  await clickLabel(host, 'Invite Ivy as co-Storyteller');
  await spectator.click('Review invitation');
  await confirm(spectator, 'Cancel');
  await spectator.click('Decline invitation');
  await waitRoom(spectator, view => !view.storytellerInvite, 'invitation decline');
  await clickLabel(host, 'Invite Ivy as co-Storyteller');
  await spectator.click('Review invitation');
  await confirm(spectator, 'Accept invitation');
  await eventually(() => spectator.hasButton('Grimoire'), 'co-Storyteller access');
  assert.equal(await spectator.hasButton('Close room'), false);
  await assertMenu(spectator, [...menuSettings, 'Hide character sheet', 'Room members']);
  await chooseMenu(spectator, 'Room members');
  await waitText(spectator, 'Room owner');
  assert.equal(await spectator.evaluate(() => document.querySelectorAll('.room-user button').length), 0);
  await confirm(spectator, 'Close');
  await clickLabel(host, 'Revoke co-Storyteller Ivy');
  await confirm(host, 'Revoke co-Storyteller');
  await eventually(async () => !(await spectator.hasButton('Grimoire')), 'revoked Grimoire access');
  await confirm(host, 'Close');
  await host.click('Add Seat');
  await waitRoom(host, view => view.seatSlots.length === 6, 'one vacant seat to add');
  await host.click('Clear Empty');
  await waitRoom(host, view => view.seatSlots.length === 5, 'the vacant seat to clear');
  console.log('Settings and Room members passed for owner, co-Storyteller, player and spectator.');

  await checkDisplay(player, roomUrl);
  await checkNotes(player);
  const composer = page => page.evaluate(() => {
    const form = document.querySelector('.chat-form');
    return { label: form.querySelector('label').firstElementChild.textContent.trim(),
      destination: form.querySelector('select').selectedOptions[0]?.textContent,
      placeholder: form.querySelector('textarea').placeholder,
      button: form.querySelector('button[type=submit]').textContent };
  });
  const destinations = page => page.evaluate(() => [...document.querySelector('.chat-form select').options].filter(option => !option.hidden)
    .map(({ textContent, disabled }) => [textContent, disabled]));
  assert.deepEqual(await composer(host), { label: 'Send to', destination: 'Town Square', placeholder: 'Write a public message…', button: 'Send' });
  for (const page of [host, player]) {
    await page.click('Sort…');
    assert.equal(await page.hasButton('Spectators'), false);
    await key(page, 'Escape', 27);
  }
  assert.deepEqual(await destinations(player), [
    ['Town Square', false], ['Whisper to Rowan', false], ['Whisper to Ben', false],
    ['Whisper to Cara', false], ['Whisper to Drew', false], ['Whisper to Eli', false],
  ]);
  await fill(host, '.chat-form textarea', 'A public room-controls fixture message.');
  await host.click('Send');
  await waitText(spectator, 'A public room-controls fixture message.');
  assert.deepEqual(await destinations(spectator), [
    ['Spectators', false], ['Town Square', true], ['Whisper to Rowan', false], ['Whisper to Ada', true],
    ['Whisper to Ben', true], ['Whisper to Cara', true], ['Whisper to Drew', true], ['Whisper to Eli', true],
  ]);
  await sortChat(spectator, 'Town Square');
  assert.equal((await composer(spectator)).destination, 'Spectators');
  assert.equal((await composer(spectator)).placeholder, 'Write to spectators…');
  assert.equal(await spectator.hasButton('Send'), true);
  await fill(spectator, '.chat-form textarea', 'A spectator-only fixture message.');
  await spectator.click('Send');
  await waitRoom(spectator, view => view.chat.some(entry => entry.text === 'A spectator-only fixture message.'
    && entry.channelName === 'Spectators'), 'sending to Spectators while reading Town Square');
  assert.equal((await spectator.text()).includes('A spectator-only fixture message.'), false);
  await sortChat(spectator, 'Spectators');
  await waitText(spectator, 'A spectator-only fixture message.');
  assert.equal((await host.text()).includes('A spectator-only fixture message.'), false);
  await spectator.evaluate(() => {
    const fetchRequest = window.fetch.bind(window);
    window.fetch = async (url, options) => {
      if (options?.method !== 'POST' || JSON.parse(options.body).type !== 'chat') return fetchRequest(url, options);
      window.fetch = fetchRequest;
      await new Promise(resolve => { window.releasePendingChat = resolve; });
      return fetchRequest(url, options);
    };
  });
  await fill(spectator, '.chat-form textarea', 'A pending spectator message.');
  await spectator.click('Send');
  await eventually(() => spectator.evaluate(() => Boolean(window.releasePendingChat)), 'the pending chat request');
  await sortChat(spectator, 'Town Square');
  assert.equal(await spectator.hasButton('Send'), false);
  await spectator.evaluate(() => window.releasePendingChat());
  await waitRoom(spectator, view => view.chat.some(entry => entry.text === 'A pending spectator message.'), 'pending chat to send');
  await eventually(() => spectator.hasButton('Send'), 'the Spectators composer to accept another message');
  await sortChat(spectator, 'Whispers');
  assert.equal((await composer(spectator)).destination, 'Spectators');
  assert.equal((await composer(spectator)).placeholder, 'Write to spectators…');
  assert.equal(await spectator.hasButton('Send'), true);
  await fill(spectator, '.chat-form select[name=recipient]', room.members[0].id);
  assert.deepEqual(await composer(spectator), { label: 'Send to', destination: 'Whisper to Rowan',
    placeholder: 'Write a private message…', button: 'Send' });
  await fill(spectator, '.chat-form textarea', 'A spectator whisper to Rowan.');
  await spectator.click('Send');
  await waitText(host, 'A spectator whisper to Rowan.');
  assert.equal((await player.text()).includes('A spectator whisper to Rowan.'), false);
  await clickLabel(host, 'Whisper to Ivy');
  assert.equal(await host.evaluate(() => document.activeElement === document.querySelector('.chat-form textarea')), true);
  await fill(host, '.chat-form textarea', 'A private reply to Ivy.');
  await host.click('Send');
  await waitText(spectator, 'A private reply to Ivy.');
  assert.equal((await player.text()).includes('A private reply to Ivy.'), false);
  await sortChat(spectator, 'All chat');
  await waitText(spectator, 'A public room-controls fixture message.');
  console.log('Display controls, clipboard branches, script navigation, private notes, and spectator chat filters passed.');

  await host.click('Grimoire');
  await host.click('Assign by seat');
  await waitRoom(host, view => view.roleDraft?.assignments.length === 5, 'seat assignments to open for review');
  await clickLabel(host, 'Edit Ada');
  await fill(host, '#player-actual-character', 'washerwoman');
  await host.click('Save to review');
  await waitRoom(host, view => view.roleDraft?.assignments[0].roleId === 'washerwoman', 'private draft change to save');
  assert.equal((await waitRoom(player, view => view.you.kind === 'player', 'player view')).you.roleId, 'chef');
  await host.click('Edit character selection');
  await confirm(host, 'Cancel');
  await waitRoom(host, view => view.roleDraft, 'cancel to keep the draft');
  await host.click('Edit character selection');
  await confirm(host, 'Edit character selection');
  await waitRoom(host, view => !view.roleDraft, 'return to character selection');
  await eventually(() => host.evaluate(() => Boolean(document.querySelector('#character-setup select[name="bagRole"]'))),
    'character selection to be visible again');
  await host.click('Town Square');

  await host.evaluate(() => {
    window.originalDateNow = Date.now;
    Date.now = () => window.originalDateNow() + 150_000;
  });
  await fill(host, 'input[name=seconds]', '180');
  await host.click('Start timer');
  const timedRoom = await waitRoom(player, view => view.timerEndsAt, 'timer to reach a player');
  assert.ok(Number.isFinite(timedRoom.serverTime), 'Timer snapshots include a server time sample');
  const secondsOnTimer = page => page.evaluate(() => {
    const text = document.querySelector('[aria-label="Discussion timer"] .timer-value').textContent;
    const [minutes, seconds] = text.split(':').map(Number);
    return minutes * 60 + seconds;
  });
  await eventually(async () => {
    const [hostSeconds, playerSeconds] = await Promise.all([secondsOnTimer(host), secondsOnTimer(player)]);
    return hostSeconds >= 175 && playerSeconds >= 175 && Math.abs(hostSeconds - playerSeconds) <= 1;
  }, 'the Storyteller and player to see the same three-minute timer with different local clocks');
  await host.evaluate(() => {
    Date.now = window.originalDateNow;
    delete window.originalDateNow;
  });
  await host.click('Clear timer');
  await waitRoom(player, view => view.timerEndsAt === null, 'timer to clear');
  await host.click('Lock joining');
  await waitText(player, 'Room locked');
  await host.click('Unlock joining');
  await waitRoom(player, view => !view.locked, 'room to unlock');
  await host.click('Start first night');
  await waitText(player, 'Night 1');
  assert.equal((await composer(player)).placeholder, 'Write in your cottage…');
  assert.equal(await host.hasButton('Clear Grimoire'), false);
  await host.click('Night order');
  await waitText(host, 'First night order');
  await fill(host, 'select[name=nightRecipient]', players[0].id);
  await host.click('Skip wake');
  await waitRoom(host, view => view.nightOrder.some(step => step.playerId === players[0].id && step.skipped), 'wake to skip');
  await host.click('Reopen wake');
  await waitRoom(host, view => view.nightOrder.some(step => step.playerId === players[0].id && !step.done), 'wake to reopen');
  await host.click('Vote history');
  await waitText(host, 'Completed ballots appear here.');
  await host.click('Back to Grimoire');
  await host.click('Begin day');
  await waitText(player, 'Day 1');
  await host.click('Town Square');
  await host.click('Recall and open nominations');
  await host.click('Resolve day');
  await confirm(host, 'Cancel');
  await waitRoom(host, view => !view.dayClosed, 'cancelled resolution to leave day open');
  await host.click('Resolve day');
  await confirm(host, 'Close without execution');
  await waitRoom(host, view => view.dayClosed && !view.lastExecution, 'day to close without execution');
  await host.click('Begin night');
  await waitText(player, 'Night 2');
  await host.click('Begin day');
  await waitText(player, 'Day 2');
  await host.click('Recall and open nominations');
  await host.click('Execution highscore');
  await fill(host, 'dialog[open] input[type=number]', '8');
  await confirm(host, 'Save highscore');
  await waitRoom(host, view => view.executionHighscore === 8, 'execution highscore to save');
  await host.click('Execution highscore');
  await fill(host, 'dialog[open] input[type=number]', '');
  await confirm(host, 'Save highscore');
  await waitRoom(host, view => view.executionHighscore === null, 'execution highscore to clear');

  const [ben, cara] = await Promise.all(players.slice(1, 3).map(({ token }) => open(token)));
  await fill(host, 'select[name=nominator]', players[0].id);
  await fill(host, 'select[name=nominee]', players[1].id);
  await host.click('Start nomination');
  await eventually(() => player.evaluate(() => {
    const toggle = document.querySelector('.vote-hand');
    if (!toggle || toggle.hidden) return false;
    toggle.focus();
    toggle.click();
    return true;
  }), 'the player to focus the vote button and stage a vote');
  await waitRoom(player, view => view.nomination?.handRaised, 'the player to stage a vote');
  await waitText(player, 'Hand raised. It counts when the clock reaches your seat.');
  await waitText(player, 'Press K to lower.');
  assert.ok(await player.evaluate(() => document.activeElement.matches('.vote-hand')));
  await key(player, 'k', 75, 'KeyK');
  await waitRoom(player, view => view.nomination?.handRaised === false, 'the focused vote shortcut to lower the hand');
  for (const page of [player, ben, cara]) {
    await page.click('Raise hand');
    await waitRoom(page, view => view.nomination?.handRaised, 'a staged hand');
  }
  await fill(host, '.vote-start-form input[type=number]', '1');
  await host.click('Start voting');
  await waitText(player, 'Ben is on the block with 3 votes.');
  await player.click('Dismiss result');
  assert.equal(await player.hasButton('Dismiss result'), false);
  await waitText(player, 'Ben is on the block with 3 votes.');
  await host.click('Resolve day');
  await confirm(host, 'Execute without death');
  const resolved = await waitRoom(player, view => view.dayClosed && view.lastExecution?.playerId === players[1].id,
    'the execution without death');
  assert.equal(resolved.lastExecution.died, false);
  assert.equal(resolved.members.find(member => member.id === players[1].id).alive, true);
  await host.click('End game');
  await confirm(host, 'Cancel');
  await host.click('End game');
  await confirm(host, 'Evil wins');
  const ended = await waitRoom(player, view => view.phase === 'ended' && view.winner === 'evil', 'Evil result');
  assert.equal(ended.rolesRevealed, false);
  await eventually(async () => (await player.text()).includes('Evil wins'), 'the player view to show the ended game');
  await assertMenu(player, [...menuSettings, 'Hide character sheet', 'Room members']);
  await host.click('Clear Grimoire');
  await confirm(host, 'Clear Grimoire');
  const cleared = await waitRoom(player, view => view.phase === 'lobby', 'clear to return to lobby');
  assert.deepEqual(cleared.seats, room.seats);
  assert.equal(cleared.you.roleId, null);
  assert.ok(cleared.chat.some(entry => entry.text === 'A public room-controls fixture message.'));
  await host.click('End game');
  await confirm(host, 'End without result');
  await waitRoom(player, view => view.phase === 'ended' && view.winner === null, 'game to end without a winner');
  await host.click('Reset game');
  await confirm(host, 'Cancel');
  await host.click('Reset game');
  await confirm(host, 'Reset game');
  const reset = await waitRoom(player, view => view.phase === 'lobby', 'reset to return to lobby');
  assert.deepEqual(reset.seats, room.seats);
  assert.deepEqual(reset.chat, []);
  await host.click('Close room');
  await confirm(host, 'Cancel');
  await host.click('Close room');
  await confirm(host, 'Close room');
  for (const page of [host, player, spectator]) await waitText(page, 'Room unavailable');
  assert.deepEqual(browser.errors, []);
  console.log('Game controls passed across lobby, two nights, two days, both end branches, clear, reset, and room closure.');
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
