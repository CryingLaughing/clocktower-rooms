import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createSpectatorAudio } from '../public/spectator-audio.mjs';
import { createVoiceMedia, resumeVoicePlayback } from '../public/voice-media.mjs';
import { voicePreferences } from '../public/voice-preferences.mjs';

const eventNames = ['ParticipantConnected', 'ParticipantDisconnected', 'ActiveSpeakersChanged',
  'TrackSubscribed', 'TrackUnsubscribed', 'TrackPublished', 'TrackUnpublished', 'TrackMuted',
  'TrackUnmuted', 'LocalTrackPublished', 'LocalTrackUnpublished', 'AudioPlaybackStatusChanged',
  'Reconnecting', 'Reconnected', 'Disconnected'];
const events = Object.fromEntries(eventNames.map(name => [name, name]));
const reasons = { DUPLICATE_IDENTITY: 2, PARTICIPANT_REMOVED: 4, ROOM_DELETED: 5 };

class Control extends EventTarget {
  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name] ?? null; }
  removeAttribute(name) { delete this[name]; }
  click() { this.dispatchEvent(new Event('click')); }
}

function setup(t, results = [], preferences, isSpectator) {
  const rooms = [];
  const grants = [];
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  class Room extends EventEmitter {
    constructor() {
      super();
      this.state = 'disconnected';
      this.canPlaybackAudio = true;
      this.remoteParticipants = new Map();
      this.localParticipant = {
        identity: 'player', trackPublications: new Map(),
        getTrackPublication: source => source === 'microphone' ? this.microphonePublication : undefined,
        isMicrophoneEnabled: false, isCameraEnabled: false,
        setMicrophoneEnabled: async enabled => {
          const local = this.localParticipant;
          if (!this.microphonePublication && enabled) {
            const mediaStreamTrack = Object.assign(new EventTarget(), { enabled: false, readyState: 'live', muted: false });
            this.microphonePublication = {
              source: 'microphone', track: Object.assign(new EventEmitter(), { mediaStreamTrack }), isMuted: true,
              async mute() {
                this.isMuted = true;
                mediaStreamTrack.enabled = local.isMicrophoneEnabled = false;
              },
              async unmute() {
                this.isMuted = false;
                mediaStreamTrack.enabled = local.isMicrophoneEnabled = true;
              },
            };
          }
          const publication = this.microphonePublication;
          if (enabled) await publication.unmute();
          else await publication?.mute();
          return publication;
        },
        async setCameraEnabled(enabled) { this.isCameraEnabled = enabled; },
      };
      rooms.push(this);
    }
    async connect(url, token, options) {
      this.options = options;
      this.token = token;
      const outcome = results.shift();
      if (outcome instanceof Error) throw outcome;
      this.state = 'connected';
    }
    async disconnect() { this.drop(1); }
    async startAudio() { this.canPlaybackAudio = true; }
    drop(reason) {
      this.state = 'disconnected';
      this.emit(events.Disconnected, reason);
    }
  }

  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: {
      LivekitClient: { Room, RoomEvent: events,
        Track: { Source: { Microphone: 'microphone', Camera: 'camera' } }, DisconnectReason: reasons },
    },
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const micButton = new Control();
  const cameraButton = new Control();
  const status = {};
  const mediaChanges = [];
  const microphoneReports = [];
  const media = createVoiceMedia({
    status, micButton, cameraButton, preferences, isSpectator,
    audio: {},
    onMediaChange: media => mediaChanges.push(media),
    onMicrophoneChange: track => microphoneReports.push(track),
    async credentials(channel, { signal }) {
      signal.throwIfAborted();
      const token = 'grant-' + (grants.length + 1);
      grants.push({ channel, token });
      return { url: 'http://localhost/media', token, channelId: channel };
    },
  });
  t.after(async () => {
    await media.close();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
  });
  return { media, micButton, cameraButton, status, rooms, grants, mediaChanges, microphoneReports };
}

test('voice connects automatically with the microphone muted and the camera off', async t => {
  const { media, micButton, cameraButton, status, grants, rooms } = setup(t);
  media.setChannel('town', 'lobby');
  await setImmediate();
  assert.deepEqual(grants.map(({ channel }) => channel), ['town']);
  assert.equal(status.textContent, 'Voice connected.');
  assert.equal(micButton.textContent, 'Unmute mic');
  assert.equal(cameraButton.textContent, 'Turn camera on');

  micButton.click();
  await setImmediate();
  cameraButton.click();
  await setImmediate();
  media.setChannel('cottage', 'night');
  await setImmediate();
  assert.equal(rooms[0].state, 'disconnected');
  assert.equal(micButton.textContent, 'Mute mic');
  assert.equal(cameraButton.textContent, 'Turn camera off');
  await media.suspend();
  await media.resume();
  assert.equal(micButton.textContent, 'Unmute mic');
  assert.equal(cameraButton.textContent, 'Turn camera on');
});

