import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, projectRoom } from '../lib/rooms.mjs';
import { normalizeScript } from '../lib/scripts.mjs';
import { expectedSetupCounts } from '../public/setup-guide.mjs';

const messenger = { id: 'messenger', name: 'Messenger', team: 'townsfolk', ability: 'Exchange a private signal.',
  special: [
    { type: 'signal', name: 'card', time: 'firstNight', value: 'The lantern is lit' },
    { type: 'signal', name: 'player', time: 'firstNight', value: 'Lantern received' },
    { type: 'signal', name: 'player', time: 'otherNight', value: 'Later signal' },
  ] };

function game(roles = ['chef', 'empath', 'monk', 'washerwoman', 'baron', 'boomdandy', 'imp', messenger], size = 8) {
  const script = normalizeScript([{ id: '_meta', name: 'Clocktower role workflows' }, ...roles]);
  const { room, token } = createRoom({ hostName: 'Storyteller', script });
  const storyteller = authenticate(room, token);
  const players = Array.from({ length: size }, (_, index) =>
    authenticate(room, joinRoom(room, { name: 'Player ' + (index + 1) }).token));
  const spectator = authenticate(room, joinRoom(room, { name: 'Observer', spectator: true }).token);
  const act = (actor, type, fields = {}) => applyAction(room, actor, { type, ...fields });
  const host = (type, fields) => act(storyteller, type, fields);
  const state = (viewer = storyteller) => projectRoom(room, viewer);
  const assign = roleIds => roleIds.forEach((roleId, index) => host('assign', { roleId, playerId: players[index].id }));
  return { room, players, spectator, act, host, state, assign };
}

test('Gardener drafts are private, survive persistence and send one reviewed revision', () => {
  const { room, players, spectator, act, host, state } = game();
  const [first] = players;
  host('assign', { playerId: first.id, roleId: 'chef' });
  assert.equal(state(first).you.roleId, 'chef');
  assert.ok(state().npcRoles.some(role => role.id === 'gardener' && role.team === 'loric'));
  assert.throws(() => act(first, 'setNpc', { roleId: 'gardener', enabled: true }), /Storyteller/);
  host('setNpc', { roleId: 'gardener', enabled: true });
  assert.deepEqual(state(spectator).activeNpcs.map(role => role.id), ['gardener']);
  host('beginRoleDraft');
  const originalVersion = state().roleDraft.version;
  assert.throws(() => host('sendRoleDraft', { version: originalVersion }), /every seat before sending/);
  host('assignDraftRole', { version: originalVersion, playerId: first.id, roleId: 'boomdandy', shownRoleId: 'messenger' });
  assert.throws(() => host('sendRoleDraft', { version: originalVersion }), /assignments changed/);
  assert.throws(() => host('assign', { playerId: first.id, roleId: 'imp' }), /Character setup/);
  assert.throws(() => host('phase', { phase: 'night' }), /Send or discard/);
  assert.equal(state(first).you.roleId, 'chef');
  assert.equal(state(first).roleDraft, undefined);
  assert.equal(state(spectator).roleDraft, undefined);
  assert.equal(state().roleDraft.assignments[0].roleId, 'boomdandy');
  assert.deepEqual(JSON.parse(JSON.stringify(room)).roleDraft.assignments, room.roleDraft.assignments);

  for (const [i, player] of players.slice(1).entries()) {
    host('assignDraftRole', { version: state().roleDraft.version, playerId: player.id,
      roleId: ['chef', 'empath', 'monk', 'washerwoman', 'baron', 'imp', 'messenger'][i] });
  }
  host('sendRoleDraft', { version: state().roleDraft.version });
  assert.equal(state().roleDraft, undefined);
  assert.equal(state(first).you.roleId, 'messenger');
  assert.equal(state(first).you.alignment, 'good');
  assert.equal(state(players[1]).members.find(member => member.id === first.id).roleId, undefined);
  assert.equal(state().members.find(member => member.id === first.id).roleId, 'boomdandy');
});

