import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatSoundTracker } from '../public/room.mjs';
import { voicePreferences } from '../public/voice-preferences.mjs';

function entry(id, at, from, to, kind) {
  return { id, at: `2026-01-01T00:00:0${at}.000Z`, from, to, kind };
}

const room = (chat, id = 'recipient', gameId = 'game') => ({ gameId, you: { id }, chat });

test('the whisper alert tracks only new private text for the current recipient', () => {
  const track = createChatSoundTracker();
  const visible = entry('visible', 1, 'sender', 'recipient');
  assert.equal(track(room([visible])), false, 'The initial history stays silent.');

  const publicText = entry('public', 2, 'sender', null);
  const outgoing = entry('outgoing', 2, 'recipient', 'sender');
  const otherWhisper = entry('other', 2, 'sender', 'bystander');
  const notice = entry('notice', 2, undefined, undefined, 'whisper-notice');
  assert.equal(track(room([visible, publicText, outgoing, otherWhisper, notice])), false);
  const incoming = entry('incoming', 2, 'sender', 'recipient');
  assert.equal(track(room([visible, publicText, outgoing, otherWhisper, notice, incoming])), true,
    'A distinct whisper can arrive within the previous message’s millisecond.');
  assert.equal(track(room([incoming])), false);
  assert.equal(track(room([publicText])), false);
  assert.equal(track(room([incoming, publicText])), false, 'Temporarily hidden messages stay silent when they return.');
});

test('announcements and public game updates play once while ordinary chat stays silent', () => {
  const track = createChatSoundTracker();
  assert.equal(track(room([])), false);
  assert.equal(track(room([entry('self', 1, 'recipient', null, 'announcement')])), false);
  const announcement = entry('announcement', 2, 'sender', null, 'announcement');
  assert.equal(track(room([announcement])), true);
  assert.equal(track(room([announcement])), false);
  for (const [index, kind] of ['execution', 'dawn', 'game-result'].entries()) {
    const outcome = entry(kind, index + 3, null, null, kind);
    assert.equal(track(room([outcome])), true, kind + ' is incoming regardless of who ran the phase');
    assert.equal(track(room([outcome])), false);
  }
  assert.equal(track(room([entry('room-text', 6, 'sender', null)])), false);
});

test('older history and a new game or viewer do not trigger a sound', () => {
  const track = createChatSoundTracker();
  const recent = entry('recent', 3, 'sender', null);
  assert.equal(track(room([recent])), false);
  const older = entry('older', 1, 'sender', 'recipient');
  assert.equal(track(room([older])), false, 'An older message can become visible when the chat window shrinks.');
  const current = entry('current', 4, 'sender', 'recipient');
  assert.equal(track(room([older, current])), true);
  assert.equal(track(room([current], 'ineligible')), false);
  assert.equal(track(room([current], 'recipient')), false);
  assert.equal(track(room([current], 'recipient', 'new-game')), false);
});

test('chat sounds start enabled and respect a saved opt-out independently of the timer', () => {
  assert.equal(voicePreferences().chatSound, true);
  const saved = voicePreferences({ chatSound: false, timerSound: true });
  assert.equal(saved.chatSound, false);
  assert.equal(saved.timerSound, true);
  assert.equal(voicePreferences({ whisperSound: false }).chatSound, false);
  assert.equal(voicePreferences({ chatSound: true, whisperSound: false }).chatSound, true);
});
