import { api, button, field, h, select } from './ui.mjs';
import { createVoiceMedia } from './voice-media.mjs';
import { playSpeakerTone } from './voice-check.mjs';
import { acceptsRoomShortcut, loadVoicePreferences, saveVoicePreferences, shortcutLabel } from './voice-preferences.mjs';
import { createVoiceSettings } from './voice-settings.mjs';
import { createSpectatorAudio } from './spectator-audio.mjs';

const town = 'town-square';
const spectators = 'spectators-voice';
const control = (label, click, attributes) => button(label, click, { class: 'button small', ...attributes });

export function voiceChannelTitle(room, channel) {
  if (channel.kind !== 'cottage') return channel.name ?? 'Town Square';
  if (room.voice?.nightChat?.memberIds.length > 2 && channel.id === room.voice.channelId) return 'Private night chat';
  if (room.you.kind !== 'host' || channel.playerId === room.you.id) return 'Night';
  const player = room.members.find(({ id }) => id === channel.playerId);
  return 'Private with ' + (player?.name ?? 'player');
}

export function createVoicePanel({
  endpoint, act, onMediaChange, onSettingsDismiss, onVoteShortcutChange = () => {}, onDeafenChange = () => {},
}) {
  const preferences = loadVoicePreferences();
  const heading = h('h2', { id: 'room-directory-heading' }, 'Voice');
  const status = h('p', { class: 'fine voice-status', role: 'status' });
  const micButton = control('Unmute mic', null);
  const cameraButton = control('Turn camera on', null);
  const deafenOptions = h('div', {
    id: 'voice-deafen-options', class: 'voice-deafen-options', popover: 'auto', role: 'group',
    'aria-label': 'Deafen options',
    ontoggle: event => deafenButton.setAttribute('aria-expanded', String(event.newState === 'open')),
  });
  const deafenButton = control([h('span', { class: 'deafen-icon', 'aria-hidden': 'true' }), 'Deafen'], null, {
    class: 'button small voice-deafen-toggle', popovertarget: deafenOptions.id,
    'aria-controls': deafenOptions.id, 'aria-expanded': 'false',
  });
  const deafenChoices = [
    ['all', 'Deafen all', 'Everyone deafened'],
    ['players', 'Deafen players only', 'Players and spectators deafened'],
    ['off', 'Undeafen', 'Listening to everyone'],
  ].map(([mode, label, description]) => ({
    mode,
    description,
    element: control(label, () => {
      deafenOptions.hidePopover();
      deafenButton.focus({ preventScroll: true });
      const deafenPlayers = mode !== 'off';
      const deafenStorytellers = mode === 'all';
      if (deafenPlayers === preferences.deafenPlayers && deafenStorytellers === preferences.deafenStorytellers) return;
      applyVoicePreferences({ deafenPlayers, deafenStorytellers });
    }),
  }));
  deafenOptions.append(...deafenChoices.map(choice => choice.element));
  updateDeafenButton();
  const audio = h('div', { hidden: true });
  const spectatorPlayback = h('div', { class: 'spectator-playback', hidden: true });
  const controls = h('div', { class: 'actions voice-controls', role: 'group', 'aria-label': 'Voice controls' },
    micButton, cameraButton, deafenButton, deafenOptions);
  const voiceSummary = h('div', { class: 'voice-summary' }, heading, status);
  const voiceHeader = h('div', { class: 'section-head voice-header' }, voiceSummary, controls);
  const roomHeading = h('h2', { id: 'voice-rooms-heading' }, 'Rooms');
  const roomList = h('ul', { class: 'voice-rooms', 'aria-labelledby': roomHeading.id, tabindex: 0 });
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const rosterMotion = new WeakMap();
  let overflowingRosters = [];
  let scrollRoomNames = 'auto';
  let rosterTimer;
  const occupantSizing = new ResizeObserver(updateRosters);
  occupantSizing.observe(roomList);
  const requestHeading = h('h2', { id: 'voice-requests-heading' }, 'Join requests');
  const requestCount = h('span', { class: 'tag voice-request-count', 'aria-hidden': true, hidden: true }, '0');
  const emptyRequests = h('li', { class: 'voice-requests-empty muted' }, 'No join requests');
  const requestList = h('ul', { class: 'voice-requests', 'aria-labelledby': requestHeading.id, tabindex: 0 }, emptyRequests);
  const directory = h('div', { class: 'voice-directory' }, roomHeading, roomList,
    h('div', { class: 'voice-requests-title' }, requestHeading, requestCount), requestList);
  const requestFeedback = h('p', { class: 'notice voice-request-feedback', role: 'status' });
  const roomFeedback = new Map();
  const requestNotice = h('p', { class: 'sr-only', role: 'status' });
  const nightInviteNotice = h('p', { class: 'sr-only', role: 'status' });
  const nightActionStatus = h('p', { class: 'notice', role: 'status' });
  const activity = h('div', { class: 'voice-activity stack' });
  const spectatorRoster = h('p', { class: 'fine', hidden: true });
  const nominationNote = h('p', { class: 'fine', role: 'status', hidden: true });
  const nominationMode = select('nominationAudio', [['open', 'Open discussion'], ['baker', 'Baker'], ['zookeeper', 'Zookeeper']],
    'open');
  const nominationSettings = h('details', { class: 'voice-settings-section', hidden: true },
    h('summary', {}, 'Nomination audio'),
    field('Nomination audio mode', nominationMode),
    h('p', { class: 'fine' }, 'Baker lowers other players’ volume. Zookeeper limits microphones to the nominator, nominee, and Storytellers.'));
  const listenStatus = h('p', { class: 'fine', role: 'status' });
  const listenAvailability = h('p', { class: 'fine', hidden: true }, 'Listening resumes at dawn.');
  const listenButton = control('Listen to Town Square', () =>
    act('spectatorListening', { listening: latestRoom.voice.spectatorListening !== true }, listenStatus),
  { 'data-room-action': true });
  const listenControls = h('div', { class: 'stack', hidden: true }, listenButton, listenStatus, listenAvailability);
  const broadcasterNote = h('p', { class: 'fine', role: 'status', hidden: true });
  const element = h('section', { class: 'panel voice stack', 'aria-labelledby': 'room-directory-heading', hidden: true },
    voiceHeader, audio, spectatorPlayback, listenControls, broadcasterNote,
    directory, requestFeedback, requestNotice, nightInviteNotice, activity, nightActionStatus, nominationNote);
  let previousRequests = [];
  let respondingToRequest;
  let previousNightInvite;
  let nightStatus;
  let visitingStoryteller;
  let mediaEnabled = false;
  let mediaParticipants = new Map();
  let spectatorParticipants = new Set();
  let storytellerIds = new Set();
  let latestRoom;
  let notificationAudio;

  async function credentials(channelId, { signal }) {
    const query = '?channel=' + encodeURIComponent(channelId);
    const grant = await api(endpoint + '/voice' + query, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    return { ...grant, url: new URL(grant.path, location.origin).href };
  }

  const isStoryteller = id => storytellerIds.has(id);
  const spectatorAudio = createSpectatorAudio({
    audio: spectatorPlayback, status: listenStatus, credentials, preferences,
    isStoryteller,
    onParticipants(participants) {
      spectatorParticipants = participants;
      updateVolumeControls();
    },
    onListeners(count) {
      const text = count ? count + (count === 1 ? ' spectator listening' : ' spectators listening') : '';
      if (broadcasterNote.textContent === text) return;
      broadcasterNote.hidden = !count;
      broadcasterNote.textContent = text;
    },
  });
  const media = createVoiceMedia({
    micButton, cameraButton, audio, status, preferences,
    credentials, isStoryteller, isSpectator: () => latestRoom?.you.kind === 'spectator',
    onMicrophoneChange: spectatorAudio.setMicrophone,
    onMediaChange(participants) {
      mediaParticipants = participants;
      updateNightStatus();
      updateSpectatorRoster();
      updateVolumeControls();
      onMediaChange(participants);
    },
  });
  const settings = createVoiceSettings({
    preferences, save: saveSettings, nominationSettings, nominationMode, onDismiss: onSettingsDismiss,
  });
  element.append(settings.dialog);
  let rendered;

  function updateVolumeControls() {
    settings.updateVolumes(latestRoom?.members.filter(member => member.id !== latestRoom.you.id
      && (mediaParticipants.has(member.id) || spectatorParticipants.has(member.id))) ?? []);
  }

  function updateSpectatorRoster() {
    if (latestRoom?.voice?.channelId !== spectators) return;
    const count = mediaParticipants.size - Number(mediaParticipants.has(latestRoom.you.id));
    const text = count === 1 ? '1 other spectator connected' : `${count} other spectators connected`;
    if (spectatorRoster.textContent === text) return;
    spectatorRoster.hidden = !count;
    spectatorRoster.textContent = text;
  }

  function memberVolume(id) {
    return preferences.volumes[id] ?? 1;
  }

  function withVolumeChanges(changes) {
    const volumes = { ...preferences.volumes };
    for (const [id, volume] of changes) {
      delete volumes[id];
      if (volume !== 1) volumes[id] = volume;
    }
    return Object.fromEntries(Object.entries(volumes).slice(-100));
  }

  function updateDeafenButton() {
    const mode = preferences.deafenStorytellers ? 'all' : preferences.deafenPlayers ? 'players' : 'off';
    for (const choice of deafenChoices) {
      const selected = choice.mode === mode;
      choice.element.setAttribute('aria-pressed', String(selected));
      choice.element.toggleAttribute('autofocus', selected);
      if (selected) deafenButton.title = choice.description;
    }
    deafenButton.toggleAttribute('data-deafened', mode !== 'off');
    onDeafenChange(mode !== 'off');
  }

  function applyVoicePreferences(changes) {
    Object.assign(preferences, changes);
    if ('voteKey' in changes) onVoteShortcutChange();
    media.applyPreferences(changes);
    spectatorAudio.applyListening();
    if ('deafenPlayers' in changes || 'deafenStorytellers' in changes) updateDeafenButton();
    saveVoicePreferences(preferences);
  }

  async function saveSettings(changes, volumeChanges, mode) {
    const previous = { ...preferences };
    const next = { ...previous, ...changes };
    const rollback = [];
    if (changes.timerSound || changes.chatSound) unlockNotificationAudio(true);
    try {
      for (const kind of ['audiooutput', 'audioinput', 'videoinput']) {
        if (!(kind in changes)) continue;
        rollback.push(() => media.switchDevice(kind, previous[kind]));
        await media.switchDevice(kind, next[kind]);
        if (kind === 'audiooutput') {
          rollback.push(() => spectatorAudio.switchSpeaker(previous[kind]));
          await spectatorAudio.switchSpeaker(next[kind]);
        }
      }
      if (['echoCancellation', 'noiseSuppression', 'autoGainControl', 'inputVolume'].some(key => key in changes)) {
        rollback.push(() => media.applyMicrophoneProcessing(previous));
        try {
          await media.applyMicrophoneProcessing(next);
        } catch {
          throw new Error('The active microphone did not accept the processing settings.');
        }
      }
      if (mode !== undefined && mode !== latestRoom?.voice?.nominationAudio) {
        const feedback = h('p');
        if (!await act('nominationAudio', { mode }, feedback)) {
          throw new Error(feedback.textContent || 'Could not save nomination audio.');
        }
      }
    } catch (error) {
      for (const restore of rollback.reverse()) await restore().catch(() => {});
      throw error;
    }
    if (volumeChanges.length) {
      changes.volumes = withVolumeChanges(volumeChanges);
    }
    if (Object.keys(changes).length) applyVoicePreferences(changes);
  }

  function unlockNotificationAudio(enabled = preferences.timerSound || preferences.chatSound) {
    if (!enabled || typeof AudioContext !== 'function') return;
    try {
      if (!notificationAudio) notificationAudio = new AudioContext();
      if (notificationAudio.state === 'suspended') void notificationAudio.resume().catch(() => {});
    } catch {
      // Text and timer updates still work when a browser blocks sound.
    }
  }

  function timerElapsed() {
    if (!preferences.timerSound || notificationAudio?.state !== 'running') return;
    const tone = notificationAudio.createOscillator();
    const volume = notificationAudio.createGain();
    const now = notificationAudio.currentTime;
    tone.frequency.value = 620;
    volume.gain.setValueAtTime(.07, now);
    volume.gain.exponentialRampToValueAtTime(.001, now + .35);
    tone.connect(volume).connect(notificationAudio.destination);
    tone.onended = () => {
      tone.disconnect();
      volume.disconnect();
    };
    tone.start(now);
    tone.stop(now + .35);
  }

  function pauseVoice() {
    clearInterval(rosterTimer);
    rosterTimer = undefined;
    void spectatorAudio.suspend();
    void media.suspend();
  }

  function resumeVoice() {
    scheduleRosterScroll();
    void media.resume();
    void spectatorAudio.resume();
  }

  function unlockAudio(event) {
    if (event.isTrusted) {
      media.enableAudio();
      spectatorAudio.enableAudio();
      unlockNotificationAudio();
    }
  }

  function startTalking(event) {
    if (event.code !== preferences.pushKey || !acceptsRoomShortcut(event) || document.querySelector('dialog[open]')) return;
    if (media.setPushHeld(true)) event.preventDefault();
  }
  function stopTalking(event) {
    if (event.code === preferences.pushKey) releaseTalk();
  }
  function releaseTalk() {
    media.setPushHeld(false);
  }
  function syncMicrophoneOnBlur() {
    releaseTalk();
    media.refreshMicrophone();
  }
  function syncMicrophoneOnFocus() {
    media.refreshMicrophone(!document.hidden);
  }
  function syncMicrophoneOnVisibility() {
    if (document.hidden) releaseTalk();
    syncMicrophoneOnFocus();
  }

  window.addEventListener('pagehide', pauseVoice);
  window.addEventListener('pageshow', resumeVoice);
  window.addEventListener('click', unlockAudio, true);
  window.addEventListener('keydown', unlockAudio, true);
  window.addEventListener('keydown', startTalking);
  window.addEventListener('keyup', stopTalking);
  window.addEventListener('blur', syncMicrophoneOnBlur);
  window.addEventListener('focus', syncMicrophoneOnFocus);
  document.addEventListener('visibilitychange', syncMicrophoneOnVisibility);
  document.addEventListener('visibilitychange', scheduleRosterScroll);
  reducedMotion.addEventListener('change', scheduleRosterScroll);

  function updateNightStatus() {
    if (!nightStatus) return;
    const note = visitingStoryteller
      ? !mediaEnabled || mediaParticipants.has(visitingStoryteller) ? 'The Storyteller is here.' : 'The Storyteller is joining.'
      : 'No Storyteller in your voice room.';
    if (nightStatus.textContent !== note) nightStatus.textContent = note;
  }

  function updateRosters() {
    overflowingRosters = [...roomList.querySelectorAll('ul.voice-occupants')].filter(roster => {
      const overflows = roster.clientWidth > 0 && roster.scrollWidth > roster.clientWidth;
      if (overflows) roster.tabIndex = 0;
      else roster.removeAttribute('tabindex');
      return overflows;
    });
    scheduleRosterScroll();
  }

  function scheduleRosterScroll() {
    const enabled = !document.hidden && overflowingRosters.length > 0
      && (scrollRoomNames === 'always' || scrollRoomNames === 'auto' && !reducedMotion.matches);
    if (enabled && rosterTimer === undefined) {
      rosterTimer = setInterval(advanceRosters, 40);
    } else if (!enabled) {
      clearInterval(rosterTimer);
      rosterTimer = undefined;
    }
  }

  function advanceRosters() {
    const now = performance.now();
    const modalOpen = document.querySelector('dialog:modal');
    for (const roster of overflowingRosters) {
      let motion = rosterMotion.get(roster);
      if (!motion) {
        motion = { direction: 1, resumeAt: now + 1_300 };
        rosterMotion.set(roster, motion);
      }
      if (modalOpen || roster.parentElement.matches(':hover, :focus-within, :active')) {
        motion.resumeAt = now + 1_300;
        continue;
      }
      if (now < motion.resumeAt) continue;
      const end = roster.scrollWidth - roster.clientWidth;
      roster.scrollLeft += motion.direction;
      if (motion.direction > 0 ? roster.scrollLeft >= end - .5 : roster.scrollLeft <= .5) {
        motion.direction *= -1;
        motion.resumeAt = now + 1_300;
      }
    }
  }

  function showRooms(room, channels, titleOf, nameOf) {
    const { you, voice } = room;
    const storyteller = you.kind === 'host';
    const scrollTop = roomList.scrollTop;
    const focused = roomList.contains(document.activeElement) ? document.activeElement : null;
    const focusedChannel = focused?.closest('.voice-room')?.firstElementChild.dataset.channel;
    const previousRosters = new Map([...roomList.querySelectorAll('.voice-occupants')]
      .map(roster => [roster.id, { left: roster.scrollLeft, motion: rosterMotion.get(roster) }]));

    const rows = channels.map(channel => {
      const title = titleOf(channel);
      if (!roomFeedback.has(channel.id)) roomFeedback.set(channel.id,
        h('p', { class: 'notice voice-request-feedback voice-room-feedback', role: 'status' }));
      const feedback = roomFeedback.get(channel.id);
      const current = channel.id === voice.channelId;
      const pending = voice.outgoing.find(request => request.channelId === channel.id);
      const closed = channel.id !== town && !voice.privateOpen;
      let action;
      let detail;
      if (current) detail = 'Current room';
      else if (closed) detail = 'Closed';
      else if (pending) {
        detail = 'Cancel request';
        action = () => act('voiceCancel', { requestId: pending.id }, feedback);
      } else {
        const requestOnly = Boolean(channel.controllerId && !storyteller);
        detail = requestOnly ? 'Request to join' : 'Join';
        action = () => act('voiceEnterRoom', { channelId: channel.id, ...(requestOnly && { requestOnly }) }, feedback);
      }

      const row = h(action ? 'button' : 'div', { class: 'voice-room-row', 'data-channel': channel.id,
        'aria-current': current ? 'location' : undefined,
        type: action ? 'button' : undefined, onclick: action, tabindex: action ? undefined : -1 },
      h('span', { class: 'voice-room-name' }, title), h('small', {}, detail));
      if (!channel.memberIds.length) {
        return h('li', { class: 'voice-room' }, row, h('p', { class: 'voice-occupants voice-occupants-empty' }, 'Empty'), feedback);
      }
      const occupants = h('ul', { class: 'voice-occupants', id: 'voice-occupants-' + channel.id,
        'aria-label': 'In ' + title },
        channel.memberIds.map(id => h('li', {}, nameOf(id) + (id === you.id ? ' (you)' : ''))));
      return h('li', { class: 'voice-room' }, row, occupants, feedback);
    });

    roomList.replaceChildren(...rows);
    roomList.scrollTop = scrollTop;
    updateRosters();
    for (const roster of roomList.querySelectorAll('.voice-occupants')) {
      const previous = previousRosters.get(roster.id);
      if (!previous) continue;
      roster.scrollLeft = previous.left;
      if (previous.motion) rosterMotion.set(roster, previous.motion);
    }
    if (focusedChannel) {
      const replacement = rows.find(row => row.firstChild.dataset.channel === focusedChannel);
      const roster = focused.matches('.voice-occupants') && replacement?.querySelector('.voice-occupants[tabindex]');
      (roster || replacement?.firstChild || roomList).focus({ preventScroll: true });
    }
  }

  async function respondToRequest(id, name, accept) {
    if (respondingToRequest) return;
    const { gameId, phase, voice: { channelId } } = latestRoom;
    const focused = requestList.contains(document.activeElement) ? document.activeElement.closest('button') : null;
    const row = requestList.querySelector('[data-request-row="' + CSS.escape(id) + '"]');
    respondingToRequest = id;
    row?.setAttribute('data-responding', '');
    requestList.setAttribute('aria-busy', 'true');
    const result = act('voiceRespond', { requestId: id, accept }, requestFeedback);
    if (!requestFeedback.textContent) {
      requestFeedback.textContent = (accept ? 'Accepting ' : 'Denying ') + name + '’s request…';
    }
    if (focused && (document.activeElement === focused || document.activeElement === document.body)) {
      requestList.focus({ preventScroll: true });
    }
    try {
      const saved = await result;
      if (latestRoom.gameId !== gameId || latestRoom.phase !== phase || latestRoom.voice?.channelId !== channelId) {
        requestFeedback.textContent = '';
      } else if (saved) {
        requestFeedback.textContent = (accept ? 'Accepted ' : 'Denied ') + name + '’s request.';
      } else if (requestFeedback.textContent === 'This voice request is no longer available.') {
        requestFeedback.textContent = 'This request is no longer available.';
      }
      if (!saved && focused?.isConnected && document.activeElement === requestList) focused.focus({ preventScroll: true });
    } finally {
      respondingToRequest = undefined;
      requestList.removeAttribute('aria-busy');
      requestList.querySelector('[data-responding]')?.removeAttribute('data-responding');
    }
  }

  function showRequests(incoming, nameOf, roomName) {
    const requests = incoming.map(({ id, fromId, channelId }) => ({ id, name: nameOf(fromId), room: roomName(channelId) }));
    if (JSON.stringify(requests) === JSON.stringify(previousRequests)) return;
    const arrivals = requests.filter(({ id }) => !previousRequests.some(request => request.id === id));
    previousRequests = requests;
    const focused = requestList.contains(document.activeElement) ? document.activeElement.closest('button') : null;
    const scrollTop = requestList.scrollTop;
    requestCount.textContent = String(requests.length);
    requestCount.hidden = requests.length === 0;
    requestList.toggleAttribute('data-pending', Boolean(requests.length));
    requestNotice.textContent = arrivals.length === 1 ? arrivals[0].name + ' wants to join ' + arrivals[0].room + '.'
      : requests.length ? requests.length + (requests.length === 1 ? ' join request.' : ' join requests.') : 'No join requests.';
    const rows = requests.map(({ id, name }) => h('li', { class: 'voice-request', 'data-request-row': id,
      'data-responding': id === respondingToRequest }, h('strong', {}, name),
      h('div', { class: 'actions' },
        control('Accept', () => respondToRequest(id, name, true),
          { class: 'button small primary', 'aria-label': 'Accept ' + name, 'data-request': id, 'data-room-action': true }),
        control('Deny', () => respondToRequest(id, name, false),
          { 'aria-label': 'Deny ' + name, 'data-request': id, 'data-room-action': true }))));
    requestList.replaceChildren(...(rows.length ? rows : [emptyRequests]));
    requestList.scrollTop = scrollTop;
    if (focused) {
      const same = Array.from(requestList.querySelectorAll('button')).find(button =>
        button.dataset.request === focused.dataset.request && button.textContent === focused.textContent);
      (same ?? requestList).focus({ preventScroll: true });
    }
  }

  function showNightActivity(room, current, nameOf) {
    const { nightInvite, nightChat } = room.voice;
    const inviteText = nightInvite ? nameOf(nightInvite.fromId) + ' invited you to a private night chat.' : '';
    if (nightInvite?.id !== previousNightInvite) {
      nightInviteNotice.textContent = inviteText;
      previousNightInvite = nightInvite?.id;
    }
    const focused = activity.contains(document.activeElement) && document.activeElement.dataset.nightChatAction;
    const nightControl = (label, action, type, fields, primary = false) => control(label,
      () => act(type, fields, nightActionStatus), {
        ...(primary && { class: 'button small primary' }),
        'data-night-chat-action': action, 'data-room-action': true,
      });

    if (nightInvite) {
      const respond = (label, action, accept) => nightControl(label, action,
        'voiceAnswerNightInvite', { inviteId: nightInvite.id, accept }, accept);
      activity.replaceChildren(h('section', { class: 'voice-night-chat', 'data-invitation': true, 'aria-label': 'Private night invitation' },
        h('p', {}, inviteText), h('div', { class: 'actions' }, respond('Join chat', 'join', true), respond('Decline', 'decline', false))));
    } else if (room.you.kind !== 'host' && nightChat?.memberIds.length > 2) {
      const companions = nightChat.memberIds.filter(id => id !== room.you.id).map(nameOf);
      activity.replaceChildren(h('section', { class: 'voice-night-chat', 'data-group': true, 'aria-label': 'Private night chat' },
        h('div', { class: 'section-head' }, h('strong', {}, 'Private night chat'),
          nightChat.canLeave && nightControl('Leave chat', 'leave', 'voiceLeaveNightChat', { chatId: nightChat.id })),
        h('p', { class: 'fine' }, 'With ' + companions.join(', '))));
    } else if (room.you.kind !== 'host') {
      visitingStoryteller = room.members.find(member => member.kind === 'host' && current.memberIds.includes(member.id))?.id;
      nightStatus = h('p', { class: 'fine', role: 'status' });
      updateNightStatus();
      activity.replaceChildren(nightStatus);
    } else {
      activity.replaceChildren();
    }

    if (focused) activity.querySelector(`[data-night-chat-action="${focused}"]`)?.focus({ preventScroll: true });
  }

  function update(room) {
    if (latestRoom && (latestRoom.gameId !== room.gameId || latestRoom.phase !== room.phase
        || latestRoom.voice?.channelId !== room.voice?.channelId)) {
      requestFeedback.textContent = '';
      for (const feedback of roomFeedback.values()) feedback.textContent = '';
    }
    latestRoom = room;
    const nextStorytellers = new Set(room.members.filter(({ kind }) => kind === 'host').map(({ id }) => id));
    if (nextStorytellers.size !== storytellerIds.size || [...nextStorytellers].some(id => !storytellerIds.has(id))) {
      storytellerIds = nextStorytellers;
      media.applyPreferences({});
      spectatorAudio.applyListening();
    }
    const voice = room.voice;
    const mediaKey = voice?.mediaKey ?? null;
    const spectator = room.you.kind === 'spectator';
    const spectatorVoice = voice?.channelId === spectators;
    element.toggleAttribute('data-spectator', spectator);
    mediaEnabled = Boolean(voice?.enabled);
    element.hidden = !voice || (spectatorVoice && !mediaEnabled);
    const nominee = voice?.bakerNominee ?? null;
    const reveal = room.phase === 'ended' && Boolean(room.rolesRevealed || room.revealedSeatIds?.length);
    const inCottage = voice?.channels.some(channel => channel.id === voice.channelId && channel.kind === 'cottage');
    media.setChannel(mediaKey, room.phase, { reveal, townSquare: voice?.channelId === town,
      canSpeak: voice?.canSpeak ?? true, canShareCamera: !spectator,
      cottage: inCottage ? voice.nightChat ? 'call' : 'solo' : null, nominee });
    spectatorAudio.setScope(voice?.broadcastKey, spectator, nominee);
    updateVolumeControls();
    nominationSettings.hidden = room.you.kind !== 'host' || !mediaEnabled;
    if (element.hidden) return;
    const publicContest = room.pointingVote?.kind === 'fiddler' && !room.pointingVote.official && room.pointingVote.stage !== 'challenge';
    const key = JSON.stringify([voice, room.phase, publicContest, room.you.id, room.you.kind,
      room.members.map(member => [member.id, member.name])]);
    if (key === rendered) return;
    rendered = key;

    const night = room.phase === 'night' && !publicContest;
    const channels = spectatorVoice ? voice.channels : voice.channels.filter(channel =>
      publicContest ? channel.id === town : night === (channel.kind === 'cottage'));
    const current = channels.find(channel => channel.id === voice.channelId);
    const nameOf = id => room.members.find(member => member.id === id)?.name ?? 'Participant';
    const titleOf = channel => voiceChannelTitle(room, channel);
    const roomName = id => channels.find(channel => channel.id === id)?.name ?? 'the room';
    heading.textContent = spectatorVoice ? 'Spectator voice' : mediaEnabled ? 'Voice' : 'Rooms';
    micButton.hidden = !current || !mediaEnabled;
    cameraButton.hidden = micButton.hidden || spectator;
    deafenButton.hidden = !mediaEnabled || !current && !(spectator && voice.broadcastKey);
    if (deafenButton.hidden && deafenOptions.matches(':popover-open')) deafenOptions.hidePopover();
    controls.hidden = micButton.hidden && deafenButton.hidden;
    status.hidden = !mediaEnabled || !current;
    const listening = voice.spectatorListening === true;
    listenControls.hidden = !mediaEnabled || !spectator || room.phase !== 'day' && !listening;
    listenButton.textContent = listening ? 'Stop listening' : 'Listen to Town Square';
    listenButton.setAttribute('aria-pressed', String(listening));
    listenAvailability.hidden = !(listening && room.phase !== 'day' && room.phase !== 'ended');
    directory.hidden = spectatorVoice || night || !current;
    voiceHeader.hidden = !mediaEnabled && !directory.hidden;
    element.setAttribute('aria-labelledby', voiceHeader.hidden ? roomHeading.id : heading.id);
    const speaker = nominee && nameOf(nominee);
    const nominationDescription = speaker ? 'Baker is focused on ' + speaker + '.'
      : voice?.canSpeak === false ? 'Zookeeper: listen while the nominator and nominee speak.'
      : voice?.zookeeperActive
        ? 'Zookeeper: nominator, nominee, and Storytellers may speak.' : '';
    nominationNote.hidden = !current || !nominationDescription || !mediaEnabled;
    nominationNote.textContent = nominationDescription;
    showRequests(directory.hidden ? [] : voice.incoming, nameOf, roomName);
    nightStatus = undefined;
    visitingStoryteller = undefined;
    nightActionStatus.hidden = spectatorVoice || !night || !current;
    if (nightActionStatus.hidden) {
      nightActionStatus.textContent = '';
      nightInviteNotice.textContent = '';
      previousNightInvite = undefined;
    }
    if (!current) {
      updateRosters();
      activity.replaceChildren(h('p', { class: 'fine' }, publicContest ? 'The players have gathered for the Fiddler contest.'
        : night && !listening ? 'Town Square reopens at dawn.'
        : !night && !listening ? 'Take a seat to enter a side room.' : ''));
      return;
    }

    if (spectatorVoice) {
      roomList.replaceChildren();
      updateRosters();
      updateSpectatorRoster();
      activity.replaceChildren(spectatorRoster);
      return;
    }

    if (night) {
      roomList.replaceChildren();
      updateRosters();
      showNightActivity(room, current, nameOf);
      return;
    }

    showRooms(room, channels, titleOf, nameOf);
    const pending = voice.outgoing[0];
    const note = publicContest ? 'Players have gathered for the Fiddler contest.'
      : !voice.privateOpen ? 'Side rooms open during daytime discussion.'
      : pending ? 'Waiting to join ' + roomName(pending.channelId) + '.'
        : room.phase !== 'lobby' && room.you.kind !== 'host' ? 'Join an empty room or request to join an occupied room.' : '';
    activity.replaceChildren(...(note ? [h('p', { class: 'fine', role: 'status' }, note)] : []));
  }

  return {
    element, update, memberVolume, timerElapsed,
    chatMessageReceived() {
      if (preferences.chatSound && notificationAudio?.state === 'running') playSpeakerTone(notificationAudio);
    },
    setRoomNameScrolling(mode) {
      scrollRoomNames = mode;
      scheduleRosterScroll();
    },
    setMemberVolume(id, volume) {
      applyVoicePreferences({ volumes: withVolumeChanges([[id, volume]]) });
    },
    openSettings() {
      releaseTalk();
      settings.open(latestRoom?.voice?.nominationAudio ?? 'open');
    },
    voteShortcut: () => preferences.voteKey,
    voteShortcutLabel: () => shortcutLabel(preferences.voteKey),
    pushToTalkShortcut: () => ({ key: shortcutLabel(preferences.pushKey), enabled: preferences.pushToTalk }),
    close() {
      occupantSizing.disconnect();
      clearInterval(rosterTimer);
      document.removeEventListener('visibilitychange', scheduleRosterScroll);
      reducedMotion.removeEventListener('change', scheduleRosterScroll);
      window.removeEventListener('pagehide', pauseVoice);
      window.removeEventListener('pageshow', resumeVoice);
      window.removeEventListener('click', unlockAudio, true);
      window.removeEventListener('keydown', unlockAudio, true);
      window.removeEventListener('keydown', startTalking);
      window.removeEventListener('keyup', stopTalking);
      window.removeEventListener('blur', syncMicrophoneOnBlur);
      window.removeEventListener('focus', syncMicrophoneOnFocus);
      document.removeEventListener('visibilitychange', syncMicrophoneOnVisibility);
      settings.close();
      if (notificationAudio) void notificationAudio.close().catch(() => {});
      return Promise.all([spectatorAudio.suspend(), media.close()]);
    },
  };
}
