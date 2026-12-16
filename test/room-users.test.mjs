import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, authenticate, createRoom, joinRoom, projectRoom, RoomError, roomUsers, updateViewRevisions } from '../lib/rooms.mjs';
import { getScripts } from '../lib/scripts.mjs';
import { mediaScope, spectatorAudioGrant } from '../lib/voice-gateway.mjs';

function table() {
  const { room, token } = createRoom({ hostName: 'Emil', script: getScripts()[0] });
  const owner = authenticate(room, token);
  const join = (name, spectator = false) => {
    const { token } = joinRoom(room, { name, spectator });
    return { token, member: authenticate(room, token) };
  };
  const act = (actor, type, fields = {}) => applyAction(room, actor, { type, ...fields });
  const view = actor => projectRoom(room, actor);
  function promote(actor, guest) {
    act(actor, 'inviteStoryteller', { memberId: guest.id });
    const { id: inviteId } = view(guest).storytellerInvite;
    act(guest, 'answerStorytellerInvite', { inviteId, accept: true });
  }
  return { room, owner, join, act, view, promote };
}

const fails = (status, operation) =>
  assert.throws(operation, error => error instanceof RoomError && error.status === status);

test('the room owner can invite, hand over and revoke, with Grimoire access only after acceptance', () => {
  const { room, owner, join, act, view } = table();
  delete room.ownerId;
  const { member: helper, token } = join('Lily', true);
  const { member: watcher } = join('Watcher', true);
  const { member: player } = join('Ada');
  act(owner, 'assign', { playerId: player.id, roleId: 'imp' });
  act(owner, 'reminder', { playerId: player.id, text: 'Private note' });
  assert.equal(view(owner).you.owner, true);
  fails(403, () => act(watcher, 'inviteStoryteller', { memberId: helper.id }));
  fails(409, () => act(owner, 'inviteStoryteller', { memberId: player.id }));

  act(owner, 'inviteStoryteller', { memberId: helper.id });
  const invite = view(helper).storytellerInvite;
  assert.equal(invite.fromId, owner.id);
  assert.equal(view(helper).reminders, undefined);
  assert.equal(view(watcher).storytellerInvite, undefined);
  for (const viewer of [player, watcher]) {
    const roster = roomUsers(room, viewer, member => member === player);
    assert.deepEqual(roster.map(user => user.name), viewer === watcher ? ['Emil', 'Watcher', 'Ada'] : ['Emil', 'Ada']);
    assert.deepEqual(roster.filter(user => user.connected).map(user => user.name), ['Ada']);
    for (const user of roster) assert.deepEqual(Object.keys(user).sort(), ['connected', 'id', 'kind', 'name', 'owner', 'seat']);
  }
  assert.equal(roomUsers(room, owner).find(user => user.id === helper.id).invitationPending, true);
  fails(409, () => act(watcher, 'answerStorytellerInvite', { inviteId: invite.id, accept: true }));
  act(owner, 'cancelStorytellerInvite', { memberId: helper.id });
  fails(409, () => act(helper, 'answerStorytellerInvite', { inviteId: invite.id, accept: true }));

  act(owner, 'inviteStoryteller', { memberId: helper.id });
  act(helper, 'answerStorytellerInvite', { inviteId: view(helper).storytellerInvite.id, accept: true });
  assert.equal(view(helper).you.kind, 'host');
  assert.equal(view(helper).you.owner, undefined);
  assert.equal(view(helper).members.find(member => member.id === player.id).roleId, 'imp');
  assert.equal(roomUsers(room, helper).find(user => user.id === watcher.id).name, 'Watcher');
  assert.equal(view(helper).reminders[0].text, 'Private note');
  assert.equal(view(watcher).reminders, undefined);
  fails(403, () => act(helper, 'removeMember', { playerId: watcher.id }));
  act(helper, 'timer', { seconds: 60 });
  assert.ok(view(owner).timerEndsAt);

  act(owner, 'inviteStoryteller', { memberId: watcher.id });
  act(owner, 'handOverRoom', { memberId: helper.id });
  assert.equal(view(watcher).storytellerInvite, undefined);
  assert.equal(view(owner).you.owner, undefined);
  assert.equal(view(helper).you.owner, true);
  assert.equal(view(player).ownerId, helper.id);
  const restored = structuredClone(room);
  assert.equal(projectRoom(restored, authenticate(restored, token)).you.owner, true);
  fails(403, () => act(owner, 'revokeStoryteller', { memberId: helper.id }));

  act(helper, 'revokeStoryteller', { memberId: owner.id });
  assert.equal(view(owner).you.kind, 'spectator');
  assert.equal(view(owner).you.seatEligible, false);
  assert.equal(view(owner).reminders, undefined);
  assert.equal(view(owner).members.find(member => member.id === player.id).roleId, undefined);
  fails(409, () => act(owner, 'sit'));
  fails(409, () => act(owner, 'requestTraveller', { roleId: 'beggar' }));
  fails(409, () => act(helper, 'seatTraveller', { playerId: owner.id, roleId: 'beggar', alignment: 'good' }));
  act(helper, 'reset');
  act(owner, 'sit');
  assert.equal(view(owner).you.kind, 'player');
});