test('a private bag cannot be sent to changed seating and mixed scripts expose the selected Lil’ Monsta setup only to hosts', () => {
  const roles = ['chef', 'empath', 'monk', 'baron', 'boomdandy', 'imp', 'lilmonsta', 'slayer'];
  const { room, players, host, state } = game(roles, 5);
  host('setSetupDemon', { roleId: 'lilmonsta' });
  assert.equal(state().setupDemon, 'lilmonsta');
  assert.equal(state(players[0]).setupDemon, undefined);
  assert.deepEqual(expectedSetupCounts(8, ['baron'], true), [[3, 3, 2, 0]]);
  host('beginRoleDraft', { roleIds: ['chef', 'empath', 'monk', 'baron', 'boomdandy'] });
  const draft = state().roleDraft;
  const late = authenticate(room, joinRoom(room, { name: 'Late player' }).token);
  assert.equal(state(late).you.roleId, null);
  assert.equal(state().roleDraft.stale, true);
  assert.throws(() => host('sendRoleDraft', { version: draft.version }), /seats changed/);
  host('discardRoleDraft', { version: draft.version });
  assert.throws(() => host('deal', { roleIds: ['chef', 'empath', 'monk', 'baron', 'boomdandy', 'imp'] }), /replaces the Demon token/);
  host('deal', { roleIds: ['chef', 'empath', 'monk', 'baron', 'boomdandy', 'slayer'] });
  host('phase', { phase: 'night' });
  assert.ok(state().nightMilestones.some(step => step.id === 'lilmonsta'));
});

test('the Drunk, Lunatic and Marionette require individual setup', () => {
  const hidden = ['drunk', 'lunatic', 'marionette'];
  const ordinary = ['chef', 'empath', 'monk', 'washerwoman', 'imp'];
  const { players, host, state } = game([...ordinary, ...hidden], ordinary.length);
  host('assign', { playerId: players[0].id, roleId: 'chef' });
  const before = players.map(player => state(player).you.roleId);
  for (const roleId of hidden) {
    const bag = [roleId, ...ordinary.slice(1)];
    for (const action of ['beginRoleDraft', 'deal']) {
      assert.throws(() => host(action, { roleIds: bag }), { status: 400, message: /Assign by seat/ });
      assert.equal(state().roleDraft, undefined);
      assert.deepEqual(players.map(player => state(player).you.roleId), before);
    }
  }
});

test('Assign by seat keeps actual characters private and applies the Storyteller’s shown choices', () => {
  const { players, spectator, host, state } = game(['drunk', 'lunatic', 'marionette', 'chef', 'saint', 'empath', 'imp', 'pukka'], 5);
  const roles = [
    ['drunk', 'chef', 'good'],
    ['lunatic', 'pukka', 'evil'],
    ['marionette', 'saint', 'good'],
    ['imp', 'imp', 'evil'],
    ['empath', 'empath', 'good'],
  ];
  host('beginRoleDraft');
  const assign = (index, roleId, shownRoleId) =>
    host('assignDraftRole', { version: state().roleDraft.version, playerId: players[index].id, roleId, shownRoleId });
  assert.throws(() => assign(0, 'drunk', 'imp'), { status: 400 });
  assert.throws(() => assign(1, 'lunatic', 'chef'), { status: 400 });
  for (const [index, [roleId, shownRoleId]] of roles.entries()) assign(index, roleId, shownRoleId);
  assert.deepEqual(players.map(player => state(player).you.roleId), Array(5).fill(null));
  for (const viewer of [...players, spectator]) assert.equal(state(viewer).roleDraft, undefined);

  host('sendRoleDraft', { version: state().roleDraft.version });
  for (const [index, [actualRoleId, shownRoleId, shownAlignment]] of roles.entries()) {
    const viewer = players[index];
    assert.equal(state().members.find(member => member.id === viewer.id).roleId, actualRoleId);
    assert.equal(state(viewer).you.roleId, shownRoleId);
    assert.equal(state(viewer).you.alignment, shownAlignment);
    assert.ok(state(viewer).members.every(member => member.id === viewer.id
      || member.roleId === undefined && member.shownRoleId === undefined));
  }
});

