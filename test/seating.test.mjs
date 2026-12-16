import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, authenticate, createRoom, joinRoom, projectRoom, RoomError } from '../lib/rooms.mjs';
import { getDefaultScript } from '../lib/scripts.mjs';

function table(manualSeating = true) {
  const { room, token } = createRoom({ hostName: 'Storyteller', script: getDefaultScript(), manualSeating });
  const host = authenticate(room, token);
  const act = (member, type, fields = {}, options) => applyAction(room, member, { type, ...fields }, options);
  const hostAct = (type, fields, options) => act(host, type, fields, options);
  const view = (member = host) => projectRoom(room, member);
  const guest = (name, spectator = false) => joinRoom(room, { name, spectator }).token;
  const addSeat = () => {
    hostAct('addSeat');
    return view().seatSlots.at(-1).id;
  };
  return { room, act, hostAct, view, guest, addSeat, member: guestToken => authenticate(room, guestToken) };
}

function fails(status, action) {
  assert.throws(action, error => error instanceof RoomError && error.status === status);
}

test('changing the planned seat count removes only the last empty slots and keeps private drafts current', () => {
  const { act, hostAct, view, guest, member } = table();
  const [alice, bob, cara] = ['Alice', 'Bob', 'Cara'].map(name => member(guest(name)));
  fails(403, () => act(alice, 'setSeatCount', { count: 6 }));
  for (const count of [-1, 21, 2.5, '6']) fails(400, () => hostAct('setSeatCount', { count }));
  hostAct('setSeatCount', { count: 0 });
  assert.deepEqual(view().seatSlots, []);
  hostAct('setSeatCount', { count: 6 });
  const initial = view().seatSlots;
  assert.equal(initial.length, 6);
  assert.ok(initial.every(({ playerId }) => playerId === null));
  act(alice, 'sit', { seatId: initial[1].id });
  act(bob, 'sit', { seatId: initial[4].id });
  hostAct('beginRoleDraft');
  hostAct('assignDraftRole', { version: view().roleDraft.version, playerId: alice.id, roleId: 'chef' });

  const before = view();
  fails(409, () => hostAct('setSeatCount', { count: 1 }));
  assert.deepEqual(view(), before);
  hostAct('setSeatCount', { count: 4 });
  const remaining = view(cara).seatSlots;
  assert.deepEqual(remaining.map(({ id }) => id), [0, 1, 2, 4].map(index => initial[index].id));
  assert.deepEqual(remaining.map(({ playerId }) => playerId), [null, alice.id, null, bob.id]);
  assert.deepEqual(view().seats, [alice.id, bob.id]);
  assert.deepEqual(view().roleDraft, before.roleDraft);
  assert.equal(view(alice).you.roleId, null);

  hostAct('setSeatCount', { count: 20 });
  assert.equal(view().seatSlots.length, 20);
  assert.deepEqual(view().seatSlots.slice(0, 4), remaining);
  const last = view(cara).seatSlots.at(-1);
  assert.equal(last.playerId, null);
  act(cara, 'sit', { seatId: last.id });
  assert.equal(view().roleDraft.stale, true);
});

test('character assignments stay private while any planned lobby seat is empty', () => {
  const { act, hostAct, view, guest, member } = table();
  const [alice, bob] = ['Alice', 'Bob'].map(name => member(guest(name)));
  hostAct('setSeatCount', { count: 2 });
  const [first, second] = view().seatSlots;
  act(alice, 'sit', { seatId: first.id });
  act(bob, 'sit', { seatId: second.id });
  hostAct('assign', { playerId: alice.id, roleId: 'chef' });

  hostAct('setSeatCount', { count: 3 });
  hostAct('assign', { playerId: alice.id, roleId: 'chef' });
  hostAct('assign', { playerId: alice.id, roleId: null });
  hostAct('assign', { playerId: bob.id, roleId: 'thief' });
  assert.equal(view(bob).you.roleId, 'thief');
  hostAct('assign', { playerId: bob.id, roleId: null });
  fails(409, () => hostAct('assign', { playerId: alice.id, roleId: 'chef' }));
  fails(409, () => hostAct('deal', { roleIds: ['chef', 'imp'] }));

  hostAct('beginRoleDraft', { roleIds: ['chef', 'imp'] });
  const { version, assignments } = view().roleDraft;
  assert.equal(view().roleDraft.stale, false);
  assert.deepEqual(assignments.map(entry => entry.roleId).sort(), ['chef', 'imp']);
  fails(409, () => hostAct('sendRoleDraft', { version }));
  hostAct('assignDraftRole', { version, playerId: alice.id, roleId: 'drunk', shownRoleId: 'chef' });
  const ready = view().roleDraft;
  fails(409, () => hostAct('sendRoleDraft', { version: ready.version }));
  assert.deepEqual(view().roleDraft, ready);
  assert.equal(view(alice).you.roleId, null);
  assert.equal(view(bob).you.roleId, null);

  hostAct('setSeatCount', { count: 2 });
  hostAct('sendRoleDraft', { version: ready.version });
  assert.equal(view(alice).you.roleId, 'chef');
  assert.equal(view(bob).you.roleId, ready.assignments.find(entry => entry.playerId === bob.id).roleId);
});