test('temporary speech restrictions and night call choices preserve the separate daytime microphone setting', async t => {
  const { media, micButton, rooms, grants } = setup(t);
  const isUnmuted = () => rooms.at(-1).localParticipant.isMicrophoneEnabled;
  media.setChannel('town', 'day');
  await setImmediate();
  assert.equal(isUnmuted(), false);
  micButton.click();
  await setImmediate();
  const townTrack = rooms[0].microphonePublication.track.mediaStreamTrack;
  assert.equal(townTrack.enabled, true);

  media.setChannel('town', 'day', { canSpeak: false });
  assert.equal(townTrack.enabled, false, 'Restricting the same channel stops audio immediately.');
  assert.equal(micButton.textContent, 'Mic restricted');
  micButton.click();
  await setImmediate();
  assert.equal(isUnmuted(), false);
  assert.equal(grants.length, 1);
  media.setChannel('town', 'day');
  await setImmediate();
  assert.equal(isUnmuted(), true, 'The manual daytime choice resumes once speech is permitted.');

  media.setChannel('restricted-nomination', 'day', { canSpeak: false });
  await setImmediate();
  media.setChannel('solo-cottage', 'night', { cottage: 'solo' });
  await setImmediate();
  micButton.click();
  assert.equal(isUnmuted(), false);
  assert.equal(rooms.at(-1).microphonePublication, undefined);
  assert.equal(micButton.textContent, 'Mic off until call');
  media.setChannel('first-night-call', 'night', { cottage: 'call' });
  await setImmediate();
  assert.equal(isUnmuted(), true, 'Night call uses the manual daytime choice despite the earlier restriction.');

  micButton.click();
  await setImmediate();
  media.setChannel('second-night-call', 'night', { cottage: 'call' });
  await setImmediate();
  assert.equal(isUnmuted(), false, 'Manual night mute applies to later calls the same night.');
  media.setChannel('dawn', 'day');
  await setImmediate();
  assert.equal(isUnmuted(), true, 'Dawn restores the daytime choice.');
  media.setChannel('next-night-call', 'night', { cottage: 'call' });
  await setImmediate();
  assert.equal(isUnmuted(), true, 'The earlier night manual mute does not carry to a new night.');
  media.setChannel(null, 'night');
  media.setChannel('reopened', 'day');
  await setImmediate();
  assert.equal(isUnmuted(), false, 'Leaving voice resets the in-tab intent.');
});

test('unmuting in a night call does not unmute a previously muted daytime microphone', async t => {
  const { media, micButton, rooms } = setup(t);
  media.setChannel('town', 'day');
  await setImmediate();
  media.setChannel('night-call', 'night', { cottage: 'call' });
  await setImmediate();
  assert.equal(rooms.at(-1).localParticipant.isMicrophoneEnabled, false);
  micButton.click();
  await setImmediate();
  assert.equal(rooms.at(-1).localParticipant.isMicrophoneEnabled, true);
  media.setChannel('dawn', 'day');
  await setImmediate();
  assert.equal(rooms.at(-1).localParticipant.isMicrophoneEnabled, false);
  micButton.click();
  await setImmediate();
  media.setChannel('spectators', 'night', { canShareCamera: false });
  await setImmediate();
  assert.equal(rooms.at(-1).localParticipant.isMicrophoneEnabled, false);
  media.setChannel('new-seat', 'day');
  await setImmediate();
  assert.equal(rooms.at(-1).localParticipant.isMicrophoneEnabled, false);
});

