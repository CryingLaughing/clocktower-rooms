import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advanceTimedVote, applyAction, authenticate, createRoom, joinRoom, nextVoteDeadline, projectRoom, updateViewRevisions,
} from '../lib/rooms.mjs';
import { normalizeScript } from '../lib/scripts.mjs';
import { mediaScope } from '../lib/voice-gateway.mjs';

function table(roles, script = normalizeScript([...new Set([...roles, 'lilmonsta', 'fiddler'])])) {
  const { room, token } = createRoom({ hostName: 'Storyteller', script });
  const host = authenticate(room, token);
  const players = roles.map((roleId, index) => {
    const player = authenticate(room, joinRoom(room, { name: 'Player ' + (index + 1) }).token);
    applyAction(room, host, { type: 'assign', playerId: player.id, roleId,
      ...(roleId === 'marionette' && { shownRoleId: 'chef' }) });
    return player;
  });
  const spectator = authenticate(room, joinRoom(room, { name: 'Observer', spectator: true }).token);
  const act = (actor, type, fields) => {
    const previous = structuredClone(room);
    applyAction(room, actor, { type, ...fields });
    updateViewRevisions(previous, room, mediaScope);
  };
  const asHost = (type, fields) => act(host, type, fields);
  const view = viewer => projectRoom(room, viewer);
  return { room, host, players, spectator, act, asHost, view };
}

test('Fiddler privately challenges an opponent and publicly resolves an ordinary pointing tie', () => {
  const { room, host, players: [demon, good, other, dead], spectator, act, asHost, view } = table([
    'imp', 'chef', 'monk', 'empath', 'spy',
  ]);
  asHost('phase', { phase: 'night' });
  asHost('alive', { playerId: dead.id, alive: false });
  const unseenRevision = view(other).revision;
  asHost('startFiddler', { demonId: demon.id });
  const voteId = room.pointingVote.id;
  assert.equal(view(demon).pointingVote.stage, 'challenge');
  assert.equal(view(good).pointingVote, undefined);
  assert.equal(view(spectator).pointingVote, undefined);
  assert.throws(() => act(good, 'pointAtPlayer', { voteId, playerId: good.id }), /private/);
  assert.throws(() => act(demon, 'pointAtPlayer', { voteId, playerId: demon.id }), /eligible/);
  assert.throws(() => asHost('openFiddlerVote', { voteId }), /opponent/);
  act(demon, 'pointAtPlayer', { voteId, playerId: good.id });
  assert.equal(view(other).revision, unseenRevision);
  assert.deepEqual(view(host).pointingVote.choices, [{ from: demon.id, to: good.id }]);

  asHost('openFiddlerVote', { voteId });
  assert.equal(view(other).voice.channelId, 'town-square');
  assert.deepEqual(view(spectator).pointingVote.candidateIds, [demon.id, good.id]);
  assert.equal(view(spectator).pointingVote.canPoint, false);
  assert.throws(() => asHost('phase', { phase: 'day' }), /current vote/);
  assert.throws(() => asHost('assign', { playerId: good.id, roleId: 'spy' }), /current vote/);
  act(demon, 'pointAtPlayer', { voteId, playerId: demon.id });
  act(dead, 'pointAtPlayer', { voteId, playerId: good.id });
  assert.equal(view(good).pointingVote.counts, undefined);
  asHost('countdownPointingVote', { voteId });
  assert.equal(advanceTimedVote(room, nextVoteDeadline(room)), true);
  assert.equal(view(good).pointingVote.stage, 'locked');
  assert.throws(() => act(good, 'pointAtPlayer', { voteId, playerId: good.id }), /frozen/);
  asHost('resolvePointingVote', { voteId });
  assert.equal(view(good).winner, 'evil');
  assert.equal(view(good).rolesRevealed, false);
  assert.equal(view(good).fiddlerResult.winnerId, demon.id);
  assert.equal(view(good).fiddlerResult.tied, true);
  assert.equal(view(dead).you.deadVote, true);
});

