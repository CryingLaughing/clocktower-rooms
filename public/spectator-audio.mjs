import { loadVoiceSdk, maximumTimerDelay, resumeVoicePlayback, voiceRateLimitDelay } from './voice-media.mjs';
import { applyVoicePlayback } from './voice-preferences.mjs';

const rateLimitMessage = 'Too many voice attempts. Waiting to retry Town Square audio…';

export function createSpectatorAudio({ audio, status, credentials, preferences, isStoryteller, onParticipants, onListeners }) {
  let scope;
  let listening = false;
  let microphone;
  let focusSpeaker = null;
  let session;
  let request;
  let pendingDisconnect = Promise.resolve();
  let retry;
  let rateLimitedUntil = 0;
  let suspended = false;

  function show(text) {
    if (status.textContent !== text) status.textContent = text;
  }

  function applyListening() {
    for (const { element, identity } of session?.attached.values() ?? []) {
      applyVoicePlayback(element, preferences, identity, isStoryteller(identity), focusSpeaker);
    }
  }

  function syncParticipants(target) {
    if (session !== target || target.room.state !== 'connected') return;
    if (!target.listening) {
      const count = [...target.room.remoteParticipants.values()].filter(participant => participant.isActive
        && participant.permissions?.canPublish === false && participant.permissions.canSubscribe).length;
      onListeners(count);
      return;
    }
    const audioTracks = new Map();
    for (const participant of target.room.remoteParticipants.values()) {
      const microphone = participant.getTrackPublication(target.source);
      if (microphone?.track?.kind === 'audio') audioTracks.set(microphone.track, participant.identity);
    }
    for (const [track, { element }] of target.attached) {
      if (audioTracks.has(track)) continue;
      track.detach(element);
      element.remove();
      target.attached.delete(track);
    }
    for (const [track, identity] of audioTracks) {
      if (target.attached.has(track)) continue;
      const element = track.attach();
      target.attached.set(track, { identity, element });
      audio.append(element);
    }
    applyListening();
    onParticipants(new Set(audioTracks.values()));
  }

  function stopPublication(target) {
    target?.clone?.stop();
  }

  function disconnect() {
    clearTimeout(retry);
    request?.abort();
    request = undefined;
    const previous = session;
    session = undefined;
    if (!previous) return pendingDisconnect;
    stopPublication(previous);
    for (const [track, { element }] of previous.attached) {
      track.detach(element);
      element.remove();
    }
    previous.attached.clear();
    if (previous.listening) onParticipants(new Set());
    else onListeners(0);
    const disconnecting = previous.room.disconnect().catch(() => {});
    pendingDisconnect = Promise.all([pendingDisconnect, disconnecting]).then(() => {});
    return pendingDisconnect;
  }

  function queueMicrophone(target) {
    if (target.listening || target.room.state !== 'connected') return;
    const generation = ++target.microphoneGeneration;
    stopPublication(target);
    target.microphoneUpdate = target.microphoneUpdate.then(async () => {
      if (target.clone) {
        const previous = target.clone;
        target.clone = undefined;
        await target.room.localParticipant.unpublishTrack(previous).catch(() => {});
      }
      if (session !== target || generation !== target.microphoneGeneration || !microphone?.enabled
        || microphone.readyState !== 'live' || target.room.state !== 'connected') return;
      const clone = microphone.clone();
      target.clone = clone;
      try {
        await target.room.localParticipant.publishTrack(clone, { source: target.source });
      } catch {
        clone.stop();
      }
      if (session !== target || generation !== target.microphoneGeneration) clone.stop();
    });
  }

  function scheduleRetry(targetScope, delay = 2000, listenerStatus) {
    if (suspended || !scope || scope !== targetScope) return;
    clearTimeout(retry);
    retry = setTimeout(() => void connect(), Math.min(delay, maximumTimerDelay));
    if (listening && listenerStatus) show(listenerStatus);
  }

  function observeRoom(target, RoomEvent, DisconnectReason) {
    const { room } = target;
    const sync = () => queueMicrotask(() => syncParticipants(target));
    const events = [RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected];
    if (target.listening) events.push(RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted);
    else events.push(RoomEvent.ParticipantActive, RoomEvent.ParticipantPermissionsChanged);
    for (const event of events) {
      room.on(event, sync);
    }
    room.on(RoomEvent.Reconnecting, () => {
      if (session !== target) return;
      stopPublication(target);
      if (!target.listening) onListeners(0);
    });
    room.on(RoomEvent.Reconnected, () => {
      if (session !== target) return;
      syncParticipants(target);
      if (!target.listening) queueMicrophone(target);
    });
    room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
      if (session !== target || !target.listening) return;
      applyListening();
      show(room.canPlaybackAudio ? 'Listening to Town Square.' : 'Click in the game to hear Town Square.');
    });
    room.on(RoomEvent.Disconnected, reason => {
      if (session !== target) return;
      void disconnect();
      if (target.listening) show('Town Square listening disconnected.');
      if (![DisconnectReason.DUPLICATE_IDENTITY, DisconnectReason.PARTICIPANT_REMOVED, DisconnectReason.ROOM_DELETED]
        .includes(reason)) scheduleRetry(target.scope);
    });
  }

  async function connect() {
    const targetScope = scope;
    const targetListening = listening;
    const teardown = disconnect();
    if (!targetScope || suspended) return teardown;
    const rateLimitRemaining = rateLimitedUntil - Date.now();
    if (rateLimitRemaining > 0) {
      scheduleRetry(targetScope, rateLimitRemaining, rateLimitMessage);
      return teardown;
    }
    if (targetListening) show('Connecting to Town Square audio…');
    const connection = new AbortController();
    request = connection;
    try {
      await teardown;
      connection.signal.throwIfAborted();
      const { Room, RoomEvent, Track, DisconnectReason } = await loadVoiceSdk();
      connection.signal.throwIfAborted();
      const grant = await credentials(targetScope, { signal: connection.signal });
      connection.signal.throwIfAborted();
      if (grant.channelId !== targetScope) return;
      const target = {
        scope: targetScope, listening: targetListening, source: Track.Source.Microphone, attached: new Map(),
        room: new Room(targetListening && preferences.audiooutput !== 'default'
          ? { audioOutput: { deviceId: preferences.audiooutput } } : {}),
        microphoneGeneration: 0, microphoneUpdate: Promise.resolve(),
      };
      session = target;
      observeRoom(target, RoomEvent, DisconnectReason);
      await target.room.connect(grant.url, grant.token, { autoSubscribe: targetListening, maxRetries: 0 });
      connection.signal.throwIfAborted();
      rateLimitedUntil = 0;
      syncParticipants(target);
      if (targetListening) {
        show(target.room.canPlaybackAudio ? 'Listening to Town Square.' : 'Click in the game to hear Town Square.');
      } else queueMicrophone(target);
    } catch (error) {
      if (connection.signal.aborted) return;
      void disconnect();
      if (error?.status === 429) {
        const delay = voiceRateLimitDelay(error.retryAfter);
        rateLimitedUntil = Date.now() + delay;
        scheduleRetry(targetScope, delay, rateLimitMessage);
        return;
      }
      if (targetListening) show('Could not connect to Town Square audio.');
      if (error?.status !== 409) scheduleRetry(targetScope);
    } finally {
      if (request === connection) request = undefined;
    }
  }

  return {
    applyListening,
    setScope(nextScope, nextListening, nominee) {
      const next = nextScope ?? null;
      const changedFocus = focusSpeaker !== nominee;
      focusSpeaker = nominee;
      if (scope === next && listening === nextListening) {
        if (changedFocus) applyListening();
        return;
      }
      scope = next;
      listening = nextListening;
      if (!next) show('');
      void connect();
    },
    setMicrophone(next) {
      if (microphone === next) return;
      microphone = next;
      if (session) queueMicrophone(session);
    },
    async switchSpeaker(id) {
      if (session?.listening && session.room.state === 'connected') {
        await session.room.switchActiveDevice('audiooutput', id === 'default' ? '' : id);
      }
    },
    enableAudio() {
      const target = session;
      if (!target?.listening || target.room.state !== 'connected' || target.startingAudio) return;
      const playback = resumeVoicePlayback(target.room, target.attached);
      if (!playback) return;
      target.startingAudio = true;
      applyListening();
      void playback.catch(() => {}).finally(() => {
        target.startingAudio = false;
        if (session === target) applyListening();
      });
    },
    suspend() {
      suspended = true;
      microphone = undefined;
      return disconnect();
    },
    resume() {
      if (!suspended) return;
      suspended = false;
      return connect();
    },
  };
}
