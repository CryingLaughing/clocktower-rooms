import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, projectRoom, RoomError,
} from '../lib/rooms.mjs';
import { getDefaultScript } from '../lib/scripts.mjs';
import { mediaScope } from '../lib/voice-gateway.mjs';

function table({ manualSeating = false, phase = 'day' } = {}) {
  const { room, token: hostToken } = createRoom({ hostName: 'Storyteller', script: getDefaultScript(), manualSeating });
  const host = authenticate(room, hostToken);
  const act = (member, type, fields) => applyAction(room, member, { type, ...fields });
  const hostAct = (type, fields) => act(host, type, fields);
  const view = (member = host) => projectRoom(room, member);
  const join = (name, spectator = false) => {
    const { token } = joinRoom(room, { name, spectator });
    return { token, member: authenticate(room, token) };
  };
  const seats = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli'].map(name => join(name));
  const players = seats.map(({ member }, index) => {
    if (manualSeating) {
      hostAct('addSeat');
      act(member, 'sit', { seatId: view().seatSlots.at(-1).id });
    }
    const roleId = ['drunk', 'chef', 'empath', 'scarletwoman', 'imp'][index];
    hostAct('assign', { playerId: member.id, roleId, ...(roleId === 'drunk' && { shownRoleId: 'washerwoman' }) });
    return member;
  });
  const slots = view().seatSlots;
  hostAct('phase', { phase });
  const occupancy = member => view(member).you.occupancyId ?? member.id;
  const empty = member => hostAct('emptySeat', {
    seatId: member.id, expectedPlayerId: member.id, expectedOccupancyId: occupancy(member), gameId: room.gameId,
  });
  const vacancy = index => {
    const seatId = view().seats[index];
    const projected = view().members.find(({ id }) => id === seatId);
    assert.equal(projected?.vacant, true);
    return seatId;
  };
  return { room, host, hostToken, players, seats, slots, act, hostAct, view, join, occupancy, empty, vacancy };
}

function fails(status, action) {
  assert.throws(action, error => error instanceof RoomError && error.status === status);
}

function countBallot(room, act, hostAct, yesVoters, options = {}) {
  const { id, order } = room.nomination;
  hostAct('beginVote', { nominationId: id, secondsPerSeat: 1, ...options });
  for (const member of yesVoters) act(member, 'vote', { nominationId: id, yes: true });
  const { startsAt, stepMs } = room.nomination.clock;
  assert.equal(advanceTimedVote(room, startsAt + stepMs * order.length), true);
  assert.equal(room.nomination, null);
}

test('a manual active seat retains its role and reminders through a vacant save and claim', () => {
  const { room, hostToken, players: [ada, ben, ...rest], seats, slots, act, hostAct, view, join, occupancy, vacancy } =
    table({ manualSeating: true });
  const { member: replacement, token: replacementToken } = join('New player');
  hostAct('reminder', { playerId: ada.id, text: 'Private Storyteller note' });
  const [reminder] = view().reminders;
  hostAct('lock', { locked: true });

  const expectedOccupancyId = occupancy(ada);
  fails(409, () => act(ada, 'vacateSeat', { expectedOccupancyId, gameId: 'previous-game' }));
  act(ada, 'vacateSeat', { expectedOccupancyId, gameId: room.gameId });
  const seatId = vacancy(0);
  assert.notEqual(seatId, ada.id);
  assert.deepEqual(view().seats, [seatId, ben.id, ...rest.map(({ id }) => id)]);
  assert.equal(view(ada).you.kind, 'spectator');
  assert.equal(view(ada).you.roleId, null);
  assert.equal(authenticate(room, seats[0].token).id, ada.id);
  assert.ok(!room.members.some(({ id }) => id === seatId), 'A vacancy is not a guest membership.');
  assert.equal(view().reminders[0].playerId, seatId);
  const publicVacancy = view(ben).members.find(({ id }) => id === seatId);
  assert.equal(publicVacancy.kind, 'player');
  assert.equal(publicVacancy.vacant, true);
  assert.equal(publicVacancy.roleId, undefined);
  assert.equal(publicVacancy.alignment, undefined);
  assert.equal(view(ben).reminders, undefined);
  fails(401, () => applyAction(room, publicVacancy, { type: 'vacateSeat' }));

  const saved = JSON.parse(JSON.stringify(room));
  const newMember = authenticate(saved, replacementToken);
  const oldMember = authenticate(saved, seats[0].token);
  const storyteller = authenticate(saved, hostToken);
  assert.equal(newMember.id, replacement.id);
  assert.equal(oldMember.id, ada.id);
  applyAction(saved, newMember, { type: 'sit', seatId });

  const replacementView = projectRoom(saved, newMember);
  const hostView = projectRoom(saved, storyteller);
  assert.deepEqual(hostView.seats, [replacement.id, ben.id, ...rest.map(({ id }) => id)]);
  assert.ok(!hostView.members.some(({ id }) => id === seatId));
  assert.equal(replacementView.you.roleId, 'washerwoman');
  assert.equal(replacementView.you.alignment, 'good');
  assert.equal(replacementView.you.shownRoleId, undefined);
  assert.equal(projectRoom(saved, oldMember).you.roleId, null);
  assert.equal(hostView.members.find(({ id }) => id === replacement.id).roleId, 'drunk');
  assert.deepEqual(hostView.reminders, [{ ...reminder, playerId: replacement.id }]);
  fails(409, () => applyAction(saved, oldMember, { type: 'sit', seatId }));

  const staleVacate = { type: 'vacateSeat', expectedOccupancyId: replacementView.you.occupancyId, gameId: saved.gameId };
  applyAction(saved, newMember, staleVacate);
  const freshVacancy = projectRoom(saved, storyteller).seats[0];
  applyAction(saved, newMember, { type: 'sit', seatId: freshVacancy });
  assert.notEqual(projectRoom(saved, newMember).you.occupancyId, staleVacate.expectedOccupancyId);
  fails(409, () => applyAction(saved, newMember, staleVacate));
  fails(409, () => applyAction(saved, storyteller, {
    ...staleVacate, type: 'emptySeat', seatId: newMember.id, expectedPlayerId: newMember.id,
  }));

  applyAction(saved, storyteller, { type: 'reset' });
  assert.deepEqual(projectRoom(saved, storyteller).seatSlots, [
    { id: slots[0].id, playerId: replacement.id }, ...slots.slice(1),
  ]);
});

