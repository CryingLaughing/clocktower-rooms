import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { browserQa, eventually, navigationTransition } from './browser.mjs';

const captures = process.env.BROWSER_ARTIFACTS;

// Run this fixture independently of the LiveKit test stack.
delete process.env.LIVEKIT_URL;
delete process.env.LIVEKIT_API_KEY;
delete process.env.LIVEKIT_API_SECRET;

async function fillName(page, name) {
  await eventually(() => page.evaluate(name => {
    const field = document.querySelector('.entry-form input[name=name]');
    if (!field) return false;
    field.value = name;
    field.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, name), 'the display name field');
}

async function hostRoom(page, origin, name) {
  await page.goto(origin + '/host');
  await fillName(page, name);
  try {
    await page.click('Host game');
  } catch (error) {
    if (!navigationTransition(error)) throw error;
  }
  await eventually(async () => {
    try {
      return await page.hasButton('Add Seat');
    } catch (error) {
      if (!navigationTransition(error)) throw error;
      return false;
    }
  }, 'the new host to enter Town Square');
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

async function requestRoom(page, action) {
  const response = await page.evaluate(async action => {
    const endpoint = '/api/rooms/' + location.pathname.split('/').at(-1);
    const response = await fetch(action ? endpoint + '/action' : endpoint, action && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
    });
    return { status: response.status, ...await response.json() };
  }, action ?? null);
  assert.equal(response.status, 200, response.error);
  return response.room;
}

async function waitForSeats(page, expected) {
  await eventually(() => page.evaluate(expected => {
    const names = [...document.querySelectorAll('.seats > .seat .seat-name')].map(name => name.textContent);
    return JSON.stringify(names) === JSON.stringify(expected);
  }, expected), 'clockwise seats ' + expected.join(', '));
}

async function holdSeatClaim(page, label) {
  await page.evaluate(() => {
    const send = window.fetch.bind(window);
    window.testSeatClaimRelease = null;
    window.testSeatClaimResult = null;
    window.fetch = async (url, options) => {
      const claim = options?.method === 'POST' && typeof options.body === 'string' && JSON.parse(options.body).type === 'sit';
      if (!claim) return send(url, options);
      window.fetch = send;
      await new Promise(resolve => { window.testSeatClaimRelease = resolve; });
      const response = await send(url, options);
      window.testSeatClaimResult = { status: response.status, error: (await response.clone().json()).error };
      return response;
    };
  });
  await clickByLabel(page, label);
  await eventually(() => page.evaluate(() => Boolean(window.testSeatClaimRelease)), 'the claim request to pause');
  return async () => {
    await page.evaluate(() => { window.testSeatClaimRelease(); });
    return eventually(() => page.evaluate(() => {
      if (!window.testSeatClaimResult || document.querySelector('.room-action-progress')?.textContent) return null;
      return { ...window.testSeatClaimResult, feedback: document.querySelector('.seating-feedback')?.textContent };
    }), 'the conflicting seat claim to finish');
  };
}

async function waitForClockHand(page, visible, stage = null) {
  await eventually(() => page.evaluate((visible, stage) => {
    const face = document.querySelector('.board-clock');
    const hand = document.querySelector('.vote-clock-hand');
    const ballot = document.querySelector('.square-vote-hub:not([hidden])');
    return face?.getAttribute('src') === '/clock.svg#hide-hands' && hand &&
      (getComputedStyle(hand).display !== 'none') === visible && (ballot?.dataset.stage ?? null) === stage;
  }, visible, stage), visible ? 'the timed voting hand' : 'the clock face without hands');
}

async function checkConfirmation(page, trigger, question, action = trigger, capture) {
  await page.click(trigger);
  const contents = await page.evaluate(() => {
    const dialog = document.querySelector('dialog[aria-labelledby="room-confirm-heading"][open]');
    if (!dialog) return null;
    return {
      title: dialog.querySelector('h2')?.textContent,
      buttons: [...dialog.querySelectorAll('button')].map(button => button.textContent),
      strayText: [...dialog.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent),
    };
  });
  assert.deepEqual(contents, { title: question, buttons: ['Cancel', action], strayText: [] });
  if (capture) await page.fullPageScreenshot(capture);
  await page.click('Cancel');
}

async function dragSeat(page, sourceName, targetName, mode, capture) {
  const started = await page.evaluate(sourceName => {
    const handles = [...document.querySelectorAll('.seat-edit[draggable=true]')];
    const source = handles.find(button => button.getAttribute('aria-label') === 'Select ' + sourceName);
    if (!source) return false;
    window.testSeatDrag = new DataTransfer();
    source.dispatchEvent(new DragEvent('dragstart', {
      bubbles: true, cancelable: true, dataTransfer: window.testSeatDrag,
    }));
    return Boolean(source.closest('.town-board[data-seat-dragging]'));
  }, sourceName);
  assert.equal(started, true, 'Dragging displays the seat drop targets.');
  if (capture) await page.fullPageScreenshot(capture);
  const dropped = await page.evaluate((sourceName, targetName, mode) => {
    const handles = [...document.querySelectorAll('.seat-edit[draggable=true]')];
    const handle = name => handles.find(button => button.getAttribute('aria-label') === 'Select ' + name);
    const source = handle(sourceName);
    const target = handle(targetName)?.closest('.seat').querySelector('.seat-drop-' + mode);
    if (!source || !target) return false;
    const { x, y, width, height } = target.getBoundingClientRect();
    if (!width || !height || document.elementFromPoint(x + width / 2, y + height / 2) !== target) return false;
    const fire = (element, type) => element.dispatchEvent(new DragEvent(type, {
      bubbles: true, cancelable: true, dataTransfer: window.testSeatDrag,
    }));
    const accepted = !fire(target, 'dragover');
    fire(target, 'drop');
    fire(source, 'dragend');
    delete window.testSeatDrag;
    return accepted;
  }, sourceName, targetName, mode);
  assert.equal(dropped, true, 'The ' + mode + ' destination accepts a dragged seat.');
}

async function moveSeatWithMouse(page, { from, to, expected, mode = 'after', nearDivider = false, duringDrag, capture }) {
  await page.send('Page.bringToFront');
  const source = await page.evaluate(from => {
    const button = document.querySelector('.seats > .seat:nth-child(' + from + ') .seat-edit');
    const { x, y, width, height } = button.getBoundingClientRect();
    window.testNativeDragEvents = [];
    if (!window.testSeatDragListeners) {
      window.testSeatDragListeners = true;
      for (const type of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend']) {
        document.addEventListener(type, event => {
          if (event.isTrusted) window.testNativeDragEvents.push({
            type, target: event.target.className, x: event.clientX, y: event.clientY,
          });
        });
      }
    }
    return { x: x + width / 2, y: y + height / 2 };
  }, from);
  const mouse = (type, point, buttons) => page.send('Input.dispatchMouseEvent', {
    type, ...point, buttons,
    ...((buttons || type !== 'mouseMoved') && { button: 'left' }),
    ...(type !== 'mouseMoved' && { clickCount: 1 }),
  });
  await mouse('mouseMoved', source, 0);
  await mouse('mousePressed', source, 1);
  await mouse('mouseMoved', { x: source.x + 12, y: source.y }, 1);
  await eventually(() => page.evaluate(() => window.testNativeDragEvents.some(event => event.type === 'dragstart')
    && Boolean(document.querySelector('.town-board[data-seat-dragging]'))), 'a native drag from seat ' + from);
  if (duringDrag) await duringDrag();
  const target = await page.evaluate((from, to, mode, nearDivider) => {
    const seat = index => document.querySelector('.seats > .seat:nth-child(' + index + ')');
    const count = document.querySelector('.seats').childElementCount;
    const predecessor = seat(from === 1 ? count : from - 1);
    const zones = seat(to).querySelector('.seat-drop-zones');
    const action = zones.querySelector('.seat-drop-' + mode);
    const { x, y, width, height } = action.getBoundingClientRect();
    const offset = nearDivider ? (mode === 'after' ? height - 5 : 5) : height / 2;
    const point = { x: x + width / 2, y: y + offset };
    return {
      point,
      hitTarget: action.contains(document.elementFromPoint(point.x, point.y)),
      heights: [...zones.children].map(zone => zone.getBoundingClientRect().height),
      predecessorAfterVisible: Boolean(predecessor.querySelector('.seat-drop-after').getClientRects().length),
      predecessorSwapVisible: Boolean(predecessor.querySelector('.seat-drop-swap').getClientRects().length),
    };
  }, from, to, mode, nearDivider);
  assert.equal(target.predecessorAfterVisible, false, 'Move after the current predecessor is a no-op.');
  assert.equal(target.predecessorSwapVisible, true, 'Swapping with the current predecessor remains available.');
  assert.equal(target.hitTarget, true, 'The intended half is under the pointer.');
  if (target.heights.every(height => height > 0)) {
    assert.ok(Math.abs(target.heights[0] - target.heights[1]) <= 1,
      'Move after and Swap with must be equally tall. Heights: ' + target.heights.join(', '));
  }
  await mouse('mouseMoved', target.point, 1);
  try {
    await eventually(() => page.evaluate((to, mode) => Boolean(
      document.querySelector('.seats > .seat:nth-child(' + to + ') .seat-drop-' + mode + '.seat-drop-active')), to, mode),
    'the dragged seat to highlight ' + mode + ' on seat ' + to);
    if (capture) await page.fullPageScreenshot(capture);
    // Release as soon as Chromium highlights the target, without an artificial dwell.
    await mouse('mouseReleased', target.point, 0);
    await waitForSeats(page, expected);
  } catch (error) {
    const events = await page.evaluate(() => window.testNativeDragEvents.slice(-12));
    throw new Error('Native drop at ' + JSON.stringify(target.point) + ' did not move the seat. Trusted events: '
      + JSON.stringify(events), { cause: error });
  }
}

const directory = await mkdtemp(join(tmpdir(), 'clocktower-seating-qa-'));
let app;
let browser;
try {
  app = createApp({ dataDir: directory, hostGamePassword: '', requireHostGamePassword: false });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const origin = 'http://127.0.0.1:' + app.address().port;
  browser = await browserQa();

  const host = await browser.page();
  await hostRoom(host, origin, 'Rowan');
  await waitForClockHand(host, false);
  const initialRoom = await requestRoom(host);
  assert.deepEqual(initialRoom.seatSlots, []);
  assert.deepEqual(initialRoom.seats, []);
  const teensyvilleLabel = 'Teensyville (5–6 players)';
  const communityLabel = 'Community picks';
  const presetGroups = () => host.evaluate(() => [...document.querySelectorAll('#installed-preset optgroup')]
    .map(group => group.label));
  const regularPresetOrder = ['Base editions', teensyvilleLabel, 'Custom scripts', communityLabel];
  const gallery = await browser.page();
  try {
    await gallery.goto(origin + '/scripts');
    await eventually(() => gallery.evaluate(() => document.querySelectorAll('.script-stack > section > h2').length === 4),
      'four installed script categories in the public gallery');
    assert.deepEqual(await gallery.evaluate(() =>
      [...document.querySelectorAll('.script-stack > section > h2')].map(heading => heading.textContent)), regularPresetOrder);
    assert.deepEqual(await gallery.evaluate(label => {
      const group = [...document.querySelectorAll('.script-stack > section')].find(section => section.firstChild.textContent === label);
      return [group.querySelectorAll('.script-card').length, group.textContent.includes('2 Storytellers'),
        group.textContent.includes('Author’s setup guide')];
    }, communityLabel), [18, true, false]);
  } finally {
    await gallery.close();
  }

  const { code } = initialRoom;
  const joinUrl = origin + '/join?code=' + code;
  const roomUrl = origin + '/room/' + code;
  async function joinRoom(name, invite = joinUrl) {
    const page = await browser.page();
    await page.goto(invite);
    await fillName(page, name);
    const inviteCode = new URL(invite).searchParams.get('code');
    await page.clickAndNavigate('Join game', origin + '/room/' + inviteCode);
    await eventually(() => page.hasButton('Request to travel in'), name + ' to enter as a spectator');
    assert.equal((await requestRoom(page)).you.kind, 'spectator');
    return page;
  }

  assert.equal(await host.hasButton('Gather Your Players'), false);
  assert.equal(await host.hasButton('Finish seating'), false);
  assert.deepEqual(await host.evaluate(() => [...document.querySelectorAll('.lobby-seating-controls .actions button')]
    .map(button => [button.textContent, button.disabled])),
  [['Add Seat', false], ['Clear Empty', true], ['Clear All', true], ['Shuffle Seats', true], ['Select a script', false]]);
  await host.click('Select a script');
  await eventually(async () => (await presetGroups()).length === 4, 'four script groups in the empty lobby');
  assert.deepEqual(await presetGroups(), regularPresetOrder);
  assert.equal(await host.evaluate(() => document.activeElement?.id), 'installed-preset');
  assert.equal(await host.evaluate(label => {
    const group = [...document.querySelectorAll('#installed-preset optgroup')].find(group => group.label === label);
    return [...group.children].some(option => option.textContent === "The Minotaur's Labyrinth · 2 Storytellers");
  }, communityLabel), true);
  await host.click('Town Square');
  for (let count = 1; count <= 6; count++) {
    await host.click('Add Seat');
    await waitForSeats(host, Array.from({ length: count }, (_, index) => 'Seat ' + (index + 1)));
  }

  const ada = await joinRoom('Ada');
  const adaId = (await requestRoom(ada)).you.id;
  const eli = await joinRoom('Eli');
  const finishFirstClaim = await holdSeatClaim(eli, 'Claim seat 1');
  await clickByLabel(ada, 'Claim seat 1');
  await waitForSeats(host, ['Ada', 'Seat 2', 'Seat 3', 'Seat 4', 'Seat 5', 'Seat 6']);
  assert.deepEqual(await finishFirstClaim(), { status: 409, error: 'That seat is already taken.', feedback: '' });
  await waitForSeats(eli, ['Ada', 'Seat 2', 'Seat 3', 'Seat 4', 'Seat 5', 'Seat 6']);

  const finishRemovedClaim = await holdSeatClaim(eli, 'Claim seat 6');
  const lastSeat = (await requestRoom(host)).seatSlots.at(-1);
  await requestRoom(host, { type: 'removeSeat', seatId: lastSeat.id, expectedPlayerId: null });
  assert.deepEqual(await finishRemovedClaim(), {
    status: 409, error: 'That seat is no longer available.', feedback: 'That seat is no longer available.',
  });
  await host.click('Add Seat');
  await waitForSeats(host, ['Ada', 'Seat 2', 'Seat 3', 'Seat 4', 'Seat 5', 'Seat 6']);

  if (captures) await mkdir(captures, { recursive: true });
  await checkConfirmation(host, 'Shuffle Seats', 'Randomize seatings?', 'Shuffle Seats',
    captures && join(captures, 'shuffle-seats-confirmation.png'));
  await host.evaluate(() => {
    const send = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (options?.method === 'POST' && typeof options.body === 'string' && JSON.parse(options.body).type === 'shuffleSeats') {
        window.fetch = send;
        return Promise.resolve(Response.json({ error: 'The seating could not be shuffled.' }, { status: 409 }));
      }
      return send(url, options);
    };
  });
  await host.click('Shuffle Seats');
  await eventually(() => host.evaluate(() => {
    const dialog = document.querySelector('dialog[aria-labelledby="room-confirm-heading"][open]');
    const confirm = [...(dialog?.querySelectorAll('button') ?? [])].find(button => button.textContent === 'Shuffle Seats');
    if (!confirm || confirm.disabled) return false;
    confirm.click();
    return true;
  }), 'confirm the shuffle');
  await eventually(() => host.evaluate(() => {
    const dialog = document.querySelector('dialog[aria-labelledby="room-confirm-heading"][open]');
    return dialog?.querySelector('.confirmation-feedback')?.textContent === 'The seating could not be shuffled.'
      && [...dialog.querySelectorAll('button')].some(button => button.textContent === 'Shuffle Seats' && !button.disabled);
  }), 'a failed shuffle to leave its confirmation open and ready to retry');
  await host.click('Cancel');
  await checkConfirmation(host, 'Clear All', 'Remove all seats?', 'Clear All',
    captures && join(captures, 'clear-all-seats-confirmation.png'));
  await clickByLabel(host, 'Select Ada');
  await checkConfirmation(host, 'Remove Seat', 'Remove Ada’s seat?');
  await clickByLabel(host, 'Select Ada');

  for (const [name, number] of [['Ben', 3], ['Cara', 4], ['Drew', 5]]) {
    const page = await joinRoom(name);
    await clickByLabel(page, 'Claim seat ' + number);
    await eventually(async () => (await requestRoom(page)).you.kind === 'player', name + ' to take the requested seat');
  }
  await waitForSeats(eli, ['Ada', 'Seat 2', 'Ben', 'Cara', 'Drew', 'Seat 6']);
  assert.deepEqual(await eli.evaluate(() => [...document.querySelectorAll('.seat-claim')]
    .map(button => button.getAttribute('aria-label'))), ['Claim seat 2', 'Claim seat 6']);
  assert.equal(await eli.hasButton('Add Seat'), false);

  for (const count of [7, 8]) {
    await host.click('Add Seat');
    await waitForSeats(host, ['Ada', 'Seat 2', 'Ben', 'Cara', 'Drew', 'Seat 6', 'Seat 7', 'Seat 8'].slice(0, count));
  }
  await host.click('Select a script');
  assert.equal(await host.evaluate(() => document.activeElement?.id), 'installed-preset');
  assert.deepEqual(await presetGroups(), regularPresetOrder, 'eight planned seats keep the base editions first');
  await host.click('Town Square');
  if (captures) {
    await waitForSeats(eli, ['Ada', 'Seat 2', 'Ben', 'Cara', 'Drew', 'Seat 6', 'Seat 7', 'Seat 8']);
    await host.fullPageScreenshot(join(captures, 'storyteller-gather-seats.png'));
    await eli.fullPageScreenshot(join(captures, 'spectator-claim-seat.png'));
  }
  const [, , , , , , seventh, eighth] = (await requestRoom(host)).seatSlots;
  await dragSeat(host, 'seat 7', 'seat 8', 'swap', captures && join(captures, 'storyteller-reorder-seats.png'));
  await eventually(async () => {
    const { seatSlots } = await requestRoom(host);
    return seatSlots[6]?.id === eighth.id && seatSlots[7]?.id === seventh.id;
  }, 'the vacant seats to swap');
  for (const number of [8, 7]) {
    await clickByLabel(host, 'Select seat ' + number);
    await host.click('Remove Seat');
    await waitForSeats(host, ['Ada', 'Seat 2', 'Ben', 'Cara', 'Drew', 'Seat 6', 'Seat 7'].slice(0, number - 1));
  }

  await host.click('Select a script');
  await eventually(async () => (await presetGroups())[0] === teensyvilleLabel,
    'Teensyville to move first for six planned seats before they fill');
  const chosenPreset = await host.evaluate(() => {
    const select = document.getElementById('installed-preset');
    select.value = [...select.options].find(option => option.textContent === 'Bad Moon Rising').value;
    return select.value;
  });
  await clickByLabel(eli, 'Claim seat 6');
  assert.deepEqual(await presetGroups(), [teensyvilleLabel, communityLabel, 'Base editions', 'Custom scripts']);
  assert.equal(await host.evaluate(label => {
    const group = [...document.querySelectorAll('#installed-preset optgroup')].find(group => group.label === label);
    return group.firstChild.textContent;
  }, communityLabel), 'A Lleech of Distrust · 5–6 players');
  assert.equal(await host.evaluate(() => document.getElementById('installed-preset').value), chosenPreset,
    'the pending preset remains selected while the group order changes');
  for (const name of ['No Greater Joy', 'Over the River', 'String Theory', 'Trouble Brewing']) {
    await host.evaluate(name => {
      const select = document.getElementById('installed-preset');
      select.value = [...select.options].find(option => option.textContent.split(' · ')[0] === name).value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }, name);
    if (name === 'String Theory') {
      assert.equal(await host.evaluate(() =>
        [...document.querySelectorAll('details')].some(details => details.firstChild?.textContent === 'Storyteller guide for String Theory'
          && details.querySelector('a')?.textContent === 'Author’s setup guide')), true);
    }
    await host.click('Use preset');
    await host.click('Replace script');
    const selectedScript = await eventually(async () => {
      const { script } = await requestRoom(host);
      return script.name === name && script;
    }, name + ' to be installed through the lobby selector');
    assert.equal(Boolean(selectedScript.teensyville), name !== 'Trouble Brewing');
    if (name === 'String Theory') {
      assert.equal(selectedScript.presetId, 'string-theory');
      await eventually(() => host.evaluate(() => [...document.querySelectorAll('details')]
        .some(details => details.firstChild?.textContent === 'Storyteller guide for String Theory' && details.textContent.includes('Toymaker'))),
      'the installed script to show the Storyteller its setup notes');
    }
    await eventually(() => host.evaluate(() => document.getElementById('installed-preset').value === ''),
      'the pending preset to clear after successful script replacement');
    if (name === 'Over the River') {
      await eventually(() => host.evaluate(() => {
        const setup = document.getElementById('character-setup');
        const good = setup?.querySelector('[data-bag-token="1"] select[name="bagRole"]');
        const evil = setup?.querySelector('[data-bag-group="evil"] select[name="bagRole"]');
        const grandmother = evil?.querySelector('option[value="grandmother"]');
        const imp = good?.querySelector('option[value="imp"]');
        if (grandmother?.textContent !== 'Grandmother' || grandmother.parentElement.label !== 'Townsfolk'
          || imp?.textContent !== 'Imp' || imp.parentElement.label !== 'Demon') return false;
        if (setup.querySelector('select[name="bagRole"] option[value="lunatic"], select[name="bagShownRole"]')) return false;
        const group = side => setup.querySelector('[data-bag-group="' + side + '"]');
        if (group('good')?.querySelector('h3')?.textContent !== 'Good slots'
          || group('evil')?.querySelector('h3')?.textContent !== 'Evil slots') return false;
        for (const [select, roleId] of [[good, 'imp'], [evil, 'grandmother']]) {
          if ([...select.querySelectorAll('optgroup')].map(optionGroup => optionGroup.label).join(',')
            !== 'Townsfolk,Outsider,Minion,Demon') return false;
          select.value = roleId;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return good.closest('[data-bag-group]')?.dataset.bagGroup === 'good'
          && evil.closest('[data-bag-group]')?.dataset.bagGroup === 'evil'
          && good.closest('label')?.querySelector('span')?.textContent === 'Townsfolk'
          && evil.closest('label')?.querySelector('span')?.textContent === 'Minion';
      }), 'fixed Good and Evil slots with all four character types selectable');
    }
  }
  await host.click('Town Square');
  await waitForSeats(host, ['Ada', 'Seat 2', 'Ben', 'Cara', 'Drew', 'Eli']);
  await clickByLabel(host, 'Select Ada');
  await clickByLabel(host, 'Select Ben');
  await host.click('Move after Ben');
  await waitForSeats(host, ['Seat 1', 'Ben', 'Ada', 'Cara', 'Drew', 'Eli']);

  await clickByLabel(host, 'Select Cara');
  await clickByLabel(host, 'Select Eli');
  await host.click('Swap with Eli');
  await waitForSeats(host, ['Seat 1', 'Ben', 'Ada', 'Eli', 'Drew', 'Cara']);
  await dragSeat(host, 'Ada', 'Drew', 'after');
  await waitForSeats(host, ['Seat 1', 'Ben', 'Eli', 'Drew', 'Ada', 'Cara']);

  assert.equal(await ada.hasButton('Vacate seat'), false, 'Vacate seat is inside Settings.');
  await ada.click('Settings');
  await ada.click('Vacate seat');
  await waitForSeats(ada, ['Seat 1', 'Ben', 'Eli', 'Drew', 'Seat 5', 'Cara']);
  assert.equal((await requestRoom(ada)).you.kind, 'spectator');
  await clickByLabel(ada, 'Claim seat 1');
  await waitForSeats(host, ['Ada', 'Ben', 'Eli', 'Drew', 'Seat 5', 'Cara']);

  await host.click('Lock joining');
  await eventually(async () => (await requestRoom(host)).locked, 'the room lock');
  await ada.goto(joinUrl);
  await ada.clickAndNavigate('Resume as Ada', roomUrl);
  await ada.evaluate(() => { window.testPreviousDocument = true; });
  await ada.goto(roomUrl);
  assert.equal(await ada.evaluate(() => window.testPreviousDocument === true), false, 'Same-URL navigation waits for the new document.');
  await eventually(() => ada.hasButton('Settings'), 'Ada to resume her claimed seat in the locked room');
  const resumedAda = (await requestRoom(ada)).you;
  assert.equal(resumedAda.id, adaId);
  assert.equal(resumedAda.kind, 'player');

  assert.equal(await host.hasButton('Start first night'), false, 'A missing role still blocks game start.');
  await host.click('Grimoire');
  await eventually(() => host.evaluate(() =>
    [...document.querySelectorAll('#character-setup button')].some(button =>
      button.textContent === 'Shuffle characters' && button.disabled)), 'the unclaimed sixth seat to block shuffling');
  await host.evaluate(() => { document.getElementById('planned-seat-count').value = '5'; });
  await host.click('Set seats');
  await eventually(async () => (await requestRoom(host)).seatSlots.length === 5, 'the unused seat to be removed');
  const roles = ['chef', 'empath', 'washerwoman', 'scarletwoman', 'imp'];
  await eventually(() => host.evaluate(roles => {
    if (document.querySelectorAll('.bag-grid [data-bag-token]').length !== roles.length) return false;
    for (const [index, roleId] of roles.entries()) {
      const field = document.querySelector('.bag-grid [data-bag-token="' + (index + 1) + '"] select[name="bagRole"]');
      field.value = roleId;
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }, roles), 'the five occupied seats in the role bag');
  await host.click('Shuffle characters');
  const review = await eventually(async () => {
    const room = await requestRoom(host);
    return room.roleDraft?.assignments.length === roles.length && room;
  }, 'the five characters to be ready for review');
  assert.ok(review.members.every(member => member.kind !== 'player' || member.roleId === null));
  await host.click('Send characters');
  await eventually(() => host.evaluate(() => {
    const send = [...document.querySelectorAll('dialog[open] button')].find(button =>
      button.textContent === 'Send characters' && !button.disabled);
    if (!send) return false;
    send.click();
    return true;
  }), 'confirmation to send reviewed characters');
  await eventually(async () => {
    const room = await requestRoom(host);
    return room.members.filter(member => member.kind === 'player' && member.roleId).length === roles.length;
  }, 'the reviewed characters to be sent');
  await host.click('Town Square');
  await host.click('Start first night');
  await eventually(async () => (await requestRoom(host)).phase === 'night', 'the first night to begin');
  const started = await requestRoom(host);
  assert.equal(started.seatSlots, undefined);
  await waitForSeats(host, ['Ada', 'Ben', 'Eli', 'Drew', 'Cara']);
  await waitForClockHand(host, false);
  await checkConfirmation(host, 'Reset game', 'Reset roles, votes, reminders and chat? Seats are retained.');
  await checkConfirmation(host, 'Close room', 'Close this room for everyone and delete its saved game?');
  assert.equal(await host.hasButton('Add Seat'), false);
  assert.equal(await host.evaluate(() => Boolean(document.querySelector('.seat-edit'))), false);
  await eventually(() => ada.hasButton('Settings'), 'the active player’s seat handoff menu');

  await host.click('Begin day');
  await host.click('Recall and open nominations');
  await eventually(async () => (await requestRoom(host)).nominationsOpen, 'nominations to open');
  await eventually(() => ada.evaluate(() => Boolean(document.querySelector('.square-vote-controls:not([hidden])'))),
    'nominations to open for Ada');
  await ada.evaluate(() => { window.testVoteCamera = document.querySelector('.seat-storyteller .seat-token'); });
  await ada.click('Settings');
  assert.equal(await ada.hasButton('Vacate seat'), true);
  const [adaSeat, benSeat, eliSeat, drewSeat, caraSeat] = started.seats;
  const nominated = await requestRoom(host, { type: 'nominate', nominatorId: adaSeat, playerId: eliSeat });
  assert.deepEqual(nominated.nomination.order, [drewSeat, caraSeat, adaSeat, benSeat, eliSeat]);
  await waitForClockHand(host, false, 'defence');
  await waitForClockHand(ada, false, 'defence');
  assert.deepEqual(await ada.evaluate(() => {
    const dialog = document.querySelector('.room-settings-dialog[open]');
    const vacate = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Vacate seat');
    return [vacate?.getClientRects().length > 0, vacate?.disabled];
  }), [true, true], 'Settings shows Vacate seat as disabled during a nomination.');
  assert.equal(await ada.evaluate(() => document.querySelector('.seat-storyteller .seat-token') === window.testVoteCamera), true,
    'Opening the nomination preserves the camera tile.');
  if (captures) await host.fullPageScreenshot(join(captures, 'clock-before-voting.png'));
  const { id: nominationId } = nominated.nomination;
  await requestRoom(host, { type: 'beginVote', nominationId, secondsPerSeat: 2 });
  await waitForClockHand(host, true, 'voting');
  await waitForClockHand(ada, true, 'voting');
  if (captures) await host.fullPageScreenshot(join(captures, 'clock-during-voting.png'));
  await requestRoom(host, { type: 'cancelVote', nominationId });
  await waitForClockHand(host, false);
  await waitForClockHand(ada, false);
  await eventually(() => ada.hasButton('Vacate seat'), 'the open Settings dialog to re-enable Vacate seat after the vote');
  assert.equal(await ada.evaluate(() => document.querySelector('.seat-storyteller .seat-token') === window.testVoteCamera), true,
    'Ending the vote preserves the camera tile.');
  await ada.click('Close');

  await requestRoom(host, { type: 'lock', locked: false });
  const lily = await joinRoom('Lily');
  const finn = await joinRoom('Finn');
  assert.equal(await lily.hasButton('Grimoire'), false);
  await lily.click('Settings');
  await lily.click('Room members');
  await eventually(() => lily.evaluate(() => {
    const drawer = document.querySelector('.room-users-drawer[open]');
    return drawer?.textContent.includes('Room owner') && drawer.textContent.includes('Lily (Spectator)')
      && !drawer.textContent.includes('Finn') && !drawer.querySelector('.room-user button');
  }), 'a spectator can view the roster without management controls');
  await lily.click('Close');
  await eventually(() => finn.evaluate(() => document.querySelector('.chat-form select')?.selectedOptions[0]?.textContent === 'Spectators'),
    'a spectator-only chat composer');
  await finn.evaluate(() => {
    document.querySelector('.chat-form textarea').value = 'Spectators only in this discussion';
  });
  await finn.click('Send');
  await eventually(async () => (await lily.text()).includes('Spectators only in this discussion'), 'private spectator chat in Lily’s browser');
  assert.equal((await host.text()).includes('Spectators only in this discussion'), false);
  assert.equal((await ada.text()).includes('Spectators only in this discussion'), false);
  assert.equal((await requestRoom(finn)).voice.channelId, 'spectators-voice');

  await host.click('Settings');
  await host.click('Room members');
  await eventually(() => host.evaluate(() => {
    const drawer = document.querySelector('.room-users-drawer[open]');
    return drawer && drawer.querySelectorAll('.room-user').length === 8
      && drawer.textContent.includes('Room owner')
      && drawer.textContent.includes('Lily (Spectator)')
      && drawer.textContent.includes('Finn (Spectator)');
  }), 'the Room members drawer to show all eight room members and presence');
  await clickByLabel(host, 'Invite Lily as co-Storyteller');
  await lily.click('Review invitation');
  assert.match(await lily.text(), /You will see hidden characters and reminders/);
  assert.equal(await lily.hasButton('Grimoire'), false);
  await lily.click('Accept invitation');
  await eventually(() => lily.hasButton('Grimoire'), 'the accepted co-Storyteller to get Grimoire controls');
  assert.equal(await lily.hasButton('Close room'), false);
  assert.equal(await lily.evaluate(async () => (await fetch('/api' + location.pathname.replace('/room/', '/rooms/'), {
    method: 'DELETE',
  })).status), 403, 'A co-Storyteller cannot bypass the owner-only close control.');
  assert.equal((await requestRoom(lily)).members.filter(member => member.kind === 'player' && member.roleId).length, 5);
  await eventually(async () => (await host.text()).includes('Co-Storyteller · Connected'),
    'the Room members drawer to display the accepted co-Storyteller');
  if (captures) await host.fullPageScreenshot(join(captures, 'users-drawer.png'));

  await clickByLabel(host, 'Hand over room Lily');
  await host.evaluate(() => {
    [...document.querySelectorAll('dialog[aria-labelledby="room-confirm-heading"][open] button')]
      .find(button => button.textContent === 'Hand over room').click();
  });
  await eventually(async () => (await requestRoom(lily)).you.owner, 'Lily to become room owner');
  await lily.click('Settings');
  await lily.click('Room members');
  const originalOwner = (await requestRoom(host)).you.name;
  await clickByLabel(lily, 'Revoke co-Storyteller ' + originalOwner);
  await lily.evaluate(() => {
    [...document.querySelectorAll('dialog[aria-labelledby="room-confirm-heading"][open] button')]
      .find(button => button.textContent === 'Revoke co-Storyteller').click();
  });
  await eventually(async () => (await requestRoom(host)).you.seatEligible === false,
    'the former Storyteller to return to spectating with seat claims blocked');
  await eventually(async () => !(await host.hasButton('Grimoire'))
    && (await host.text()).includes('You can take a seat in the next game.'), 'the revoked Storyteller UI to clear');
  assert.equal(await host.hasButton('Request to travel in'), false);
  await clickByLabel(lily, 'Remove user Finn');
  await lily.evaluate(() => {
    [...document.querySelectorAll('dialog[aria-labelledby="room-confirm-heading"][open] button')]
      .find(button => button.textContent === 'Remove user').click();
  });
  await eventually(async () => !(await requestRoom(lily)).members.some(member => member.name === 'Finn'),
    'the owner to remove a spectator through the Room members drawer');

  const nativeHost = await browser.page();
  await hostRoom(nativeHost, origin, 'Drag host');
  for (let count = 1; count <= 4; count++) {
    await nativeHost.click('Add Seat');
    await waitForSeats(nativeHost, Array.from({ length: count }, (_, index) => 'Seat ' + (index + 1)));
  }
  const nativeRoom = await requestRoom(nativeHost);
  const [first, source, occupied, target] = nativeRoom.seatSlots.map(({ id }) => id);
  const emil = await joinRoom('Emil 2', origin + '/join?code=' + nativeRoom.code);
  await clickByLabel(emil, 'Claim seat 3');
  await waitForSeats(nativeHost, ['Seat 1', 'Seat 2', 'Emil 2', 'Seat 4']);
  await moveSeatWithMouse(nativeHost, {
    from: 2, to: 4, expected: ['Seat 1', 'Emil 2', 'Seat 3', 'Seat 4'],
  });
  assert.deepEqual((await requestRoom(nativeHost)).seatSlots.map(({ id }) => id), [first, occupied, target, source]);
  const second = await joinRoom('Second Guest', origin + '/join?code=' + nativeRoom.code);
  await clickByLabel(second, 'Claim seat 3');
  await waitForSeats(nativeHost, ['Seat 1', 'Emil 2', 'Second Guest', 'Seat 4']);
  await moveSeatWithMouse(nativeHost, {
    from: 2, to: 3, nearDivider: true, expected: ['Seat 1', 'Second Guest', 'Emil 2', 'Seat 4'],
    capture: captures && join(captures, 'seat-one-over-drag.png'),
  });
  assert.deepEqual((await requestRoom(nativeHost)).seatSlots.map(({ id }) => id), [first, target, occupied, source]);
  if (captures) await nativeHost.fullPageScreenshot(join(captures, 'seat-one-over-result.png'));
  await moveSeatWithMouse(nativeHost, {
    from: 3, to: 4, expected: ['Seat 1', 'Second Guest', 'Seat 3', 'Emil 2'],
    async duringDrag() {
      const response = await fetch(origin + '/api/rooms/' + nativeRoom.code + '/join', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Viewer', spectator: true }),
      });
      assert.equal(response.status, 201);
      await eventually(() => nativeHost.evaluate(() => [...document.querySelectorAll('.chat-form option')]
        .some(option => option.textContent === 'Whisper to New Viewer')), 'the unrelated spectator update during the drag');
      assert.equal(await nativeHost.evaluate(() => Boolean(document.querySelector('.town-board[data-seat-dragging]'))), true);
    },
  });
  assert.deepEqual((await requestRoom(nativeHost)).seatSlots.map(({ id }) => id), [first, target, source, occupied]);
  await moveSeatWithMouse(nativeHost, {
    from: 1, to: 4, mode: 'swap', expected: ['Emil 2', 'Second Guest', 'Seat 3', 'Seat 4'],
  });
  assert.deepEqual((await requestRoom(nativeHost)).seatSlots.map(({ id }) => id), [occupied, target, source, first]);
  await moveSeatWithMouse(nativeHost, {
    from: 1, to: 3, mode: 'swap', nearDivider: true, expected: ['Seat 1', 'Second Guest', 'Emil 2', 'Seat 4'],
    capture: captures && join(captures, 'seat-swap-drag.png'),
  });
  assert.deepEqual((await requestRoom(nativeHost)).seatSlots.map(({ id }) => id), [source, target, occupied, first]);

  const legacyHost = await browser.page();
  const legacyResponse = await fetch(origin + '/api/rooms', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostName: 'Legacy host' }),
  });
  assert.equal(legacyResponse.status, 201);
  const { room: legacyRoom } = await legacyResponse.json();
  const legacyEndpoint = '/api/rooms/' + legacyRoom.code;
  const [legacyCookieName, legacyCookieValue] = legacyResponse.headers.getSetCookie()
    .find(cookie => cookie.startsWith('clocktower_room_')).split(';')[0].split('=', 2);
  for (const name of ['Old Alice', 'Old Bob']) {
    const joined = await fetch(origin + legacyEndpoint + '/join', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    });
    assert.equal(joined.status, 201);
    assert.equal((await joined.json()).room.you.kind, 'player');
  }
  await legacyHost.send('Network.setCookie', { name: legacyCookieName, value: legacyCookieValue,
    url: origin + legacyEndpoint, path: legacyEndpoint, sameSite: 'Strict', httpOnly: true });
  await legacyHost.goto(origin + '/room/' + legacyRoom.code);
  await waitForSeats(legacyHost, ['Old Alice', 'Old Bob']);
  assert.equal(await legacyHost.hasButton('Add Seat'), true);
  assert.equal((await requestRoom(legacyHost)).seatSlots, undefined, 'Viewing controls keeps legacy auto-seating until an edit');
  await dragSeat(legacyHost, 'Old Alice', 'Old Bob', 'swap');
  await waitForSeats(legacyHost, ['Old Bob', 'Old Alice']);
  assert.equal((await requestRoom(legacyHost)).seatSlots.length, 2);

  assert.deepEqual(browser.errors, []);
  console.log('Browser seating passed: initial controls, native drag, legacy seating conversion, spectator updates during drag, and active-game guards.');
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