test('the mic control follows the captured track and focus repairs only remembered manual unmute', async t => {
  const { media, micButton, rooms, microphoneReports } = setup(t);
  media.setChannel('town', 'day');
  await setImmediate();
  micButton.click();
  await setImmediate();
  const [room] = rooms;
  const publication = room.microphonePublication;
  const track = publication.track.mediaStreamTrack;
  assert.equal(micButton.textContent, 'Mute mic');
  assert.equal(microphoneReports.at(-1), track);

  track.enabled = false;
  track.dispatchEvent(new Event('mute'));
  assert.equal(publication.isMuted, false, 'The SDK publication still thinks it is unmuted.');
  assert.equal(micButton.textContent, 'Unmute mic');
  assert.equal(micButton.getAttribute('aria-pressed'), 'false');
  assert.equal(microphoneReports.at(-1), null);
  media.refreshMicrophone();
  assert.equal(track.enabled, true, 'Blur can repair the existing track without acquiring a device.');
  assert.equal(micButton.textContent, 'Mute mic');

  await publication.mute();
  room.emit(events.TrackMuted);
  await setImmediate();
  assert.equal(micButton.textContent, 'Unmute mic');
  media.refreshMicrophone();
  assert.equal(track.enabled, false, 'A new enable is deferred while the tab is hidden.');
  media.refreshMicrophone(true);
  await setImmediate();
  assert.equal(track.enabled, true);
  assert.equal(micButton.textContent, 'Mute mic');

  track.muted = true;
  track.dispatchEvent(new Event('mute'));
  media.refreshMicrophone(true);
  assert.equal(micButton.textContent, 'Unmute mic', 'Browser capture mute is respected.');
  track.muted = false;
  track.dispatchEvent(new Event('unmute'));
  assert.equal(micButton.textContent, 'Mute mic');

  track.enabled = false;
  micButton.click();
  await setImmediate();
  assert.equal(track.enabled, true, 'The button enables a disabled track even if the SDK reports unmuted.');
  micButton.click();
  await setImmediate();
  media.refreshMicrophone(true);
  assert.equal(track.enabled, false, 'Focus cannot undo deliberate mute.');
  assert.equal(micButton.textContent, 'Unmute mic');
});

test('an ended microphone is recaptured on focus if manual unmute is still intended', async t => {
  const { media, micButton, rooms, microphoneReports } = setup(t);
  media.setChannel('town', 'day');
  await setImmediate();
  micButton.click();
  await setImmediate();
  const microphone = rooms[0].microphonePublication.track;
  const prior = microphone.mediaStreamTrack;
  const replacement = Object.assign(new EventTarget(), { enabled: true, readyState: 'live' });
  microphone.restartTrack = async () => { microphone.mediaStreamTrack = replacement; };
  prior.readyState = 'ended';
  prior.dispatchEvent(new Event('ended'));
  assert.equal(micButton.textContent, 'Unmute mic');
  media.refreshMicrophone(true);
  await setImmediate();
  assert.equal(micButton.textContent, 'Mute mic');
  assert.equal(microphoneReports.at(-1), replacement);
});

test('a manually open microphone recovers from local capture loss without waiting for focus', async t => {
  const { media, micButton, rooms, microphoneReports } = setup(t);
  media.setChannel('town', 'day');
  await setImmediate();
  const [room] = rooms;
  const enable = t.mock.method(room.localParticipant, 'setMicrophoneEnabled');
  micButton.click();
  await setImmediate();

  const original = room.microphonePublication;
  const prior = original.track.mediaStreamTrack;
  const replacement = Object.assign(new EventTarget(), { enabled: true, readyState: 'live', muted: false });
  const restart = t.mock.fn(async () => { original.track.mediaStreamTrack = replacement; });
  const { unmute } = original;
  original.unmute = async function () {
    if (this.isMuted && this.track.mediaStreamTrack.readyState === 'ended') await restart();
    await unmute.call(this);
  };
  Object.assign(prior, { readyState: 'ended', muted: true });
  prior.dispatchEvent(new Event('ended'));
  assert.equal(micButton.textContent, 'Unmute mic');
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(restart.mock.callCount(), 0, 'The app waits for LiveKit to try its own recovery first.');

  await original.mute();
  room.emit(events.TrackMuted, original, room.localParticipant);
  room.emit(events.TrackMuted, original, room.localParticipant);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(restart.mock.callCount(), 1, 'Duplicate events share one capture attempt.');
  assert.equal(microphoneReports.at(-1), replacement);
  assert.equal(micButton.textContent, 'Mute mic');

  room.microphonePublication = undefined;
  room.emit(events.LocalTrackUnpublished, original);
  await setImmediate();
  assert.equal(micButton.textContent, 'Unmute mic');
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(enable.mock.callCount(), 3);
  assert.notEqual(room.microphonePublication, original);
  assert.equal(micButton.textContent, 'Mute mic');

  micButton.click();
  await setImmediate();
  const muted = room.microphonePublication;
  room.microphonePublication = undefined;
  room.emit(events.LocalTrackUnpublished, muted);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(enable.mock.callCount(), 4, 'Unexpected unpublishing cannot override deliberate mute.');
  assert.equal(room.microphonePublication, undefined);
});