test('handoff preserves the block, consumed ghost vote and used nomination rights', () => {
  const { room, players: [ada, ben, cara, drew, eli], act, hostAct, view, join, occupancy, empty, vacancy } = table();
  const nextBen = join('New Ben').member;
  const nextAda = join('New Ada').member;
  hostAct('openNominations');
  hostAct('nominate', { nominatorId: ada.id, playerId: ben.id });
  countBallot(room, act, hostAct, [ben], { weights: [{ playerId: ben.id, weight: 3 }] });
  assert.equal(view().block.playerId, ben.id);
  hostAct('alive', { playerId: ada.id, alive: false });
  hostAct('nominate', { nominatorId: cara.id, playerId: ada.id });
  countBallot(room, act, hostAct, [ada], { secret: true });
  assert.equal(view(ada).you.deadVote, false);
  const history = view().ballotHistory;

  const expectedSeat = { seatId: ben.id, expectedOccupancyId: occupancy(ben), gameId: room.gameId };
  fails(403, () => act(drew, 'emptySeat', { ...expectedSeat, expectedPlayerId: ben.id }));
  fails(409, () => hostAct('emptySeat', { ...expectedSeat, expectedPlayerId: cara.id }));
  empty(ben);
  act(nextBen, 'sit', { seatId: vacancy(1) });
  empty(ada);
  act(nextAda, 'sit', { seatId: vacancy(0) });
  assert.deepEqual(view().seats, [nextAda.id, nextBen.id, cara.id, drew.id, eli.id]);
  assert.equal(view().block.playerId, nextBen.id);
  assert.equal(view(nextAda).you.alive, false);
  assert.equal(view(nextAda).you.deadVote, false);
  assert.equal(view(drew).members.find(({ id }) => id === nextAda.id).deadVote, true);
  assert.deepEqual(view().ballotHistory, history, 'Completed ballots retain their original attribution.');
  assert.throws(() => hostAct('nominate', { nominatorId: drew.id, playerId: nextBen.id }), /already been nominated/);
  assert.throws(() => hostAct('nominate', { nominatorId: drew.id, playerId: nextAda.id }), /already been nominated/);

  hostAct('nominate', { nominatorId: drew.id, playerId: eli.id });
  fails(403, () => act(nextAda, 'vote', { nominationId: room.nomination.id, yes: true }));
  hostAct('cancelVote', { nominationId: room.nomination.id });
  hostAct('alive', { playerId: nextAda.id, alive: true });
  assert.throws(() => hostAct('nominate', { nominatorId: nextAda.id, playerId: eli.id }), /already nominated/);
});