test('parallel co-Storyteller cottage calls isolate audiences, invitations and moderation', () => {
  const { room, owner, join, act, view, promote } = table();
  const { member: helper } = join('Lily', true);
  const { member: ada } = join('Ada');
  const { member: ben } = join('Ben');
  const { member: cara } = join('Cara');
  const { member: drew } = join('Drew');
  const { member: eli } = join('Eli');
  const { member: watcher } = join('Watcher', true);
  promote(owner, helper);
  // Represent an already running small save.
  room.phase = 'night';
  act(helper, 'voiceVisitCottage', { playerId: ada.id });
  const helperCall = view(helper).voice.nightChat;
  assert.deepEqual(helperCall.memberIds, [ada.id, helper.id]);
  assert.equal(mediaScope(room, helper), mediaScope(room, ada));
  assert.notEqual(mediaScope(room, owner), mediaScope(room, helper));
  assert.equal(view(owner).voice.nightChat, undefined);
  assert.deepEqual(view(owner).voice.nightBusyPlayerIds, [ada.id]);
  assert.equal(view(owner).voice.nightCallBusy, undefined);
  assert.equal(view(watcher).voice.nightBusyPlayerIds, undefined);
  assert.equal(view(ben).voice.nightBusyPlayerIds, undefined);
  assert.equal(view(ben).voice.channels.some(channel => channel.id === 'cottage:' + ada.id), false);

  act(owner, 'voiceVisitCottage', { playerId: ben.id });
  const ownerCall = view(owner).voice.nightChat;
  const ownerScope = mediaScope(room, owner);
  assert.notEqual(ownerCall.id, helperCall.id);
  assert.deepEqual(ownerCall.memberIds, [ben.id, owner.id]);
  assert.deepEqual(view(helper).voice.nightBusyPlayerIds, [ben.id]);
  assert.deepEqual(view(helper).voice.channels.find(channel => channel.id === 'cottage:' + ben.id).memberIds, []);
  fails(409, () => act(owner, 'voiceVisitCottage', { playerId: ada.id }));
  assert.equal(view(owner).voice.nightChat.id, ownerCall.id);
  fails(403, () => act(owner, 'voiceInviteNight', { chatId: helperCall.id, playerIds: [eli.id] }));

  act(ada, 'chat', { text: 'Before either guest joins' });
  const beforeInvites = structuredClone(room);
  const ownerRevision = view(owner).revision;
  const benRevision = view(ben).revision;
  act(helper, 'voiceInviteNight', { chatId: helperCall.id, playerIds: [cara.id, eli.id] });
  updateViewRevisions(beforeInvites, room, mediaScope);
  assert.equal(view(owner).revision, ownerRevision);
  assert.equal(view(ben).revision, benRevision);
  act(owner, 'voiceInviteNight', { chatId: ownerCall.id, playerIds: [drew.id] });
  const caraInvite = view(cara).voice.nightInvite;
  const drewInvite = view(drew).voice.nightInvite;
  const eliInvite = view(eli).voice.nightInvite;
  assert.equal(caraInvite.fromId, helper.id);
  assert.equal(drewInvite.fromId, owner.id);
  assert.equal(eliInvite.fromId, helper.id);
  assert.equal(view(ada).voice.nightInvite, undefined);
  assert.deepEqual(view(owner).voice.nightChat.invites, [{ id: drewInvite.id, playerId: drew.id }]);
  fails(403, () => act(owner, 'voiceCancelNightInvite', { inviteId: caraInvite.id }));
  fails(409, () => act(owner, 'voiceInviteNight', { chatId: ownerCall.id, playerIds: [cara.id] }));
  fails(404, () => act(cara, 'voiceAnswerNightInvite', { inviteId: drewInvite.id, accept: true }));
  act(cara, 'voiceAnswerNightInvite', { inviteId: caraInvite.id, accept: true });
  act(drew, 'voiceAnswerNightInvite', { inviteId: drewInvite.id, accept: true });
  fails(404, () => act(cara, 'voiceAnswerNightInvite', { inviteId: caraInvite.id, accept: true }));
  fails(409, () => act(owner, 'voiceInviteNight', { chatId: ownerCall.id, playerIds: [cara.id] }));
  assert.deepEqual(view(owner).voice.nightBusyPlayerIds, [ada.id, cara.id]);
  assert.deepEqual(view(helper).voice.nightBusyPlayerIds, [ben.id, drew.id]);
  fails(403, () => act(owner, 'voiceRemoveNightGuest', { chatId: helperCall.id, playerId: cara.id }));
  fails(403, () => act(cara, 'voiceLeaveNightChat', { chatId: ownerCall.id }));
  assert.equal(mediaScope(room, helper), mediaScope(room, cara));
  assert.equal(mediaScope(room, owner), mediaScope(room, drew));
  assert.notEqual(mediaScope(room, owner), ownerScope);
  assert.notEqual(mediaScope(room, helper), mediaScope(room, owner));
  act(ada, 'chat', { text: 'Only Lily’s cottage' });
  act(ben, 'chat', { text: 'Only Rowan’s cottage' });
  const texts = member => view(member).chat.map(entry => entry.text);
  assert.deepEqual(texts(cara), ['Only Lily’s cottage']);
  assert.deepEqual(texts(ada), ['Before either guest joins', 'Only Lily’s cottage']);
  assert.deepEqual(texts(helper), texts(ada));
  assert.deepEqual(texts(owner), ['Only Rowan’s cottage']);
  assert.deepEqual(texts(drew), texts(owner));
  assert.deepEqual(texts(watcher), []);
  assert.equal(view(cara).chat.at(-1).channelName, 'Private night chat');
  assert.equal(view(drew).chat.at(-1).channelName, 'Private night chat');

  const scope = mediaScope(room, owner);
  act(owner, 'revokeStoryteller', { memberId: helper.id });
  assert.equal(view(eli).voice.nightInvite, undefined);
  fails(404, () => act(eli, 'voiceAnswerNightInvite', { inviteId: eliInvite.id, accept: true }));
  assert.equal(view(ada).voice.nightChat, undefined);
  assert.equal(view(cara).voice.nightChat, undefined);
  assert.equal(view(helper).voice.channelId, 'spectators-voice');
  assert.equal(mediaScope(room, helper), mediaScope(room, watcher));
  assert.equal(mediaScope(room, owner), scope);
  assert.equal(view(owner).voice.nightChat.id, ownerCall.id);
  assert.deepEqual(view(owner).voice.nightChat.memberIds, [ben.id, owner.id, drew.id]);
  assert.equal(view(owner).voice.nightBusyPlayerIds, undefined);
});