test('local upstream recovery waits while the browser is muting a live source', async t => {
  const { media, micButton, rooms, microphoneReports } = setup(t);
  const trackEvents = { Restarted: 'Restarted', UpstreamPaused: 'UpstreamPaused', UpstreamResumed: 'UpstreamResumed' };
  window.LivekitClient.TrackEvent = trackEvents;
  media.setChannel('town', 'day');
  await setImmediate();
  micButton.click();
  await setImmediate();
  const publication = rooms[0].microphonePublication;
  const { track } = publication;
  const microphone = track.mediaStreamTrack;
  const resume = t.mock.fn(async () => {
    publication.isUpstreamPaused = false;
    track.emit(trackEvents.UpstreamResumed);
  });
  publication.resumeUpstream = resume;
  publication.isUpstreamPaused = true;
  microphone.muted = true;
  microphone.dispatchEvent(new Event('mute'));
  track.emit(trackEvents.UpstreamPaused);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(resume.mock.callCount(), 0);
  assert.equal(microphoneReports.at(-1), null);
  assert.equal(micButton.textContent, 'Unmute mic');

  microphone.muted = false;
  microphone.dispatchEvent(new Event('unmute'));
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(resume.mock.callCount(), 1);
  assert.equal(microphoneReports.at(-1), microphone);
  assert.equal(micButton.textContent, 'Mute mic');

  publication.isUpstreamPaused = true;
  track.emit(trackEvents.UpstreamPaused);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(resume.mock.callCount(), 2, 'A paused sender also recovers when the raw capture stayed available.');
});

test('both deafen modes stop transmission immediately and undeafen restores prior manual intent', async t => {
  const preferences = voicePreferences();
  const { media, micButton, rooms, microphoneReports } = setup(t, [], preferences);
  const deafen = changes => {
    Object.assign(preferences, changes);
    media.applyPreferences(changes);
  };
  const all = { deafenPlayers: true, deafenStorytellers: true };
  const neither = { deafenPlayers: false, deafenStorytellers: false };
  media.setChannel('town', 'day');
  await setImmediate();
  micButton.click();
  await setImmediate();
  const track = rooms[0].microphonePublication.track.mediaStreamTrack;
  assert.equal(track.enabled, true);
  assert.equal(microphoneReports.at(-1), track);

  deafen({ deafenPlayers: true });
  assert.equal(track.enabled, false);
  assert.equal(microphoneReports.at(-1), null);
  assert.equal(micButton.getAttribute('aria-pressed'), 'false');
  assert.equal(micButton.textContent, 'Mic off while deafened');
  assert.equal(micButton.getAttribute('aria-description'), null);
  assert.equal(micButton.disabled, true);
  micButton.click();
  media.refreshMicrophone(true);
  await setImmediate();
  assert.equal(track.enabled, false, 'Manual clicks and foreground recovery cannot enable a deafened microphone.');

  deafen(neither);
  await setImmediate();
  assert.equal(track.enabled, true);
  assert.equal(microphoneReports.at(-1), track);
  deafen(all);
  assert.equal(track.enabled, false);
  assert.equal(microphoneReports.at(-1), null);
  deafen({ deafenStorytellers: false });
  await setImmediate();
  assert.equal(track.enabled, false, 'Switching between deafen modes must stay silent.');
  deafen(neither);
  await setImmediate();
  assert.equal(track.enabled, true);

  micButton.click();
  await setImmediate();
  deafen(all);
  deafen(neither);
  await setImmediate();
  assert.equal(track.enabled, false, 'Undeafen does not override an already-muted microphone.');
  assert.equal(micButton.textContent, 'Unmute mic');
});

test('spectator deafen uses a compact microphone label with an accessible description', async t => {
  const preferences = voicePreferences();
  let spectating = true;
  const { media, micButton } = setup(t, [], preferences, () => spectating);
  media.setChannel('town', 'lobby', { canShareCamera: false });
  await setImmediate();
  const deafen = changes => {
    Object.assign(preferences, changes);
    media.applyPreferences(changes);
  };
  for (const deafenStorytellers of [false, true]) {
    deafen({ deafenPlayers: true, deafenStorytellers });
    assert.equal(micButton.textContent, 'Mic off');
    assert.equal(micButton.getAttribute('aria-description'), 'Mic is off while deafened');
    assert.equal(micButton.disabled, true);
  }
  deafen({ deafenPlayers: false, deafenStorytellers: false });
  await setImmediate();
  assert.equal(micButton.textContent, 'Unmute mic');
  assert.equal(micButton.getAttribute('aria-description'), null);
  assert.equal(micButton.disabled, false);

  deafen({ deafenPlayers: true, deafenStorytellers: true });
  spectating = false;
  media.setChannel('town', 'lobby', { canShareCamera: true });
  await setImmediate();
  assert.equal(micButton.textContent, 'Mic off while deafened');
  assert.equal(micButton.getAttribute('aria-description'), null);
});