test('cancelling a public Fiddler vote at night returns everyone to isolated cottages', () => {
  const { room, players: [demon, other], act, asHost, view } = table(['imp', 'chef', 'monk', 'empath', 'spy']);
  asHost('phase', { phase: 'night' });
  asHost('startFiddler', { demonId: demon.id });
  const voteId = room.pointingVote.id;
  act(demon, 'pointAtPlayer', { voteId, playerId: other.id });
  asHost('openFiddlerVote', { voteId });
  assert.equal(view(other).voice.channelId, 'town-square');
  assert.throws(() => act(other, 'chat', { text: 'Public at night' }),
    { status: 403, message: 'Public chat reopens at dawn.' });
  assert.throws(() => asHost('chat', { text: 'Storyteller public message at night' }),
    { status: 403, message: 'Public chat reopens at dawn.' });
  asHost('announce', { text: 'Vote for a Fiddler finalist.' });
  assert.equal(view(other).chat.at(-1).kind, 'announcement');
  assert.equal(view(other).chat.at(-1).text, 'Vote for a Fiddler finalist.');
  asHost('cancelPointingVote', { voteId });
  assert.equal(view(other).voice.channelId, 'cottage:' + other.id);
  assert.equal(view(other).pointingVote, undefined);
});

test('Fiddler challenge targets do not disclose hidden alignments to the Demon', () => {
  const { room, host, players: [demon, good, , , minion], act, asHost, view } = table([
    'imp', 'chef', 'monk', 'empath', 'spy',
  ]);
  asHost('phase', { phase: 'night' });
  asHost('startFiddler', { demonId: demon.id });
  const voteId = room.pointingVote.id;
  const privateVote = view(demon).pointingVote;
  assert.deepEqual(privateVote.candidateIds, room.seats.filter(id => id !== demon.id));
  assert.equal(view(demon).members.find(({ id }) => id === minion.id).alignment, undefined);
  act(demon, 'pointAtPlayer', { voteId, playerId: minion.id });
  const afterPointing = view(demon);
  assert.equal(afterPointing.pointingVote.yourChoiceId, minion.id);
  assert.throws(() => asHost('openFiddlerVote', { voteId }), /opposing team/);
  assert.deepEqual(view(demon), afterPointing);
  assert.equal(view(good).pointingVote, undefined);

  act(demon, 'pointAtPlayer', { voteId, playerId: good.id });
  asHost('openFiddlerVote', { voteId });
  assert.deepEqual(view(host).pointingVote.candidateIds, [demon.id, good.id]);
});

test('Lil’ Monsta shows choices privately and changes only the babysitter reminder', () => {
  const { room, host, players: [spy, poisoner, good, other], spectator, act, asHost, view } = table([
    'spy', 'poisoner', 'chef', 'monk', 'empath', 'washerwoman', 'undertaker',
  ]);
  assert.throws(() => asHost('assign', { playerId: spy.id, roleId: 'lilmonsta' }), /player character/);
  assert.throws(() => asHost('startLilMonstaVote'), /night/);
  asHost('phase', { phase: 'night' });
  assert.equal(view(host).nightBriefing.standard, false);
  const unseenRevision = view(other).revision;
  assert.throws(() => asHost('startLilMonstaVote', { voterIds: [good.id] }), /eligible Minions/);
  asHost('startLilMonstaVote');
  const voteId = room.pointingVote.id;
  assert.deepEqual(view(host).pointingVote.voterIds, [spy.id, poisoner.id]);
  assert.equal(view(other).pointingVote, undefined);
  assert.equal(view(spectator).pointingVote, undefined);
  act(spy, 'pointAtPlayer', { voteId, playerId: good.id });
  act(poisoner, 'pointAtPlayer', { voteId, playerId: good.id });
  assert.equal(view(other).revision, unseenRevision);
  assert.equal(view(poisoner).pointingVote.choices, undefined);
  assert.equal(view(poisoner).pointingVote.counts.find(result => result.playerId === good.id).count, 2);
  asHost('freezePointingVote', { voteId });
  assert.throws(() => asHost('resolvePointingVote', { voteId, playerId: spy.id }), /unanimous/);
  asHost('resolvePointingVote', { voteId, playerId: good.id, tellBabysitter: false });
  assert.equal(view(host).reminders.find(note => note.sourceRoleId === 'lilmonsta').playerId, good.id);
  assert.equal(view(good).you.roleId, 'chef');
  assert.equal(view(good).you.alignment, 'good');
  assert.equal(view(good).lilMonstaResult, undefined);
  assert.equal(view(spy).lilMonstaResult.playerId, good.id);
  assert.equal(view(other).lilMonstaResult, undefined);
  assert.equal(view(other).revision, unseenRevision);
  asHost('phase', { phase: 'day' });
  assert.equal(view(spy).lilMonstaResult, undefined);
  asHost('phase', { phase: 'ended', winner: 'good' });
  asHost('revealRoles');
  assert.equal(view(other).reminders.find(note => note.sourceRoleId === 'lilmonsta').playerId, good.id);
});

