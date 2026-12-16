const preferenceKey = 'clocktower.voicePreferences';

export const shortcutDefaults = Object.freeze({ pushKey: 'KeyV', voteKey: 'Space' });
const deviceKinds = ['audioinput', 'audiooutput', 'videoinput'];
const defaults = Object.freeze({
  audioinput: 'default', audiooutput: 'default', videoinput: 'default',
  echoCancellation: true, noiseSuppression: true, autoGainControl: true, inputVolume: 1,
  deafenPlayers: false, deafenStorytellers: false,
  hideSelf: false, mirrorSelf: false, squareCameras: true, revealCameras: true,
  pushToTalk: false, ...shortcutDefaults, timerSound: false, chatSound: true,
});
const shortString = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

export function supportsShortcut(setting, code) {
  return typeof code === 'string' && (/^(Key[A-Z]|Digit[0-9])$/.test(code) || setting === 'voteKey' && code === 'Space');
}

export function voicePreferences(data = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
  const result = { ...defaults };
  if (data.deafened === true) result.deafenPlayers = result.deafenStorytellers = true;
  for (const kind of deviceKinds) {
    if (shortString(data[kind])) result[kind] = data[kind];
  }
  for (const [key, value] of Object.entries(defaults)) {
    if (typeof value === 'boolean' && typeof data[key] === 'boolean') result[key] = data[key];
  }
  if (result.deafenStorytellers) result.deafenPlayers = true;
  if (typeof data.chatSound !== 'boolean' && typeof data.whisperSound === 'boolean') {
    result.chatSound = data.whisperSound;
  }
  if (Number.isFinite(data.inputVolume) && data.inputVolume >= 0 && data.inputVolume <= 1) {
    result.inputVolume = data.inputVolume;
  }
  for (const key of Object.keys(shortcutDefaults)) {
    if (supportsShortcut(key, data[key])) result[key] = data[key];
  }
  if (result.voteKey === result.pushKey) result.voteKey = shortcutDefaults.voteKey;
  const volumes = data.volumes && typeof data.volumes === 'object' && !Array.isArray(data.volumes)
    ? Object.entries(data.volumes).slice(-100) : [];
  result.volumes = Object.fromEntries(volumes.filter(([id, volume]) =>
    shortString(id) && Number.isFinite(volume) && volume >= 0 && volume < 1));
  return result;
}

export function loadVoicePreferences() {
  try {
    return voicePreferences(JSON.parse(localStorage.getItem(preferenceKey)));
  } catch {
    return voicePreferences();
  }
}

export function saveVoicePreferences(preferences) {
  try {
    localStorage.setItem(preferenceKey, JSON.stringify(preferences));
  } catch {
    // Settings still work for the current tab when browser storage is unavailable.
  }
}

export function applyVoicePlayback(element, preferences, identity, isStoryteller, focusSpeaker) {
  const deafened = isStoryteller ? preferences.deafenStorytellers : preferences.deafenPlayers;
  const emphasis = focusSpeaker && focusSpeaker !== identity ? .35 : 1;
  // LiveKit can clear the muted flag when unlocking audio playback.
  element.muted = deafened;
  element.volume = deafened ? 0 : (preferences.volumes[identity] ?? 1) * emphasis;
}

export function shortcutLabel(code) {
  return code.replace(/^(?:Key|Digit)/, '');
}

export function acceptsRoomShortcut(event, allowedControl) {
  const control = event.target?.closest?.('button, input, select, textarea, a, summary, [contenteditable], dialog[open]');
  return !event.defaultPrevented && !event.repeat && !event.isComposing
    && !(event.ctrlKey || event.altKey || event.metaKey || event.shiftKey)
    && (!control || control === allowedControl);
}

export function cameraCapture(preferences) {
  return preferences.videoinput === 'default' ? {} : { deviceId: { exact: preferences.videoinput } };
}

export function microphoneCapture(preferences) {
  const { audioinput, echoCancellation, noiseSuppression, autoGainControl, inputVolume } = preferences;
  return {
    ...(audioinput !== 'default' && { deviceId: { exact: audioinput } }),
    echoCancellation, noiseSuppression, autoGainControl,
    ...(globalThis.navigator?.mediaDevices?.getSupportedConstraints?.().volume && { volume: inputVolume }),
  };
}