test('undeafen observes room permission and the separate choice in the current phase', async t => {
  const preferences = voicePreferences();
  const { media, micButton, rooms } = setup(t, [], preferences);
  const setDeafened = deafenPlayers => {
    preferences.deafenPlayers = deafenPlayers;
    media.applyPreferences({ deafenPlayers });
  };
  const transmitting = () => rooms.at(-1).localParticipant.isMicrophoneEnabled;
  media.setChannel('town', 'day');
  await setImmediate();
  micButton.click();
  await setImmediate();
  setDeafened(true);
  media.setChannel('restricted-town', 'day', { canSpeak: false });
  await setImmediate();
  setDeafened(false);
  await setImmediate();
  assert.equal(transmitting(), false);
  assert.equal(micButton.textContent, 'Mic restricted');

  setDeafened(true);
  media.setChannel('night-call', 'night', { cottage: 'call' });
  await setImmediate();
  assert.equal(transmitting(), false, 'A new voice audience cannot bypass a local deafen.');
  setDeafened(false);
  await setImmediate();
  assert.equal(transmitting(), true, 'The first night call can restore the daytime intention.');
  micButton.click();
  await setImmediate();
  setDeafened(true);
  setDeafened(false);
  await setImmediate();
  assert.equal(transmitting(), false, 'The night call keeps its explicit manual mute.');

  setDeafened(true);
  media.setChannel('dawn', 'day');
  await setImmediate();
  assert.equal(transmitting(), false);
  setDeafened(false);
  await setImmediate();
  assert.equal(transmitting(), true, 'At dawn, undeafen restores the daytime choice.');
  setDeafened(true);
  await media.suspend();
  await media.resume();
  setDeafened(false);
  await setImmediate();
  assert.equal(transmitting(), false, 'Pagehide still clears manual microphone intent.');
});

test('voice recovery retries quickly and then slows down during an outage', async t => {
  t.mock.method(Math, 'random', () => 0);
  const failure = new Error('Network interrupted');
  const { media, status, grants } = setup(t, Array(4).fill(failure));
  media.setChannel('town', 'lobby');
  await setImmediate();
  assert.equal(grants.length, 1);
  assert.equal(status.textContent, 'Reconnecting to voice…');
  for (const [index, delay] of [1000, 2000, 4000].entries()) {
    t.mock.timers.tick(delay);
    await setImmediate();
    assert.equal(grants.length, index + 2);
  }
  assert.equal(new Set(grants.map(grant => grant.token)).size, 4);
  t.mock.timers.tick(19_999);
  await setImmediate();
  assert.equal(grants.length, 4);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(grants.length, 5);
  assert.equal(status.textContent, 'Voice connected.');
});

test('changing phase, leaving a voice room and hiding the page cancel queued retries', async t => {
  t.mock.method(Math, 'random', () => 0);
  const { media, status, rooms, grants } = setup(t);
  media.setChannel('town', 'lobby');
  await setImmediate();
  rooms.at(-1).drop(9);
  assert.equal(status.textContent, 'Reconnecting to voice…');
  media.setChannel(null, 'lobby');
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(grants.length, 1);

  media.setChannel('town', 'lobby');
  await setImmediate();
  rooms.at(-1).drop(9);
  media.setChannel('town', 'day');
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.deepEqual(grants.map(grant => grant.channel), ['town', 'town', 'town']);

  rooms.at(-1).drop(9);
  await media.suspend();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(grants.length, 3);
  await media.resume();
  assert.equal(grants.length, 4);

  rooms.at(-1).drop(9);
  media.setChannel('private', 'night');
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.deepEqual(grants.slice(4).map(grant => grant.channel), ['private']);
});

test('voice honors the retry deadline when channels, phases or page visibility change', async t => {
  t.mock.method(Math, 'random', () => 0.5);
  const throttled = Object.assign(new Error('Too many requests'), { status: 429, retryAfter: '5' });
  const { media, grants, rooms } = setup(t, [undefined, throttled]);

  media.setChannel('town', 'day');
  await setImmediate();
  media.setChannel('cottage', 'night');
  assert.equal(rooms[0].state, 'disconnected', 'The previous audience disconnects immediately');
  await setImmediate();
  assert.deepEqual(grants.map(grant => grant.channel), ['town', 'cottage']);

  media.setChannel('dawn', 'day');
  await setImmediate();
  assert.equal(grants.length, 2, 'Dawn must not bypass the rate limit');
  t.mock.timers.tick(2000);
  media.setChannel(null, 'lobby');
  await media.suspend();
  media.setChannel('library', 'day');
  await media.resume();
  t.mock.timers.tick(3000);
  await setImmediate();
  assert.equal(grants.length, 2, 'Retries are spread out after the server deadline');

  t.mock.timers.tick(1000);
  await setImmediate();
  assert.deepEqual(grants.map(grant => grant.channel), ['town', 'cottage', 'library']);
});