test('saved hidden-character reviews can be completed and sent safely', () => {
  const roles = [
    ['drunk', 'chef', 'good', 'good'],
    ['lunatic', 'pukka', 'good', 'evil'],
    ['marionette', 'saint', 'evil', 'good'],
    ['imp', 'imp', 'evil', 'evil'],
    ['empath', 'empath', 'good', 'good'],
  ];
  const roleIds = roles.map(([id]) => id);
  for (const needsChoice of [false, true]) {
    const { room, players, spectator, state } = game([...roleIds, 'chef', 'pukka', 'saint'], roles.length);
    room.roleDraft = {
      version: 'saved-hidden-character-review',
      selectedRoleIds: roleIds,
      selectedShownRoleIds: ['chef', 'pukka', needsChoice ? null : 'saint', null, null],
      assignments: roles.map(([roleId, shown, alignment, shownAlignment], index) => ({
        playerId: players[index].id, roleId, alignment,
        shownRoleId: needsChoice && roleId === 'marionette' ? null : shown,
        shownAlignment: needsChoice && roleId === 'marionette' ? null : shownAlignment,
      })),
    };
    const restored = JSON.parse(JSON.stringify(room));
    const restoredMember = ({ id }) => restored.members.find(member => member.id === id);
    const storyteller = restoredMember(state().you);
    const view = viewer => projectRoom(restored, restoredMember(viewer));
    const hostAct = (type, fields) => applyAction(restored, storyteller, { type, ...fields });
    for (const viewer of [...players, spectator]) assert.equal(view(viewer).roleDraft, undefined);
    assert.deepEqual(players.map(player => view(player).you.roleId), Array(roles.length).fill(null));
    if (needsChoice) {
      assert.throws(() => hostAct('sendRoleDraft', { version: restored.roleDraft.version }), { status: 409 });
      assert.deepEqual(players.map(player => view(player).you.roleId), Array(roles.length).fill(null));
      const edit = { version: restored.roleDraft.version, playerId: players[2].id, roleId: 'marionette' };
      assert.throws(() => hostAct('assignDraftRole', edit), { status: 400 });
      assert.equal(restored.roleDraft.assignments[2].shownRoleId, null);
      hostAct('assignDraftRole', { ...edit, shownRoleId: 'saint' });
    }
    hostAct('sendRoleDraft', { version: restored.roleDraft.version });
    assert.equal(restored.roleDraft, undefined);
    assert.deepEqual(players.map(player => view(player).you.roleId), roles.map(([, shownRoleId]) => shownRoleId));
    assert.equal(view(spectator).members.find(member => member.id === players[2].id).roleId, undefined);
  }
});

test('Ferryman restores spent ghost votes once and leaves a ready ballot untouched', () => {
  const { players, host, state, assign } = game();
  assign(['chef', 'empath', 'monk', 'washerwoman', 'baron', 'boomdandy', 'imp', 'messenger']);
  host('phase', { phase: 'day' });
  host('setNpc', { roleId: 'ferryman', enabled: true });
  const [spent, unspent, nominator, nominee] = players;
  for (const player of [spent, unspent]) host('alive', { playerId: player.id, alive: false });
  spent.deadVote = false;
  host('openNominations');
  host('nominate', { playerId: nominee.id, nominatorId: nominator.id });
  assert.throws(() => host('restoreGhostVotes'), /current vote/);
  host('cancelVote', { nominationId: state().nomination.id });
  host('restoreGhostVotes', { expectedDay: 1 });
  assert.equal(state(spent).you.deadVote, true);
  assert.equal(state(unspent).you.deadVote, true);
  assert.equal(state(nominator).you.deadVote, false);
  assert.equal(state().ferrymanDay, 1);
  host('setNpc', { roleId: 'ferryman', enabled: false });
  host('setNpc', { roleId: 'ferryman', enabled: true });
  assert.throws(() => host('restoreGhostVotes'), /already restored/);
});

test('executing Boomdandy from the Begin night dialog keeps the day open for resolving the explosion', () => {
  const { room, players, act, host, state, assign } = game();
  assign(['chef', 'empath', 'monk', 'washerwoman', 'baron', 'boomdandy', 'imp', 'messenger']);
  host('phase', { phase: 'day' });
  const boomdandy = players[5];
  host('openNominations');
  host('nominate', { playerId: boomdandy.id, nominatorId: players[0].id });
  const { id, order } = state().nomination;
  host('beginVote', { nominationId: id, secondsPerSeat: 1 });
  for (const player of players) act(player, 'vote', { nominationId: id, yes: true });
  const { startsAt, stepMs } = room.nomination.clock;
  advanceTimedVote(room, startsAt + stepMs * order.length);
  const { block, day } = state();
  host('resolveVote', { execute: true, startNight: true, expectedDay: day, expectedBlock: block });
  assert.equal(state().phase, 'day');
  assert.equal(state().dayClosed, true);
  assert.ok(state().pointingOptions.boomdandySurvivors);
  host('phase', { phase: 'night' });
  assert.equal(state().phase, 'night');
});