test('spectator messages stay with their audience and a removed player leaves a playable vacancy', () => {
  const { room, owner, join, act, view } = table();
  const { member: player, token } = join('Ada');
  const { member: first } = join('First viewer', true);
  const { member: second } = join('Second guest', true);
  act(owner, 'assign', { playerId: player.id, roleId: 'chef' });
  room.phase = 'day';
  act(first, 'chat', { text: 'Spectator discussion', channelId: 'spectators' });
  assert.deepEqual(view(first).chat, view(second).chat);
  assert.equal(view(first).chat[0].channelId, 'spectators');
  assert.equal(view(second).chat[0].fromName, first.name);
  assert.deepEqual(view(player).chat, []);
  assert.deepEqual(view(owner).chat, []);
  assert.equal(mediaScope(room, first), mediaScope(room, second));
  assert.notEqual(mediaScope(room, first), mediaScope(room, player));
  fails(403, () => act(first, 'chat', { text: 'Public', toTownSquare: true }));
  fails(403, () => act(first, 'chat', { text: 'Private', to: player.id }));
  act(owner, 'chat', { text: 'Town Square reminder' });
  assert.equal(view(first).chat.at(-1).text, 'Town Square reminder');

  const { gameId } = view(owner);
  fails(409, () => act(owner, 'removeMember', { playerId: player.id, gameId, expectedOccupancyId: 'stale' }));
  act(owner, 'removeMember', { playerId: player.id, gameId, expectedOccupancyId: player.id });
  fails(401, () => authenticate(room, token));
  const [seatId] = view(owner).seats;
  assert.equal(roomUsers(room, owner).find(user => user.id === seatId).kind, 'vacant');
  act(first, 'sit', { seatId });
  assert.equal(view(first).you.roleId, 'chef');
  assert.equal(view(first).chat[0].text, 'Spectator discussion');
  act(second, 'chat', { text: 'Later spectator discussion' });
  assert.equal(view(first).chat.at(-1).text, 'Town Square reminder');
});