test('Lil’ Monsta supports Storyteller adjudication and updates a single marker across nights', () => {
  const { room, host, players: [spy, poisoner, good], act, asHost, view } = table([
    'spy', 'poisoner', 'chef', 'monk', 'empath',
  ]);
  asHost('phase', { phase: 'night' });
  asHost('startLilMonstaVote');
  let voteId = room.pointingVote.id;
  act(spy, 'pointAtPlayer', { voteId, playerId: spy.id });
  act(poisoner, 'pointAtPlayer', { voteId, playerId: poisoner.id });
  asHost('freezePointingVote', { voteId });
  asHost('resolvePointingVote', { voteId, playerId: good.id });
  assert.equal(view(good).lilMonstaResult.playerId, good.id);
  asHost('phase', { phase: 'day' });
  asHost('phase', { phase: 'night' });
  asHost('startLilMonstaVote', { voterIds: [] });
  voteId = room.pointingVote.id;
  assert.equal(view(host).pointingVote.stage, 'locked');
  assert.equal(view(spy).pointingVote, undefined);
  asHost('resolvePointingVote', { voteId, playerId: poisoner.id });
  const markers = view(host).reminders.filter(note => note.sourceRoleId === 'lilmonsta');
  assert.equal(markers.length, 1);
  assert.equal(markers[0].playerId, poisoner.id);
});

test('Fiddler’s Choose Player opens during the day, shows every pointer, and preserves day and voice state', () => {
  const roles = ['imp', 'chef', 'monk', 'empath', 'spy'];
  const { room, host, players: [demon, chef, dead], spectator, act, asHost, view } = table(roles, normalizeScript(roles));
  assert.equal(view(chef).fiddlerEnabled, false);
  assert.throws(() => act(chef, 'setFiddler', { enabled: true }), /Only the Storyteller/);
  assert.throws(() => asHost('startPointing', { kind: 'fiddler' }), /Add Fiddler/);
  asHost('setFiddler', { enabled: true });
  assert.equal(view(chef).fiddlerEnabled, true);
  assert.throws(() => asHost('startPointing', { kind: 'fiddler' }), /during the day/);
  asHost('phase', { phase: 'day' });
  asHost('alive', { playerId: dead.id, alive: false });
  asHost('timer', { seconds: 90 });
  const timerEndsAt = view(host).timerEndsAt;
  act(chef, 'voiceEnterRoom', { channelId: 'library' });
  asHost('startPointing', { kind: 'fiddler' });
  const voteId = room.pointingVote.id;
  assert.equal(view(chef).voice.channelId, 'library');
  assert.equal(view(chef).timerEndsAt, timerEndsAt);
  assert.equal(view(chef).pointingVote.official, true);
  assert.deepEqual(view(chef).pointingVote.candidateIds, room.seats);
  assert.equal(view(spectator).pointingVote.canPoint, false);
  assert.throws(() => act(spectator, 'pointAtPlayer', { voteId, playerId: chef.id }), /private/);
  assert.throws(() => act(chef, 'closePointingVote', { voteId }), /Only the Storyteller/);
  assert.throws(() => asHost('setFiddler', { enabled: false }), /current vote/);
  assert.throws(() => asHost('phase', { phase: 'ended', winner: 'evil' }), /current vote/);
  assert.throws(() => asHost('freezePointingVote', { voteId }), /countdown/);

  act(dead, 'pointAtPlayer', { voteId, playerId: demon.id });
  assert.deepEqual(view(chef).pointingVote.choices, [{ from: dead.id, to: demon.id }]);
  assert.deepEqual(view(spectator).pointingVote.choices, view(chef).pointingVote.choices);
  const start = Date.now();
  asHost('countdownPointingVote', { voteId });
  const deadline = nextVoteDeadline(room);
  assert.ok(deadline >= start + 3_000 && deadline <= Date.now() + 3_000);
  assert.equal(advanceTimedVote(room, deadline - 1), false);
  assert.equal(advanceTimedVote(room, deadline), true);
  assert.equal(view(chef).pointingVote.stage, 'locked');
  assert.deepEqual(view(chef).pointingVote.choices, [{ from: dead.id, to: demon.id }]);
  assert.throws(() => act(chef, 'pointAtPlayer', { voteId, playerId: demon.id }), /frozen/);
  assert.throws(() => asHost('resolvePointingVote', { voteId }), /apply the result separately/);
  asHost('closePointingVote', { voteId });
  assert.equal(view(chef).pointingVote, undefined);
  assert.equal(view(chef).fiddlerResult, undefined);
  assert.equal(view(chef).phase, 'day');
  assert.equal(view(chef).winner, null);
  assert.equal(view(chef).voice.channelId, 'library');
  assert.equal(view(chef).timerEndsAt, timerEndsAt);
  assert.equal(view(dead).you.deadVote, true);
  asHost('reset');
  assert.equal(view(chef).fiddlerEnabled, false);
});