test('claiming and vacating a lobby seat preserve membership and clear the former role', () => {
  const { act, hostAct, view, guest, addSeat, member } = table();
  const aliceToken = guest('Alice');
  const alice = member(aliceToken);
  const bob = member(guest('Bob'));
  assert.equal(view(alice).you.kind, 'spectator');
  assert.deepEqual(view(alice).seats, []);
  fails(403, () => act(alice, 'addSeat'));

  const seatId = addSeat();
  assert.deepEqual(view(alice).seatSlots, [{ id: seatId, playerId: null }]);
  act(alice, 'sit', { seatId });
  hostAct('assign', { playerId: alice.id, roleId: 'drunk', shownRoleId: 'chef' });
  hostAct('reminder', { playerId: alice.id, text: 'Private Storyteller reminder' });
  assert.equal(view(alice).you.roleId, 'chef');
  assert.equal(view(bob).members.find(({ id }) => id === alice.id).roleId, undefined);
  assert.equal(view(bob).reminders, undefined);
  assert.deepEqual(view().seats, [alice.id]);

  act(alice, 'vacateSeat');
  assert.equal(member(aliceToken).id, alice.id);
  assert.equal(view(alice).you.kind, 'spectator');
  assert.equal(view(alice).you.roleId, null);
  assert.deepEqual(view().reminders, []);
  assert.deepEqual(view().seatSlots, [{ id: seatId, playerId: null }]);
  assert.deepEqual(view().seats, []);

  act(bob, 'sit', { seatId });
  assert.deepEqual(view().seatSlots, [{ id: seatId, playerId: bob.id }]);
  assert.equal(view(bob).you.roleId, null);
  assert.equal(view(bob).you.alignment, null);
});

test('seat moves check both occupants and preserve the dense game order and role state', () => {
  const { room, act, hostAct, view, guest, addSeat, member } = table();
  const [alice, bob, cara] = ['Alice', 'Bob', 'Cara'].map(name => member(guest(name)));
  const [first, second, last] = Array.from({ length: 3 }, addSeat);
  for (const [player, seatId] of [[alice, first], [bob, second], [cara, last]]) act(player, 'sit', { seatId });
  hostAct('assign', { playerId: alice.id, roleId: 'chef' });
  hostAct('reminder', { playerId: alice.id, text: 'Check pairing' });

  const vacant = addSeat();
  const move = (seatId, targetId, expectedPlayerId, expectedTargetPlayerId, mode = 'after') =>
    hostAct('moveSeat', { seatId, targetId, mode, expectedPlayerId, expectedTargetPlayerId });
  move(vacant, second, null, bob.id);
  move(first, last, alice.id, cara.id);
  assert.deepEqual(view().seatSlots.map(({ id }) => id), [second, vacant, last, first]);
  assert.deepEqual(view().seats, [bob.id, cara.id, alice.id]);
  move(first, last, alice.id, cara.id, 'swap');
  assert.deepEqual(view().seatSlots.map(({ id }) => id), [second, vacant, first, last]);
  assert.deepEqual(view().seats, [bob.id, alice.id, cara.id]);

  act(cara, 'vacateSeat');
  const afterVacate = view();
  fails(409, () => move(first, last, alice.id, cara.id));
  fails(409, () => move(last, first, cara.id, alice.id, 'swap'));
  fails(409, () => hostAct('emptySeat', { seatId: last, expectedPlayerId: cara.id }));
  fails(409, () => hostAct('removeSeat', { seatId: last, expectedPlayerId: cara.id }));
  assert.deepEqual(view(), afterVacate);

  hostAct('shuffleSeats');
  const shuffled = view();
  assert.deepEqual(new Set(shuffled.seats), new Set([alice.id, bob.id]));
  assert.deepEqual(new Set(shuffled.seatSlots.filter(({ playerId }) => playerId === null).map(({ id }) => id)),
    new Set([vacant, last]));
  assert.deepEqual(shuffled.seats, shuffled.seatSlots.flatMap(({ playerId }) => playerId === null ? [] : [playerId]));
  assert.deepEqual(room.seats, shuffled.seats);
  assert.equal(shuffled.members.find(({ id }) => id === alice.id).roleId, 'chef');
  assert.equal(shuffled.reminders[0].playerId, alice.id);

  hostAct('emptySeat', { seatId: first, expectedPlayerId: alice.id });
  assert.equal(view(alice).you.kind, 'spectator');
  assert.deepEqual(view().seatSlots.find(({ id }) => id === first), { id: first, playerId: null });
  hostAct('removeSeat', { seatId: second, expectedPlayerId: bob.id });
  assert.equal(view(bob).you.kind, 'spectator');
  assert.ok(!view().seatSlots.some(({ id }) => id === second));
});

