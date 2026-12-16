import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, projectRoom, updateViewRevisions } from '../lib/rooms.mjs';
import { getDefaultScript, getScripts, normalizeScript } from '../lib/scripts.mjs';

function createGame(script = getDefaultScript()) {
  const { room, token } = createRoom({ hostName: 'Storyteller', script });
  const host = authenticate(room, token);
  const act = (member, type, action = {}) => applyAction(room, member, { type, ...action });
  const view = (member = host) => projectRoom(room, member);
  const guest = (name, spectator = false) => authenticate(room, joinRoom(room, { name, spectator }).token);
  const seat = (member, roleId, alignment = 'good', afterId) =>
    act(host, 'seatTraveller', { playerId: member.id, roleId, alignment, afterId });
  const ballot = (supporters) => {
    const { id: nominationId, order } = room.nomination;
    act(host, 'beginVote', { nominationId, secondsPerSeat: 1 });
    for (const playerId of supporters) {
      const player = room.members.find(member => member.id === playerId);
      act(player, 'vote', { nominationId, yes: true });
    }
    const { startsAt, stepMs } = room.nomination.clock;
    advanceTimedVote(room, startsAt + stepMs * order.length);
    return nominationId;
  };
  return { room, host, act, view, guest, seat, ballot };
}

test('the selected Traveller joins late with a public role and private alignment', () => {
  const { room, host, act, view, guest, seat } = createGame();
  const alex = guest('Alex');
  const bea = guest('Bea');
  const otherPlayers = ['Cam', 'Dev', 'Eli'].map(name => guest(name));
  act(host, 'deal', { roleIds: ['chef', 'imp', 'empath', 'monk', 'washerwoman'] });
  act(host, 'phase', { phase: 'day' });
  const late = guest('Late guest');
  const watcher = guest('Watcher', true);
  assert.equal(late.kind, 'spectator');
  assert.throws(() => act(late, 'sit'), /lobby/);
  assert.throws(() => act(late, 'requestTraveller', { roleId: 'imp' }), /Traveller character/);
  assert.throws(() => act(late, 'seatTraveller', { playerId: late.id, roleId: 'thief', alignment: 'evil' }),
    /Only the Storyteller/);
  const previous = structuredClone(room);
  act(late, 'requestTraveller', { roleId: 'thief' });
  updateViewRevisions(previous, room);
  assert.equal(view(alex).revision, previous.revision);
  assert.equal(view(watcher).members.find(({ id }) => id === late.id), undefined);
  assert.equal(view(late).you.travellerRequest, 'thief');
  assert.equal(view().members.find(({ id }) => id === late.id).travellerRequest, 'thief');
  seat(late, 'thief', 'evil', alex.id);
  assert.deepEqual(room.seats, [alex.id, late.id, bea.id, ...otherPlayers.map(({ id }) => id)]);
  for (const member of [alex, watcher]) {
    const traveller = view(member).members.find(({ id }) => id === late.id);
    assert.equal(traveller.roleId, 'thief');
    assert.equal(traveller.traveller, true);
    assert.equal(Object.hasOwn(traveller, 'alignment'), false);
    assert.equal(Object.hasOwn(traveller, 'shownAlignment'), false);
  }
  assert.equal(view(late).you.alignment, 'evil');
  assert.equal(view().members.find(({ id }) => id === late.id).alignment, 'evil');
  assert.throws(() => seat(watcher, 'thief'), /already in play/);
  assert.throws(() => act(host, 'assign', { playerId: alex.id, roleId: 'bureaucrat' }), /spectator/);
  assert.throws(() => act(host, 'assign', { playerId: late.id, roleId: 'thief', shownRoleId: 'chef' }), /actual character/);
  const order = [...room.seats];
  const otherTraveller = 'apprentice'; // From Bad Moon Rising, available on Trouble Brewing too.
  assert.ok(view().travellerRoles.some(role => role.id === otherTraveller));
  act(host, 'assign', { playerId: late.id, roleId: otherTraveller });
  assert.equal(view(late).you.roleId, otherTraveller);
  assert.equal(view(late).you.alignment, 'evil');
  assert.equal(view(watcher).members.find(member => member.id === late.id).alignment, undefined);
  assert.deepEqual(room.seats, order);

  act(host, 'phase', { phase: 'night' });
  act(host, 'voiceVisitCottage', { playerId: late.id });
  act(host, 'nightPrompt', { playerId: late.id, text: 'Choose a player.', choiceCount: 1, expectedRevision: view().revision });
  act(late, 'travelOut');
  assert.equal(view(late).you.kind, 'spectator');
  assert.deepEqual(room.seats, [alex.id, bea.id, ...otherPlayers.map(({ id }) => id)]);
  assert.equal(view(late).you.roleId, null);
  assert.equal(view().nightPrompts.length, 0);
  assert.equal(view().voice.channelId, 'cottage:' + host.id);
});