test('voice uses the default cooldown when a rate limit gives an invalid retry deadline', async t => {
  t.mock.method(Math, 'random', () => 0);
  const throttled = Object.assign(new Error('Too many requests'), { status: 429, retryAfter: '1.5' });
  const { media, grants } = setup(t, [throttled]);
  media.setChannel('town', 'day');
  await setImmediate();
  t.mock.timers.tick(59_999);
  await setImmediate();
  assert.equal(grants.length, 1);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(grants.length, 2);
});

test('Town Square listening honors its retry deadline through audience and visibility changes', async t => {
  t.mock.method(Math, 'random', () => 0.5);
  const { media, grants, rooms } = setup(t);
  const status = {};
  const feedGrants = [];
  const feed = createSpectatorAudio({
    audio: {}, status, preferences: voicePreferences(), onParticipants() {}, onListeners() {},
    async credentials(scope, { signal }) {
      signal.throwIfAborted();
      feedGrants.push(scope);
      if (scope === 'throttled') {
        throw Object.assign(new Error('Too many requests'), { status: 429, retryAfter: '5' });
      }
      return { url: 'http://localhost/media', token: scope, channelId: scope };
    },
  });
  t.after(() => feed.suspend());

  media.setChannel('spectator-voice', 'day');
  await setImmediate();
  feed.setScope('previous', true);
  await setImmediate();
  assert.equal(rooms[1].state, 'connected');

  feed.setScope('throttled', true);
  assert.equal(rooms[1].state, 'disconnected');
  await setImmediate();
  assert.deepEqual(feedGrants, ['previous', 'throttled']);

  feed.setScope(null, true);
  feed.setScope('toggled', true);
  await setImmediate();
  assert.deepEqual(feedGrants, ['previous', 'throttled'], 'Toggling listening must not bypass the retry deadline');
  assert.match(status.textContent, /Waiting to retry/u);
  assert.equal(rooms[0].state, 'connected', 'The primary spectator room remains connected');

  t.mock.timers.tick(2000);
  await feed.suspend();
  feed.setScope(null, true);
  feed.setScope('dawn', true);
  await feed.resume();
  media.setChannel('main-voice-after-dawn', 'day');
  await setImmediate();
  assert.deepEqual(grants.map(({ channel }) => channel), ['spectator-voice', 'main-voice-after-dawn']);

  t.mock.timers.tick(3499);
  await setImmediate();
  assert.deepEqual(feedGrants, ['previous', 'throttled']);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(feedGrants, ['previous', 'throttled', 'dawn']);
  assert.equal(status.textContent, 'Listening to Town Square.');
});

test('a superseded tab stays disconnected across phase and room changes', async t => {
  const { media, status, rooms, grants } = setup(t);
  media.setChannel('town', 'lobby');
  await setImmediate();
  rooms.at(-1).drop(reasons.DUPLICATE_IDENTITY);
  assert.match(status.textContent, /another tab/);
  media.setChannel('private', 'night');
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(grants.length, 1);
});

test('stale grants wait for a room change without reconnecting to the old room', async t => {
  const stale = Object.assign(new Error('Room changed'), { status: 409 });
  const { media, status, grants } = setup(t, [stale]);
  media.setChannel('town', 'lobby');
  await setImmediate();
  assert.match(status.textContent, /Waiting for the game to update/);
  t.mock.timers.tick(10_000);
  await setImmediate();
  assert.equal(grants.length, 1);

  media.setChannel('private', 'night');
  await setImmediate();
  assert.equal(grants.length, 2);
  assert.equal(status.textContent, 'Voice connected.');
});

test('the next interaction unlocks incoming audio without enabling either input', async t => {
  const { media, status, micButton, cameraButton, rooms } = setup(t);
  media.setChannel('town', 'lobby');
  await setImmediate();
  rooms[0].canPlaybackAudio = false;
  rooms[0].emit(events.AudioPlaybackStatusChanged);
  assert.match(status.textContent, /Click in the game/);
  media.enableAudio();
  await setImmediate();
  assert.equal(status.textContent, 'Voice connected.');
  assert.equal(micButton.textContent, 'Unmute mic');
  assert.equal(cameraButton.textContent, 'Turn camera on');
});

