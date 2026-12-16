import { button, h } from './ui.mjs';

const control = (label, click) => button(label, click, { class: 'button small' });
const result = () => h('p', { class: 'fine', role: 'status' });

export function playSpeakerTone(context, destination = context.destination, onEnded) {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const now = context.currentTime;
  oscillator.frequency.value = 440;
  gain.gain.setValueAtTime(.08, now);
  gain.gain.exponentialRampToValueAtTime(.001, now + .6);
  oscillator.connect(gain).connect(destination);
  oscillator.onended = () => {
    oscillator.disconnect();
    gain.disconnect();
    onEnded?.();
  };
  oscillator.start();
  oscillator.stop(now + .6);
}

function deviceError(kind, error) {
  if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
    return 'Allow ' + kind + ' access in your browser and try again.';
  }
  if (error.name === 'NotFoundError') return 'No ' + kind + ' was found.';
  return 'Could not use your ' + kind + '. Check your device settings.';
}

export function createDeviceCheck({
  id, title, description, before, after, capture, output, devicesChanged, onDismiss, save,
}) {
  let microphone;
  let camera;
  let meterFrame;
  let micAudio;
  let speakerAudio;
  let speakerPlayback;
  let revision = 0;
  let microphoneRevision = 0;
  let microphoneCaptureInFlight = Promise.resolve();
  let saving = false;

  const micStatus = result();
  const cameraStatus = result();
  const speakerStatus = result();
  const meter = h('meter', { min: 0, max: 1, value: 0, 'aria-label': 'Microphone level', hidden: true });
  const preview = h('video', { muted: true, playsinline: true, 'aria-label': 'Local camera preview', hidden: true });
  const micButton = control('Test microphone', testMicrophone);
  const cameraButton = control('Test camera', testCamera);
  const speakerButton = control('Play test tone', testSpeaker);

  function row(heading, action, status, sample) {
    return h('section', { class: 'voice-check-row stack' },
      h('div', { class: 'section-head' }, h('h3', {}, heading), action), status, sample);
  }

  const cancelButton = control('Cancel', dismiss);
  const saveButton = button('Save voice settings', saveSettings, { class: 'button primary small' });
  const content = h('div', { class: 'voice-check-content' },
    h('p', { id: id + '-description', class: 'fine' }, description),
    before,
    row('Microphone', micButton, micStatus, meter),
    row('Speaker', speakerButton, speakerStatus),
    row('Camera', cameraButton, cameraStatus, preview),
    after);
  const dialog = h('dialog', {
    id, class: 'panel voice-check-dialog',
    'aria-labelledby': id + '-title', 'aria-describedby': id + '-description',
    oncancel(event) {
      event.preventDefault();
      dismiss();
    },
  },
    h('div', { class: 'section-head settings-dialog-heading' },
      h('h2', { id: id + '-title' }, title), h('div', { class: 'actions' }, cancelButton, saveButton)),
    content);

  function open() {
    if (dialog.open) return;
    content.scrollTop = 0;
    dialog.showModal();
    void devicesChanged();
  }

  function close() {
    if (!dialog.open) return false;
    reset();
    dialog.close();
    return true;
  }

  function dismiss() {
    if (!saving && close()) onDismiss?.();
  }

  async function saveSettings() {
    if (saving) return;
    saving = saveButton.disabled = cancelButton.disabled = content.inert = true;
    try {
      stopMicrophone();
      if (await save()) {
        if (close()) onDismiss?.();
      } else {
        content.scrollTop = 0;
      }
    } finally {
      saving = saveButton.disabled = cancelButton.disabled = content.inert = false;
      if (dialog.open) saveButton.focus({ preventScroll: true });
    }
  }

  function stopMicrophone() {
    microphoneRevision++;
    microphone?.getTracks().forEach(track => track.stop());
    microphone = undefined;
    cancelAnimationFrame(meterFrame);
    if (micAudio) void micAudio.close().catch(() => {});
    micAudio = undefined;
    meter.hidden = true;
    meter.value = 0;
    micButton.textContent = 'Test microphone';
    micButton.disabled = false;
    micStatus.textContent = '';
  }

  function stopCamera() {
    camera?.getTracks().forEach(track => track.stop());
    camera = undefined;
    preview.srcObject = null;
    preview.hidden = true;
    cameraButton.textContent = 'Test camera';
  }

  function reset() {
    revision++;
    stopMicrophone();
    stopCamera();
    if (speakerAudio) void speakerAudio.close().catch(() => {});
    speakerAudio = undefined;
    stopSpeakerPlayback();
    for (const status of [micStatus, cameraStatus, speakerStatus]) status.textContent = '';
    for (const control of [micButton, cameraButton, speakerButton]) control.disabled = false;
  }

  function stopSpeakerPlayback() {
    if (!speakerPlayback) return;
    speakerPlayback.pause();
    speakerPlayback.srcObject = null;
    speakerPlayback = undefined;
  }

  async function testMicrophone() {
    if (microphone) {
      stopMicrophone();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      micStatus.textContent = 'Microphone access requires a browser with media support and a secure connection.';
      return;
    }
    const check = microphoneRevision;
    micButton.disabled = true;
    micStatus.textContent = 'Waiting for microphone access…';
    try {
      const context = new AudioContext();
      micAudio = context;
      const start = context.resume().catch(() => {});
      const request = microphoneCaptureInFlight.then(() => check === microphoneRevision
        ? navigator.mediaDevices.getUserMedia({ audio: capture('audio') }) : undefined);
      microphoneCaptureInFlight = request.catch(() => {});
      const stream = await request;
      if (check !== microphoneRevision) {
        stream?.getTracks().forEach(track => track.stop());
        return;
      }
      microphone = stream;
      void devicesChanged();
      await start;
      if (check !== microphoneRevision) return;
      const analyser = context.createAnalyser();
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      function readLevel() {
        analyser.getFloatTimeDomainData(samples);
        let energy = 0;
        for (const sample of samples) energy += sample * sample;
        meter.value = Math.min(1, 4 * Math.sqrt(energy / samples.length));
        meterFrame = requestAnimationFrame(readLevel);
      }
      meter.hidden = false;
      micButton.textContent = 'Stop microphone test';
      micStatus.textContent = 'Speak and check that the level moves.';
      readLevel();
    } catch (error) {
      if (check !== microphoneRevision) return;
      stopMicrophone();
      micStatus.textContent = deviceError('microphone', error);
    } finally {
      if (check === microphoneRevision) micButton.disabled = false;
    }
  }

  function refreshMicrophone() {
    if (!microphone && !micButton.disabled) return;
    stopMicrophone();
    void testMicrophone();
  }

  async function testCamera() {
    if (camera) {
      stopCamera();
      cameraStatus.textContent = '';
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      cameraStatus.textContent = 'Camera access requires a browser with media support and a secure connection.';
      return;
    }
    const check = revision;
    cameraButton.disabled = true;
    cameraStatus.textContent = 'Waiting for camera access…';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: capture('video') });
      if (check !== revision) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      camera = stream;
      void devicesChanged();
      preview.muted = true;
      preview.srcObject = stream;
      preview.hidden = false;
      await preview.play();
      if (check !== revision) return;
      cameraButton.textContent = 'Stop camera test';
      cameraStatus.textContent = 'Local preview is on.';
    } catch (error) {
      if (check !== revision) return;
      stopCamera();
      cameraStatus.textContent = deviceError('camera', error);
    } finally {
      if (check === revision) cameraButton.disabled = false;
    }
  }

  async function testSpeaker() {
    const check = revision;
    speakerButton.disabled = true;
    speakerStatus.textContent = '';
    try {
      const context = new AudioContext();
      speakerAudio = context;
      await context.resume();
      if (check !== revision) return;
      const sink = output();
      let destination = context.destination;
      if (sink !== 'default') {
        if (typeof context.setSinkId === 'function') await context.setSinkId(sink);
        else {
          destination = context.createMediaStreamDestination();
          const playback = new Audio();
          speakerPlayback = playback;
          playback.srcObject = destination.stream;
          await playback.setSinkId(sink);
          if (check !== revision) return;
          await playback.play();
        }
      }
      if (check !== revision) return;
      playSpeakerTone(context, destination, () => {
        if (check !== revision) return;
        stopSpeakerPlayback();
        speakerAudio = undefined;
        void context.close().catch(() => {});
        speakerButton.disabled = false;
        speakerStatus.textContent = 'If you heard the tone, your speaker output works.';
      });
    } catch {
      if (check !== revision) return;
      if (speakerAudio) void speakerAudio.close().catch(() => {});
      speakerAudio = undefined;
      stopSpeakerPlayback();
      speakerButton.disabled = false;
      speakerStatus.textContent = 'Could not play the tone. Check your audio output.';
    }
  }

  window.addEventListener('pagehide', close);
  return {
    dialog, open, reset, refreshMicrophone,
    destroy() {
      close();
      window.removeEventListener('pagehide', close);
    },
  };
}
