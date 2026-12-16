import { applyVoicePlayback, cameraCapture, microphoneCapture, shortcutLabel, voicePreferences } from './voice-preferences.mjs';

let sdkLoading;
let cropContext;
const retryDelays = [1000, 2000, 4000, 20_000];
const rateLimitMessage = 'Too many voice attempts. Waiting to retry…';
export const maximumTimerDelay = 2_147_483_647;

export function voiceRateLimitDelay(header) {
  const value = typeof header === 'string' ? header.trim() : '';
  let delay;
  if (/^\d+$/u.test(value)) delay = Number(value) * 1000;
  else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/u.test(value)) delay = Date.parse(value) - Date.now();
  return withRetryJitter(Number.isSafeInteger(delay) ? Math.max(1000, delay) : 60_000);
}

function withRetryJitter(delay) {
  return delay + Math.floor(Math.random() * Math.min(delay / 4, 1000));
}
const microphoneRecoveryDelay = 500;
const sampleWidth = 64;
const sampleHeight = 24;

function lightRows(pixels, x, threshold) {
  let count = 0;
  for (let y = 2; y < sampleHeight - 2; y++) {
    const offset = (y * sampleWidth + x) * 4;
    if (Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) > threshold) count++;
  }
  return count;
}

function darkEdge(pixels, start, step) {
  let width = 0;
  while (width < sampleWidth / 2 && lightRows(pixels, start + step * width, 20) <= 1) width++;
  return width;
}

function sidePadding(video) {
  if (cropContext === undefined) {
    const canvas = document.createElement('canvas');
    canvas.width = sampleWidth;
    canvas.height = sampleHeight;
    cropContext = canvas.getContext('2d', { willReadFrequently: true });
  }
  if (!cropContext) return 0;
  cropContext.drawImage(video, 0, 0, sampleWidth, sampleHeight);
  const { data } = cropContext.getImageData(0, 0, sampleWidth, sampleHeight);
  const left = darkEdge(data, 0, 1);
  const right = darkEdge(data, sampleWidth - 1, -1);
  if (Math.min(left, right) < 3 || Math.abs(left - right) > 2 || left + right >= sampleWidth * .8) return 0;
  // Bright vertical edges inside both bars distinguish padding from a dark scene.
  if (lightRows(data, left + 1, 30) < 10 || lightRows(data, sampleWidth - right - 2, 30) < 10) return 0;
  return Math.max(left, right) + 1;
}

function watchCameraCrop(video) {
  let previousPadding = 0;
  let samples = 0;
  let appliedZoom = 1;
  const timer = setInterval(() => {
    const { videoWidth: width, videoHeight: height } = video;
    if (!video.isConnected || video.paused || video.readyState < 2 || !width || !height) return;
    let padding;
    try {
      padding = sidePadding(video);
    } catch {
      clearInterval(timer);
      cropContext = undefined;
      video.style.removeProperty('--camera-zoom');
      return;
    }
    // Confirm the same edge over several frames before changing the crop.
    if ((padding === 0) !== (previousPadding === 0) || Math.abs(padding - previousPadding) > 1) samples = 0;
    previousPadding = padding;
    if (++samples < 3) return;
    const contentWidth = width * (1 - 2 * padding / sampleWidth);
    const zoom = Math.min(2.5, Math.max(1, Math.min(width, height) / contentWidth));
    if (Math.abs(zoom - appliedZoom) < .04) return;
    appliedZoom = zoom;
    video.style.setProperty('--camera-zoom', String(zoom));
  }, 900);
  return () => clearInterval(timer);
}

export function loadVoiceSdk() {
  if (window.LivekitClient) return Promise.resolve(window.LivekitClient);
  if (!sdkLoading) {
    sdkLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/livekit-client.umd.js';
      script.onload = () => {
        if (window.LivekitClient) resolve(window.LivekitClient);
        else reject(new Error('The voice client did not initialise.'));
      };
      script.onerror = () => reject(new Error('The voice client could not load.'));
      document.head.append(script);
    }).catch(error => {
      sdkLoading = undefined;
      throw error;
    });
  }
  return sdkLoading;
}