test('Lil’ Monsta’s Choose Player shares arrows only with eligible Minions and leaves babysitting to the Storyteller', () => {
  const roles = ['spy', 'poisoner', 'baron', 'marionette', 'scarletwoman', 'alchemist', 'chef', 'imp'];
  const script = normalizeScript([...roles, 'lilmonsta', 'fiddler', 'drunk', 'lunatic']);
  const { room, host, players: [spy, poisoner, marked, marionette, disguised, alchemist, drunk, lunatic],
    spectator, act, asHost, view } = table(roles, script);
  assert.equal(view(host).fiddlerEnabled, true);
  asHost('assign', { playerId: alchemist.id, roleId: 'alchemist', shownRoleId: 'poisoner' });
  asHost('assign', { playerId: disguised.id, roleId: 'scarletwoman', shownRoleId: 'chef' });
  asHost('assign', { playerId: drunk.id, roleId: 'drunk', shownRoleId: 'chef' });
  asHost('assign', { playerId: lunatic.id, roleId: 'lunatic', shownRoleId: 'imp' });
  asHost('reminder', { playerId: marked.id, sourceRoleId: 'alchemist', text: 'Is The Alchemist' });
  asHost('phase', { phase: 'night' });
  assert.deepEqual(view(host).pointingOptions.officialLilMonstaVoterIds, [spy.id, poisoner.id]);
  const outsiders = [marked, marionette, disguised, alchemist, drunk, lunatic, spectator];
  const outsiderViews = outsiders.map(view);

  asHost('startPointing', { kind: 'lilmonsta', voterIds: [marked.id] });
  const voteId = room.pointingVote.id;
  assert.equal(view(spy).pointingVote.official, true);
  assert.deepEqual(view(host).pointingVote.voterIds, [spy.id, poisoner.id]);
  assert.deepEqual(view(spy).pointingVote.candidateIds, room.seats);
  assert.equal(view(spy).pointingVote.voterIds, undefined);
  assert.throws(() => act(marked, 'pointAtPlayer', { voteId, playerId: spy.id }), /private/);
  act(spy, 'pointAtPlayer', { voteId, playerId: drunk.id });
  assert.deepEqual(view(poisoner).pointingVote.choices, [{ from: spy.id, to: drunk.id }]);
  assert.deepEqual(outsiders.map(view), outsiderViews);
  asHost('countdownPointingVote', { voteId });
  assert.equal(advanceTimedVote(room, nextVoteDeadline(room)), true);
  assert.equal(view(poisoner).pointingVote.stage, 'locked');
  assert.deepEqual(view(poisoner).pointingVote.choices, [{ from: spy.id, to: drunk.id }]);
  assert.throws(() => asHost('resolvePointingVote', { voteId, playerId: drunk.id }), /apply the result separately/);
  asHost('closePointingVote', { voteId });
  assert.equal(view(spy).pointingVote, undefined);
  assert.equal(view(spy).lilMonstaResult, undefined);
  assert.equal(view(host).pointingOptions.lilMonstaBabysitterId, null);
  assert.deepEqual(outsiders.map(view), outsiderViews);
  asHost('reminder', { playerId: drunk.id, sourceRoleId: 'lilmonsta', text: 'Is The Demon' });
  asHost('reminder', { playerId: spy.id, sourceRoleId: 'lilmonsta', text: 'Is The Demon' });
  assert.deepEqual(view(host).reminders.filter(note => note.sourceRoleId === 'lilmonsta').map(note => note.playerId), [spy.id]);
});