test('an interaction retries only paused audio the listener has not muted', async () => {
  const played = [];
  const attached = new Map([
    ['Storyteller', 'audio', true, false, 0.5],
    ['Already playing', 'audio', false, false, 1],
    ['Deafened', 'audio', true, true, 1],
    ['Personal volume zero', 'audio', true, false, 0],
    ['Camera', 'video', true, false, 1],
  ].map(([name, kind, paused, muted, volume]) => [{ kind }, { element: {
    paused, muted, volume, async play() { played.push(name); },
  } }]));
  const room = { canPlaybackAudio: true, async startAudio() { played.push('Room'); } };
  await resumeVoicePlayback(room, attached);
  assert.deepEqual(played, ['Storyteller']);
  assert.equal(attached.values().next().value.element.volume, 0.5);
  room.canPlaybackAudio = false;
  await resumeVoicePlayback(room, attached);
  assert.deepEqual(played, ['Storyteller', 'Room']);
});

test('the speaking indicator follows activity while the microphone track is live and enabled', async t => {
  const { media, rooms, mediaChanges } = setup(t);
  media.setChannel('town', 'day');
  await setImmediate();
  const [room] = rooms;
  const track = { enabled: true, readyState: 'live' };
  const publication = { track: { mediaStreamTrack: track }, isMuted: false };
  room.microphonePublication = publication;
  const updateSpeaking = async expected => {
    room.emit(events.ActiveSpeakersChanged);
    await setImmediate();
    assert.equal(mediaChanges.at(-1).get('player').speaking, expected);
  };

  await updateSpeaking(false);
  room.localParticipant.isSpeaking = true;
  await updateSpeaking(true);
  track.enabled = false;
  await updateSpeaking(false);
  track.enabled = true;
  await updateSpeaking(true);
  track.readyState = 'ended';
  await updateSpeaking(false);
  track.readyState = 'live';
  await updateSpeaking(true);
  publication.isMuted = true;
  await updateSpeaking(false);
});

test('push-to-talk drops microphone access that completes after release and mutes an active press', async t => {
  const preferences = voicePreferences({ pushToTalk: true });
  const { media, rooms, micButton, microphoneReports } = setup(t, [], preferences);
  media.setChannel('town', 'day');
  await setImmediate();
  const [room] = rooms;
  const track = {
    mediaStreamTrack: { enabled: true, readyState: 'live' },
    stop() { this.stopped = true; },
    async mute() { this.mediaStreamTrack.enabled = false; },
  };
  let allowMicrophone;
  room.localParticipant.createTracks = () => new Promise(resolve => { allowMicrophone = resolve; });
  room.localParticipant.publishTrack = async track => {
    assert.equal(track.mediaStreamTrack.enabled, false, 'The microphone is published muted.');
    room.microphonePublication = {
      track, isMuted: true,
      async mute() {
        this.isMuted = true;
        track.mediaStreamTrack.enabled = false;
        room.localParticipant.isMicrophoneEnabled = false;
      },
      async unmute() {
        this.isMuted = false;
        track.mediaStreamTrack.enabled = true;
        room.localParticipant.isMicrophoneEnabled = true;
      },
    };
    return room.microphonePublication;
  };
  assert.equal(micButton.textContent, 'Hold V to talk');
  assert.equal(media.setPushHeld(true), true);
  media.setPushHeld(false);
  allowMicrophone([track]);
  await setImmediate();
  assert.equal(track.stopped, true);
  assert.equal(room.microphonePublication, undefined);

  const permittedTrack = { ...track, mediaStreamTrack: { enabled: true, readyState: 'live' } };
  media.setPushHeld(true);
  allowMicrophone([permittedTrack]);
  await setImmediate();
  assert.equal(room.microphonePublication.isMuted, false);
  assert.equal(microphoneReports.at(-1), permittedTrack.mediaStreamTrack);
  media.setPushHeld(false);
  assert.equal(permittedTrack.mediaStreamTrack.enabled, false, 'Release stops captured audio immediately.');
  assert.equal(microphoneReports.at(-1), null, 'The spectator relay stops as soon as the key is released.');
  await setImmediate();
  assert.equal(room.microphonePublication.isMuted, true);
  media.refreshMicrophone(true);
  assert.equal(permittedTrack.mediaStreamTrack.enabled, false, 'Focus cannot re-arm a released push-to-talk key.');

  media.setPushHeld(true);
  await setImmediate();
  assert.equal(permittedTrack.mediaStreamTrack.enabled, true);
  preferences.deafenPlayers = true;
  media.applyPreferences({ deafenPlayers: true });
  assert.equal(permittedTrack.mediaStreamTrack.enabled, false);
  assert.equal(microphoneReports.at(-1), null);
  assert.equal(media.setPushHeld(true), false);
  preferences.deafenPlayers = false;
  media.applyPreferences({ deafenPlayers: false });
  await setImmediate();
  assert.equal(permittedTrack.mediaStreamTrack.enabled, false, 'Undeafen never revives the previous hold.');
  assert.equal(media.setPushHeld(true), true);
  await setImmediate();
  assert.equal(permittedTrack.mediaStreamTrack.enabled, true, 'A fresh press can talk after undeafen.');

  media.setChannel('town', 'day', { canSpeak: false });
  assert.equal(media.setPushHeld(true), false);
  assert.equal(micButton.textContent, 'Mic restricted');
  media.setChannel('night-call', 'night', { cottage: 'call' });
  await setImmediate();
  assert.equal(rooms.at(-1).localParticipant.isMicrophoneEnabled, false);
});