test('Traveller approval checks the current request and preserves manual seating', () => {
  const { room, host, act, guest, seat } = createGame();
  const pending = guest('Travel Guest', true);
  const fields = { playerId: pending.id, roleId: 'thief', alignment: 'good', expectedRequest: 'thief' };
  act(pending, 'requestTraveller', { roleId: 'thief' });
  act(pending, 'requestTraveller', { roleId: null });
  assert.throws(() => act(host, 'seatTraveller', fields), /Traveller request changed/);
  assert.equal(pending.kind, 'spectator');
  assert.deepEqual(room.seats, []);

  act(pending, 'requestTraveller', { roleId: 'bureaucrat' });
  assert.throws(() => act(host, 'seatTraveller', fields), /Traveller request changed/);
  assert.equal(pending.travellerRequest, 'bureaucrat');
  act(host, 'seatTraveller', { ...fields, expectedRequest: 'bureaucrat' });
  assert.equal(pending.roleId, 'thief');

  const manual = guest('Manual guest', true);
  seat(manual, 'bureaucrat');
  assert.deepEqual(room.seats, [pending.id, manual.id]);
});

test('Traveller seats stay out of the role bag and Apprentice wakes on their own first night', () => {
  const bmr = getScripts().find(script => script.name === 'Bad Moon Rising');
  const { room, host, act, view, guest, seat } = createGame(bmr);
  const a = guest('Alex');
  const b = guest('Bea');
  const traveller = guest('Late arrival', true);
  seat(traveller, 'matron');
  assert.throws(() => act(host, 'deal', { roleIds: ['sailor', 'pukka', 'matron'] }), /non-Traveller seat/);
  assert.throws(() => act(host, 'deal', { roleIds: ['sailor', 'apprentice'] }), /separately/);
  act(host, 'deal', { roleIds: ['sailor', 'pukka'] });
  assert.equal(traveller.roleId, 'matron');
  assert.deepEqual([a.roleId, b.roleId].sort(), ['pukka', 'sailor']);
  for (const name of ['Cam', 'Dev', 'Eli']) {
    act(host, 'assign', { playerId: guest(name).id, roleId: 'sailor' });
  }
  act(host, 'phase', { phase: 'day' });
  const apprentice = guest('Apprentice');
  seat(apprentice, 'apprentice', 'evil');
  act(host, 'phase', { phase: 'night' });
  assert.equal(view().nightOrder.find(step => step.playerId === apprentice.id).firstNight, true);
  act(host, 'phase', { phase: 'day' });
  act(host, 'phase', { phase: 'night' });
  assert.equal(view().nightOrder.some(step => step.playerId === apprentice.id), false);
  assert.equal(room.script.roles.length, 25);
});