test('Clear Empty removes vacancies and confirmed offline occupants, while Clear All removes every seat', () => {
  const { act, hostAct, view, guest, addSeat, member } = table();
  const [aliceToken, bobToken] = ['Alice', 'Bob'].map(name => guest(name));
  const [alice, bob] = [member(aliceToken), member(bobToken)];
  const [first, second] = Array.from({ length: 2 }, addSeat);
  act(alice, 'sit', { seatId: first });
  act(bob, 'sit', { seatId: second });
  hostAct('assign', { playerId: bob.id, roleId: 'imp' });
  addSeat();

  hostAct('clearSeats', { emptyOnly: true });
  assert.deepEqual(view().seatSlots, [{ id: first, playerId: alice.id }, { id: second, playerId: bob.id }]);
  addSeat();
  hostAct('clearSeats', { emptyOnly: true }, { offlinePlayerIds: new Set([bob.id]) });
  assert.deepEqual(view().seatSlots, [{ id: first, playerId: alice.id }]);
  assert.deepEqual(view().seats, [alice.id]);
  assert.equal(view(member(bobToken)).you.kind, 'spectator');
  assert.equal(view(bob).you.roleId, null);

  hostAct('clearSeats', { emptyOnly: false });
  assert.deepEqual(view().seatSlots, []);
  assert.deepEqual(view().seats, []);
  assert.equal(view(member(aliceToken)).you.kind, 'spectator');
});

test('the start guard counts occupied regular seats and Traveller changes survive a reset in order', () => {
  const { act, hostAct, view, guest, addSeat, member } = table();
  const slots = [];
  const players = ['Alice', 'Bob', 'Cara', 'Drew', 'Emil'].map(name => member(guest(name)));
  for (const [index, roleId] of ['washerwoman', 'chef', 'empath', 'poisoner'].entries()) {
    slots.push(addSeat());
    act(players[index], 'sit', { seatId: slots[index] });
    hostAct('assign', { playerId: players[index].id, roleId });
  }
  assert.throws(() => hostAct('phase', { phase: 'day' }), /at least 5 players/);
  slots.push(addSeat());
  act(players[4], 'sit', { seatId: slots[4] });
  assert.throws(() => hostAct('phase', { phase: 'day' }), /role to every seated player/);
  hostAct('assign', { playerId: players[4].id, roleId: 'imp' });
  slots.push(addSeat());
  hostAct('phase', { phase: 'day' });
  fails(409, () => hostAct('setSeatCount', { count: 7 }));
  assert.equal(view().seatSlots, undefined);
  assert.deepEqual(view().seats, players.map(({ id }) => id));

  const traveller = member(guest('Late guest'));
  fails(409, () => act(traveller, 'sit', { seatId: slots[5] }));
  fails(409, () => act(players[0], 'vacateSeat'));
  hostAct('seatTraveller', { playerId: traveller.id, roleId: 'thief', alignment: 'evil', afterId: players[1].id });
  const order = players.map(({ id }) => id);
  order.splice(2, 0, traveller.id);
  assert.deepEqual(view().seats, order);
  const publicTraveller = view(players[0]).members.find(({ id }) => id === traveller.id);
  assert.equal(publicTraveller.roleId, 'thief');
  assert.equal(publicTraveller.alignment, undefined);

  act(traveller, 'travelOut');
  hostAct('reset');
  const reset = view();
  assert.equal(reset.phase, 'lobby');
  assert.deepEqual(reset.seats, players.map(({ id }) => id));
  assert.deepEqual(new Set(reset.seatSlots.map(({ id }) => id)), new Set(slots));
  assert.equal(reset.seatSlots.filter(({ playerId }) => playerId === null).length, 1);
  assert.ok(reset.members.filter(({ kind }) => kind === 'player').every(({ roleId }) => roleId === null));
  assert.equal(view(traveller).you.kind, 'spectator');
});

test('gathering preserves the legacy players’ occupied positions and opts subsequent guests into manual seating', () => {
  const { hostAct, view, guest, addSeat, member } = table(false);
  const alice = member(guest('Alice'));
  const bob = member(guest('Bob'));
  assert.equal(view().seatSlots, undefined);
  assert.deepEqual(view().seats, [alice.id, bob.id]);

  hostAct('gatherSeats');
  const gathered = view().seatSlots;
  assert.deepEqual(gathered.map(({ playerId }) => playerId), [alice.id, bob.id]);
  hostAct('gatherSeats');
  assert.deepEqual(view().seatSlots, gathered);
  const vacant = addSeat();
  const cara = member(guest('Cara'));
  assert.equal(view(cara).you.kind, 'spectator');
  assert.deepEqual(view().seats, [alice.id, bob.id]);
  assert.deepEqual(view().seatSlots.map(({ playerId }) => playerId), [alice.id, bob.id, null]);
  assert.equal(view().seatSlots.at(-1).id, vacant);
});