test('late spectators stay out of shared game projections and non-Storyteller member lists', () => {
  const { room, owner, join, act, view, promote } = table();
  const { member: player } = join('Ada');
  const { member: coStoryteller } = join('Co-host', true);
  promote(owner, coStoryteller);
  room.phase = 'night';
  const initial = view(player);
  const beforeJoin = structuredClone(room);
  const { member: spectator } = join('Late watcher');
  updateViewRevisions(beforeJoin, room, mediaScope);
  assert.deepEqual(view(player), initial);
  assert.equal(view(spectator).you.name, spectator.name);

  for (const storyteller of [owner, coStoryteller]) {
    assert.equal(view(storyteller).members.find(({ id }) => id === spectator.id).name, spectator.name);
    assert.equal(roomUsers(room, storyteller).find(({ id }) => id === spectator.id).kind, 'spectator');
  }
  const { member: peer } = join('Second guest');
  assert.equal(roomUsers(room, spectator).find(({ id }) => id === spectator.id).name, spectator.name);
  assert.equal(roomUsers(room, spectator).find(({ id }) => id === peer.id), undefined);
  assert.equal(view(spectator).members.find(({ id }) => id === peer.id), undefined);
  assert.equal(roomUsers(room, player).some(({ kind }) => kind === 'spectator'), false);
  act(spectator, 'chat', { text: 'Still private', channelId: 'spectators' });
  assert.equal(view(peer).chat.at(-1).fromName, spectator.name);
  assert.deepEqual(view(player).chat, []);
});

test('spectators share lobby voice, then use an anonymous call separate from the game and daytime listening', () => {
  const { room, owner, join, act, view } = table();
  const players = ['Ada', 'Ben', 'Cara', 'Drew', 'Eli'].map(name => join(name).member);
  const [player, townPeer] = players;
  const { member: spectator } = join('First viewer', true);
  const { member: spectatorPeer } = join('Second guest', true);
  const projectedMember = (actor, subject) => view(actor).members.find(({ id }) => id === subject.id);
  assert.equal(view(spectator).voice.channelId, 'town-square');
  assert.equal(mediaScope(room, player), mediaScope(room, spectator));
  assert.equal(projectedMember(player, spectator).name, spectator.name);
  assert.equal(roomUsers(room, player).some(({ id }) => id === spectator.id), false);

  act(player, 'voiceEnterRoom', { channelId: 'library' });
  act(spectator, 'voiceEnterRoom', { channelId: 'library' });
  assert.equal(view(spectator).voice.channelId, 'library');
  assert.equal(mediaScope(room, player), mediaScope(room, spectator));
  assert.notEqual(mediaScope(room, townPeer), mediaScope(room, spectator));
  assert.equal(projectedMember(townPeer, spectator), undefined);
  assert.equal(projectedMember(player, spectator).name, spectator.name);

  for (const { id: playerId } of players) act(owner, 'assign', { playerId, roleId: 'chef' });
  act(owner, 'phase', { phase: 'day' });
  assert.equal(view(spectator).voice.channelId, 'spectators-voice');
  assert.equal(mediaScope(room, spectator), mediaScope(room, spectatorPeer));
  assert.notEqual(mediaScope(room, player), mediaScope(room, spectator));
  assert.equal(projectedMember(player, spectator), undefined);
  assert.equal(projectedMember(spectator, spectatorPeer), undefined);
  fails(403, () => act(spectator, 'voiceEnterRoom', { channelId: 'library' }));

  act(spectator, 'spectatorListening', { listening: true });
  const { scope: listeningScope } = spectatorAudioGrant(room, spectator);
  assert.notEqual(listeningScope, mediaScope(room, spectator));
  assert.deepEqual(spectatorAudioGrant(room, player), { scope: listeningScope, listen: false, audienceSize: 1 });

  act(owner, 'phase', { phase: 'night' });
  assert.equal(view(spectator).voice.channelId, 'spectators-voice');
  assert.equal(spectatorAudioGrant(room, spectator), null);
  assert.equal(mediaScope(room, spectator), mediaScope(room, spectatorPeer));
});