test('turning push-to-talk off restores the previous manual microphone state', async t => {
  const preferences = voicePreferences();
  const { media, rooms, micButton, microphoneReports } = setup(t, [], preferences);
  media.setChannel('town', 'day');
  await setImmediate();
  const [room] = rooms;
  const local = room.localParticipant;
  const stream = { enabled: false, readyState: 'live' };
  room.microphonePublication = {
    track: { mediaStreamTrack: stream }, isMuted: true,
    async mute() {
      this.isMuted = true;
      stream.enabled = local.isMicrophoneEnabled = false;
    },
    async unmute() {
      this.isMuted = false;
      stream.enabled = local.isMicrophoneEnabled = true;
    },
  };
  local.setMicrophoneEnabled = enabled => enabled
    ? room.microphonePublication.unmute() : room.microphonePublication.mute();
  function pushToTalk(enabled) {
    preferences.pushToTalk = enabled;
    media.applyPreferences({ pushToTalk: enabled });
  }

  micButton.click();
  await setImmediate();
  assert.equal(stream.enabled, true);
  pushToTalk(true);
  assert.equal(stream.enabled, false, 'Entering push-to-talk stops the previous hot microphone immediately.');
  assert.equal(microphoneReports.at(-1), null);
  await setImmediate();
  media.setPushHeld(true);
  await setImmediate();
  assert.equal(stream.enabled, true);
  pushToTalk(false);
  await setImmediate();
  assert.equal(stream.enabled, true, 'Manual unmute is restored after a pending release finishes.');
  assert.equal(micButton.textContent, 'Mute mic');

  micButton.click();
  await setImmediate();
  pushToTalk(true);
  await setImmediate();
  media.setPushHeld(true);
  await setImmediate();
  assert.equal(stream.enabled, true);
  pushToTalk(false);
  assert.equal(stream.enabled, false);
  await setImmediate();
  assert.equal(stream.enabled, false, 'Manual mute is restored even if push-to-talk was transmitting.');
  assert.equal(micButton.textContent, 'Unmute mic');
});

test('microphone capture and live restart use the selected device and processing settings', async t => {
  const before = { audioinput: 'studio', echoCancellation: false, noiseSuppression: true, autoGainControl: false };
  const after = { audioinput: 'new-mic', echoCancellation: true, noiseSuppression: false, autoGainControl: true };
  const expected = ({ audioinput: deviceId, ...settings }) => ({ deviceId: { exact: deviceId }, ...settings });
  const preferences = voicePreferences(before);
  const { media, rooms, micButton } = setup(t, [], preferences);
  media.setChannel('town', 'day');
  await setImmediate();
  const [room] = rooms;
  const local = room.localParticipant;
  const captures = [];
  const restarts = [];
  const track = { mediaStreamTrack: { enabled: true, readyState: 'live' }, async restartTrack(options) { restarts.push(options); } };
  local.setMicrophoneEnabled = async (enabled, options) => {
    captures.push(options);
    local.isMicrophoneEnabled = enabled;
    return room.microphonePublication = { track, isMuted: !enabled };
  };
  micButton.click();
  await setImmediate();
  assert.deepEqual(captures, [expected(before)]);
  await media.applyMicrophoneProcessing(after);
  assert.deepEqual(restarts, [expected(after)]);
  assert.equal(local.isMicrophoneEnabled, true);

  room.microphonePublication = undefined;
  local.createTracks = async ({ audio }) => {
    captures.push(audio);
    return [{ mediaStreamTrack: { enabled: false }, async mute() {} }];
  };
  local.publishTrack = async track => ({ track, async unmute() {}, async mute() {} });
  Object.assign(preferences, after, { pushToTalk: true });
  media.applyPreferences({ pushToTalk: true });
  await setImmediate();
  media.setPushHeld(true);
  await setImmediate();
  assert.deepEqual(captures, [expected(before), expected(after)]);
});