export function resumeVoicePlayback(room, attached) {
  if (!room.canPlaybackAudio) return room.startAudio();
  // LiveKit's playback status is room-wide. Another speaker may still be paused.
  const paused = [...attached].filter(([track, { element }]) =>
    track.kind === 'audio' && element.paused && !element.muted && element.volume > 0);
  if (paused.length) return Promise.allSettled(paused.map(([, { element }]) => element.play()));
}

export function createVoiceMedia({ micButton, cameraButton, audio, status, credentials, isStoryteller = () => false,
  isSpectator = () => false, preferences = voicePreferences(), onMediaChange = () => {}, onMicrophoneChange = () => {} }) {
  let channelId = null;
  let phase;
  let current = null;
  let disconnecting = Promise.resolve();
  let connectionRequest;
  let retryTimer;
  let retryCount = 0;
  let rateLimitedUntil = 0;
  let connecting = false;
  let publishedMedia = new Map();
  let closed = false;
  let suspended = false;
  let superseded = false;
  let revealing = false;
  let inTownSquare = false;
  let nightVoice = null;
  let nightMicrophone = null;
  let microphoneAllowed = true;
  let cameraAllowed = true;
  let focusSpeaker = null;
  let pushHeld = false;
  let microphoneModeRevision = 0;
  let reportedMicrophone;
  const desired = { microphone: false, camera: false };

  function setStatus(text) {
    if (status.textContent !== text) status.textContent = text;
  }

  function showConnected(session) {
    if (current !== session || !session.joined || session.room.state !== 'connected') return;
    setStatus(session.room.canPlaybackAudio ? 'Voice connected.' : 'Voice connected. Click in the game to hear others.');
  }

  function canConnect() {
    return !closed && !suspended && !superseded && channelId !== null;
  }

  function wantsMicrophone() {
    if (nightVoice && nightMicrophone !== null) return nightMicrophone;
    return desired.microphone;
  }

  function rememberMicrophone(enabled) {
    if (nightVoice) nightMicrophone = enabled;
    else desired.microphone = enabled;
  }

  function resetMicrophone() {
    desired.microphone = false;
    nightMicrophone = null;
  }

  function microphonePublication(session) {
    return session?.room.localParticipant.getTrackPublication(session.sources.Microphone);
  }

  function activeMicrophone(publication) {
    const track = publication?.track?.mediaStreamTrack;
    return track?.enabled && track.readyState === 'live' && !track.muted
      && !publication.isMuted && !publication.isUpstreamPaused ? track : null;
  }

  function deafened() {
    return preferences.deafenPlayers || preferences.deafenStorytellers;
  }

  function maySpeak() {
    return microphoneAllowed && !deafened();
  }

  function mayUseManualMicrophone(session) {
    return current === session && session?.room.state === 'connected'
      && maySpeak() && !preferences.pushToTalk && wantsMicrophone();
  }

  function updateControls() {
    const connected = current?.room.state === 'connected';
    const inputs = current?.room.localParticipant;
    const micOpen = Boolean(connected && maySpeak() && activeMicrophone(microphonePublication(current)));
    const isDeafened = deafened();
    const compactDeafenLabel = isDeafened && isSpectator();
    const micText = compactDeafenLabel ? 'Mic off'
      : isDeafened ? 'Mic off while deafened'
      : !microphoneAllowed ? nightVoice === 'solo' ? 'Mic off until call' : 'Mic restricted'
      : preferences.pushToTalk ? 'Hold ' + shortcutLabel(preferences.pushKey) + ' to talk'
      : micOpen ? 'Mute mic' : 'Unmute mic';
    const cameraText = connected && inputs.isCameraEnabled ? 'Turn camera off' : 'Turn camera on';
    if (micButton.textContent !== micText) micButton.textContent = micText;
    const micDescription = compactDeafenLabel ? 'Mic is off while deafened' : null;
    if (micButton.getAttribute('aria-description') !== micDescription) {
      if (micDescription) micButton.setAttribute('aria-description', micDescription);
      else micButton.removeAttribute('aria-description');
    }
    if (cameraButton.textContent !== cameraText) cameraButton.textContent = cameraText;
    const inputsUnavailable = !connected || Boolean(current.inputUpdate);
    cameraButton.disabled = inputsUnavailable || !cameraAllowed;
    micButton.disabled = inputsUnavailable || !maySpeak() || preferences.pushToTalk || Boolean(current?.pushUpdate);
    const micPressed = String(micOpen);
    const cameraPressed = String(Boolean(connected && inputs.isCameraEnabled));
    if (micButton.getAttribute('aria-pressed') !== micPressed) micButton.setAttribute('aria-pressed', micPressed);
    if (cameraButton.getAttribute('aria-pressed') !== cameraPressed) cameraButton.setAttribute('aria-pressed', cameraPressed);
  }

  function removeTrack(session, track) {
    const { element, stopCrop } = session.attached.get(track);
    stopCrop?.();
    track.detach(element);
    element.remove();
    session.attached.delete(track);
  }

  function attachTrack(session, track, identity) {
    if (session.attached.has(track)) return session.attached.get(track).element;
    const element = track.attach();
    let stopCrop;
    if (track.kind === 'video') {
      element.className = 'voice-camera-video';
      element.playsInline = true;
      element.muted = true;
      stopCrop = watchCameraCrop(element);
    } else {
      audio.append(element);
    }
    session.attached.set(track, { element, stopCrop, identity });
    return element;
  }

  function applyListening(session) {
    for (const [track, { element, identity }] of session.attached) {
      if (track.kind === 'video') {
        element.classList.toggle('voice-camera-mirror', preferences.mirrorSelf
          && identity === session.room.localParticipant.identity);
      } else {
        applyVoicePlayback(element, preferences, identity, isStoryteller(identity), focusSpeaker);
      }
    }
  }

  function publishMedia(media) {
    if (media.size === publishedMedia.size && [...media].every(([id, state]) => {
      const previous = publishedMedia.get(id);
      return previous?.video === state.video && previous?.muted === state.muted && previous?.speaking === state.speaking;
    })) return;
    publishedMedia = media;
    onMediaChange(media);
  }

  function clearMedia(session) {
    clearTimeout(session.microphoneRecoveryTimer);
    session.microphoneRecoveryTimer = undefined;
    reportMicrophone(null);
    stopObservingMicrophone(session);
    for (const track of session.attached.keys()) removeTrack(session, track);
    publishMedia(new Map());
  }

  function reportMicrophone(track) {
    if (track === reportedMicrophone) return;
    reportedMicrophone = track;
    onMicrophoneChange(track);
  }

  function stopObservingMicrophone(session) {
    session.stopObservingMicrophone?.();
    session.stopObservingMicrophone = undefined;
    session.observedMicrophone = undefined;
  }

  function observeMicrophone(session, publication) {
    const microphone = publication?.track;
    const track = microphone?.mediaStreamTrack;
    if (track === session.observedMicrophone) return;
    stopObservingMicrophone(session);
    if (!track) return;
    session.observedMicrophone = track;
    const refresh = () => syncMedia(session);
    const recover = () => {
      refresh();
      scheduleMicrophoneRecovery(session);
    };
    const trackEvents = [['mute', refresh], ['unmute', recover], ['ended', refresh]];
    const sdkEvents = session.trackEvents;
    const sdkTrackEvents = sdkEvents
      ? [[sdkEvents.Restarted, refresh], [sdkEvents.UpstreamPaused, recover], [sdkEvents.UpstreamResumed, refresh]] : [];
    for (const [event, handle] of trackEvents) track.addEventListener?.(event, handle);
    for (const [event, handle] of sdkTrackEvents) microphone.on(event, handle);
    session.stopObservingMicrophone = () => {
      for (const [event, handle] of trackEvents) track.removeEventListener?.(event, handle);
      for (const [event, handle] of sdkTrackEvents) microphone.off(event, handle);
    };
  }

  function syncMedia(session) {
    const { room, sources } = session;
    if (current !== session || !session.joined || room.state !== 'connected') return;
    const media = new Map();
    const activeTracks = new Set();
    const local = room.localParticipant;
    const microphone = microphonePublication(session);
    observeMicrophone(session, microphone);
    const openMicrophone = maySpeak() ? activeMicrophone(microphone) : null;
    const transmitting = preferences.pushToTalk ? pushHeld : wantsMicrophone();
    reportMicrophone(transmitting ? openMicrophone : null);
    for (const participant of [local, ...room.remoteParticipants.values()]) {
      const microphone = participant.getTrackPublication(sources.Microphone);
      const camera = participant.getTrackPublication(sources.Camera);
      if (participant !== local && microphone?.track) {
        activeTracks.add(microphone.track);
        attachTrack(session, microphone.track, participant.identity);
      }
      let video = null;
      if (camera?.track && !camera.isMuted) {
        activeTracks.add(camera.track);
        const element = attachTrack(session, camera.track, participant.identity);
        if ((revealing ? preferences.revealCameras : !inTownSquare || preferences.squareCameras)
          && (participant !== local || !preferences.hideSelf)) video = element;
      }
      const muted = participant === local ? !openMicrophone : !microphone || microphone.isMuted;
      const audioTrack = microphone?.track?.mediaStreamTrack;
      const speaking = !muted && audioTrack?.enabled !== false && audioTrack?.readyState !== 'ended'
        && Boolean(participant.isSpeaking);
      media.set(participant.identity, { video, muted, speaking });
    }
    for (const track of session.attached.keys()) {
      if (!activeTracks.has(track)) removeTrack(session, track);
    }
    applyListening(session);
    publishMedia(media);
    updateControls();
  }

  function disconnectCurrent() {
    const session = current;
    current = null;
    if (session) {
      // Stop sending and playing immediately, before the asynchronous disconnect.
      session.pendingPushTrack?.stop();
      for (const publication of session.room.localParticipant.trackPublications.values()) {
        const track = publication.track?.mediaStreamTrack;
        if (track) track.enabled = false;
      }
      clearMedia(session);
      const closing = session.room.disconnect().catch(() => {});
      disconnecting = Promise.all([disconnecting, closing]).then(() => {});
    }
    return disconnecting;
  }

  function setInput(session, device, enabled, manual = false) {
    session.inputUpdate = changeInput(session, device, enabled, manual).finally(() => {
      session.inputUpdate = undefined;
      if (current === session) updateControls();
    });
    updateControls();
    return session.inputUpdate;
  }

  async function changeInput(session, device, enabled, manual) {
    const microphone = device === 'microphone';
    if (microphone && !enabled) quietPushTrack(session);
    try {
      const local = session.room.localParticipant;
      const capture = microphone && microphoneCapture(preferences);
      const existing = microphone && microphonePublication(session);
      if (enabled && !existing?.isMuted && existing?.track?.mediaStreamTrack?.readyState === 'ended') {
        await existing.track.restartTrack(capture);
        if (!mayUseManualMicrophone(session)) {
          if (current !== session) existing.track.stop();
          else {
            quietPushTrack(session);
            await local.setMicrophoneEnabled(false);
          }
          return;
        }
      }
      const publication = microphone
        ? await local.setMicrophoneEnabled(enabled, capture)
        : await local.setCameraEnabled(enabled, cameraCapture(preferences));
      if (current !== session) {
        // Device permission may have resolved after the room was left.
        if (enabled) publication?.track?.stop();
        return;
      }
      if (microphone && enabled) {
        if (mayUseManualMicrophone(session)) {
          const track = publication?.track?.mediaStreamTrack;
          // LiveKit unmute is a no-op if its publication is already marked unmuted.
          if (track?.readyState === 'live' && !publication.isMuted) {
            track.enabled = true;
            if (!track.muted && publication.isUpstreamPaused) await publication.resumeUpstream();
          }
        } else {
          quietPushTrack(session);
          await local.setMicrophoneEnabled(false);
        }
      }
      syncMedia(session);
      showConnected(session);
    } catch {
      if (current === session) {
        if (device === 'camera') desired.camera = false;
        else if (manual) rememberMicrophone(false);
        setStatus('Could not change your ' + device + '. Check your browser permissions and device settings.');
      }
    }
  }

  function refreshMicrophone(allowReacquire = false) {
    const session = current;
    if (session?.room.state !== 'connected') return;
    const publication = microphonePublication(session);
    const track = publication?.track?.mediaStreamTrack;
    if (mayUseManualMicrophone(session) && !session.inputUpdate && !session.pushUpdate
      && !activeMicrophone(publication)) {
      if (track?.readyState === 'live' && !track.muted && !publication.isMuted && !publication.isUpstreamPaused) {
        track.enabled = true;
      } else if (allowReacquire && (track?.readyState === 'ended' || !track?.muted)) {
        void setInput(session, 'microphone', true);
      }
    }
    syncMedia(session);
  }

  function scheduleMicrophoneRecovery(session) {
    if (!session.joined || session.microphoneRecoveryTimer !== undefined || session.inputUpdate || session.pushUpdate
      || !mayUseManualMicrophone(session)) return;
    // Give LiveKit time to update the sender and publication first.
    session.microphoneRecoveryTimer = setTimeout(() => {
      session.microphoneRecoveryTimer = undefined;
      if (current !== session) return;
      const publication = microphonePublication(session);
      // LiveKit already tries its own replacement for a still-unmuted ended capture.
      if (publication?.track?.mediaStreamTrack?.readyState === 'ended' && !publication.isMuted) return;
      refreshMicrophone(true);
    }, microphoneRecoveryDelay);
  }

  function mayPush(session = current) {
    return current === session && session?.room.state === 'connected'
      && maySpeak() && preferences.pushToTalk && pushHeld;
  }

  function quietPushTrack(session) {
    const track = session.pendingPushTrack
      ?? session.room.localParticipant.getTrackPublication(session.sources.Microphone)?.track;
    if (track?.mediaStreamTrack) track.mediaStreamTrack.enabled = false;
    reportMicrophone(null);
  }

  function syncPush(session) {
    return session.pushUpdate ??= updatePush(session).finally(() => {
      session.pushUpdate = undefined;
      if (current === session) updateControls();
    });
  }

  async function updatePush(session) {
    const { room, sources } = session;
    const local = room.localParticipant;
    try {
      let enabled;
      do {
        enabled = mayPush(session);
        let publication = local.getTrackPublication(sources.Microphone);
        if (enabled && !publication) {
          const [track] = await local.createTracks({ audio: microphoneCapture(preferences) });
          if (!mayPush(session)) {
            track.stop();
            continue;
          }
          session.pendingPushTrack = track;
          // Publish muted so releasing the key during negotiation never sends captured sound.
          await track.mute();
          if (!mayPush(session)) {
            track.stop();
            continue;
          }
          publication = await local.publishTrack(track);
          session.pendingPushTrack = undefined;
        }
        if (publication) {
          if (mayPush(session)) await publication.unmute();
          if (!mayPush(session)) {
            quietPushTrack(session);
            await publication.mute();
          }
        }
      } while (current === session && enabled !== mayPush(session));
    } catch {
      session.pendingPushTrack?.stop();
      if (current === session) {
        pushHeld = false;
        setStatus('Could not use push-to-talk. Check your microphone permissions and device settings.');
      }
    } finally {
      session.pendingPushTrack = undefined;
      if (current === session) syncMedia(session);
    }
  }

  function setPushHeld(held) {
    const session = current;
    if (held && (!maySpeak() || !preferences.pushToTalk || session?.room.state !== 'connected'
      || session.inputUpdate)) return false;
    if (pushHeld === held) return held;
    pushHeld = held;
    if (session) {
      if (!held) quietPushTrack(session);
      void syncPush(session);
    }
    return true;
  }

  async function switchDevice(kind, id) {
    setPushHeld(false);
    const session = current;
    if (session?.room.state !== 'connected') return;
    const deviceId = kind === 'audiooutput' && id === 'default' ? '' : id;
    if (!await session.room.switchActiveDevice(kind, deviceId, id !== 'default')) {
      throw new Error('Could not use the selected device.');
    }
    syncMedia(session);
  }

  async function applyMicrophoneProcessing(next = preferences) {
    const session = current;
    if (session?.room.state !== 'connected') return;
    await session.inputUpdate;
    await session.pushUpdate;
    if (current !== session) return;
    const track = session.room.localParticipant.getTrackPublication(session.sources.Microphone)?.track;
    if (!track) return;
    // Browsers may ignore processing changes on an existing capture.
    await track.restartTrack(microphoneCapture(next));
    syncMedia(session);
  }

  async function restoreMicrophone(session, revision, pendingPush) {
    await pendingPush;
    await session.inputUpdate;
    if (microphoneModeRevision === revision && mayUseManualMicrophone(session)) await setInput(session, 'microphone', true);
  }

  function syncMicrophoneMode() {
    setPushHeld(false);
    const revision = ++microphoneModeRevision;
    const session = current;
    if (!session) return;
    quietPushTrack(session);
    const pendingPush = syncPush(session);
    if (mayUseManualMicrophone(session)) void restoreMicrophone(session, revision, pendingPush);
  }

  function applyPreferences(changes) {
    if ('pushToTalk' in changes || 'deafenPlayers' in changes || 'deafenStorytellers' in changes) syncMicrophoneMode();
    else if ('pushKey' in changes) setPushHeld(false);
    if (current) syncMedia(current);
    updateControls();
  }

  function watchRoom(session, events, reasons) {
    const { room } = session;
    let pendingSync = false;
    function syncAfterEvent() {
      if (pendingSync) return;
      pendingSync = true;
      // Unsubscribe can fire before the SDK clears the track on its publication.
      queueMicrotask(() => {
        pendingSync = false;
        syncMedia(session);
      });
    }
    for (const event of [events.ParticipantConnected, events.ParticipantDisconnected, events.ActiveSpeakersChanged,
      events.TrackSubscribed, events.TrackUnsubscribed, events.TrackPublished, events.TrackUnpublished,
      events.TrackUnmuted]) {
      room.on(event, syncAfterEvent);
    }
    room
      .on(events.TrackMuted, (publication, participant) => {
        syncAfterEvent();
        if (participant === room.localParticipant && publication?.source === session.sources.Microphone
          && publication.track?.mediaStreamTrack?.readyState === 'ended') scheduleMicrophoneRecovery(session);
      })
      .on(events.LocalTrackUnpublished, publication => {
        syncAfterEvent();
        if (publication?.source === session.sources.Microphone) scheduleMicrophoneRecovery(session);
      })
      .on(events.LocalTrackPublished, () => {
        // Capture may finish after the user has deafened or lost speech permission.
        if (current === session && !maySpeak()) quietPushTrack(session);
        syncAfterEvent();
      })
      .on(events.AudioPlaybackStatusChanged, () => {
        if (current !== session) return;
        applyListening(session);
        showConnected(session);
      })
      .on(events.Reconnecting, () => {
        if (current !== session) return;
        setPushHeld(false);
        clearMedia(session);
        setStatus('Reconnecting to voice…');
        updateControls();
      })
      .on(events.Reconnected, () => {
        if (current !== session) return;
        refreshMicrophone(true);
        showConnected(session);
        updateControls();
      })
      .on(events.Disconnected, reason => {
        if (current !== session || !session.joined) return;
        pushHeld = false;
        session.pendingPushTrack?.stop();
        current = null;
        clearMedia(session);
        if (reason !== undefined && reason === reasons?.DUPLICATE_IDENTITY) {
          superseded = true;
          resetMicrophone();
          desired.camera = false;
          setStatus('Voice is connected in another tab. Refresh to use voice here.');
          updateControls();
        } else if (reason !== undefined && [reasons?.PARTICIPANT_REMOVED, reasons?.ROOM_DELETED].includes(reason)) {
          setStatus('Voice room changed. Waiting for the game to update.');
          updateControls();
        } else retryConnection();
      });
  }

  function scheduleRetry(delay, message) {
    connecting = true;
    retryTimer = setTimeout(() => void syncConnection(), Math.min(delay, maximumTimerDelay));
    setStatus(message);
    updateControls();
  }

  function retryConnection() {
    if (!canConnect()) return;
    const delay = withRetryJitter(retryDelays[retryCount]);
    retryCount = Math.min(retryCount + 1, retryDelays.length - 1);
    scheduleRetry(delay, 'Reconnecting to voice…');
  }

  async function syncConnection() {
    clearTimeout(retryTimer);
    connectionRequest?.abort();
    connectionRequest = undefined;
    const target = channelId;
    const teardown = disconnectCurrent();
    connecting = canConnect();
    updateControls();
    if (!connecting) {
      if (!superseded) setStatus('Voice disconnected.');
      return teardown;
    }
    const rateLimitRemaining = rateLimitedUntil - Date.now();
    if (rateLimitRemaining > 0) {
      scheduleRetry(rateLimitRemaining, rateLimitMessage);
      return teardown;
    }
    setStatus('Connecting to voice…');
    const request = new AbortController();
    connectionRequest = request;
    try {
      await teardown;
      request.signal.throwIfAborted();
      const { Room, RoomEvent, Track, TrackEvent, DisconnectReason } = await loadVoiceSdk();
      request.signal.throwIfAborted();
      const { url, token, channelId: issuedFor } = await credentials(target, { signal: request.signal });
      request.signal.throwIfAborted();
      if (issuedFor !== undefined && issuedFor !== target) {
        connecting = false;
        setStatus('Voice room changed. Waiting for the game to update.');
        updateControls();
        return;
      }
      const session = {
        room: new Room({ adaptiveStream: true, dynacast: true,
          ...(preferences.audiooutput !== 'default' && { audioOutput: { deviceId: preferences.audiooutput } }),
        }),
        sources: Track.Source, trackEvents: TrackEvent,
        attached: new Map(), joined: false,
      };
      current = session;
      watchRoom(session, RoomEvent, DisconnectReason);
      await session.room.connect(url, token, { maxRetries: 0 });
      request.signal.throwIfAborted();
      session.joined = true;
      connecting = false;
      retryCount = 0;
      rateLimitedUntil = 0;
      syncMedia(session);
      showConnected(session);
      updateControls();
      if (mayUseManualMicrophone(session)) await setInput(session, 'microphone', true);
      if (current === session && desired.camera) await setInput(session, 'camera', true);
    } catch (error) {
      if (request.signal.aborted) return;
      connecting = false;
      disconnectCurrent();
      const code = error?.status;
      if (code === 429) {
        const delay = voiceRateLimitDelay(error.retryAfter);
        rateLimitedUntil = Date.now() + delay;
        scheduleRetry(delay, rateLimitMessage);
        return;
      }
      if (code === 409) setStatus('Voice room changed. Waiting for the game to update.');
      else if (code >= 400 && code < 500) setStatus('Could not connect to voice. Refresh to try again.');
      else if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
        setStatus('The browser blocked voice. Check your site permissions and try again.');
      } else {
        retryConnection();
        return;
      }
      updateControls();
    } finally {
      if (connectionRequest === request) connectionRequest = undefined;
    }
  }

  function toggleMic() {
    if (maySpeak() && !preferences.pushToTalk && current?.room.state === 'connected'
      && !current.inputUpdate && !current.pushUpdate) {
      const enabled = !activeMicrophone(microphonePublication(current));
      rememberMicrophone(enabled);
      void setInput(current, 'microphone', enabled, true);
    }
  }

  function toggleCamera() {
    if (cameraAllowed && current?.room.state === 'connected' && !current.inputUpdate) {
      desired.camera = !current.room.localParticipant.isCameraEnabled;
      void setInput(current, 'camera', desired.camera);
    }
  }

  function enableAudio() {
    const session = current;
    if (!session?.joined || session.room.state !== 'connected' || session.startingAudio) return;
    // Start playback directly inside the user's click or key press for autoplay policies.
    const playback = resumeVoicePlayback(session.room, session.attached);
    if (!playback) return;
    session.startingAudio = true;
    // startAudio() can unmute SDK-managed elements before its promise settles.
    applyListening(session);
    void playback.catch(() => {}).finally(() => {
      session.startingAudio = false;
      if (current === session) applyListening(session);
      showConnected(session);
    });
  }

  micButton.addEventListener('click', toggleMic);
  cameraButton.addEventListener('click', toggleCamera);
  updateControls();

  return {
    enableAudio, setPushHeld, refreshMicrophone, switchDevice, applyMicrophoneProcessing, applyPreferences,
    setChannel(id, nextPhase, { reveal = false, townSquare = false, canSpeak = true, canShareCamera = true,
      cottage = null, nominee = null } = {}) {
      const target = id ?? null;
      const changedPhase = phase !== nextPhase;
      const changedDisplay = revealing !== reveal || inTownSquare !== townSquare || focusSpeaker !== nominee;
      const nextMicrophoneAllowed = canSpeak && cottage !== 'solo';
      const changedPermission = microphoneAllowed !== nextMicrophoneAllowed;
      const changedCameraPermission = cameraAllowed !== canShareCamera;
      const changedNightVoice = nightVoice !== cottage;
      phase = nextPhase;
      revealing = reveal;
      inTownSquare = townSquare;
      focusSpeaker = nominee;
      microphoneAllowed = nextMicrophoneAllowed;
      cameraAllowed = canShareCamera;
      nightVoice = cottage;
      if (phase !== 'night') nightMicrophone = null;
      if (!canShareCamera) desired.camera = false;
      if (changedCameraPermission) resetMicrophone();
      if (closed) return;
      // The same lobby channel can require a different grant when someone claims or leaves a seat.
      if (target === channelId && !changedCameraPermission && !changedNightVoice && !(changedPhase && connecting)) {
        if (changedPermission) syncMicrophoneMode();
        if (changedDisplay && current) syncMedia(current);
        if (changedPermission) updateControls();
        return;
      }
      setPushHeld(false);
      channelId = target;
      retryCount = 0;
      if (channelId === null) {
        resetMicrophone();
        desired.camera = false;
      }
      void syncConnection();
    },
    suspend() {
      suspended = true;
      setPushHeld(false);
      resetMicrophone();
      desired.camera = false;
      return syncConnection();
    },
    resume() {
      if (!suspended || closed) return;
      suspended = false;
      retryCount = 0;
      return syncConnection();
    },
    close() {
      closed = true;
      setPushHeld(false);
      resetMicrophone();
      desired.camera = false;
      micButton.removeEventListener('click', toggleMic);
      cameraButton.removeEventListener('click', toggleCamera);
      return syncConnection();
    },
  };
}
