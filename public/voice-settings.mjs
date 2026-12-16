import { button, field, h, select } from './ui.mjs';
import { createDeviceCheck } from './voice-check.mjs';
import { cameraCapture, microphoneCapture, shortcutDefaults, shortcutLabel, supportsShortcut } from './voice-preferences.mjs';

const kinds = [
  ['audioinput', 'Microphone device'],
  ['audiooutput', 'Speaker device'],
  ['videoinput', 'Camera device'],
];

function details(label, ...content) {
  return h('details', { class: 'voice-settings-section' }, h('summary', {}, label), h('div', { class: 'stack' }, content));
}

export function createVoiceSettings({ preferences, save, nominationSettings, nominationMode, onDismiss }) {
  const feedback = h('p', { class: 'fine', role: 'status' });
  const mediaDevices = navigator.mediaDevices;
  const canSelectSpeaker = typeof HTMLMediaElement.prototype.setSinkId === 'function';
  const canChooseSpeaker = canSelectSpeaker && typeof mediaDevices?.selectAudioOutput === 'function';
  const supported = mediaDevices?.getSupportedConstraints?.() ?? {};
  const controls = new Map();
  const shortcutKeys = new Map();
  let draft;
  let original;
  let capturing;
  let initialNominationMode;
  let renderedVolumes;
  let people = [];
  const speakerHint = h('p', { class: 'fine', id: 'voice-speaker-hint', hidden: !canChooseSpeaker },
    'Use Choose speaker to give this site access to another output.');

  function edit(key, value) {
    feedback.textContent = '';
    draft[key] = value;
    if (['audioinput', 'echoCancellation', 'noiseSuppression', 'autoGainControl', 'inputVolume'].includes(key)) {
      check.refreshMicrophone();
    }
    if (kinds.some(([kind]) => kind === key)) {
      if (key !== 'audioinput') check.reset();
      void refreshDevices();
    }
  }

  const deviceSelects = new Map(kinds.map(([kind]) => {
    const node = select(kind, [['default', 'System default']], preferences[kind], {
      disabled: !mediaDevices?.enumerateDevices || kind === 'audiooutput' && !canSelectSpeaker,
      onchange: () => edit(kind, node.value),
    });
    controls.set(kind, node);
    return [kind, node];
  }));
  if (canChooseSpeaker) deviceSelects.get('audiooutput').setAttribute('aria-describedby', speakerHint.id);

  const chooseSpeaker = canChooseSpeaker && button('Choose speaker…', async event => {
    const trigger = event.currentTarget;
    const editing = draft;
    trigger.disabled = true;
    feedback.textContent = '';
    try {
      const selected = await mediaDevices.selectAudioOutput();
      if (draft !== editing || !check.dialog.open) return;
      const output = deviceSelects.get('audiooutput');
      const id = selected.deviceId || 'default';
      if (![...output.options].some(option => option.value === id)) {
        output.append(h('option', { value: id }, selected.label || 'Selected speaker'));
      }
      output.value = id;
      edit('audiooutput', id);
    } catch (error) {
      if (draft !== editing || !check.dialog.open) return;
      feedback.textContent = error.name === 'NotAllowedError' ? 'No speaker selected.'
        : 'Could not choose an audio output.';
    } finally {
      trigger.disabled = false;
    }
  }, { class: 'button small' });
  const devices = h('div', { class: 'voice-device-selectors' }, kinds.map(([kind, label]) =>
    h('div', { class: 'voice-device-field' }, field(label, deviceSelects.get(kind)),
      kind === 'audiooutput' && chooseSpeaker)));

  function checkbox(key, label) {
    const control = h('input', { type: 'checkbox', checked: preferences[key],
      onchange: () => edit(key, control.checked) });
    controls.set(key, control);
    return h('label', { class: 'check' }, control, label);
  }

  const shortcutStatus = h('p', { class: 'notice', role: 'status' });
  const shortcutInstructions = h('p', { class: 'fine', id: 'voice-shortcut-instructions' },
    'Select a shortcut and press a letter or number. Space also works for voting. Press Esc to cancel.');

  function renderShortcuts() {
    for (const [key, { control, value }] of shortcutKeys) {
      control.toggleAttribute('data-capturing', capturing === key);
      value.textContent = capturing === key ? 'Press a key…' : shortcutLabel(draft[key]);
    }
  }

  function stopCapture() {
    if (!capturing) return;
    capturing = undefined;
    shortcutStatus.textContent = '';
    renderShortcuts();
  }

  function shortcut(key, label) {
    const title = h('span', { id: 'voice-' + key + '-label' }, label);
    const value = h('span', { id: 'voice-' + key + '-value' });
    const control = button(value, () => {
      control.focus({ preventScroll: true });
      capturing = key;
      shortcutStatus.textContent = '';
      feedback.textContent = '';
      renderShortcuts();
    }, {
      name: key, class: 'button small', 'aria-labelledby': title.id + ' ' + value.id,
      'aria-describedby': shortcutInstructions.id, onblur: stopCapture,
      onkeydown(event) {
        if (capturing !== key || event.key === 'Tab') return;
        if (event.isComposing) return;
        event.preventDefault();
        if (event.repeat) return;
        if (event.key === 'Escape') {
          stopCapture();
        } else if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
          && supportsShortcut(key, event.code)) {
          edit(key, event.code);
          stopCapture();
        } else {
          shortcutStatus.textContent = key === 'voteKey' ? 'Press a letter, a number, or Space without modifiers.'
            : 'Press a letter or number without modifiers.';
        }
      },
    });
    shortcutKeys.set(key, { control, value });
    return h('div', { class: 'voice-shortcut' }, title, control);
  }

  function resetShortcuts() {
    stopCapture();
    Object.assign(draft, shortcutDefaults);
    feedback.textContent = '';
    renderShortcuts();
    shortcutStatus.textContent = 'Default shortcuts restored.';
  }

  function slider(label, value, onchange) {
    const input = h('input', { type: 'range', min: 0, max: 100, value: Math.round(value * 100) });
    const output = h('output', {}, input.value + '%');
    input.addEventListener('input', () => { output.value = input.value + '%'; });
    input.addEventListener('change', () => onchange(input));
    return { input, element: h('label', { class: 'field voice-volume' }, h('span', {}, label), input, output) };
  }

  const inputVolume = slider('Microphone gain', preferences.inputVolume,
    input => edit('inputVolume', Number(input.value) / 100));
  controls.set('inputVolume', inputVolume.input);
  const volumes = h('div', { class: 'stack' }, h('p', { class: 'fine' }, 'No other people in this voice room.'));
  const after = [
    details('Microphone processing',
      supported.autoGainControl && checkbox('autoGainControl', 'Automatic microphone gain'),
      supported.volume && inputVolume.element,
      supported.echoCancellation && checkbox('echoCancellation', 'Echo cancellation'),
      supported.noiseSuppression && checkbox('noiseSuppression', 'Noise suppression'),
      !supported.autoGainControl && !supported.volume && !supported.echoCancellation && !supported.noiseSuppression &&
        h('p', { class: 'fine' }, 'This browser has no adjustable microphone processing options.')),
    details('Listening', volumes),
    details('Camera display',
      checkbox('hideSelf', 'Hide my own camera preview'),
      checkbox('mirrorSelf', 'Mirror my own camera preview'),
      checkbox('squareCameras', 'Show cameras in Town Square'),
      checkbox('revealCameras', 'Show cameras during the reveal')),
    details('Shortcuts and sounds',
      checkbox('pushToTalk', 'Use push-to-talk'),
      shortcut('pushKey', 'Hold to talk'),
      shortcut('voteKey', 'Raise or lower voting hand'),
      shortcutInstructions, shortcutStatus,
      h('div', { class: 'actions' }, button('Reset shortcuts to defaults', resetShortcuts, { class: 'button small' })),
      checkbox('timerSound', 'Play a sound when discussion time ends'),
      checkbox('chatSound', 'Play a sound for whispers, announcements and game updates')),
  ];

  const check = createDeviceCheck({
    id: 'room-voice-settings', title: 'Voice settings',
    description: 'Device tests are local. They do not enable your live microphone or camera.',
    before: [devices, speakerHint, feedback], after: [...after, nominationSettings],
    capture: kind => kind === 'audio' ? microphoneCapture(draft) : cameraCapture(draft),
    output: () => draft.audiooutput,
    devicesChanged: refreshDevices,
    onDismiss,
    save: async () => {
      feedback.textContent = '';
      const { volumes, ...values } = draft;
      if (values.voteKey === values.pushKey) {
        feedback.textContent = 'Use a different key for voting and push-to-talk.';
        return false;
      }
      const changes = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== original[key]));
      const volumeChanges = Object.entries(volumes).filter(([id, value]) => value !== (original.volumes[id] ?? 1));
      const mode = nominationMode.value !== initialNominationMode ? nominationMode.value : undefined;
      try {
        await save(changes, volumeChanges, mode);
        return true;
      } catch (error) {
        feedback.textContent = error.message || 'Could not save voice settings.';
        return false;
      }
    },
  });

  function sync() {
    for (const [key, control] of controls) {
      if (control.type === 'checkbox') control.checked = draft[key];
      else if (key === 'inputVolume') {
        control.value = Math.round(draft[key] * 100);
        control.dispatchEvent(new Event('input'));
      } else if (Array.from(control.options).some(option => option.value === draft[key])) {
        control.value = draft[key];
      }
    }
  }

  async function refreshDevices() {
    if (!mediaDevices?.enumerateDevices || !check.dialog.open) return;
    const editing = draft;
    try {
      const devices = await mediaDevices.enumerateDevices();
      if (!check.dialog.open || draft !== editing) return;
      for (const [kind, label] of kinds) {
        const control = deviceSelects.get(kind);
        const found = devices.filter(device => device.kind === kind && device.deviceId && device.deviceId !== 'default');
        const options = [['default', 'System default'], ...found.map((device, index) =>
          [device.deviceId, device.label || label + ' ' + (index + 1)])];
        if (!options.some(([id]) => id === draft[kind])) {
          const label = [...control.options].find(option => option.value === draft[kind])?.textContent;
          options.push([draft[kind], label || 'Previously selected device']);
        }
        control.replaceChildren(...options.map(([id, name]) => h('option', { value: id }, name)));
        control.value = draft[kind];
        if (kind === 'audiooutput') speakerHint.hidden = !canChooseSpeaker || found.length > 0;
      }
    } catch {
      // Device details can be hidden until the user grants permission in a test.
    }
  }

  function updateVolumes(nextPeople) {
    people = nextPeople;
    if (!check.dialog.open) return;
    const signature = JSON.stringify(people.map(({ id, name }) => [id, name]));
    if (signature === renderedVolumes) return;
    renderedVolumes = signature;
    const rows = people.map(({ id, name }) => slider(name, draft.volumes[id] ?? 1,
      input => { draft.volumes[id] = Number(input.value) / 100; }).element);
    volumes.replaceChildren(...(rows.length ? rows : [h('p', { class: 'fine' }, 'No other people in this voice room.')]));
  }

  mediaDevices?.addEventListener('devicechange', refreshDevices);
  return {
    dialog: check.dialog, updateVolumes,
    open(mode) {
      if (check.dialog.open) return;
      original = { ...preferences, volumes: { ...preferences.volumes } };
      draft = { ...original, volumes: { ...original.volumes } };
      initialNominationMode = nominationMode.value = mode;
      renderedVolumes = undefined;
      feedback.textContent = '';
      capturing = undefined;
      shortcutStatus.textContent = '';
      sync();
      renderShortcuts();
      check.open();
      updateVolumes(people);
    },
    close() {
      mediaDevices?.removeEventListener('devicechange', refreshDevices);
      check.destroy();
    },
  };
}