test('live ballots reject seat changes and a vacant seat passes in clockwise order', () => {
  const { room, players: [ada, ben, cara, drew, eli], act, hostAct, view, join, occupancy, empty, vacancy } = table();
  const replacement = join('Guest').member;
  empty(ada);
  const seatId = vacancy(0);
  const assertFrozen = () => {
    const before = structuredClone(room);
    fails(409, () => act(ben, 'vacateSeat', { expectedOccupancyId: occupancy(ben), gameId: room.gameId }));
    fails(409, () => empty(cara));
    fails(409, () => act(replacement, 'sit', { seatId }));
    assert.deepEqual(room, before);
  };
  hostAct('openNominations');
  hostAct('nominate', { nominatorId: ben.id, playerId: cara.id });
  assert.deepEqual(view().nomination.order, [drew.id, eli.id, seatId, ben.id, cara.id]);
  assert.equal(view().nomination.threshold, 3, 'An unclaimed living seat counts toward the majority.');
  assertFrozen();
  countBallot(room, act, hostAct, []);
  const { playerId, yes, playerName } = view().ballotHistory[0].ballots[2];
  assert.deepEqual({ playerId, yes }, { playerId: seatId, yes: false });
  if (playerName !== undefined) assert.equal(playerName, 'Seat 1');

  hostAct('setFiddler', { enabled: true });
  hostAct('startPointing', { kind: 'fiddler' });
  assertFrozen();
  hostAct('cancelPointingVote', { voteId: room.pointingVote.id });
  hostAct('reset');
  assert.equal(view().phase, 'lobby');
  assert.deepEqual(view().seats, [ben.id, cara.id, drew.id, eli.id]);
  assert.ok(!view().members.some(member => member.vacant));
});

test('a night handoff rotates the old call and keeps individual prompts and chat personal', () => {
  const { room, host, players: [ada, ben], act, hostAct, view, join, empty, vacancy } = table({ phase: 'night' });
  const replacement = join('New player').member;
  hostAct('nightDone', { playerId: ada.id, done: true });
  hostAct('nightPrompt', { playerId: ada.id, text: 'Private prompt for Ada', choiceCount: 1, expectedRevision: view().revision });
  hostAct('nightPrompt', { playerId: ben.id, text: 'Private prompt for Ben', choiceCount: 1, expectedRevision: view().revision });
  hostAct('nightCard', { playerId: ada.id, expectedRevision: view().revision, kind: 'number', value: 4 });
  const bluffIds = view().nightBriefing.bluffs.slice(0, 3);
  hostAct('nightCard', { playerId: ada.id, expectedRevision: view().revision, kind: 'bluffs', roleIds: bluffIds });
  assert.deepEqual(view(ada).bluffs[0].roleIds, bluffIds);
  const promptId = view(ada).nightPrompts.find(prompt => prompt.choiceCount === 1).id;
  hostAct('voiceVisitCottage', { playerId: ada.id });
  hostAct('voiceInviteNight', { chatId: view().voice.nightChat.id, playerIds: [ben.id] });
  act(ben, 'voiceAnswerNightInvite', { inviteId: view(ben).voice.nightInvite.id, accept: true });
  act(ada, 'chat', { text: 'Private cottage history' });
  act(host, 'chat', { to: ada.id, text: 'Private whisper history' });
  const previousScope = mediaScope(room, ada);
  assert.equal(mediaScope(room, ben), previousScope);
  const previousChat = structuredClone(room.chat);

  empty(ada);
  const seatId = vacancy(0);
  assert.equal(view(ada).voice.channelId, 'spectators-voice');
  assert.equal(mediaScope(room, ada), mediaScope(room, replacement));
  assert.notEqual(mediaScope(room, ada), previousScope);
  assert.notEqual(mediaScope(room, ben), previousScope);
  assert.equal(view().voice.nightChat, undefined);
  act(replacement, 'sit', { seatId });
  assert.deepEqual(room.chat, previousChat);
  assert.equal(view(replacement).voice.channelId, 'cottage:' + replacement.id);
  assert.notEqual(mediaScope(room, replacement), previousScope);
  assert.deepEqual(view(replacement).nightPrompts, []);
  assert.equal(view(replacement).bluffs, undefined);
  assert.deepEqual(view(replacement).chat, []);
  assert.deepEqual(view(ada).chat.map(({ text }) => text), ['Private cottage history', 'Private whisper history']);
  assert.deepEqual(view(ben).nightPrompts.map(({ text }) => text), ['Private prompt for Ben']);
  assert.equal(view().nightOrder.find(({ playerId }) => playerId === replacement.id).done, true);
  fails(404, () => act(replacement, 'answerNightPrompt', { promptId, playerIds: [ben.id] }));
  act(replacement, 'chat', { text: 'New cottage message' });
  assert.ok(!view(ada).chat.some(({ text }) => text === 'New cottage message'));
});