test('Boomdandy uses public pointing after execution even when it survived, and a tie ends the day', () => {
  const { room, players, spectator, act, host, state, assign } = game();
  assign(['chef', 'empath', 'monk', 'washerwoman', 'baron', 'boomdandy', 'imp', 'messenger']);
  host('phase', { phase: 'day' });
  const [a, b, c, d, e, boomdandy, demon, other] = players;
  assert.throws(() => host('startPointing', { kind: 'boomdandy' }), /Execute the Boomdandy/);
  host('executePlayer', { playerId: boomdandy.id, dies: false });
  assert.equal(state().lastExecution.died, false);
  assert.throws(() => host('startPointing', { kind: 'boomdandy' }), /explosion deaths/);
  for (const player of [a, b, c, d, e]) host('alive', { playerId: player.id, alive: false });
  a.deadVote = false;
  host('startPointing', { kind: 'boomdandy' });
  const voteId = state().pointingVote.id;
  assert.deepEqual(state(spectator).pointingVote.candidateIds, [boomdandy.id, demon.id, other.id]);
  act(a, 'pointAtPlayer', { voteId, playerId: demon.id });
  act(b, 'pointAtPlayer', { voteId, playerId: other.id });
  host('countdownPointingVote', { voteId });
  assert.ok(state().pointingVote.countdownEndsAt >= Date.now() + 9_000);
  advanceTimedVote(room, state().pointingVote.countdownEndsAt);
  host('resolveBoomdandyVote', { voteId });
  assert.equal(state(demon).you.alive, true);
  assert.equal(state(other).you.alive, true);
  assert.equal(state(a).you.deadVote, false);
  assert.equal(state().dayClosed, true);
  assert.throws(() => host('startPointing', { kind: 'boomdandy' }), /Execute the Boomdandy/);
});

test('script-defined night cards and replies use the visible character and private audience', () => {
  const { players, spectator, act, host, state, assign } = game();
  assign(['messenger', 'empath', 'monk', 'washerwoman', 'baron', 'boomdandy', 'imp', 'chef']);
  host('phase', { phase: 'night' });
  const [receiver, other] = players;
  const { gameId: expectedGameId, day: expectedDay } = state();
  const delivery = player => ({ expectedGameId, expectedDay, expectedOccupancyId: player.occupancyId ?? player.id });
  assert.deepEqual(state(receiver).nightSignalReplies, ['Lantern received']);
  assert.equal(state(other).nightSignalReplies, undefined);
  assert.throws(() => act(other, 'configuredNightReply', { ...delivery(other), label: 'Lantern received' }), /available/);
  assert.throws(() => act(receiver, 'configuredNightReply', { ...delivery(receiver), label: 'Later signal' }), /available/);
  host('configuredNightCard', { ...delivery(receiver), playerId: receiver.id, label: 'The lantern is lit' });
  act(receiver, 'configuredNightReply', { ...delivery(receiver), label: 'Lantern received' });
  assert.equal(state(receiver).nightPrompts[0].text, 'The lantern is lit');
  assert.equal(state(receiver).nightPrompts[1].reply, true);
  assert.deepEqual(state(other).nightPrompts, []);
  assert.equal(state(spectator).nightPrompts, undefined);
  assert.deepEqual(state().nightPrompts.map(entry => entry.text), ['The lantern is lit', 'Lantern received']);
});

test('an active Pope permits good duplicate bag tokens and in-play or repeated Demon bluffs', () => {
  const { players, host, state } = game();
  const tokens = ['chef', 'chef', 'monk', 'washerwoman', 'baron', 'boomdandy', 'imp', 'messenger'];
  assert.throws(() => host('deal', { roleIds: tokens }), /selected once/);
  host('setNpc', { roleId: 'pope', enabled: true });
  host('deal', { roleIds: tokens });
  host('phase', { phase: 'night' });
  const demon = players.find(player => state(player).you.roleId === 'imp');
  assert.ok(state().nightBriefing.bluffs.includes('chef'));
  const roleIds = ['chef', 'chef', 'monk'];
  host('nightCard', { playerId: demon.id, kind: 'bluffs', roleIds, expectedRevision: state().revision });
  assert.deepEqual(state(demon).bluffs[0].roleIds, roleIds);
  host('setNpc', { roleId: 'pope', enabled: false });
  assert.throws(() => host('nightCard', { playerId: demon.id, kind: 'bluffs', roleIds, expectedRevision: state().revision }),
    /different out-of-play/);
});