test('exile counts all seats, preserves ghost votes, and keeps the day’s execution available', () => {
  const { room, host, act, view, guest, seat, ballot } = createGame();
  const [alex, bea, cam, dev, eli, finn, gail] = ['Alex', 'Bea', 'Cam', 'Dev', 'Eli', 'Finn', 'Gail'].map(name => guest(name));
  act(host, 'deal', { roleIds: ['chef', 'empath', 'monk', 'washerwoman', 'slayer', 'spy', 'imp'] });
  act(host, 'phase', { phase: 'day' });
  const traveller = guest('Traveller');
  seat(traveller, 'thief');
  const watcher = guest('Watcher');
  act(host, 'alive', { playerId: bea.id, alive: false });
  act(host, 'alive', { playerId: cam.id, alive: false });
  act(host, 'alive', { playerId: dev.id, alive: false });
  act(host, 'openNominations');
  act(host, 'nominate', { playerId: eli.id, nominatorId: alex.id });
  ballot([alex.id, bea.id, eli.id]);
  assert.equal(bea.deadVote, false);
  assert.equal(cam.deadVote, true);
  const block = { ...room.block };
  assert.equal(block.playerId, eli.id);
  assert.throws(() => act(watcher, 'callExile', { playerId: traveller.id }), /seated players/);
  act(bea, 'callExile', { playerId: traveller.id });
  assert.equal(view().nomination.threshold, 4);
  assert.equal(view().nomination.order.at(-1), traveller.id);
  assert.throws(() => act(host, 'alive', { playerId: traveller.id, alive: false }), /exile/);
  const nominationId = ballot([bea.id, cam.id, dev.id, gail.id]);
  assert.equal(view().nomination.stage, 'exile-result');
  assert.equal(traveller.alive, true);
  assert.equal(bea.deadVote, false);
  assert.equal(cam.deadVote, true);
  assert.throws(() => act(alex, 'resolveExile', { nominationId }), /Only the Storyteller/);
  act(host, 'resolveExile', { nominationId });
  assert.equal(traveller.alive, false);
  assert.equal(traveller.deadVote, true);
  assert.deepEqual(room.block, block);
  assert.equal(view().ballotHistory.at(-1).exileOutcome, 'died');
  assert.deepEqual(room.nominators, [alex.id]);
  assert.equal(room.dayClosed, false);
  act(host, 'resolveVote', { execute: true });
  assert.equal(room.lastExecution.playerId, eli.id);
  assert.equal(room.dayClosed, true);
  assert.ok([finn.id, gail.id].every(id => room.seats.includes(id)));
});

test('an exile can fail or be survived, and neither case can be retried on the same day', () => {
  const script = normalizeScript(['chef', 'imp', 'deviant', 'harlot']);
  const { room, host, act, view, guest, seat, ballot } = createGame(script);
  const a = guest('Alex');
  guest('Bea');
  act(host, 'deal', { roleIds: ['chef', 'imp'] });
  // Resume an older two-player game to keep the exile thresholds under test.
  room.phase = 'day';
  room.day = 1;
  const deviant = guest('Deviant');
  const harlot = guest('Harlot');
  seat(deviant, 'deviant');
  seat(harlot, 'harlot');
  assert.equal(view().nominationsOpen, false);
  act(a, 'callExile', { playerId: deviant.id });
  const nominationId = ballot([a.id, deviant.id]);
  act(host, 'resolveExile', { nominationId, survives: true });
  assert.equal(view().ballotHistory.at(-1).exileOutcome, 'survived');
  assert.equal(deviant.alive, true);
  assert.throws(() => act(a, 'callExile', { playerId: deviant.id }), /already faced exile today/);
  act(a, 'callExile', { playerId: harlot.id });
  ballot([a.id]);
  assert.equal(view().ballotHistory.at(-1).exileOutcome, 'failed');
  assert.deepEqual(view().exileTargets, [deviant.id, harlot.id]);
  assert.equal(room.block, null);
  assert.equal(view().nominationsOpen, false);
  act(host, 'phase', { phase: 'night' });
  act(host, 'phase', { phase: 'day' });
  act(a, 'callExile', { playerId: deviant.id });
  assert.equal(view().nomination.kind, 'exile');
});
