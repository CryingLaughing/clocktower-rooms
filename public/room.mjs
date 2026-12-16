import {
  api, button, entryCard, field, forgetRoom, h, notice, recentRooms, rememberRoom, scriptDetails,
  scriptPresetGroups, scriptPresetTags, select, teamLabel,
} from './ui.mjs';
import { createVoicePanel, voiceChannelTitle } from './voice.mjs';
import { acceptsRoomShortcut } from './voice-preferences.mjs';
import { createUsersDrawer } from './room-users.mjs';
import { bagRoleChangesOutsiders, plannedBagTeams, renderBagGuide, setupWarnings } from './setup-guide.mjs';
import { bagRoleRestriction, duplicateBagRoleError, shownCharacterTeams } from './role-bag.mjs';
import { favouriteReminderLimit, reminderControls, reminderMarker } from './reminder-ui.mjs';
import { roleArt } from './role-art.mjs';
import { makeNightCard, nightCardTextLimits, nightCardTitle, nightCardTitles, nightSignalOptions, snapshotReminders } from './night-card-data.mjs';
import { forgetRoomNotes, openSeatNotes } from './seat-notes.mjs';
import { seatCharacterPicker } from './seat-character-picker.mjs';
import { createPointingBoard } from './pointing-vote.mjs';

const phases = { lobby: 'Pre-Game', night: 'Night', day: 'Day', ended: 'Game ended' };
const results = { good: 'Good wins', evil: 'Evil wins' };
const townChat = 'town-square';
const lobbySeatLimit = 20;
const storytellerNomineeId = 'storyteller';
const chooseWhisper = 'choose-whisper';
const privateNightChat = 'Private night chat';
const asOptions = (members) => members.map(({ id, name }) => [id, name]);
const actionButton = (label, click, attributes = {}) => button(label, click, { class: 'button small', ...attributes });
const mainButton = (label, click, attributes = {}) => button(label, click, { class: 'button small primary', ...attributes });
const roomAction = { 'data-room-action': true };
const roomActionButton = (label, click, attributes = {}) => actionButton(label, click, { ...roomAction, ...attributes });
const roomActionPrimary = (label, click, attributes = {}) => mainButton(label, click, { ...roomAction, ...attributes });
const zombuulExecutionLabel = 'Fake execution (shows as dead to players)';
const zombuulExecutionHelp = 'The execution still counts. The Zombuul stays alive and gets a ghost vote.';
const wraithEyeLabels = { closed: 'Eyes closed', peek: 'Peek', open: 'Open eyes' };
const wraithEyeStates = { closed: 'Eyes closed', peek: 'Peeking', open: 'Eyes open' };
const wraithEyeStatus = {
  closed: 'Your eyes are closed.',
  peek: 'You can see who receives night information.',
  open: 'You can see night prompts, cards and player choices.',
};
const panel = (heading, ...children) => h('section', { class: 'panel' }, h('h2', {}, heading), children);
const empty = (text) => h('p', { class: 'muted' }, text);

const gameChatKinds = new Set(['dawn', 'execution', 'game-result']);

export function createChatSoundTracker() {
  let gameId;
  let viewerId;
  let latestTime = '';
  const messageIds = new Map();
  return function hasNewChatSound(room) {
    const sameViewer = viewerId === room.you.id && gameId === room.gameId;
    if (!sameViewer) {
      viewerId = room.you.id;
      gameId = room.gameId;
      latestTime = '';
      messageIds.clear();
    }
    const previousTime = latestTime;
    let incoming = false;
    for (const { id, at, from, to, kind } of room.chat) {
      if (at < previousTime) continue;
      if (at > latestTime) latestTime = at;
      const fromSomeoneElse = from && from !== viewerId;
      const whisper = to === viewerId && fromSomeoneElse && kind !== 'whisper-notice';
      if (whisper || kind === 'announcement' && fromSomeoneElse || gameChatKinds.has(kind)) {
        incoming ||= !messageIds.has(id);
        messageIds.set(id, at);
      }
    }
    // Older messages can reappear when the visible chat window changes.
    for (const [id, at] of messageIds) if (at < latestTime) messageIds.delete(id);
    return sameViewer && incoming;
  };
}

function roleMarker(role) {
  if (role && Object.hasOwn(roleArt, role.id)) {
    return h('img', { class: 'role-art', src: roleArt[role.id], alt: '', 'aria-hidden': 'true' });
  }
  const name = role?.name;
  const words = name?.match(/\S+/gu) ?? [];
  const letters = words.length > 1 ? words.slice(0, 2).map(word => [...word][0]) : [...(words[0] ?? '')].slice(0, 2);
  return h('span', { class: 'role-initials', 'aria-hidden': 'true' }, letters.join('').toUpperCase() || '•');
}

function spaceSeatReminders(board) {
  const frame = board.getBoundingClientRect();
  const centerX = frame.left + frame.width / 2;
  const centerY = frame.top + frame.height / 2;
  const gutter = 3;
  const groups = Array.from(board.querySelectorAll('.seat-reminder-tokens'), tokens => {
    const annotations = tokens.parentElement.getBoundingClientRect();
    const x = annotations.left + annotations.width / 2;
    const y = annotations.top + annotations.height / 2;
    const seat = tokens.closest('.seat');
    const inwardX = Number(seat.style.getPropertyValue('--seat-inward-x'));
    const inwardY = Number(seat.style.getPropertyValue('--seat-inward-y'));
    const disc = tokens.querySelector('.reminder-disc');
    const fit = Number(tokens.style.getPropertyValue('--reminder-fit')) || 1;
    return {
      tokens, x, y, inwardX, inwardY, fit: 1,
      label: tokens.parentElement.querySelector('.seat-role-label')?.getBoundingClientRect(),
      roleRadius: annotations.width / 2, baseSize: Number.parseFloat(getComputedStyle(disc).width) / fit,
      count: tokens.querySelector('.seat-reminder-list').childElementCount,
      hasAdd: Boolean(tokens.querySelector('.reminder-add')),
    };
  });

  function place(group) {
    const { x, y, inwardX, inwardY, roleRadius, label, baseSize, count, fit } = group;
    const size = baseSize * fit;
    const radius = size / 2;
    const step = Math.min(size * .27, size * .65 / Math.max(1, count - 1));
    let start = roleRadius + gutter;
    if (label) {
      while (true) {
        const cx = x + (start + radius) * inwardX;
        const cy = y + (start + radius) * inwardY;
        const dx = Math.max(label.left - cx, cx - label.right, 0);
        const dy = Math.max(label.top - cy, cy - label.bottom, 0);
        if (Math.hypot(dx, dy) >= radius + 1) break;
        start++;
      }
    }
    Object.assign(group, { size, start, step, circles: Array.from({ length: count }, (_, index) => ({
      x: x + (start + radius + index * step) * inwardX,
      y: y + (start + radius + index * step) * inwardY,
      radius,
    })) });
  }

  groups.forEach(place);
  const minFit = .55;
  for (let pass = 0; pass < 6; pass++) {
    const crowded = new Set();
    for (const [index, group] of groups.entries()) {
      for (const other of groups.slice(index + 1)) {
        if (group.circles.some(a => other.circles.some(b => Math.hypot(a.x - b.x, a.y - b.y) < a.radius + b.radius + 1))) {
          crowded.add(group);
          crowded.add(other);
        }
      }
    }
    if (![...crowded].some(group => group.fit > minFit)) break;
    for (const group of crowded) {
      group.fit = Math.max(minFit, group.fit - .09);
      place(group);
    }
  }
  for (const { tokens, x, y, inwardX, inwardY, fit, roleRadius, size, start, step, count, hasAdd } of groups) {
    const towardCenter = (centerX - x) * inwardX + (centerY - y) * inwardY;
    const pitch = size + gutter;
    // Allow the last disc to extend slightly past the center before using a scrolling row.
    const columns = Math.max(2, Math.floor((towardCenter - start + size + gutter) / pitch));
    const length = Math.min(count + Number(hasAdd), columns);
    tokens.style.setProperty('--reminder-fit', String(fit));
    tokens.style.setProperty('--reminder-angle', `${Math.atan2(inwardY, inwardX)}rad`);
    tokens.style.setProperty('--reminder-start', `${start}px`);
    const roleShoulder = Math.sqrt(Math.max(0, roleRadius ** 2 - (size / 2) ** 2));
    tokens.style.setProperty('--reminder-bridge', `${start - roleShoulder + 1}px`);
    tokens.style.setProperty('--reminder-step', `${step}px`);
    tokens.style.setProperty('--reminder-open-width', `${length * pitch - gutter + .5}px`);
    if (count + Number(hasAdd) > columns) tokens.dataset.scroll = String(columns - Number(hasAdd));
    else delete tokens.dataset.scroll;
  }
}

const displayKey = 'clocktower.display';
const displayDefaults = {
  stacking: 'auto', tiles: true, camera: 1, character: 1, reminder: 1,
  reference: false, duplicates: false, scrollRoomNames: 'auto', favorites: [],
};

function loadDisplayPreferences() {
  const result = { ...displayDefaults };
  try {
    const saved = JSON.parse(localStorage.getItem(displayKey) || '{}');
    if (!saved || typeof saved !== 'object') return result;
    if (['auto', 'always', 'never'].includes(saved.stacking)) result.stacking = saved.stacking;
    if (['auto', 'always', 'never'].includes(saved.scrollRoomNames)) result.scrollRoomNames = saved.scrollRoomNames;
    for (const key of ['tiles', 'reference', 'duplicates']) {
      if (typeof saved[key] === 'boolean') result[key] = saved[key];
    }
    for (const key of ['camera', 'character', 'reminder']) {
      if ([.8, 1, 1.08].includes(saved[key])) result[key] = saved[key];
    }
    if (Array.isArray(saved.favorites)) result.favorites = [...new Set(saved.favorites
      .filter(text => typeof text === 'string' && text.trim() && text.length <= 160))];
  } catch { /* Browser storage is optional. */ }
  return result;
}

function scrollReminderList(list, start) {
  const visible = Number(list.parentElement.dataset.scroll);
  const index = Math.max(0, Math.min(start, list.childElementCount - visible));
  list.scrollLeft = list.children[index].offsetLeft - list.firstElementChild.offsetLeft;
}

export function mountRoom(root, code) {
  const mastheadRoomName = document.getElementById('masthead-room-name');
  const invitePath = '/join?code=' + code;
  const invite = new URL(invitePath, location.origin).href;
  const endpoint = '/api/rooms/' + code;
  const wasRemembered = recentRooms().some(([savedCode]) => savedCode === code);

  let room;
  let roomActionPending = false;
  let stopped = false;
  let roomPageOpen = true;
  let presence;
  let presenceConnected = false;
  let refreshTimer;
  let refreshing = false;
  let hintedRevision = 0;
  let currentTab = 'square';
  let beforeScript = 'square';
  let selectedHistoryNight;
  let activePlayer;
  let selectedSeatId;
  let targetSeatId;
  let draggedSeat;
  let travellerDraft;
  let activeNightPlayer;
  let nightInviteDraft;
  let seatNotes;
  const nightDrafts = new Map();
  const nightChoiceDrafts = new Map();
  const bagDraft = [];
  const bagStorageKey = 'clocktower.character-selection.' + code;
  let presets;
  let interval;
  let timerClockEpoch;
  let voteSecondsPerSeat = 2;
  let voteClockEpoch;
  let activeVoteDial;
  let voteFrame;
  let voteDraft;
  let voteRequest;
  let voteError;
  let squareVote;
  let dismissedBallotResult;
  let reminderSeatId;
  let reminderEditId;
  let reminderQuery = '';
  const display = loadDisplayPreferences();
  let seatCharacterId;
  let nightCardReviewId;
  let chatTarget;
  let chatFollowsRoom = true;
  let chatSending = false;
  let chatFilter = 'all';
  let chatTitle = '';
  const chatDrafts = new Map();
  const hasNewChatSound = createChatSoundTracker();
  let mediaByMember = new Map();
  let voiceDeafened = false;
  const seatTiles = new Map();
  let squareSpectators;
  let pointingBoard;
  let selectedNpcId;
  const copyStatus = notice('room-copy-status');
  const seatingFeedback = notice('seating-feedback');
  const settingsSeatFeedback = notice();
  const travellerStatus = notice();
  const reminderStatus = notice();
  const npcStatus = notice();
  const nightInviteStatus = notice();
  const roomActionProgress = notice('room-action-progress');
  const disabledForRoomAction = new WeakSet();
  const reminderDialog = h('dialog', { class: 'panel reminder-dialog', 'aria-labelledby': 'reminder-dialog-heading', onclose: () => {
    const tile = seatTiles.get(reminderSeatId);
    (tile?.reminderButton ?? tile?.token)?.focus({ preventScroll: true });
    reminderSeatId = undefined;
    reminderEditId = undefined;
  } });
  const connection = h('p', { class: 'fine connection', role: 'status' }, 'Connecting…');
  const heading = h('div');
  const roomMeta = h('div', { class: 'room-meta' });
  const timerValue = h('span', { class: 'timer-value' }, '--:--');
  const timer = h('span', { class: 'timer timer-idle', role: 'timer', 'aria-label': 'Discussion timer' }, timerValue);
  const timerSignal = h('span', { class: 'sr-only', role: 'status' });
  let observedTimer;
  let timerWasCounting = false;
  const settingsToggle = actionButton('Settings', () => {
    settingsSeatFeedback.textContent = '';
    settingsDialog.showModal();
  }, {
    class: 'button small room-settings-toggle', 'aria-haspopup': 'dialog', hidden: true,
  });
  function closeSettings() {
    settingsDialog.close();
    settingsToggle.focus({ preventScroll: true });
  }
  function returnToSettings(button) {
    if (stopped || !settingsDialog.isConnected) return;
    if (!settingsDialog.open) settingsDialog.showModal();
    button.focus({ preventScroll: true });
  }
  const displaySettingsButton = actionButton('Display settings', () => {
    closeSettings();
    openDisplay();
  }, { 'aria-haspopup': 'dialog', autofocus: true });
  const voiceSettingsButton = actionButton('Voice settings', () => {
    closeSettings();
    voice.openSettings();
  }, { 'aria-haspopup': 'dialog' });
  const shortcutsButton = actionButton('Keyboard shortcuts', () => {
    closeSettings();
    renderShortcuts();
    shortcutsDialog.showModal();
  }, { 'aria-haspopup': 'dialog' });
  const referenceToggle = actionButton('', () => {
    display.reference = !display.reference;
    saveDisplay();
    applyDisplay();
    closeSettings();
  }, { class: 'button small drawer-toggle', 'aria-controls': 'room-reference' });
  const vacateSeatButton = roomActionButton('Vacate seat', async () => {
    if (handoffPhase()) {
      closeSettings();
      vacateOwnSeat();
    } else if (await vacateOwnSeat(settingsSeatFeedback) && settingsDialog.open) {
      closeSettings();
    }
  }, { hidden: true, 'data-disabled-during-vote': 'Seats can be vacated after the vote.' });
  const usersButton = actionButton('Room members', () => {
    closeSettings();
    usersDrawer.open();
  }, { 'aria-haspopup': 'dialog', hidden: true });
  const settingsDialog = h('dialog', { class: 'panel room-settings-dialog', 'aria-labelledby': 'room-settings-heading' },
    h('div', { class: 'section-head' }, h('h2', { id: 'room-settings-heading' }, 'Settings'),
      actionButton('Close', closeSettings)),
    h('div', { class: 'room-settings-actions' },
      displaySettingsButton, voiceSettingsButton, shortcutsButton, referenceToggle, vacateSeatButton, usersButton),
    settingsSeatFeedback);
  const shortcutList = h('dl', { class: 'room-shortcut-list' });
  const shortcutHint = h('p', { class: 'fine room-shortcut-hint' },
    'Change your keys in Voice settings → Shortcuts and sounds.');
  const shortcutsDialog = h('dialog', { class: 'panel room-settings-dialog room-shortcuts-dialog',
    'aria-labelledby': 'room-shortcuts-heading', oncancel(event) {
      event.preventDefault();
      closeShortcuts();
    } },
  h('div', { class: 'section-head' }, h('h2', { id: 'room-shortcuts-heading' }, 'Keyboard shortcuts'),
    actionButton('Back', closeShortcuts, { autofocus: true })),
  shortcutList, shortcutHint);
  const header = h('div', { class: 'room-header' }, heading, h('div', { class: 'room-status' }, roomMeta, timer),
    h('div', { class: 'room-header-actions' },
      copyStatus,
      h('div', { class: 'room-invite invite' },
        h('span', { class: 'room-code' }, h('span', { class: 'fine' }, 'ROOM CODE'), h('strong', {}, code)),
        actionButton('Copy code', () => copyRoomText(code, 'Room code')),
        actionButton('Copy invite', () => copyRoomText(invite, 'Invite link'))),
      settingsToggle));
  const tabs = h('nav', { class: 'room-tabs', 'aria-label': 'Room views' });
  const ballotNoticeSignal = h('p', { class: 'sr-only', role: 'status' });
  const ballotNoticeStage = h('strong');
  const ballotNoticeTitle = h('span');
  const openBallot = mainButton('Go to vote', () => {
    showTab('square');
    if (squareVote && !squareVote.hub.hidden) squareVote.hub.focus();
  });
  const ballotNotice = h('div', { class: 'room-ballot-notice', hidden: true },
    h('p', {}, ballotNoticeStage, ' · ', ballotNoticeTitle), openBallot);
  const promptSignal = h('p', { class: 'sr-only', role: 'status' });
  const dawnSignal = h('p', { class: 'sr-only', role: 'status' });
  const storytellerOffer = h('section', { class: 'panel storyteller-offer', hidden: true,
    'aria-label': 'Co-Storyteller invitation' });
  const confirmDialog = h('dialog', { class: 'panel reminder-dialog', 'aria-labelledby': 'room-confirm-heading' });
  const displayDialog = h('dialog', { class: 'panel reminder-dialog display-settings-dialog', 'aria-labelledby': 'display-settings-heading',
    oncancel(event) {
      event.preventDefault();
      closeDisplay();
    } });
  const npcDialog = h('dialog', { class: 'panel reminder-dialog', 'aria-labelledby': 'npc-dialog-heading' });
  const seatNoteDialog = h('dialog', { class: 'panel reminder-dialog', 'aria-labelledby': 'seat-note-heading' });
  const seatCharacterDialog = h('dialog', { class: 'panel reminder-dialog seat-character-picker',
    'aria-labelledby': 'seat-character-heading', onclose: () => {
      const tile = seatTiles.get(seatCharacterId);
      (tile?.characterButton ?? tile?.noteButton)?.focus({ preventScroll: true });
      seatCharacterId = undefined;
    } });
  const nightCardDialog = h('dialog', { class: 'panel reminder-dialog', 'aria-labelledby': 'night-card-heading',
    onclose: () => { if (!nightCardDialog.open) nightCardDialog.replaceChildren(); } });
  const nightCardReview = h('dialog', { class: 'panel reminder-dialog night-card-review',
    'aria-labelledby': 'night-card-review-heading',
    onclose() {
      if (nightCardReview.open) return;
      document.getElementById('review-night-card-' + nightCardReviewId)?.focus({ preventScroll: true });
      nightCardReviewId = undefined;
      nightCardReview.replaceChildren();
    },
  });
  const revealDialog = h('dialog', { class: 'panel reminder-dialog', 'aria-labelledby': 'reveal-heading' });
  const playerPromptArea = h('section', { class: 'stack', 'aria-label': 'Private night prompts', hidden: true });
  const wraithControls = h('div', { class: 'actions wraith-eye-controls', role: 'group', 'aria-label': 'Eye position' });
  const wraithRisk = h('p', { class: 'fine wraith-risk', id: 'wraith-spotting-risk' },
    'An awake player may spot you while your eyes are open.');
  const wraithStatus = h('p', { class: 'fine wraith-night-status', role: 'status' });
  const wraithObservations = h('div', { role: 'log', 'aria-label': 'Observed night activity' });
  const wraithNightArea = h('section', { class: 'panel wraith-night', 'aria-labelledby': 'wraith-night-heading', hidden: true },
    h('h2', { id: 'wraith-night-heading' }, 'Wraith'),
    wraithControls, wraithRisk, wraithStatus, wraithObservations);
  const content = h('div', { class: 'room-view', id: 'room-view' });
  const reminderInput = new AbortController();
  let scriptTitleFrame;
  const seatLayout = new ResizeObserver(entries => {
    spaceSeatReminders(entries[0].target);
    pointingBoard?.drawArrows();
    scheduleScriptTitleFit();
  });
  window.addEventListener('resize', scheduleScriptTitleFit, { signal: reminderInput.signal });
  const boardPane = h('section', { class: 'room-board stack', 'aria-label': 'Game board', tabindex: 0 },
    playerPromptArea, wraithNightArea, content);
  const chatHeading = h('h2', { id: 'room-chat-heading' }, 'Chat');
  const chatSortCurrent = h('span', { class: 'fine chat-sort-current', id: 'chat-sort-current' });
  const chatSortButton = actionButton('Sort…', null, { popovertarget: 'chat-sort-options', 'aria-describedby': chatSortCurrent.id });
  const chatSortOptions = h('div', { class: 'chat-sort-options', id: 'chat-sort-options', popover: 'auto',
    role: 'group', 'aria-label': 'Filter messages' });
  const chatSort = h('div', { class: 'chat-sort actions' }, chatSortButton, chatSortCurrent, chatSortOptions);
  const chatTools = h('div', { class: 'actions chat-tools' });
  const destinationLabel = h('p', { class: 'fine chat-destination sr-only', id: 'chat-destination' });
  const messages = h('ol', { id: 'chat-messages', class: 'messages', 'aria-labelledby': 'room-chat-heading', tabindex: 0 });
  const recipient = select('recipient', [], '', {
    onchange: () => chooseChatRecipient(recipient.value),
  });
  const message = h('textarea', { name: 'message', maxlength: 1000, rows: 2, 'aria-label': 'Message', required: true,
    'aria-describedby': 'chat-destination',
    onkeydown: event => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      if (!event.repeat && !send.disabled && message.value.trim()) chatForm.requestSubmit();
    } });
  const send = h('button', { class: 'button primary small', type: 'submit', disabled: true }, 'Send');
  const chatStatus = notice();
  const chatForm = h('form', { class: 'chat-form', onsubmit: async event => {
    event.preventDefault();
    const draft = message.value;
    const target = chatTarget;
    const gameId = room.gameId;
    if (!target) return;
    if (!(await act('chat', { text: draft, ...chatDestination() }, chatStatus)) || room.gameId !== gameId) return;
    if (chatDrafts.get(target) === draft) chatDrafts.delete(target);
    if (chatTarget === target && message.value === draft) message.value = '';
  } }, field('Send to', recipient), destinationLabel, message, send, chatStatus);
  const side = h('aside', { class: 'panel chat', 'aria-labelledby': 'room-chat-heading' },
    h('div', { class: 'section-head' }, chatHeading, chatTools), chatSort, messages, chatForm);
  const voice = createVoicePanel({
    endpoint, act, onVoteShortcutChange: refreshVoteHand,
    onSettingsDismiss: () => returnToSettings(voiceSettingsButton),
    onMediaChange: media => {
      mediaByMember = media;
      updateSeatMedia();
    },
    onDeafenChange: deafened => {
      voiceDeafened = deafened;
      updateSeatDeafen();
    },
  });
  const communications = h('section', { id: 'room-communications', class: 'room-comms stack', 'aria-label': 'Voice and chat', tabindex: -1, hidden: true }, voice.element, side);
  const reference = h('aside', { id: 'room-reference', class: 'room-reference stack', 'aria-label': 'Script and night reference', tabindex: -1, hidden: true });
  const panelScrollbars = new ResizeObserver(entries => {
    for (const { target } of entries) {
      target.style.setProperty('--room-panel-scrollbar', (target.offsetWidth - target.clientWidth) + 'px');
    }
  });
  const fingerprints = new Map();
  const pinnedCharacters = new Set();

  const host = () => room.you.kind === 'host';
  const torInPlay = () => room.activeNpcs?.some(role => role.id === 'tor') ?? false;
  const person = id => room.members.find(member => member.id === id);
  const roleFor = id => room.script.roles.find(role => role.id === id) ?? room.travellerRoles?.find(role => role.id === id)
    ?? room.activeNpcs?.find(role => role.id === id);
  function reminderRoles() {
    const scripted = room.travellerRoles
      ? [...room.script.roles.filter(role => role.team !== 'traveller'), ...room.travellerRoles] : room.script.roles;
    return [...scripted, ...(room.activeNpcs ?? []).filter(role => !scripted.some(entry => entry.id === role.id))];
  }
  const historicalName = (id, savedName) => id === storytellerNomineeId
    ? 'Storyteller' : person(id)?.name ?? savedName ?? 'Former player';
  const nameOf = id => historicalName(id);
  const players = () => room.seats.map(person);
  const occupiedPlayers = () => players().filter(player => !player.vacant);
  const roomSeatSlots = () => room.seatSlots ?? room.seats.map(playerId => ({ id: playerId, playerId }));
  const plannedCoreSeatCount = () => roomSeatSlots().length - players().filter(player => player.traveller).length;
  const bagDraftScope = () => JSON.stringify([room.gameId, room.you.id, room.script]);

  function persistBagDraft() {
    try {
      if (bagDraft.some(Boolean)) {
        sessionStorage.setItem(bagStorageKey, JSON.stringify({
          scope: bagDraftScope(),
          roleIds: bagDraft,
        }));
      } else sessionStorage.removeItem(bagStorageKey);
    } catch { /* The selection is still available in this tab. */ }
  }

  function setBagDraft(roleIds) {
    bagDraft.splice(0, bagDraft.length, ...roleIds.slice(0, lobbySeatLimit).map(id => typeof id === 'string' ? id : ''));
  }

  function restoreBagDraft() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(bagStorageKey));
      if (saved?.scope === bagDraftScope() && Array.isArray(saved.roleIds)) {
        setBagDraft(saved.roleIds);
        if (Object.hasOwn(saved, 'shownRoleIds')) persistBagDraft();
      }
    } catch { /* Browser storage is optional. */ }
  }

  function clearBagDraft() {
    bagDraft.length = 0;
    persistBagDraft();
  }
  const canEditLobbySeats = () => host() && room.phase === 'lobby';
  const handoffPhase = () => room.phase === 'day' || room.phase === 'night';
  const voteInProgress = () => Boolean(room.nomination || room.pointingVote);
  const usersDrawer = createUsersDrawer({ endpoint, getRoom: () => room, act, confirm: confirmAction,
    getVolume: voice.memberVolume, setVolume: voice.setMemberVolume,
    restoreFocus: () => settingsToggle.focus({ preventScroll: true }) });

  const roomLayout = h('div', { class: 'room-layout' }, boardPane, communications, reference);
  root.replaceChildren(header, connection, roomActionProgress, promptSignal, dawnSignal, timerSignal, storytellerOffer,
    h('div', { class: 'room-navigation' }, tabs), ballotNoticeSignal, ballotNotice, roomLayout,
    reminderDialog, revealDialog, confirmDialog, displayDialog, npcDialog, seatNoteDialog, seatCharacterDialog, nightCardDialog,
    nightCardReview, settingsDialog, shortcutsDialog, usersDrawer.element);
  panelScrollbars.observe(boardPane);
  panelScrollbars.observe(communications);

  function saveDisplay() {
    try { localStorage.setItem(displayKey, JSON.stringify(display)); } catch { /* Browser storage is optional. */ }
  }

  function applyDisplay() {
    voice.setRoomNameScrolling(display.scrollRoomNames);
    roomLayout.toggleAttribute('data-reference-collapsed', display.reference);
    content.toggleAttribute('data-token-only', !display.tiles);
    content.toggleAttribute('data-reminder-unstacked', display.stacking === 'never' || display.stacking === 'auto' && !display.tiles);
    for (const [name, value] of Object.entries({ camera: display.camera, character: display.character, reminder: display.reminder })) {
      content.style.setProperty('--' + name + '-scale', value);
    }
    referenceToggle.textContent = display.reference ? 'Show character sheet' : 'Hide character sheet';
    referenceToggle.setAttribute('aria-expanded', String(!display.reference));
    const board = content.querySelector('.town-board');
    if (board) spaceSeatReminders(board);
  }

  function openDisplay() {
    const stacking = select('stacking', [['always', 'Always'], ['auto', 'Auto'], ['never', 'Never']], display.stacking);
    const sizes = ['camera', 'character', 'reminder'].map(name => [name, select(name,
      [['0.8', 'Small'], ['1', 'Standard'], ['1.08', 'Large']], String(display[name]))]);
    const tiles = h('input', { type: 'checkbox', checked: display.tiles });
    const scrollRoomNames = select('scrollRoomNames',
      [['auto', 'Follow system motion preference'], ['always', 'On'], ['never', 'Off']], display.scrollRoomNames);
    const duplicates = h('input', { type: 'checkbox', checked: display.duplicates });
    const form = h('form', { class: 'stack', onsubmit: event => {
      event.preventDefault();
      display.stacking = stacking.value;
      for (const [name, control] of sizes) display[name] = Number(control.value);
      Object.assign(display, { tiles: tiles.checked, duplicates: duplicates.checked, scrollRoomNames: scrollRoomNames.value });
      saveDisplay();
      applyDisplay();
      closeDisplay();
    } }, field('Reminder stacking', stacking),
    h('p', { class: 'fine' }, 'Auto stacks reminders when camera tiles are shown. Long rows stay within the board.'),
    ...sizes.map(([name, control]) => field(name[0].toUpperCase() + name.slice(1) + ' size', control)),
    h('label', { class: 'check' }, tiles, 'Show camera tiles'),
    field('Room name scrolling', scrollRoomNames),
    h('label', { class: 'check' }, duplicates, 'Allow duplicate presets in my private notes'));
    form.id = 'display-settings-form';
    displayDialog.replaceChildren(h('div', { class: 'section-head settings-dialog-heading' },
      h('h2', { id: 'display-settings-heading' }, 'Display settings'),
      h('div', { class: 'actions' },
        actionButton('Cancel', closeDisplay),
        h('button', { type: 'submit', form: form.id, class: 'button primary small' }, 'Save display settings'))), form);
    displayDialog.showModal();
  }

  function closeDisplay() {
    displayDialog.close();
    returnToSettings(displaySettingsButton);
  }

  function renderShortcuts() {
    const row = (label, ...keys) => h('div', {}, h('dt', {}, label), h('dd', {}, keys));
    const spectator = room.you.kind === 'spectator';
    const { key: talkKey, enabled: talkEnabled } = voice.pushToTalkShortcut();
    shortcutList.replaceChildren(
      ...(room.you.kind === 'player' ? [row('Raise or lower voting hand', h('kbd', {}, voice.voteShortcutLabel()))] : []),
      ...(!spectator ? [row('Hold to talk', h('kbd', {}, talkKey), !talkEnabled && h('span', { class: 'fine' }, 'Off'))] : []),
      row('Send chat message', h('kbd', {}, 'Enter')),
      row('New line in chat', h('kbd', {}, 'Shift'), ' + ', h('kbd', {}, 'Enter')));
    shortcutHint.hidden = spectator;
  }

  function closeShortcuts() {
    shortcutsDialog.close();
    returnToSettings(shortcutsButton);
  }

  applyDisplay();

  function confirmAction(question, label, run, details) {
    const feedback = notice('confirmation-feedback');
    const confirmButton = roomActionPrimary(label, async () => {
      if (await run(feedback) && confirmDialog.open && confirmButton.isConnected) confirmDialog.close();
    });
    confirmDialog.replaceChildren(h('h2', { id: 'room-confirm-heading' }, question),
      ...(details == null ? [] : [details]),
      h('div', { class: 'actions' },
        actionButton('Cancel', () => confirmDialog.close(), { autofocus: true }),
        confirmButton),
      feedback);
    if (roomActionPending) syncRoomActionControls();
    confirmDialog.showModal();
  }

  function changed(key, values, render) {
    const fingerprint = JSON.stringify(values);
    if (fingerprints.get(key) === fingerprint) return;
    render();
    fingerprints.set(key, fingerprint);
  }

  function voteClockTime(voteClock = room?.nomination?.clock, timestamp = performance.now()) {
    if (voteClock?.pausedAt !== undefined) return voteClock.pausedAt;
    return voteClockEpoch === undefined ? Date.now() : voteClockEpoch + timestamp;
  }

  function voteSweepAngle(startAngle, elapsed, duration) {
    return startAngle + 360 * Math.min(1, Math.max(0, elapsed / duration));
  }

  function animateVoteHand(timestamp) {
    voteFrame = undefined;
    if (!activeVoteDial || stopped) return;
    const { hand, clock: ballotClock, startAngle, duration } = activeVoteDial;
    if (ballotClock.pausedAt !== undefined) return;
    const elapsed = voteClockTime(ballotClock, timestamp) - ballotClock.startsAt;
    hand.style.setProperty('--vote-sweep-angle', voteSweepAngle(startAngle, elapsed, duration) + 'deg');
    if (elapsed < duration) voteFrame = requestAnimationFrame(animateVoteHand);
  }

  function clock() {
    pointingBoard?.tick();
    updateRiotCountdown();
    if (room?.nomination?.stage === 'voting' && currentTab === 'square' && squareVote) {
      const seconds = Math.ceil((room.nomination.clock.startsAt - voteClockTime()) / 1000);
      const label = room.nomination.clock.pausedAt !== undefined ? 'Paused' : seconds > 0 ? String(seconds) : '';
      if (squareVote.countdown.textContent !== label) squareVote.countdown.textContent = label;
      refreshVoteHand();
    }
    const endsAt = room?.timerEndsAt;
    let display = '--:--';
    let expired = false;
    if (endsAt) {
      const now = timerClockEpoch === undefined ? Date.now() : timerClockEpoch + performance.now();
      const remaining = Math.max(0, Math.ceil((Date.parse(endsAt) - now) / 1000));
      expired = remaining === 0;
      display = expired ? 'Time up' : String(Math.floor(remaining / 60)).padStart(2, '0') + ':' + String(remaining % 60).padStart(2, '0');
    }
    if (expired && observedTimer === endsAt && timerWasCounting) {
      timerSignal.textContent = 'Discussion time is up.';
      voice.timerElapsed();
    }
    if (!expired) timerSignal.textContent = '';
    observedTimer = endsAt;
    timerWasCounting = Boolean(endsAt && !expired);
    if (timerValue.textContent === display) return;
    timerValue.textContent = display;
    timer.classList.toggle('timer-idle', !endsAt);
    timer.classList.toggle('timer-expired', expired);
  }

  function endSession(text, { roomClosed = false } = {}) {
    stopped = true;
    cancelAnimationFrame(voteFrame);
    if (scriptTitleFrame !== undefined) cancelAnimationFrame(scriptTitleFrame);
    pausePresence();
    window.removeEventListener('pagehide', pausePresence);
    window.removeEventListener('pageshow', resumePresence);
    document.removeEventListener('keydown', toggleVoteWithShortcut);
    reminderInput.abort();
    voice.close();
    usersDrawer.close();
    if (settingsDialog.open) settingsDialog.close();
    if (shortcutsDialog.open) shortcutsDialog.close();
    if (displayDialog.open) displayDialog.close();
    if (reminderDialog.open) reminderDialog.close();
    if (revealDialog.open) revealDialog.close();
    if (confirmDialog.open) confirmDialog.close();
    if (npcDialog.open) npcDialog.close();
    if (seatNoteDialog.open) seatNoteDialog.close();
    if (seatCharacterDialog.open) seatCharacterDialog.close();
    if (nightCardDialog.open) nightCardDialog.close();
    if (nightCardReview.open) nightCardReview.close();
    nightCardReview.replaceChildren();
    if (roomClosed) {
      forgetRoomNotes(code);
      clearBagDraft();
    }
    seatNotes = null;
    seatLayout.disconnect();
    panelScrollbars.disconnect();
    clearInterval(interval);
    forgetRoom(code);
    mastheadRoomName.hidden = true;
    document.title = 'Room unavailable · Clocktower Rooms';
    root.replaceChildren(entryCard('ROOM SESSION', h('h1', {}, 'Room unavailable'),
      h('p', { class: 'lede' }, text),
      h('a', { class: 'button primary', href: invitePath }, 'Back to invitation')));
  }

  function pausePresence() {
    roomPageOpen = false;
    clearTimeout(refreshTimer);
    presence?.abort();
    presence = undefined;
    presenceConnected = false;
  }

  function resumePresence() {
    roomPageOpen = true;
    openPresence();
    scheduleRefresh(0);
  }

  function openPresence() {
    if (!roomPageOpen || presence || stopped || !room) return;
    presence = new AbortController();
    void maintainPresence(presence);
  }

  async function maintainPresence(controller) {
    const { signal } = controller;
    while (!signal.aborted) {
      try {
        const response = await fetch(endpoint + '/presence?since=' + room.revision, { credentials: 'same-origin', signal, cache: 'no-store' });
        if (!response.ok) {
          await response.body?.cancel();
          if ([401, 403, 404].includes(response.status)) break;
        } else if (response.body && !signal.aborted && response.headers.get('content-type')?.startsWith('text/event-stream')) {
          presenceConnected = true;
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          let partial = '';
          while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            const lines = (partial + value).split('\n');
            partial = lines.pop();
            for (const line of lines) {
              if (!line.startsWith('data: ')) continue;
              const revision = Number(line.slice('data: '.length));
              if (Number.isSafeInteger(revision) && revision > Math.max(room.revision, hintedRevision)) {
                hintedRevision = revision;
                scheduleRefresh(0);
              }
            }
          }
        } else await response.body?.cancel();
      } catch { /* A disconnected stream can reopen during the room's reconnect window. */ }
      if (presence === controller) presenceConnected = false;
      if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (presence === controller) {
      presence = undefined;
      presenceConnected = false;
    }
  }

  function scheduleRefresh(delay) {
    clearTimeout(refreshTimer);
    if (!stopped && roomPageOpen && !refreshing) refreshTimer = setTimeout(refresh, delay);
  }

  async function refresh() {
    if (stopped || !roomPageOpen || refreshing) return;
    refreshing = true;
    const hintAtStart = hintedRevision;
    try {
      const signal = AbortSignal.timeout(8_000);
      const since = room ? '?since=' + room.revision + '&presence=' + Number(presenceConnected) : '';
      const state = await api(endpoint + since, { signal });
      if (stopped || !roomPageOpen) return;
      if (!room) rememberRoom(state.room);
      if (state && (!room || state.room.revision > room.revision)) update(state.room);
      if (connection.textContent !== 'Connected') {
        connection.classList.add('sr-only');
        connection.textContent = 'Connected';
      }
    } catch (error) {
      if (!room && !wasRemembered && error.status === 401) {
        stopped = true;
        clearInterval(interval);
        location.replace(invitePath);
        return;
      }
      if (error.status === 401 || error.status === 403 || error.status === 404) {
        return endSession(error.message, { roomClosed: error.status === 404 });
      }
      if (connection.textContent !== 'Reconnecting…') {
        connection.classList.remove('sr-only');
        connection.textContent = 'Reconnecting…';
      }
    } finally {
      refreshing = false;
      const newerHint = hintedRevision > Math.max(hintAtStart, room?.revision ?? 0);
      scheduleRefresh(newerHint ? 0 : room?.nomination?.clock ? 400 : 1250);
    }
  }

  async function requestAction(type, fields) {
    const { room: next } = await api(endpoint + '/action', { method: 'POST',
      body: { type, ...fields }, signal: AbortSignal.timeout(8_000) });
    if (stopped) return false;
    if (['script', 'reset', 'clearGrimoire'].includes(type)) clearBagDraft();
    if (type === 'script') {
      const preset = content.querySelector('#installed-preset');
      if (preset) preset.value = '';
    }
    if (!room || next.revision > room.revision) update(next);
    return true;
  }

  function syncRoomActionControls() {
    const ballotActive = Boolean(room && voteInProgress());
    for (const control of root.querySelectorAll('[data-room-action]')) {
      if (control.dataset.disabledDuringVote) {
        control.disabled = roomActionPending || ballotActive;
        if (ballotActive) control.title = control.dataset.disabledDuringVote;
        else control.removeAttribute('title');
      } else if (roomActionPending && !control.disabled) {
        disabledForRoomAction.add(control);
        control.disabled = true;
      } else if (!roomActionPending && disabledForRoomAction.delete(control)) {
        control.disabled = false;
      }
    }
  }

  function beginRoomAction(feedback, progress = 'Saving room change…') {
    if (stopped) return false;
    if (roomActionPending) {
      feedback.textContent = 'Wait for the current room change to finish, then try again.';
      return false;
    }
    roomActionPending = true;
    roomActionProgress.textContent = progress;
    syncRoomActionControls();
    return true;
  }

  function finishRoomAction() {
    roomActionPending = false;
    roomActionProgress.textContent = '';
    syncRoomActionControls();
  }

  function actionError(error) {
    return error.name === 'TimeoutError'
      ? 'The request took too long. Check the current state before trying again.'
      : error.message;
  }

  async function act(type, fields, feedback, { handleError } = {}) {
    const chat = type === 'chat';
    const shared = !chat && type !== 'pauseVote';
    if (stopped || (chat && send.disabled)) return false;
    if (shared && !beginRoomAction(feedback)) return false;
    if (chat) {
      chatSending = true;
      send.disabled = true;
    }
    feedback.textContent = '';
    try {
      return await requestAction(type, fields);
    } catch (error) {
      if (!handleError || !await handleError(error)) feedback.textContent = actionError(error);
      return false;
    } finally {
      if (shared) finishRoomAction();
      if (chat) {
        chatSending = false;
        send.disabled = message.disabled;
      }
    }
  }

  function confirmScript(script, source, installed = false) {
    const feedback = notice();
    const cancel = actionButton('Cancel', () => confirmDialog.close(), { autofocus: true });
    const replace = mainButton('Replace script', async () => {
      cancel.disabled = replace.disabled = true;
      const fields = installed && script.presetId ? { presetId: script.presetId } : { script };
      const saved = await act('script', fields, feedback);
      if (!confirmDialog.open || !replace.isConnected) return;
      if (saved) confirmDialog.close();
      else {
        cancel.disabled = replace.disabled = false;
        feedback.textContent ||= 'The script could not be replaced. Try again.';
      }
    });
    confirmDialog.replaceChildren(h('h2', { id: 'room-confirm-heading' }, 'Replace the script and clear current character assignments?'),
      h('p', { class: 'fine' }, source), feedback, h('div', { class: 'actions' }, cancel, replace));
    confirmDialog.showModal();
  }

  async function copyRoomText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      copyStatus.textContent = label + ' copied.';
      copyStatus.removeAttribute('tabindex');
    } catch {
      copyStatus.textContent = 'Share this ' + label.toLowerCase() + ': ' + text;
      copyStatus.tabIndex = 0;
    }
  }

  async function closeRoom(feedback) {
    if (!beginRoomAction(feedback, 'Closing room…')) return false;
    feedback.textContent = '';
    try {
      await api(endpoint, { method: 'DELETE', signal: AbortSignal.timeout(8_000) });
      endSession('The Storyteller closed this room.', { roomClosed: true });
      return true;
    } catch (error) {
      feedback.textContent = actionError(error);
      return false;
    } finally {
      finishRoomAction();
    }
  }

  function update(next) {
    const sameGame = room?.gameId === next.gameId;
    if (nightCardReview.open && (!sameGame || room.you.id !== next.you.id || room.you.kind !== next.you.kind)) {
      nightCardReview.close();
      nightCardReview.replaceChildren();
    }
    const deadline = next.riot?.deadlineAt ?? next.timerEndsAt;
    const previousDeadline = room?.riot?.deadlineAt ?? room?.timerEndsAt;
    if (!deadline) timerClockEpoch = undefined;
    else if (!sameGame || deadline !== previousDeadline || timerClockEpoch === undefined) {
      // Anchor a new deadline once so unrelated room updates do not move the display backwards.
      timerClockEpoch = Number.isFinite(next.serverTime) ? next.serverTime - performance.now() : undefined;
    }
    const dawn = room && sameGame && next.day > room.day
      ? next.chat.findLast(entry => entry.kind === 'dawn' && entry.day === next.day)
      : undefined;
    const previousBallot = room?.nomination;
    const ballot = next.nomination;
    const newBallot = ballot && ballot.id !== previousBallot?.id;
    const previousClock = previousBallot?.clock;
    const ballotClock = ballot?.clock;
    if (!ballotClock) voteClockEpoch = undefined;
    else if (newBallot || ballotClock.startsAt !== previousClock?.startsAt || ballotClock.pausedAt !== previousClock?.pausedAt) {
      // Hand updates and counted seats share the same running clock across snapshots.
      voteClockEpoch = next.serverTime === undefined ? undefined : next.serverTime - performance.now();
    }
    if (!sameGame || next.phase !== 'night' || room?.phase !== 'night' || room.day !== next.day) {
      activeNightPlayer = undefined;
      nightDrafts.clear();
      if (nightCardDialog.open) nightCardDialog.close();
    }
    if (!sameGame || next.phase !== 'night' || room?.day !== next.day || room?.you.id !== next.you.id
      || next.you.kind !== 'player') nightChoiceDrafts.clear();
    if (next.voice?.nightChat?.id !== room?.voice?.nightChat?.id) {
      nightInviteDraft = undefined;
      nightInviteStatus.textContent = '';
    }
    if (room?.gameId !== next.gameId || room?.you.id !== next.you.id || room?.you.kind !== next.you.kind) {
      if (seatNoteDialog.open) seatNoteDialog.close();
      if (seatCharacterDialog.open) seatCharacterDialog.close();
      let storage;
      try { storage = window.localStorage; } catch { /* Optional browser storage. */ }
      seatNotes = next.you.kind === 'player' ? openSeatNotes(storage, {
        code, memberId: next.you.id, gameId: next.gameId ?? code,
      }) : null;
    }
    if (next.rolesRevealed || next.you.kind === 'spectator') {
      if (seatNoteDialog.open) seatNoteDialog.close();
      if (next.you.kind !== 'host' && reminderDialog.open) reminderDialog.close();
    }
    if (next.you.kind !== 'host' && next.revealedSeatIds?.includes(reminderSeatId) && reminderDialog.open) reminderDialog.close();
    if (seatCharacterDialog.open && (next.rolesRevealed || next.you.kind === 'spectator' || !next.seats.includes(seatCharacterId)
      || next.members.find(member => member.id === seatCharacterId)?.roleId)) seatCharacterDialog.close();
    if (room && (room.you.kind !== next.you.kind || room.ownerId !== next.ownerId)) rememberRoom(next);
    if (room?.you.kind === 'host' && next.you.kind !== 'host') {
      usersDrawer.close();
      for (const dialog of [nightCardDialog, npcDialog, revealDialog, confirmDialog]) {
        if (dialog.open) dialog.close();
      }
      if (['grim', 'votes'].includes(currentTab)) currentTab = 'square';
      if (['grim', 'votes'].includes(beforeScript)) beforeScript = 'square';
    }
    if (!sameGame) {
      chatTarget = undefined;
      chatFollowsRoom = true;
      chatFilter = 'all';
      chatDrafts.clear();
      message.value = '';
      recipient.value = '';
    } else if (recipient.value === townChat && room.chatChannelId !== next.chatChannelId
      && next.voice?.channels.some(channel => channel.kind === 'side' && channel.id === next.chatChannelId)) {
      // Entering a private room should not carry a public destination into the new composer.
      chatFollowsRoom = true;
    }
    if (next.phase !== 'lobby' || next.you.kind !== 'host') {
      selectedSeatId = targetSeatId = undefined;
      clearSeatDrag();
    } else if (selectedSeatId && !next.seatSlots?.some(slot => slot.id === selectedSeatId)) {
      selectedSeatId = targetSeatId = undefined;
    } else if (targetSeatId && !next.seatSlots?.some(slot => slot.id === targetSeatId)) {
      targetSeatId = undefined;
    }
    if (next.pointingVote?.official && next.pointingVote.id !== room?.pointingVote?.id && currentTab !== 'square') {
      currentTab = 'square';
      boardPane.scrollTop = 0;
    }
    const viewerKindChanged = room?.you.kind !== next.you.kind;
    const firstRoomView = !room;
    if (room && (!sameGame || viewerKindChanged || room.you.id !== next.you.id || room.script !== next.script
      && JSON.stringify(room.script) !== JSON.stringify(next.script))) clearBagDraft();
    room = next;
    const nightHistoryAvailable = canViewNightHistory();
    const focusRoomView = !nightHistoryAvailable && currentTab === 'night-history'
      && (content.contains(document.activeElement) || tabs.contains(document.activeElement));
    if (!sameGame || viewerKindChanged || !nightHistoryAvailable) selectedHistoryNight = undefined;
    if (!nightHistoryAvailable) {
      if (currentTab === 'night-history') {
        currentTab = 'square';
        boardPane.scrollTop = 0;
      }
      if (beforeScript === 'night-history') beforeScript = 'square';
    }
    if (viewerKindChanged && shortcutsDialog.open) renderShortcuts();
    usersDrawer.update();
    const offer = room.storytellerInvite;
    changed('storyteller-offer', [offer], () => {
      storytellerOffer.hidden = !offer;
      if (!offer) {
        storytellerOffer.replaceChildren();
        return;
      }
      const from = nameOf(offer.fromId);
      const feedback = notice('storyteller-invite-feedback');
      storytellerOffer.replaceChildren(
        h('p', { role: 'status' }, from + ' invited you to co-tell this game.'),
        h('div', { class: 'actions' },
          actionButton('Review invitation', () => confirmAction('Become a co-Storyteller?', 'Accept invitation',
            feedback => act('answerStorytellerInvite', { inviteId: offer.id, accept: true }, feedback),
            h('p', {}, 'You will see hidden characters and reminders. You can take a player seat again in the next game.')),
          { 'aria-haspopup': 'dialog' }),
          roomActionButton('Decline invitation', () => act('answerStorytellerInvite', { inviteId: offer.id, accept: false }, feedback))),
        feedback);
    });
    if (!canViewBluffs()) {
      if (currentTab === 'bluffs') {
        currentTab = 'square';
        boardPane.scrollTop = 0;
      }
      if (beforeScript === 'bluffs') beforeScript = 'square';
    }
    openPresence();
    if (room.phase !== 'lobby' || !host()) {
      if (bagDraft.length || firstRoomView) clearBagDraft();
    } else {
      if (firstRoomView) restoreBagDraft();
      const plannedSeats = plannedCoreSeatCount();
      if (bagDraft.length > plannedSeats) {
        bagDraft.length = plannedSeats;
        persistBagDraft();
      }
    }
    const storyteller = person(room.ownerId) ?? room.members.find(({ kind }) => kind === 'host');
    const gameTitle = storyteller ? storyteller.name + '’s Room' : room.name;
    const channel = room.voice?.channels.find(({ id }) => id === room.voice.channelId);
    const publicContest = room.pointingVote?.kind === 'fiddler' && !room.pointingVote.official && room.pointingVote.stage !== 'challenge';
    const title = publicContest ? 'Fiddler contest' : channel ? voiceChannelTitle(room, channel) : 'Spectating';
    changed('masthead', [gameTitle], () => {
      mastheadRoomName.textContent = gameTitle;
      mastheadRoomName.hidden = false;
      document.title = gameTitle + ' · Clocktower Rooms';
    });
    communications.hidden = false;
    reference.hidden = false;
    voice.update(room);
    drawReference();
    changed('heading', [title, room.phase, room.day, room.winner, room.you.kind, room.you.name, room.you.owner, publicContest], () => {
      heading.replaceChildren(h('h1', {}, title));
      const number = publicContest ? null : room.phase === 'day' ? room.day : room.phase === 'night' ? room.day + 1 : null;
      const phase = publicContest ? 'Public vote'
        : (results[room.winner] ?? phases[room.phase]) + (number === null ? '' : ' ' + number);
      roomMeta.replaceChildren(
        h('div', { class: 'room-identity' },
          h('span', { class: 'room-role' }, host() ? room.you.owner ? 'Storyteller' : 'Co-Storyteller' : teamLabel(room.you.kind)),
          h('span', { class: 'room-name', title: room.you.name }, room.you.name)),
        h('span', { class: 'tag room-phase phase-' + (publicContest ? 'day' : room.phase) }, phase));
    });
    updateTabs();
    const chatChannel = room.voice?.channels.find(({ id }) => id === room.chatChannelId);
    chatTitle = room.chatChannelId === 'spectators' ? 'Spectators'
      : chatChannel ? voiceChannelTitle(room, chatChannel) : room.chatChannelId === townChat ? 'Town Square' : '';
    const night = room.phase === 'night';
    const storytellerOnly = (night || room.you.kind === 'spectator') && !host();
    const nightWhispers = new Set(room.wraithWhisperPlayerIds ?? []);
    const whisperRecipients = room.members.filter(member =>
      !member.vacant && member.id !== room.you.id && (host() || member.kind !== 'spectator'))
      .map(({ id, name, kind }) => ({ id, name, disabled: storytellerOnly && kind !== 'host' && !nightWhispers.has(id) }));
    changed('recipients', [room.gameId, room.chatChannelId, room.chatAudienceKey, chatTitle, room.you.kind, night, publicContest,
      whisperRecipients], () => {
      const hint = night && nightWhispers.size ? 'Night whispers are private to the sender, recipient and room owner.'
        : storytellerOnly ? (night ? 'At night' : 'While spectating') + ', you can whisper to a Storyteller.'
        : night ? 'Night whispers have no public notice.'
          : 'The room owner can read whispers between players. During the day, other players may see who whispered.';
      recipient.title = hint;
      recipient.setAttribute('aria-description', hint);
      const selected = recipient.value;
      recipient.replaceChildren(
        h('option', { value: chooseWhisper, disabled: true, hidden: true }, 'Choose someone to whisper to'),
        ...(room.chatChannelId && room.chatChannelId !== townChat ? [h('option', { value: '' }, chatTitle || 'Current room')] : []),
        h('option', { value: townChat, disabled: room.you.kind === 'spectator' }, 'Town Square'),
        ...whisperRecipients.map(({ id, name, disabled }) => h('option', { value: id, disabled }, 'Whisper to ' + name)));
      const selectedOption = [...recipient.options].find(option => option.value === selected);
      recipient.value = chatFollowsRoom ? currentChatDestination()
        : selectedOption && (!selectedOption.disabled || selected === townChat || selected === chooseWhisper)
          ? selected : chooseWhisper;
      switchChatDraft();
      renderChat(true);
      chatTools.replaceChildren(...(host() ? [actionButton('Announce', () => openAnnouncement(), { 'aria-haspopup': 'dialog' })] : []));
    });
    renderChatFilters();
    changed('chat', [room.gameId, room.chat, chatFilter], () => renderChat(!sameGame || Boolean(dawn)));
    if (hasNewChatSound(room)) voice.chatMessageReceived();
    if (dawn) dawnSignal.textContent = dawn.fromName + '. ' + dawn.text;
    const privatePrompts = room.you.kind === 'player' && !publicContest ? room.nightPrompts || [] : [];
    const nightReplies = room.nightSignalReplies ?? [];
    const sightings = room.wraithSightings ?? [];
    const showTonight = night && room.you.kind === 'player' && room.seats.includes(room.you.id) && !publicContest;
    changed('night-prompts', [showTonight, nightDeliveryContext(room.you.id), privatePrompts, nightReplies, sightings, room.seats,
      room.members.map(({ id, name }) => [id, name])],
      () => renderPlayerPrompts(showTonight, privatePrompts, nightReplies, sightings));
    drawWraithNight(night && room.you.kind === 'player' && !publicContest ? room.wraithNight : undefined);
    drawView();
    if (nightCardReview.open) renderNightCardReview(!publicContest || host());
    if (focusRoomView) content.firstElementChild?.focus();
    if (reminderDialog.open) renderReminderDialog();
    if (npcDialog.open) renderNpcDialog();
    clock();
  }

  function canViewNightHistory() {
    return host() || (room.you.kind === 'player' && room.seats.includes(room.you.id));
  }

  function updateTabs() {
    changed('tabs', [currentTab, room.you.kind, canViewNightHistory(), canViewBluffs(),
      Boolean(room.nomination || room.pointingVote)], renderTabs);
    const ballot = room.nomination;
    const visible = currentTab !== 'square' && ['defence', 'voting'].includes(ballot?.stage);
    const stage = !visible ? '' : ballot.stage === 'defence' ? 'Defence'
      : ballot.clock?.pausedAt !== undefined ? 'Count paused' : 'Voting now';
    const title = visible ? ballotTitle(ballot) : '';
    changed('ballot-notice', [stage, title, room.you.kind], () => {
      const restoreFocus = !visible && document.activeElement === openBallot;
      ballotNotice.hidden = !visible;
      ballotNoticeStage.textContent = stage;
      ballotNoticeTitle.textContent = title;
      openBallot.textContent = room.you.kind === 'spectator' ? 'View vote' : 'Go to vote';
      const announcement = visible ? title + '. ' + stage + '.' : '';
      if (ballotNoticeSignal.textContent !== announcement) ballotNoticeSignal.textContent = announcement;
      if (restoreFocus) tabs.querySelector('button[aria-pressed="true"]')?.focus({ preventScroll: true });
    });
  }

  function renderTabs() {
    const items = [['square', 'Town Square'], ['script', 'Current Script']];
    if (host()) items.splice(1, 0, ['grim', 'Grimoire']);
    if (canViewNightHistory()) items.push(['night-history', 'Night History']);
    if (canViewBluffs()) items.push(['bluffs', 'Bluffs']);
    const selectedTab = currentTab === 'votes' ? 'grim' : currentTab;
    tabs.replaceChildren(...items.map(([id, label]) => button(label, () => showTab(id), {
      'aria-pressed': String(id === selectedTab),
      'data-active-ballot': id === 'square' && (room.nomination || room.pointingVote) && currentTab !== 'square' ? '' : null,
      'aria-description': id === 'square' && (room.nomination || room.pointingVote) ? 'Ballot in progress' : null,
    })),
      h('a', { class: 'room-jump', href: '#room-communications' }, 'Voice & chat'),
      h('a', { class: 'room-jump', href: '#room-reference' }, 'Reference'));
  }

  function showTab(id) {
    if (id === 'votes' && !host()) return;
    if (id === 'night-history' && !canViewNightHistory()) return;
    if (id === 'script' && currentTab !== 'script') beforeScript = currentTab;
    currentTab = id;
    updateTabs();
    drawReference();
    drawView();
    boardPane.scrollTop = 0;
    content.firstElementChild?.focus();
  }

  function chatDestination() {
    const selected = recipient.selectedOptions[0];
    if (!selected || selected.disabled) return {};
    if (chatFollowsRoom) return { channelId: room.chatChannelId, chatAudienceKey: room.chatAudienceKey };
    if (recipient.value === townChat) return { channelId: townChat, toTownSquare: true };
    return { to: recipient.value };
  }

  function currentChatDestination() {
    if (!room.chatChannelId) return chooseWhisper;
    return room.chatChannelId === townChat ? townChat : '';
  }

  function chooseChatRecipient(value) {
    recipient.value = value;
    chatFollowsRoom = value === '';
    switchChatDraft();
  }

  function chatPlaceholder(to, channelId) {
    if (to) return 'Write a private message…';
    if (!channelId) return recipient.value === chooseWhisper ? 'Choose someone to whisper to…' : '';
    if (channelId === townChat) return 'Write a public message…';
    if (channelId === 'spectators') return 'Write to spectators…';
    if (chatTitle === privateNightChat) return 'Write in this private night chat…';
    if (channelId.startsWith('cottage:')) {
      const ownerId = channelId.slice('cottage:'.length);
      return ownerId === room.you.id ? 'Write in your cottage…' : 'Write in ' + nameOf(ownerId) + '’s cottage…';
    }
    return 'Write in the ' + chatTitle + '…';
  }

  function switchChatDraft() {
    const { to, channelId, chatAudienceKey } = chatDestination();
    const target = to ? 'whisper:' + to : chatAudienceKey ? JSON.stringify([channelId, chatAudienceKey]) : channelId;
    const publicChatPaused = channelId === townChat && room.phase === 'night';
    const pausedMessage = host() ? 'Use Announce to message everyone at night.' : 'Public chat reopens at dawn.';
    const disabled = !target || publicChatPaused;
    if (target !== chatTarget || disabled !== message.disabled) {
      if (chatTarget && !message.disabled) {
        if (message.value) chatDrafts.set(chatTarget, message.value);
        else chatDrafts.delete(chatTarget);
      }
      chatTarget = target;
      message.value = disabled ? '' : chatDrafts.get(target) ?? '';
    }
    message.disabled = disabled;
    message.placeholder = publicChatPaused ? pausedMessage : chatPlaceholder(to, channelId);
    send.disabled = chatSending || disabled;
    destinationLabel.classList.toggle('sr-only', Boolean(target));
    if (publicChatPaused) recipient.setAttribute('aria-describedby', destinationLabel.id);
    else recipient.removeAttribute('aria-describedby');
    destinationLabel.textContent = publicChatPaused ? message.placeholder
      : target ? 'Send to: ' + (to ? person(to)?.name ?? 'Player'
        : channelId === townChat ? 'Town Square (everyone)' : chatTitle || 'Current room')
        : recipient.value === townChat ? 'Town Square is read only while spectating.' : 'Choose a recipient to send a message.';
  }

  function renderChatFilters() {
    const choices = new Map([['all', 'All chat'], [townChat, 'Town Square']]);
    for (const { id, kind, name } of room.voice?.channels ?? []) {
      if (kind === 'side') choices.set(id, name);
    }
    if (chatTitle === privateNightChat) choices.set('night-group', privateNightChat);
    else if (room.chatChannelId?.startsWith('cottage:')) {
      const ownerId = room.chatChannelId.slice('cottage:'.length);
      choices.set(room.chatChannelId, ownerId === room.you.id ? 'Your cottage' : nameOf(ownerId) + '’s cottage');
    }
    for (const { channelId, channelName } of room.chat) {
      if (channelName === privateNightChat) choices.set('night-group', privateNightChat);
      else if (channelId?.startsWith('cottage:') && !choices.has(channelId)) {
        choices.set(channelId, channelId === 'cottage:' + room.you.id ? 'Your cottage' : channelName);
      }
    }
    if (room.you.kind === 'spectator') choices.set('spectators', 'Spectators');
    choices.set('whispers', 'Whispers');
    if (!choices.has(chatFilter)) chatFilter = 'all';
    changed('chat-filters', [[...choices], chatFilter], () => {
      const focused = chatSortOptions.contains(document.activeElement) ? document.activeElement.dataset.chatFilter : null;
      const selection = choices.get(chatFilter);
      chatSortCurrent.textContent = selection;
      chatHeading.textContent = chatFilter === 'all' ? 'Chat'
        : ['whispers', 'night-group', 'spectators'].includes(chatFilter) ? selection : selection + ' messages';
      chatSortOptions.replaceChildren(...[...choices].map(([id, label]) => actionButton(label, () => {
        chatSortOptions.hidePopover();
        chatFilter = id;
        renderChatFilters();
        renderChat(true);
        chatSortButton.focus({ preventScroll: true });
      }, { 'data-chat-filter': id, 'aria-pressed': String(id === chatFilter), autofocus: id === chatFilter })));
      if (focused && chatSortOptions.matches(':popover-open')) {
        (chatSortOptions.querySelector('[data-chat-filter="' + CSS.escape(focused) + '"]')
          ?? chatSortOptions.querySelector('[autofocus]')).focus({ preventScroll: true });
      }
    });
  }

  function openAnnouncement(text = '') {
    const draft = h('textarea', { rows: 3, maxlength: 1000, required: true }, text);
    const feedback = notice();
    const form = h('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      if (await act('announce', { text: draft.value }, feedback)) confirmDialog.close();
    } }, field('Message to everyone', draft), feedback,
    h('div', { class: 'actions' }, actionButton('Cancel', () => confirmDialog.close()),
      h('button', { ...roomAction, type: 'submit', class: 'button small primary' }, 'Send announcement')));
    confirmDialog.replaceChildren(h('h2', { id: 'room-confirm-heading' }, 'Town Square announcement'), form);
    confirmDialog.showModal();
    draft.focus();
  }

  function renderChat(scrollToEnd) {
    const scrollTop = messages.scrollTop;
    const atEnd = messages.scrollHeight - scrollTop - messages.clientHeight < 80;
    const entries = room.chat.filter(entry => entry.kind === 'announcement'
      || chatFilter === 'all'
      || chatFilter === 'whispers' && entry.to
      || chatFilter === 'night-group' && entry.channelName === privateNightChat
      || entry.channelId === chatFilter && entry.channelName !== privateNightChat).map(entry => {
      if (entry.kind === 'whisper-notice') return h('li', { class: 'whisper-notice' }, h('p', {}, entry.text));
      const replyTo = entry.to === room.you.id ? entry.from : entry.to;
      const canReply = entry.to && replyTo && [...recipient.options].some(option => option.value === replyTo && !option.disabled);
      const outcome = entry.kind === 'execution' || entry.kind === 'game-result';
      return h('li', { class: outcome ? 'dawn-message game-outcome-message'
        : ['dawn', 'announcement'].includes(entry.kind) ? 'dawn-message' : entry.to ? 'direct-whisper' : null },
        h('div', { class: 'message-by' }, h('strong', {}, entry.fromName),
          entry.kind === 'announcement' && h('span', { class: 'tag message-announcement' }, 'Announcement'),
          entry.channelName && h('span', { class: 'tag' }, entry.channelName),
          entry.to && h('span', { class: 'tag message-whisper' },
            entry.to === room.you.id ? 'Whisper to you' : 'Whisper to ' + entry.toName),
          canReply && actionButton('Reply', () => {
            chooseChatRecipient(replyTo);
            message.focus();
          }, { 'aria-label': 'Whisper to ' + person(replyTo)?.name }),
          h('time', { datetime: entry.at }, new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))),
        h('p', {}, entry.text));
    });
    messages.replaceChildren(...(entries.length ? entries : [h('li', { class: 'muted' }, 'No messages yet.')]));
    messages.scrollTop = scrollToEnd || atEnd ? messages.scrollHeight : scrollTop;
  }

  function drawReference() {
    changed('reference', [room.script, room.phase, room.day, currentTab === 'script', currentTab === 'grim'], renderReference);
  }

  function characterRow(role, list) {
    const key = list + '-' + role.id;
    const ability = h('p', { id: 'reference-ability-' + key, hidden: !pinnedCharacters.has(key) },
      role.ability || 'See the Storyteller for details.');
    let preview = false;
    const toggle = button(h('span', { class: 'sheet-role-name' }, roleMarker(role), role.name), null,
      { id: 'reference-character-' + key, class: 'sheet-character-toggle',
      'aria-expanded': String(!ability.hidden), 'aria-controls': ability.id });

    function updateDisclosure() {
      const expanded = preview || pinnedCharacters.has(key);
      ability.hidden = !expanded;
      toggle.setAttribute('aria-expanded', String(expanded));
    }

    return h('li', { class: 'sheet-character', onclick: event => {
      const selection = event.detail > 0 ? document.getSelection() : null;
      if (selection?.isCollapsed === false && selection.containsNode(ability, true)) return;
      if (pinnedCharacters.has(key)) pinnedCharacters.delete(key);
      else pinnedCharacters.add(key);
      preview = false;
      updateDisclosure();
    }, onpointerenter: event => {
      if (event.pointerType !== 'mouse') return;
      preview = true;
      updateDisclosure();
    }, onpointerleave: () => {
      preview = false;
      updateDisclosure();
    } }, toggle, ability);
  }

  function renderReference() {
    const { name, roles } = room.script;
    const teams = [...new Set(roles.map(role => role.team))];
    const scriptOpen = currentTab === 'script';
    const focusedCharacter = reference.contains(document.activeElement)
      && document.activeElement.classList.contains('sheet-character-toggle') ? document.activeElement.id : null;
    const characters = h('section', { class: 'panel character-sheet' },
      h('p', { class: 'eyebrow' }, 'CHARACTER SHEET'), h('h2', { class: 'room-script-title', title: name }, name),
      h('div', { class: 'sheet-groups', tabindex: 0, 'aria-label': 'Characters on this script' },
        teams.map(team => h('section', { class: 'sheet-team team-' + team },
          h('h3', {}, teamLabel(team)),
          h('ul', { class: 'sheet-characters' }, roles.filter(role => role.team === team).map(role => characterRow(role, 'characters')))))),
      actionButton(scriptOpen ? 'Close Full Script' : 'View Full Script',
        () => showTab(scriptOpen ? beforeScript : 'script'),
        { 'aria-controls': 'room-view', 'aria-expanded': String(scriptOpen) }));
    const orders = [['firstNight', 'First night'], ['otherNight', 'Other nights']].map(([key, title]) => {
      const order = roles.filter(role => role[key] > 0).toSorted((a, b) => a[key] - b[key]);
      return h('details', { open: room.phase === 'night' && key === (room.day === 0 ? 'firstNight' : 'otherNight') }, h('summary', {}, title),
        order.length ? h('ol', { class: 'sheet-characters' }, order.map(role => characterRow(role, key))) : empty('No character steps.'));
    });
    const night = h('section', { class: 'panel night-reference' },
      h('h2', {}, 'Script night order'), orders);
    const panels = room.phase !== 'night' ? [characters, night]
      : currentTab === 'grim' ? [characters] : [night, characters];
    reference.replaceChildren(...panels);
    scheduleScriptTitleFit();
    if (focusedCharacter) document.getElementById(focusedCharacter)?.focus({ preventScroll: true });
  }

  function responseLabel(prompt) {
    if (prompt.reply) return 'Sent by player';
    if (prompt.choicesUnavailable) return 'Too few eligible seats. Remove and resend this prompt.';
    if (prompt.response === null) return 'Awaiting response';
    if (!prompt.choiceCount) return 'Acknowledged';
    return 'Selected: ' + prompt.response.map(nameOf).join(', ');
  }

  function nightDeliveryContext(playerId) {
    return { expectedGameId: room.gameId, expectedDay: room.day, expectedOccupancyId: person(playerId)?.occupancyId ?? playerId };
  }

  function nightHistory() {
    if (room.phase === 'lobby') return panel('Night History', empty('The game hasn’t started yet.'));
    const history = (room.nightHistory ?? []).filter(record => host() || room.phase !== 'night' || record.night <= room.day);
    if (host() && room.phase === 'night') {
      const snapshots = (room.nightPrompts ?? []).filter(prompt => prompt.card?.kind === 'grimoire');
      if (snapshots.length) {
        const night = room.day + 1;
        const latest = history.at(-1);
        if (latest?.night === night) history[history.length - 1] = { ...latest, snapshots };
        else history.push({ night, prompts: [], snapshots });
      }
    }
    if (!history.length) {
      return panel('Night History', empty(host() ? 'No night activity has been recorded yet.'
        : room.phase === 'night' ? 'Tonight’s prompts and replies will appear here after dawn.'
          : 'You have no night prompts or replies yet.'));
    }
    const latest = history.at(-1);
    const selected = history.find(({ night }) => night === selectedHistoryNight) ?? latest;
    const entries = h('div', {}, nightHistoryRecords(selected));
    const picker = history.length === 1 ? h('span', { class: 'fine' }, 'Night ' + selected.night)
      : h('div', { class: 'actions night-history-nights', role: 'group', 'aria-label': 'Night' },
        history.map(next => actionButton('Night ' + next.night, event => {
          const clicked = event.currentTarget;
          if (clicked.getAttribute('aria-pressed') === 'true') return;
          selectedHistoryNight = next === latest ? undefined : next.night;
          picker.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
          clicked.setAttribute('aria-pressed', 'true');
          entries.replaceChildren(...nightHistoryRecords(next));
        }, {
          id: 'night-history-night-' + next.night, 'data-history-night': next.night,
          'aria-pressed': String(next === selected),
        })));
    return h('section', { class: 'panel night-history', 'aria-labelledby': 'night-history-heading' },
      h('div', { class: 'section-head' }, h('h2', { id: 'night-history-heading' }, 'Night History'), picker), entries);
  }

  function nightHistoryRecords({ night, prompts, wakes, snapshots = [] }) {
    const current = room.phase === 'night' && room.day + 1 === night;
    const liveSnapshots = snapshots.map(prompt => h('li', {},
      h('div', { class: 'section-head' }, h('h3', {}, nightCardTitles.grimoire),
        reviewNightCardButton(prompt, 'View sent snapshot')),
      h('p', { class: 'fine' }, 'To ' + nameOf(prompt.playerId) + ' · ' + snapshotSeatCount(prompt.card)
        + ' · ' + responseLabel(prompt))));
    const records = prompts.map(prompt => {
      const title = prompt.reply ? 'Night reply' : prompt.card ? nightCardTitle(prompt.card)
        : prompt.choiceCount ? 'Night prompt' : 'Night information';
      const names = prompt.responseNames ?? prompt.response?.map(nameOf);
      const response = prompt.reply ? null : prompt.response === null ? (current ? 'Awaiting reply' : 'No reply recorded')
        : names?.length ? 'Reply · ' + names.join(', ') : 'Acknowledged';
      return h('li', {}, h('div', { class: 'section-head' }, h('h3', {}, title),
        prompt.recipientName && h('span', { class: 'fine' }, (prompt.reply ? 'From ' : 'To ') + prompt.recipientName)),
      prompt.card ? nightCardDetails(prompt.card) : h('p', { class: 'night-history-text' }, prompt.text),
      response && h('p', { class: 'fine' }, response));
    });
    const signals = liveSnapshots.length || records.length
      ? h('ol', { class: 'night-history-entries', 'aria-label': 'Night ' + night }, liveSnapshots, records)
      : empty('No prompts or replies for this night.');
    const checklist = host() && wakes?.length > 0 && h('section', { class: 'night-history-checklist',
      'aria-labelledby': 'night-history-checklist-heading' }, h('h3', { id: 'night-history-checklist-heading' }, 'Wake checklist'),
    h('ul', { class: 'plain' }, wakes.map(({ recipientName, status }) =>
      h('li', {}, recipientName, h('span', { class: 'fine' }, status === 'skipped' ? ' · Skipped' : ' · Done')))));
    return [signals, checklist].filter(Boolean);
  }

  function renderPlayerPrompts(showTonight, privatePrompts, nightReplies, sightings) {
    const pending = privatePrompts.filter(prompt => prompt.response === null);
    const pendingIds = new Set(pending.map(prompt => prompt.id));
    for (const promptId of nightChoiceDrafts.keys()) {
      if (!pendingIds.has(promptId)) nightChoiceDrafts.delete(promptId);
    }
    const pendingCount = pending.length;
    const promptHint = pendingCount ? pendingCount + (pendingCount === 1 ? ' action pending' : ' actions pending')
      : nightReplies.length ? 'Reply options available'
        : privatePrompts.length ? 'Caught up for now' : 'No action needed right now';
    const sightingText = sightings.map(({ name }) => 'You spotted ' + name + ' with their eyes open.');
    const signal = showTonight ? [promptHint + '.', ...sightingText].join(' ') : '';
    if (promptSignal.textContent !== signal) promptSignal.textContent = signal;

    const focused = playerPromptArea.contains(document.activeElement) ? document.activeElement : null;
    const openCardSummary = focused?.matches('details.night-card[open] > summary');
    const promptScroll = playerPromptArea.scrollTop;
    const lists = playerPromptArea.querySelectorAll('.night-selection-choices');
    const choiceScroll = new Map(Array.from(lists, list => [list.id, list.scrollTop]));
    const replyFeedback = playerPromptArea.querySelector('.night-reply-feedback') ?? notice('night-reply-feedback');
    const prompts = privatePrompts.toSorted((left, right) => Number(left.response !== null) - Number(right.response !== null));
    playerPromptArea.hidden = !showTonight;
    const cards = prompts.map(renderPlayerPrompt);
    if (nightReplies.length) {
      const delivery = nightDeliveryContext(room.you.id);
      const controls = nightReplies.map((label, index) =>
        roomActionButton(label, () => act('configuredNightReply', { label, ...delivery }, replyFeedback),
          { id: 'night-reply-' + index }));
      cards.splice(pendingCount, 0, panel('Night replies', h('div', { class: 'actions' }, controls), replyFeedback));
    }
    if (sightings.length) cards.unshift(h('div', { class: 'panel wraith-sightings' },
      sightingText.map(text => h('p', {}, text))));
    playerPromptArea.replaceChildren(h('div', { class: 'panel night-prompt-heading' },
      h('h2', {}, 'Tonight'), h('span', { class: 'fine' }, promptHint)), ...cards);
    playerPromptArea.scrollTop = promptScroll;
    for (const list of playerPromptArea.querySelectorAll('.night-selection-choices')) {
      list.scrollTop = choiceScroll.get(list.id) ?? 0;
    }
    const replacement = focused?.id && document.getElementById(focused.id);
    if (replacement) {
      // An acknowledged card moves below the pending cards. Keep its summary in view.
      const collapsed = openCardSummary && replacement.matches('details.night-card:not([open]) > summary');
      replacement.focus({ preventScroll: !collapsed });
    }
  }

  function renderPlayerPrompt(prompt) {
    if (prompt.reply) return panel('Your night reply', h('p', {}, prompt.text));
    if (prompt.card?.kind === 'grimoire') {
      return h('section', { class: 'panel night-card snapshot-notice' },
        h('div', {}, h('h2', {}, nightCardTitles.grimoire), h('p', { class: 'fine' },
          snapshotSeatCount(prompt.card) + (prompt.response === null ? '' : ' · Acknowledged'))),
        reviewNightCardButton(prompt, 'View snapshot'));
    }
    const promptId = 'night-prompt-' + prompt.id;
    const draft = prompt.response === null && (nightChoiceDrafts.get(prompt.id) ?? { selected: new Set(), validation: notice() });
    if (draft) nightChoiceDrafts.set(prompt.id, draft);
    const acknowledge = () => roomActionPrimary('Acknowledge', async event => {
      const control = event.currentTarget;
      const summary = control.closest('details.night-card')?.querySelector('summary');
      const keepFocus = summary && document.activeElement === control;
      // A pending action disables this button, which can clear its focus before the redraw.
      if (keepFocus) summary.focus({ preventScroll: true });
      const saved = await act('answerNightPrompt', { promptId: prompt.id, playerIds: [] }, draft.validation);
      if (!saved && keepFocus && document.activeElement?.id === summary.id) {
        document.getElementById(control.id)?.focus({ preventScroll: true });
      }
    }, { id: promptId + '-acknowledge' });
    if (prompt.card) {
      return h('details', { class: 'panel night-card', open: prompt.response === null },
        h('summary', { id: promptId + '-summary' }, nightCardTitle(prompt.card)), nightCardDetails(prompt.card),
        prompt.response !== null ? h('p', { class: 'fine' }, responseLabel(prompt))
          : [acknowledge(), draft.validation]);
    }
    if (prompt.response !== null) return panel(prompt.choiceCount ? 'Private night prompt' : 'Private night information',
      h('p', {}, prompt.text), h('p', { class: 'fine' }, prompt.choiceCount
        ? 'Selection sent · ' + prompt.response.map(nameOf).join(', ')
        : responseLabel(prompt)));
    if (!prompt.choiceCount) return panel('Private night information', h('p', {}, prompt.text), acknowledge(), draft.validation);
    if (prompt.choicesUnavailable) return panel('Private night prompt', h('p', {}, prompt.text),
      h('p', { class: 'fine' }, 'There are too few eligible seats. Wait for the Storyteller to send a new prompt.'));
    const excludedId = prompt.excludeSelf ? room.you.id : undefined;
    for (const id of draft.selected) {
      if (id === excludedId || !room.seats.includes(id)) draft.selected.delete(id);
    }
    const count = prompt.choiceCount;
    const label = count === 1 ? 'Choose one player' : 'Choose ' + count + ' players';
    const choiceLabel = 'night-selection-' + prompt.id;
    const preview = h('span', { role: 'status' });
    const updatePreview = () => { preview.textContent = draft.selected.size + ' of ' + count + ' selected'; };
    updatePreview();
    const form = h('form', { class: 'night-selection-form', onsubmit: async event => {
      event.preventDefault();
      const playerIds = new FormData(event.currentTarget).getAll('nightPlayer');
      if (playerIds.length !== count) {
        draft.validation.textContent = label + ' before sending your selection.';
        return;
      }
      if (await act('answerNightPrompt', { promptId: prompt.id, playerIds }, draft.validation)) nightChoiceDrafts.delete(prompt.id);
    } },
    h('div', { class: 'night-selection-fields' }, h('p', { class: 'fine' },
      h('span', { id: choiceLabel }, label, prompt.excludeSelf && '. You can’t choose yourself.'), ' · ', preview),
      h('div', { class: 'night-selection-choices', id: choiceLabel + '-choices', role: 'group', 'aria-labelledby': choiceLabel, tabindex: 0 },
        players().map(player => h('label', { class: 'check' },
          h('input', { type: 'checkbox', name: 'nightPlayer', id: choiceLabel + '-' + player.id,
            value: player.id, disabled: player.id === excludedId, checked: draft.selected.has(player.id), onchange: event => {
              if (event.target.checked) draft.selected.add(player.id);
              else draft.selected.delete(player.id);
              draft.validation.textContent = '';
              updatePreview();
            } }), player.name, player.id === excludedId && ' (you)')))),
    h('div', { class: 'actions' }, h('button', { ...roomAction, type: 'submit', id: choiceLabel + '-send', class: 'button small primary' },
      'Send selection'), draft.validation));
    return h('section', { class: 'panel player-night-selection' }, h('h2', {}, 'Private night prompt'),
      h('p', { class: 'night-selection-instructions' }, prompt.text), form);
  }

  function reviewNightCardButton(prompt, label) {
    return actionButton(label, () => {
      nightCardReviewId = prompt.id;
      fingerprints.delete('night-card-review');
      if (!renderNightCardReview()) return;
      nightCardReview.showModal();
      nightCardReview.scrollTop = 0;
    }, { id: 'review-night-card-' + prompt.id, 'aria-haspopup': 'dialog' });
  }

  function renderNightCardReview(available = true) {
    const prompt = available && room.nightPrompts?.find(({ id }) => id === nightCardReviewId);
    if (!prompt?.card) {
      if (nightCardReview.open) nightCardReview.close();
      nightCardReview.replaceChildren();
      return false;
    }
    changed('night-card-review', [prompt, room.you.kind], () => {
      const card = prompt.card;
      const snapshot = card.kind === 'grimoire';
      const mayAcknowledge = !host() && prompt.response === null;
      const heading = nightCardTitle(card) + (host() ? ' for ' + nameOf(prompt.playerId) : '');
      const feedback = notice();
      const acknowledge = mayAcknowledge && roomActionPrimary('Acknowledge',
        () => act('answerNightPrompt', { promptId: prompt.id, playerIds: [] }, feedback));
      const close = actionButton('Close', () => nightCardReview.close(), { autofocus: true });
      const scrollTop = nightCardReview.scrollTop;
      const hadFocus = nightCardReview.contains(document.activeElement);
      nightCardReview.classList.toggle('night-card-snapshot', snapshot);
      nightCardReview.replaceChildren(
        h('h2', { id: 'night-card-review-heading' }, heading),
        snapshot && h('p', { class: 'fine' }, snapshotSeatCount(card)),
        nightCardDetails(card),
        h('footer', { class: 'night-card-dialog-footer' }, feedback,
          h('div', { class: 'actions' }, acknowledge, close,
            !mayAcknowledge && h('span', { class: 'fine', role: 'status' }, responseLabel(prompt)))));
      nightCardReview.scrollTop = scrollTop;
      if (hadFocus) close.focus({ preventScroll: true });
    });
    return true;
  }

  function drawWraithNight(wraith) {
    wraithNightArea.hidden = !wraith;
    wraithRisk.hidden = !wraith?.enabled;
    changed('wraith-eyes', [wraith?.enabled, wraith?.mode], () => {
      const focused = wraithControls.contains(document.activeElement) ? document.activeElement.id : '';
      wraithNightArea.querySelector('.wraith-feedback')?.remove();
      const feedback = notice('wraith-feedback');
      const controls = wraith ? Object.entries(wraithEyeLabels).map(([mode, label]) =>
        roomActionButton(label, () => {
          if (mode !== wraith.mode) void act('setWraithEyes', { mode }, feedback);
        }, { id: 'wraith-eyes-' + mode, 'aria-pressed': String(mode === wraith.mode), disabled: !wraith.enabled,
          'aria-describedby': mode === 'open' ? wraithRisk.id : null })) : [];
      wraithControls.replaceChildren(...controls);
      wraithControls.after(feedback);
      wraithStatus.textContent = !wraith ? '' : wraith.enabled ? wraithEyeStatus[wraith.mode] : 'Your ability is unavailable right now.';
      if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
    });
    const observations = wraith?.observations ?? [];
    const names = wraith && room.members.map(({ id, name }) => [id, name]);
    changed('wraith-observations', [observations, names], () => {
      if (!wraith) wraithObservations.replaceChildren();
      else wraithObservations.replaceChildren(observations.length
        ? h('ul', { class: 'plain wraith-observations' }, observations.toReversed().map(renderWraithObservation))
        : h('p', { class: 'fine' }, 'Nothing observed yet.'));
    });
  }

  function renderWraithObservation({ kind, playerId, text, card, playerIds }) {
    const player = nameOf(playerId);
    const title = kind === 'wake' ? 'Night activity · ' + player
      : kind === 'prompt' ? 'Night prompt for ' + player
      : kind === 'card' ? nightCardTitle(card) + ' for ' + player
      : 'Night reply from ' + player;
    return h('li', {}, h('strong', {}, title),
      card && nightCardDetails(card),
      text && h('p', {}, text),
      playerIds?.length > 0 && h('p', {}, 'Selected ' + playerIds.map(nameOf).join(', ')));
  }

  function drawView(force = false) {
    if (draggedSeat) {
      const slots = roomSeatSlots();
      const sameSeats = slots.length === draggedSeat.slots.length
        && slots.every((slot, index) => {
          const previous = draggedSeat.slots[index];
          return slot.id === previous.id && slot.playerId === previous.playerId;
        });
      // Keep the browser's drag source and destinations attached when other room data changes.
      if (canEditLobbySeats() && currentTab === 'square' && room.gameId === draggedSeat.gameId && sameSeats) return;
      clearSeatDrag();
      if (canEditLobbySeats() && currentTab === 'square') {
        seatingFeedback.textContent = 'Seating changed while you were dragging. Drag the seat again.';
      }
    }
    if (force) fingerprints.delete('view');
    const members = currentTab === 'square'
      ? room.members.filter(member => member.kind !== 'spectator' || member.id === room.you.id)
        .map(({ deadVote, ...member }) => member)
      : room.members;
    const common = [currentTab, room.gameId, room.phase, room.day, room.ownerId, room.you.seatEligible,
      currentTab === 'square' ? room.you.id : room.you,
      members, room.seats, room.script, room.travellerRoles, room.activeNpcs, room.fiddlerEnabled, room.roleDraft];
    const specific = currentTab === 'grim' ? [room.reminders, room.nightOrder, room.nightMilestones, room.nightBriefing, room.nightPrompts, room.voice?.channelId,
      room.voice?.nightChat, room.voice?.nightBusyPlayerIds, room.locked, room.nomination?.id, activePlayer, activeNightPlayer, presets?.length,
      room.pointingOptions, room.pointingVote?.id, room.setupDemon, room.ferrymanDay, room.dayDeath, room.wraithObservers, room.seatSlots, display.favorites]
      : currentTab === 'votes' ? [hasLiveVote(), room.ballotHistory, room.block, room.blockPrivate, room.lastExecution,
        room.dayClosed, room.nominationsOpen]
      : currentTab === 'square' ? [room.locked, room.timerEndsAt, room.dayClosed, room.nominationsOpen, room.reminders, room.rolesRevealed, room.revealedSeatIds,
        room.bluffs, canViewBluffs(), room.seatSlots, selectedSeatId, targetSeatId, room.voice?.privateOpen, Boolean(room.riot)]
      : currentTab === 'bluffs' ? [room.bluffs]
      : currentTab === 'night-history' ? [room.nightHistory, host() && room.nightPrompts] : [];
    changed('view', [...common, ...specific], () => {
      const focused = document.activeElement?.closest(
        '.night-controls, .night-history, .traveller-seat-form, .room-npcs, .lobby-seating-controls, #installed-preset, #character-setup-heading, #planned-seat-count, .bag-token, [data-seat-slot]')
        ? document.activeElement : null;
      const selection = focused?.tagName === 'TEXTAREA' ? [focused.selectionStart, focused.selectionEnd] : null;
      seatTiles.clear();
      squareSpectators = undefined;
      pointingBoard = undefined;
      activeVoteDial = undefined;
      squareVote = undefined;
      fingerprints.delete('square-vote');
      fingerprints.delete('square-vote-controls');
      fingerprints.delete('square-spectators');
      const view = currentTab === 'square' ? square() : currentTab === 'grim' ? grimoire()
        : currentTab === 'votes' ? votes() : currentTab === 'bluffs' ? bluffsPanel()
        : currentTab === 'night-history' ? nightHistory() : scriptDetails(room.script, true, { activeNpcs: room.activeNpcs });
      const voteHandFocused = content.contains(document.activeElement) && document.activeElement.classList.contains('vote-hand');
      content.replaceChildren(view);
      if (voteHandFocused && squareVote) {
        drawSquareVote();
        if (!squareVote.toggle.hidden && !squareVote.toggle.disabled) squareVote.toggle.focus({ preventScroll: true });
      }
      seatLayout.disconnect();
      const board = view.querySelector('.town-board');
      if (board) seatLayout.observe(board);
      scheduleScriptTitleFit();
      view.tabIndex = -1;
      if (focused?.id) {
        const replacement = document.getElementById(focused.id);
        replacement?.focus({ preventScroll: true });
        if (selection) replacement?.setSelectionRange(...selection);
      }
    });
    if (squareVote) drawSquareVote();
    if (squareSpectators) drawSquareSpectators();
    pointingBoard?.update(room);
    updateSeatMedia();
    vacateSeatButton.hidden = room.you.kind !== 'player' || !(room.seatSlots || (handoffPhase() && !room.you.traveller));
    usersButton.hidden = false;
    settingsToggle.hidden = false;
    if (handoffPhase()) vacateSeatButton.setAttribute('aria-haspopup', 'dialog');
    else vacateSeatButton.removeAttribute('aria-haspopup');
    syncRoomActionControls();
  }

  function seatToken(member, editing) {
    const camera = h('span', { class: 'seat-camera', 'aria-hidden': 'true', hidden: true });
    function updateFrame(event) {
      if (event.target === camera.firstElementChild) showSeatFrame(camera, event.target);
    }
    for (const event of ['loadeddata', 'playing', 'emptied']) camera.addEventListener(event, updateFrame, true);
    const mute = h('span', { class: 'seat-mute', role: 'img', 'aria-label': 'Microphone muted', title: 'Microphone muted', hidden: true });
    const deafen = member.id === room.you.id && h('span', {
      class: 'seat-deafen', role: 'img', 'aria-label': 'Deafened', title: 'Deafened', hidden: true,
    }, h('span', { class: 'deafen-icon', 'aria-hidden': 'true' }));
    const speaking = h('span', { class: 'sr-only', hidden: true }, 'Speaking');
    const face = [camera, mute, deafen, speaking];
    let token;
    if (editing) token = button(face, editing.onclick, editing.attributes);
    else if (member.kind === 'player' && host()) {
      token = button(face, () => {
        activePlayer = member.id;
        showTab('grim');
      }, { class: 'seat-token', 'aria-label': 'Edit ' + member.name + ' in the Grimoire' });
    } else token = h('span', { class: 'seat-token' }, face);
    token.dataset.media = 'off';
    seatTiles.set(member.id, { token, camera, mute, deafen, speaking });
    return token;
  }

  function editSeatNotes(playerId) {
    const member = person(playerId);
    const note = seatNotes.get(playerId);
    const options = [['', 'None'], ...reminderRoles().filter(role => !['fabled', 'loric'].includes(role.team))
      .map(({ id, name }) => [id, name])];
    const claim = select('claim', options, note?.claim ?? '');
    const suspect = select('suspect', options, note?.suspect ?? '');
    const text = h('textarea', { name: 'note', rows: 3, maxlength: 500 }, note?.text ?? '');
    const save = entry => {
      seatNotes.save(playerId, entry);
      seatNoteDialog.close();
      drawView(true);
      seatTiles.get(playerId)?.noteButton?.focus({ preventScroll: true });
    };
    const form = h('form', { class: 'stack', onsubmit: event => {
      event.preventDefault();
      save({ claim: claim.value, suspect: suspect.value, text: text.value });
    } }, field('Claimed character', claim), field('Suspected character', suspect), field('Notes', text),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'button small primary' }, 'Save notes'),
      note && actionButton('Clear notes', () => save({ claim: '', suspect: '', text: '' })),
      actionButton('Cancel', () => seatNoteDialog.close())));
    seatNoteDialog.replaceChildren(h('h2', { id: 'seat-note-heading' }, 'Notes for ' + member.name),
      h('p', { class: 'fine' }, 'Saved only in this browser for this game.'), form);
    seatNoteDialog.showModal();
  }

  function seatName(player) {
    if (player.vacant || !seatNotes || seatRevealed(player.id)) return h('span', { class: 'seat-name', title: player.name }, player.name);
    const label = (seatNotes.get(player.id) ? 'Edit notes for ' : 'Add notes for ') + player.name;
    const control = button(player.name, () => editSeatNotes(player.id), {
      class: 'seat-name seat-notes-button', title: label, 'aria-label': label, 'aria-haspopup': 'dialog',
    });
    seatTiles.get(player.id).noteButton = control;
    return control;
  }

  function scheduleScriptTitleFit() {
    scriptTitleFrame ??= requestAnimationFrame(() => {
      scriptTitleFrame = undefined;
      const title = reference.querySelector('.room-script-title');
      if (!title) return;
      title.style.removeProperty('font-size');
      const width = title.clientWidth;
      const textWidth = title.scrollWidth;
      if (!width || textWidth <= width) return;
      const normalSize = parseFloat(getComputedStyle(title).fontSize);
      const floor = parseFloat(getComputedStyle(document.documentElement).fontSize) * .625;
      const fitted = Math.max(Math.min(normalSize, floor), normalSize * (width - 1) / textWidth);
      title.style.fontSize = fitted + 'px';
    });
  }

  function chooseSeatCharacter(playerId) {
    const player = person(playerId);
    const note = seatNotes.get(playerId);
    seatCharacterId = playerId;
    const close = () => seatCharacterDialog.close();
    const choose = suspect => {
      seatNotes.save(playerId, { claim: note?.claim ?? '', suspect, text: note?.text ?? '' });
      close();
      drawView(true);
    };
    const roles = reminderRoles().filter(role => !['fabled', 'loric'].includes(role.team));
    seatCharacterDialog.replaceChildren(...seatCharacterPicker({
      name: player.name, roles, selectedId: note?.suspect, canClear: Boolean(note?.suspect),
      choose, close, marker: roleMarker,
    }));
    seatCharacterDialog.showModal();
  }

  function updateSeatMedia() {
    if (!seatTiles.size) return;
    updateSeatDeafen();
    const voiceState = room.voice;
    const channel = voiceState?.enabled && voiceState.channels.find(({ id }) => id === voiceState.channelId);
    const audience = new Set(channel?.memberIds);
    for (const [id, { token, camera, mute, speaking }] of seatTiles) {
      const inRoom = audience.has(id);
      const media = inRoom ? mediaByMember.get(id) : undefined;
      const video = media?.video ?? null;
      const mode = video ? 'camera' : channel && !inRoom ? 'away' : 'off';
      // Room membership stays stable for the peers who reconnect to a new media scope.
      token.toggleAttribute('data-voice-peer', inRoom && channel.id !== townChat && id !== room.you.id);
      if (token.dataset.media !== mode) {
        token.dataset.media = mode;
        camera.hidden = !video;
        if (!video) camera.removeAttribute('data-frame-ready');
        if (mode === 'away') token.title = 'Camera hidden outside your voice room';
        else token.removeAttribute('title');
      }
      if (camera.firstChild !== video) showSeatCamera(camera, video);
      mute.hidden = !media?.muted;
      const isSpeaking = Boolean(media?.speaking);
      token.toggleAttribute('data-speaking', isSpeaking);
      speaking.hidden = !isSpeaking;
    }
  }

  function updateSeatDeafen() {
    const badge = seatTiles.get(room?.you.id)?.deafen;
    if (badge) badge.hidden = !room.voice?.enabled || !voiceDeafened;
  }

  function showSeatCamera(camera, video) {
    camera.replaceChildren(...(video ? [video] : []));
    showSeatFrame(camera, video);
    if (video) void video.play().catch(() => {});
  }

  function showSeatFrame(camera, video) {
    // Leave the tile background visible until the current stream has a frame to paint.
    camera.toggleAttribute('data-frame-ready', video?.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
  }

  function reminderFavouriteTools(feedback) {
    function updateFavourites(favourites, message) {
      display.favorites = favourites;
      saveDisplay();
      feedback.textContent = message;
      if (currentTab === 'grim') drawView();
      if (reminderDialog.open) renderReminderDialog();
    }
    return {
      favourites: display.favorites,
      save(text) {
        const label = text.trim();
        if (!label || label.length > 160) {
          feedback.textContent = 'Enter a reminder of 1 to 160 characters.';
          return;
        }
        if (display.favorites.includes(label)) {
          feedback.textContent = 'That reminder is already a favourite.';
          return;
        }
        if (display.favorites.length >= favouriteReminderLimit) {
          feedback.textContent = 'Remove a favourite before saving another.';
          return;
        }
        updateFavourites([...display.favorites, label], 'Favourite saved.');
      },
      remove(text) {
        updateFavourites(display.favorites.filter(label => label !== text), 'Favourite removed.');
      },
    };
  }

  function renderReminderDialog() {
    const player = person(reminderSeatId);
    const privateNotes = !host() && seatNotes && !seatRevealed(reminderSeatId);
    if ((!host() && !privateNotes) || !player || !room.seats.includes(player.id)) {
      if (reminderDialog.open) reminderDialog.close();
      return;
    }
    const seats = players();
    const notes = privateNotes ? seatNotes.reminders(player.id) : room.reminders;
    changed('reminder-dialog', [player, seats, notes, room.script, reminderEditId, room.phase, room.nomination?.id,
      display.duplicates, display.favorites,
      room.pointingVote?.id, room.pointingOptions?.officialLilMonstaVoterIds], () => {
      const actual = roleFor(player.roleId);
      const apparent = roleFor(player.shownRoleId);
      const choosePlayer = lilMonstaAction(player.id, reminderDialog, reminderStatus);
      reminderDialog.replaceChildren(...[
        h('div', { class: 'section-head' }, h('h2', { id: 'reminder-dialog-heading' }, player.name + '’s reminders'),
          actionButton('Done', () => reminderDialog.close())),
        h('p', { class: 'fine' }, privateNotes ? 'Only you can see these reminders.'
          : (actual?.name || 'Unassigned') + (apparent && apparent.id !== actual?.id ? ' · sees ' + apparent.name : '')),
        choosePlayer && h('div', { class: 'actions' }, choosePlayer),
        reminderStatus,
        reminderControls({ player, players: seats, roles: reminderRoles(), reminders: notes,
          query: reminderQuery, onSearch: value => { reminderQuery = value; },
          allowDuplicates: Boolean(privateNotes && display.duplicates), privateNotes: Boolean(privateNotes),
          favouriteTools: reminderFavouriteTools(reminderStatus), idPrefix: 'dialog-reminder',
          act: privateNotes ? changePrivateReminder : (type, fields) => act(type, fields, reminderStatus), marker: roleMarker,
          editingId: reminderEditId, onEditSaved: id => {
            reminderEditId = undefined;
            renderReminderDialog();
            const editor = Array.from(reminderDialog.querySelectorAll('.reminder-editor'))
              .find(element => element.dataset.reminderId === id);
            (editor?.querySelector('summary') ?? reminderDialog.querySelector('button'))?.focus();
          } }),
      ].filter(Boolean));
      if (roomActionPending) syncRoomActionControls();
    });
  }

  function changePrivateReminder(type, fields, feedback = reminderStatus) {
    if (!seatNotes || seatRevealed(fields.playerId ?? reminderSeatId)) return false;
    if (!seatNotes.changeReminder(type, fields, { allowDuplicates: display.duplicates })) {
      feedback.textContent = 'Enter a reminder or remove an existing one to make room.';
      return false;
    }
    feedback.textContent = '';
    drawView(true);
    if (reminderDialog.open) renderReminderDialog();
    return true;
  }

  function storedReminderToken(player, note, feedback, extraClass = '') {
    const canEdit = host() || Boolean(seatNotes && !seatRevealed(player.id));
    const change = host() ? act : changePrivateReminder;
    const label = note.text + (note.flipped ? ' (flipped)' : '');
    return h('span', {
      class: 'reminder-disc' + (extraClass ? ' ' + extraClass : '') + (note.flipped ? ' flipped' : '')
        + (note.alignment ? ' reminder-alignment-' + note.alignment : ''),
      role: canEdit ? 'group' : 'img', title: label, 'aria-label': label,
    }, reminderMarker(note, roleFor(note.sourceRoleId), roleMarker),
    h('span', { class: 'seat-reminder-label', 'aria-hidden': 'true' }, note.text),
    canEdit && h('span', { class: 'reminder-token-actions' },
      note.sourceRoleId ? button('↻', () => change('flipReminder', { id: note.id }, feedback), {
        class: 'token-action', title: 'Flip reminder', 'aria-label': 'Flip reminder ' + note.text,
      }) : button('✎', () => openSeatReminders(player.id, note.id), {
        class: 'token-action', title: 'Edit reminder', 'aria-label': 'Edit reminder ' + note.text, 'aria-haspopup': 'dialog',
      }),
      button('×', () => change('removeReminder', { id: note.id }, feedback), {
        class: 'token-action', title: 'Remove reminder', 'aria-label': 'Remove reminder ' + note.text,
      })));
  }

  function seatAnnotations(player, role) {
    const revealed = seatRevealed(player.id);
    const privateNotes = !player.vacant && seatNotes && !revealed;
    const notes = privateNotes ? seatNotes.reminders(player.id) : (room.reminders ?? []).filter(note => note.playerId === player.id);
    const canEdit = host() || Boolean(privateNotes);
    const note = privateNotes && seatNotes.get(player.id);
    const claim = roleFor(note?.claim);
    const guess = roleFor(note?.suspect);
    const apparent = roleFor(player.shownRoleId) ?? role;
    const differs = role && apparent && role.id !== apparent.id;
    const description = differs ? role.name + (revealed ? ' · saw ' : ' · sees ') + apparent.name
      : role?.name ?? 'Unknown character';
    const labelRole = (revealed ? role : apparent) ?? guess ?? claim;
    const markerAttributes = {
      class: 'seat-medallion' + (labelRole ? ' team-' + labelRole.team : ' seat-medallion-blank'), title: description,
    };
    const markerFace = labelRole && [roleMarker(labelRole), h('span', { class: 'seat-role-label' }, labelRole.name)];
    const tile = seatTiles.get(player.id);
    let marker;
    if (host() && player.traveller) marker = button(markerFace, () => {
      activePlayer = player.id;
      showTab('grim');
      content.querySelector('#traveller-edit-character')?.focus();
    }, { ...markerAttributes, title: 'Edit Traveller · ' + description, 'aria-label': 'Edit Traveller ' + player.name });
    else if (host()) marker = button(markerFace, () => openSeatReminders(player.id), {
      ...markerAttributes,
      'aria-label': 'Manage reminders for ' + player.name + ' (' + description + ')', 'aria-haspopup': 'dialog',
    });
    else if (privateNotes && !player.roleId) {
      const guessLabel = (note?.suspect ? 'Edit private guess for ' : 'Add private guess for ') + player.name;
      const privateNote = guess ? 'Your guess: ' + guess.name : claim ? 'Claimed character: ' + claim.name : '';
      marker = button(markerFace, () => chooseSeatCharacter(player.id), {
        ...markerAttributes, title: privateNote ? guessLabel + ' · ' + privateNote : guessLabel,
        'aria-haspopup': 'dialog', 'aria-label': guessLabel, 'aria-description': privateNote || null,
      });
      tile.characterButton = marker;
    }
    else marker = h('span', { ...markerAttributes, role: 'img', 'aria-label': description }, markerFace);
    const add = canEdit && button(null, () => openSeatReminders(player.id), { class: 'reminder-disc reminder-add',
      title: 'Add reminder', 'aria-label': 'Add reminder to ' + player.name, 'aria-haspopup': 'dialog' });
    if (canEdit && tile) tile.reminderButton = privateNotes || player.traveller ? add : marker;
    const identity = differs && !revealed && notes.find(note => note.sourceRoleId === role.id
      && note.text.toLowerCase() === 'is the ' + role.name.toLowerCase());
    const otherNotes = notes.filter(note => note !== identity);
    const feedback = h('span', { class: 'notice seat-reminder-feedback', role: 'status' });
    const placed = [
      ...(differs && !revealed ? [identity ? storedReminderToken(player, identity, feedback, 'actual-role-marker')
        : h('span', { class: 'reminder-disc actual-role-marker', role: 'img',
          title: description, 'aria-label': description }, roleMarker(role))] : []),
      ...otherNotes.map(note => storedReminderToken(player, note, feedback)),
    ];
    let wheelDistance = 0;
    return h('span', { class: 'seat-annotations' }, marker,
      !player.alive && h('span', { class: 'seat-shroud' + (player.deadVote ? '' : ' seat-shroud-spent'), 'aria-hidden': 'true' }),
      (placed.length > 0 || add) && h('span', { class: 'seat-reminder-tokens' },
        h('span', { class: 'seat-reminder-list',
          onfocusin: event => {
            const list = event.currentTarget;
            const item = event.target.closest('.seat-reminder-item');
            if (!item || !content.hasAttribute('data-reminder-keyboard') || list.scrollWidth <= list.clientWidth) return;
            const index = Array.prototype.indexOf.call(list.children, item);
            const visible = Number(list.parentElement.dataset.scroll);
            scrollReminderList(list, index - Math.floor(visible / 2));
          },
          onwheel: event => {
            const list = event.currentTarget;
            const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
            if (!delta || list.scrollWidth <= list.clientWidth) return;
            event.preventDefault();
            const first = list.firstElementChild;
            const pitch = (list.lastElementChild.offsetLeft - first.offsetLeft) / (list.childElementCount - 1);
            if (Math.sign(delta) !== Math.sign(wheelDistance)) wheelDistance = 0;
            wheelDistance += delta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientWidth : 1);
            const steps = Math.trunc(wheelDistance / pitch);
            if (!steps) return;
            wheelDistance -= steps * pitch;
            scrollReminderList(list, Math.round(list.scrollLeft / pitch) + steps);
          } },
          placed.map(disc => h('span', { class: 'seat-reminder-item' }, disc))), add),
      canEdit && placed.length > 0 && feedback);
  }

  function openSeatReminders(playerId, editingId) {
    reminderSeatId = playerId;
    reminderEditId = editingId;
    reminderQuery = '';
    reminderStatus.textContent = '';
    fingerprints.delete('reminder-dialog');
    renderReminderDialog();
    reminderDialog.showModal();
    if (editingId) reminderDialog.querySelector('.reminder-editor[open] [name="editReminder"]')?.focus();
  }

  function placedReminders(seats) {
    if (!room.reminders?.length) return null;
    return h('section', { class: 'placed-reminders', 'aria-label': 'Placed reminders', tabindex: 0 },
      h('h3', {}, 'Placed reminders'),
      h('ul', {}, seats.map(player => {
        const notes = room.reminders.filter(note => note.playerId === player.id);
        if (!notes.length) return null;
        const actual = roleFor(player.roleId);
        const apparent = roleFor(player.shownRoleId);
        const name = host() ? button(player.name, () => openSeatReminders(player.id), {
          class: 'button small', 'aria-label': 'Manage reminders for ' + player.name, 'aria-haspopup': 'dialog',
        }) : h('strong', {}, player.name);
        return h('li', {}, name,
          actual && h('small', { class: 'muted' }, actual.name,
            apparent && apparent.id !== actual.id && (seatRevealed(player.id) ? ' · saw ' : ' · sees ') + apparent.name),
          h('ul', {}, notes.map(note => h('li', {}, note.text, note.flipped && ' (flipped)'))));
      })));
  }

  function slotName(slot) {
    return slot.playerId ? nameOf(slot.playerId) : 'seat ' + (roomSeatSlots().findIndex(candidate => candidate.id === slot.id) + 1);
  }

  const travellerRequestFeedback = notice('traveller-request-feedback');
  const recallFeedback = notice('recall-feedback');
  const phaseFeedback = notice('phase-feedback');
  const timerFeedback = notice('timer-feedback');
  const lockFeedback = notice('lock-feedback');
  let squareFeedbackGameId;

  async function selectSeatForEditing(slot) {
    if (!canEditLobbySeats()) return;
    seatingFeedback.textContent = '';
    if (!room.seatSlots) {
      if (!await act('gatherSeats', {}, seatingFeedback) || !canEditLobbySeats()) return;
      slot = room.seatSlots?.find(candidate => candidate.playerId === slot.playerId);
      if (!slot) return;
    }
    if (slot.id === selectedSeatId) {
      selectedSeatId = targetSeatId = undefined;
    } else if (selectedSeatId) {
      targetSeatId = slot.id;
    } else {
      selectedSeatId = slot.id;
    }
    drawView();
  }

  async function moveLobbySeat(source, target, mode) {
    if (!canEditLobbySeats()) return;
    if (!room.seatSlots) {
      if (!await act('gatherSeats', {}, seatingFeedback) || !canEditLobbySeats()) return;
      source = room.seatSlots?.find(candidate => candidate.playerId === source.playerId);
      target = room.seatSlots?.find(candidate => candidate.playerId === target.playerId);
      if (!source || !target) {
        seatingFeedback.textContent = 'Seating changed while you were moving the seat. Try again.';
        return;
      }
    }
    const moved = await act('moveSeat', {
      seatId: source.id, targetId: target.id, mode,
      expectedPlayerId: source.playerId, expectedTargetPlayerId: target.playerId,
    }, seatingFeedback);
    if (moved) {
      selectedSeatId = targetSeatId = undefined;
    }
    drawView();
  }

  function clearSeatDrag() {
    if (!draggedSeat) return;
    const { board, seat, predecessor } = draggedSeat;
    draggedSeat = undefined;
    delete board.dataset.seatDragging;
    delete seat.dataset.dragSource;
    delete predecessor.dataset.noMoveAfter;
    board.querySelector('.seat-drop-active')?.classList.remove('seat-drop-active');
  }

  function seatDropZones(board, slot) {
    function dropMode(event) {
      const explicit = event.target.closest('[data-seat-move]')?.dataset.seatMove;
      // The seam between the two labels accepts a normal clockwise move.
      if (event.currentTarget.parentElement.hasAttribute('data-no-move-after')) return 'swap';
      return explicit ?? 'after';
    }
    function preview(event) {
      if (draggedSeat?.board !== board || draggedSeat.slot.id === slot.id) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const mode = dropMode(event);
      for (const zone of event.currentTarget.children) {
        zone.classList.toggle('seat-drop-active', zone.dataset.seatMove === mode);
      }
    }
    return h('div', { class: 'seat-drop-zones', 'aria-hidden': 'true',
      ondragenter: preview,
      ondragover: preview,
      ondragleave: event => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          event.currentTarget.querySelector('.seat-drop-active')?.classList.remove('seat-drop-active');
        }
      },
      ondrop: event => {
        if (draggedSeat?.board !== board || draggedSeat.slot.id === slot.id) return;
        event.preventDefault();
        const source = draggedSeat.slot;
        const mode = dropMode(event);
        clearSeatDrag();
        void moveLobbySeat(source, slot, mode);
      },
    }, [['after', 'Move after'], ['swap', 'Swap with']].map(([mode, label]) => h('div', {
      class: 'seat-drop-zone seat-drop-' + mode, 'data-seat-move': mode, title: label + ' ' + slotName(slot),
    }, label)));
  }

  function lobbySeatingControls(slots) {
    if (!canEditLobbySeats()) return null;
    const selected = slots.find(slot => slot.id === selectedSeatId);
    const target = slots.find(slot => slot.id === targetSeatId);
    const selectedFields = selected && { seatId: selected.id, expectedPlayerId: selected.playerId };
    return h('section', { class: 'lobby-seating-controls', 'aria-label': 'Seating controls' },
      h('div', { class: 'actions' },
        roomActionButton('Add Seat', () => act('addSeat', {}, seatingFeedback), { id: 'lobby-add-seat', disabled: slots.length >= lobbySeatLimit }),
        roomActionButton('Clear Empty', () => act('clearSeats', { emptyOnly: true }, seatingFeedback), { disabled: !slots.length }),
        roomActionButton('Clear All', () => confirmAction('Remove all seats?', 'Clear All', feedback => act('clearSeats', { emptyOnly: false }, feedback)),
          { disabled: !slots.length, 'aria-haspopup': 'dialog' }),
        roomActionButton('Shuffle Seats', () => confirmAction('Randomize seatings?', 'Shuffle Seats', feedback => act('shuffleSeats', {}, feedback)),
          { disabled: slots.length < 2, 'aria-haspopup': 'dialog' }),
        roomActionButton('Select a script', () => {
          selectedSeatId = targetSeatId = undefined;
          clearSeatDrag();
          showTab('grim');
          document.getElementById('installed-preset')?.focus();
        })),
      selected && h('div', { class: 'stack lobby-seat-selection' },
        h('p', { class: 'fine' }, 'Selected ' + slotName(selected) + '.'),
        h('div', { class: 'actions' },
          target && slots[(slots.indexOf(target) + 1) % slots.length] !== selected &&
            roomActionButton('Move after ' + slotName(target), () => moveLobbySeat(selected, target, 'after')),
          target && roomActionButton('Swap with ' + slotName(target), () => moveLobbySeat(selected, target, 'swap')),
          selected.playerId && roomActionButton('Empty Seat', () => act('emptySeat', selectedFields, seatingFeedback)),
          roomActionButton('Remove Seat', () => {
            const remove = feedback => act('removeSeat', selectedFields, feedback);
            if (selected.playerId) confirmAction('Remove ' + slotName(selected) + '’s seat?', 'Remove Seat', remove);
            else void remove(seatingFeedback);
          }, { 'aria-haspopup': selected.playerId ? 'dialog' : null }))),
      slots.length > 1 && !target && h('p', { class: 'fine' }, selected
        ? 'Select a destination to move or swap seats.' : 'Select or drag a seat to rearrange it.'));
  }

  function claimSeat(seatId) {
    const gameId = room.gameId;
    const alreadyOccupied = () => room.gameId === gameId
      && room.seatSlots?.some(slot => slot.id === seatId && Boolean(slot.playerId));
    return act('sit', { seatId }, seatingFeedback, {
      async handleError(error) {
        if (seatId === undefined || error.status !== 409 || error.message !== 'That seat is already taken.') return false;
        if (alreadyOccupied()) return true;
        try {
          const { room: next } = await api(endpoint, { signal: AbortSignal.timeout(8_000) });
          if (!stopped && next.revision > room.revision) update(next);
          return !stopped && alreadyOccupied();
        } catch {
          return false;
        }
      },
    });
  }

  function vacantSeatToken(seatId, label, editing, player) {
    const attributes = { class: 'seat-token seat-token-vacant' };
    if (editing) return button('Empty seat', editing.onclick, editing.attributes);
    if (room.you.kind === 'spectator' && room.you.seatEligible !== false && (room.phase === 'lobby' || handoffPhase())) {
      return button('Click to claim', () => claimSeat(seatId), {
        ...roomAction, class: attributes.class + ' seat-claim', id: 'claim-seat-' + seatId,
        'aria-label': 'Claim ' + label.toLowerCase(),
        'data-disabled-during-vote': 'Seats can be claimed after the vote.',
      });
    }
    if (host() && player) return button('Empty seat', () => {
      activePlayer = player.id;
      showTab('grim');
    }, { ...attributes, 'aria-label': 'Edit ' + label.toLowerCase() + ' in the Grimoire' });
    return h('span', attributes, 'Empty seat');
  }

  function vacateOwnSeat(feedback = seatingFeedback) {
    if (!handoffPhase()) return act('vacateSeat', {}, feedback);
    const fields = { gameId: room.gameId, expectedOccupancyId: room.you.occupancyId ?? room.you.id };
    confirmAction('Vacate your seat?', 'Vacate seat', dialogFeedback => act('vacateSeat', fields, dialogFeedback),
      h('p', {}, 'You’ll return to spectating and someone else can claim your seat.'));
  }

  function square() {
    if (room.gameId !== squareFeedbackGameId) {
      squareFeedbackGameId = room.gameId;
      for (const feedback of [seatingFeedback, travellerRequestFeedback, recallFeedback, phaseFeedback, timerFeedback, lockFeedback]) {
        feedback.textContent = '';
      }
    }
    const seats = players();
    const slots = roomSeatSlots();
    const canEditSeats = canEditLobbySeats();
    const occupied = seats.filter(player => !player.vacant).length;
    pointingBoard = createPointingBoard({ act, nameOf, onClose: () => showTab('grim') });
    const board = h('div', { class: 'town-board', 'aria-label': 'Town seats in clockwise order' },
      h('img', { class: 'board-clock', src: '/clock.svg#hide-hands', alt: '' }));
    squareVote = createSquareVote();
    const outerRadius = slots.length <= 4 ? 33 : slots.length <= 6 ? 37 : slots.length <= 8 ? 40.5
      : slots.length <= 12 ? 43 : slots.length <= 16 ? 44.5 : 45;
    const list = h('ol', { class: 'seats' }, slots.map((slot, i) => {
      const player = slot.playerId && person(slot.playerId);
      const angle = i * 2 * Math.PI / slots.length - Math.PI / 2;
      const upper = Math.sin(angle) < 0 ? ' seat-upper' : '';
      const lifeClass = player && !player.alive ? ' dead' : '';
      const seat = h('li', { class: 'seat' + upper + lifeClass, 'data-seat-slot': slot.id });
      const editing = canEditSeats && {
        onclick: () => selectSeatForEditing(slot),
        attributes: { class: 'seat-token seat-edit' + (player ? '' : ' seat-token-vacant'), id: 'lobby-seat-' + slot.id,
          'aria-label': 'Select ' + slotName(slot), 'aria-pressed': String([selectedSeatId, targetSeatId].includes(slot.id)),
          draggable: 'true', ondragstart: event => {
            seatingFeedback.textContent = '';
            const predecessor = list.children[(i + slots.length - 1) % slots.length];
            draggedSeat = { slot, slots, board, seat, predecessor, gameId: room.gameId };
            board.dataset.seatDragging = '';
            seat.dataset.dragSource = '';
            predecessor.dataset.noMoveAfter = '';
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', slot.id);
          }, ondragend: () => {
            if (draggedSeat?.board !== board || draggedSeat.seat !== seat) return;
            clearSeatDrag();
            drawView();
          } },
      };
      if (player) {
        const token = player.vacant ? vacantSeatToken(player.id, player.name, null, player) : seatToken(player, editing);
        const annotations = seatAnnotations(player, roleFor(player.roleId));
        const mark = h('span', { class: 'seat-vote-mark', hidden: true });
        const life = h('span', { class: 'sr-only' });
        annotations.append(mark);
        if (!player.vacant) annotations.append(pointingBoard.seatButton(player));
        seat.append(token, annotations, h('span', { class: 'seat-labels' }, seatName(player)), life);
        squareVote.marks.set(player.id, { mark, annotations, seat, life });
        showSeatLife(squareVote.marks.get(player.id), player);
      } else {
        const label = 'Seat ' + (i + 1);
        seat.append(vacantSeatToken(slot.id, label, editing),
          h('span', { class: 'seat-labels' }, h('span', { class: 'seat-name' }, label)));
      }
      if (editing) seat.append(seatDropZones(board, slot));
      seat.style.setProperty('--seat-x', 50 + outerRadius * Math.cos(angle) + '%');
      seat.style.setProperty('--seat-y', 50 + outerRadius * Math.sin(angle) + '%');
      const inwardX = -Math.cos(angle);
      const inwardY = -Math.sin(angle);
      seat.style.setProperty('--seat-inward-x', String(inwardX));
      seat.style.setProperty('--seat-inward-y', String(inwardY));
      return seat;
    }));
    board.append(squareVote.hand, pointingBoard.arrows, list, squareVote.hub);
    if (room.phase === 'ended') board.append(h('section', { class: 'game-outcome', 'aria-label': 'Game result', role: 'status' },
      h('strong', {}, results[room.winner] ?? 'Game ended'),
      h('p', {}, room.rolesRevealed ? 'Roles and reminders revealed.'
        : 'The Storyteller can reveal the roles and reminders.')));
    if (!host()) board.append(pointingBoard.element);
    const storytellers = room.members.filter(({ kind }) => kind === 'host')
      .toSorted((first, second) => Number(second.id === room.ownerId) - Number(first.id === room.ownerId));
    const storytellerSeats = storytellers.map(storyteller => h('div', { class: 'seat seat-storyteller' },
      seatToken(storyteller), h('span', { class: 'seat-name', title: storyteller.name }, storyteller.name),
      h('span', { class: 'seat-name' }, storyteller.id === room.ownerId ? 'Storyteller' : 'Co-Storyteller')));
    const storytellerSeat = storytellerSeats.length > 1
      ? h('div', { class: 'storyteller-seats', role: 'group', 'aria-label': 'Storytellers',
        tabindex: storytellerSeats.length > 2 ? 0 : null }, storytellerSeats)
      : storytellerSeats[0];
    const role = roleFor(room.you.roleId);
    const torHidden = torInPlay() && !role && !room.you.traveller;
    const myRole = room.you.kind === 'player' && h('section', { class: 'your-role', 'aria-label': 'Your character' },
      h('p', { class: 'eyebrow' }, 'YOUR CHARACTER'), h('h2', { class: role ? 'team-' + role.team : null },
        role?.name ?? (torHidden ? 'Hidden by Tor' : 'Awaiting assignment'),
        !room.you.alive && h('span', { class: 'your-death' }, ' - You are dead')),
      torHidden && h('p', {}, 'You learn your character and alignment when you die.'),
      room.you.torIdentityRevealed && h('p', { class: 'fine' }, 'You learned this character and alignment when you died.'),
      !room.you.alive && room.phase !== 'ended' && h('p', { class: 'ghost-vote-status', role: 'status' },
        room.you.deadVote ? 'Ghost vote available' : 'Ghost vote spent'),
      role && h('p', {}, role.ability),
      /\bnight\s*\*/i.test(role?.ability ?? '') && h('p', { class: 'fine' }, '* Except the first night.'),
      role && h('div', { class: 'actions' }, room.you.alignment ? h('span', { class: 'tag' }, teamLabel(room.you.alignment))
        : role.id === 'ogre' && h('span', { class: 'tag' }, 'Alignment unknown'),
        room.you.traveller && room.phase !== 'ended' && actionButton('Travel out', () => confirmTravelOut(room.you),
          { 'data-travel-out': '', disabled: Boolean(room.nomination) })));
    const canClaimLobbySeat = room.phase === 'lobby' && room.seatSlots && room.you.kind === 'spectator'
      && room.you.seatEligible !== false;
    const seatGuidance = canClaimLobbySeat && h('p', { class: 'fine lobby-seat-guidance' }, slots.some(slot => !slot.playerId)
      ? 'Choose an open seat in Town Square if you’re playing.'
      : slots.length ? 'All seats are taken. Ask the Storyteller if you’re joining as a player.'
        : 'Waiting for the Storyteller to add seats.');
    const stage = h('div', { class: 'seating-stage' },
      h('div', { class: 'seating-rail' },
        h('div', { class: 'seating-identity' }, storytellerSeat),
        seatGuidance, lobbySeatingControls(slots), seatingFeedback, squareVote.controls, host() && pointingBoard.element, pointingBoard.officialControls,
        myRole, playerBluffs('seating-bluffs'), placedReminders(seats)),
      h('div', { class: 'seating-board' },
        h('span', { class: 'seating-count fine' }, occupied + (occupied === 1 ? ' player' : ' players')), board));
    const travellerRequests = host() && actionButton('Traveller requests', () => {
      showTab('grim');
      content.querySelector('#seat-traveller')?.focus();
    }, { hidden: true });
    const seatingActions = h('div', { class: 'actions seating-actions', hidden: !room.locked && !room.fiddlerEnabled },
      room.fiddlerEnabled && fiddlerToken(),
      room.locked && h('span', { class: 'tag' }, 'Room locked'), travellerRequests);
    const spectatorNames = host() && h('p', { class: 'fine', hidden: true });
    if (host()) squareSpectators = { seatingActions, travellerRequests, spectatorNames };
    return h('div', { class: 'stack' },
      h('section', { class: 'panel square-panel', 'aria-label': 'Town Square seating' },
        seatingActions,
        stage, slots.length ? null : empty(room.seatSlots ? 'The Storyteller can add seats to Town Square.' : 'Share the invite to seat your first player.'),
        spectatorNames,
        room.you.kind === 'spectator' && room.you.seatEligible === false
          && h('p', { class: 'fine' }, 'You can take a seat in the next game.'),
        room.you.kind === 'spectator' && room.you.seatEligible !== false && room.phase !== 'ended' && [
          h('div', { class: 'actions' },
            room.phase === 'lobby' && !room.seatSlots && mainButton('Take a seat', () => claimSeat()),
            travellerRequestControls()),
          travellerRequestFeedback,
        ]),
      host() && gameControls());
  }

  function drawSquareSpectators() {
    const spectators = room.members.filter(member => member.kind === 'spectator');
    const names = spectators.map(({ name }) => name + ' (Spectator)').join(', ');
    const hasRequests = spectators.some(member => member.travellerRequest);
    changed('square-spectators', [names, hasRequests], () => {
      const { seatingActions, travellerRequests, spectatorNames } = squareSpectators;
      seatingActions.hidden = !room.locked && !room.fiddlerEnabled && !hasRequests;
      travellerRequests.hidden = !hasRequests;
      spectatorNames.hidden = !names;
      spectatorNames.textContent = names;
    });
  }

  function travellerRequestControls() {
    const requested = roleFor(room.you.travellerRequest);
    if (requested) return [
      h('span', { class: 'fine' }, 'Requested ' + requested.name),
      actionButton('Cancel request', () => act('requestTraveller', { roleId: null }, travellerRequestFeedback)),
    ];
    const options = availableTravellers();
    if (!options.length) return null;
    return actionButton('Request to travel in', () => {
      const character = select('travellerRole', options.map(role => [role.id, role.name]), options[0].id);
      confirmAction('Choose a Traveller', 'Request seat', feedback => act('requestTraveller', { roleId: character.value }, feedback),
        field('Traveller character', character));
    }, { 'aria-haspopup': 'dialog' });
  }

  function availableTravellers() {
    return (room.travellerRoles ?? []).filter(role => !players().some(player => player.roleId === role.id));
  }

  function confirmTravelOut(player) {
    const subject = player.id === room.you.id ? 'Travel out and return to spectating?' : 'Return ' + player.name + ' to spectating?';
    confirmAction(subject, 'Travel out', feedback => act('travelOut', { playerId: player.id }, feedback));
  }

  async function refreshBeforePhaseChange(feedback, progress) {
    if (!beginRoomAction(feedback, progress)) return false;
    const { day, gameId, phase } = room;
    feedback.textContent = '';
    try {
      // A ballot or prompt response can finish before the next browser poll.
      const { room: next } = await api(endpoint, { signal: AbortSignal.timeout(8_000) });
      if (stopped) return false;
      if (next.revision > room.revision) update(next);
      return room.gameId === gameId && room.phase === phase && room.day === day && !confirmDialog.open;
    } catch (error) {
      if (!stopped) feedback.textContent = actionError(error);
      return false;
    } finally {
      finishRoomAction();
    }
  }

  async function beginPhase(phase, reviewedSetup = '', feedback = phaseFeedback) {
    if (phase === 'night' && room.phase === 'day') {
      if (!await refreshBeforePhaseChange(feedback, 'Checking the current vote…')) return false;
      if (!room.dayClosed) {
        if (room.nomination) {
          if (currentTab !== 'square') showTab('square');
          feedback.textContent = 'Finish the current ballot before beginning night.';
        }
        else resolveDayDialog(true);
        return false;
      }
    }
    if (room.phase === 'lobby' && room.seats.length >= 5 && !presets) {
      await presetsReady;
      if (room.phase !== 'lobby') return false;
    }
    const warnings = setupWarnings(room, presets);
    const setup = warnings.join('\n');
    if (setup && setup !== reviewedSetup) {
      confirmAction('Review the role setup', 'Start anyway', async dialogFeedback => {
        if (room.phase === 'lobby') return beginPhase(phase, setup, dialogFeedback);
        dialogFeedback.textContent = 'The room phase changed. Check the current setup and try again.';
        return false;
      }, h('ul', { class: 'plain' }, warnings.map(warning => h('li', {}, warning))));
      return false;
    }
    return act('phase', { phase }, feedback);
  }

  async function beginDay(feedback = phaseFeedback) {
    if (room.phase !== 'night') return beginPhase('day', '', feedback);
    if (!await refreshBeforePhaseChange(feedback, 'Checking night replies…')) return;
    const reviewedNightPromptIds = (room.nightPrompts ?? []).filter(prompt => prompt.response === null).map(prompt => prompt.id);
    const unanswered = reviewedNightPromptIds.length;
    const startDay = target => act('phase', { phase: 'day', reviewedNightPromptIds }, target);
    if (unanswered === 0) return startDay(feedback);

    const { gameId, day } = room;
    const pending = unanswered === 1 ? 'One prompt is still awaiting a reply.' : `${unanswered} prompts are still awaiting replies.`;
    confirmAction('Some night prompts are unanswered', 'Begin day', async dialogFeedback => {
      if (room.gameId === gameId && room.day === day && room.phase === 'night') return startDay(dialogFeedback);
      dialogFeedback.textContent = 'The night changed. Review the current night prompts and try again.';
      return false;
    }, h('p', {}, pending + ' Beginning day clears the night prompts.'));
  }

  function endGame() {
    const feedback = notice();
    async function finish(winner) {
      if (await act('phase', { phase: 'ended', winner }, feedback) && confirmDialog.contains(feedback)) confirmDialog.close();
    }
    confirmDialog.replaceChildren(h('h2', { id: 'room-confirm-heading' }, 'End game?'),
      feedback,
      h('div', { class: 'actions' },
        actionButton('Cancel', () => confirmDialog.close(), { autofocus: true }),
        roomActionButton(results.good, () => finish('good')),
        roomActionButton(results.evil, () => finish('evil')),
        roomActionButton('End without result', () => finish(null))));
    confirmDialog.showModal();
  }

  function seatRevealed(id) {
    return room.rolesRevealed || room.revealedSeatIds?.includes(id);
  }

  function openReveal(renderOnly = false) {
    const remaining = players().filter(player => player.roleId && !seatRevealed(player.id));
    if (room.rolesRevealed) {
      if (revealDialog.open) revealDialog.close();
      return;
    }
    const chooser = select('revealPlayer', asOptions(remaining), remaining[0]?.id ?? '');
    const revealStatus = notice();
    revealDialog.replaceChildren(...[h('h2', { id: 'reveal-heading' }, 'Reveal roles and reminders?'),
      h('p', {}, 'Each revealed seat’s actual character and reminders become public.'),
      room.revealedSeatIds?.length && h('p', { class: 'fine' }, room.revealedSeatIds.length + ' seats already revealed.'),
      remaining.length > 0 && field('Seat to reveal', chooser), revealStatus,
      h('div', { class: 'actions' },
        actionButton('Cancel', () => revealDialog.close(), { autofocus: true }),
        remaining.length > 0 && roomActionButton('Reveal selected seat', async () => {
          if (await act('revealSeat', { playerId: chooser.value }, revealStatus)) openReveal(true);
        }),
        roomActionPrimary('Reveal all', async () => {
          if (await act('revealRoles', {}, revealStatus) && revealDialog.open) revealDialog.close();
        }))].filter(Boolean));
    if (!renderOnly) revealDialog.showModal();
  }

  function gameControls() {
    const seconds = h('input', { type: 'number', min: 1, max: 3600, required: true, value: 180, name: 'seconds' });
    const timerForm = h('form', { class: 'compact-form', onsubmit: event => {
      event.preventDefault();
      act('timer', { seconds: seconds.valueAsNumber }, timerFeedback);
    } }, field('Timer (seconds)', seconds), h('button', { ...roomAction, type: 'submit', class: 'button small' }, 'Start timer'),
    roomActionButton('Clear timer', () => act('timer', { seconds: null }, timerFeedback), { disabled: !room.timerEndsAt }));
    const active = room.phase !== 'ended';
    const seats = players();
    const enoughPlayers = seats.filter(player => !player.traveller).length >= 5;
    const incompatibleDemon = room.setupDemon === 'lilmonsta' && seats.some(player => roleFor(player.roleId)?.team === 'demon');
    const startBlocked = room.phase === 'lobby'
      && (room.roleDraft || incompatibleDemon || !enoughPlayers || seats.some(player => !player.roleId));
    const canRecall = room.voice?.privateOpen;
    const canOpenNominations = room.phase === 'day' && !room.dayClosed && !room.nominationsOpen;
    return h('section', { class: 'panel' },
      h('div', { class: 'section-head storyteller-controls-header' },
        h('h2', {}, 'Storyteller controls'),
        (canRecall || canOpenNominations) && h('div', { class: 'actions' },
          canRecall && roomActionButton('Recall to Town Square', () => act('voiceRecall', {}, recallFeedback)),
          canOpenNominations && roomActionButton('Recall and open nominations', () => act('openNominations', {}, recallFeedback)))),
      recallFeedback,
      h('div', { class: 'actions' },
        active && room.phase !== 'night' && !room.riot && roomActionPrimary(room.day === 0 ? 'Start first night' : 'Begin night', () => beginPhase('night'), { disabled: startBlocked }),
        room.phase === 'night' && mainButton('Night order', () => showTab('grim')),
        active && room.phase !== 'day' && roomActionButton('Begin day', () => beginDay(), { disabled: startBlocked }),
        active && roomActionButton('End game', endGame, { 'aria-haspopup': 'dialog' }),
        !active && (room.rolesRevealed ? h('span', { class: 'tag' }, 'Roles and reminders revealed')
          : roomActionPrimary('Reveal roles', () => openReveal(), { 'aria-haspopup': 'dialog' }))),
      phaseFeedback,
      startBlocked && h('p', { class: 'fine' }, room.roleDraft ? 'Finish character review before starting.'
        : incompatibleDemon ? 'Remove the assigned Demon or select Ordinary Demon setup in the Grimoire.'
          : enoughPlayers ? 'Assign a role to every seated player before starting.' : 'Seat at least 5 players before starting.'),
      active && [timerForm, timerFeedback],
      h('div', { class: 'actions controls-secondary' },
        roomActionButton(room.locked ? 'Unlock joining' : 'Lock joining', () => act('lock', { locked: !room.locked }, lockFeedback)),
        (room.phase === 'lobby' || room.phase === 'ended') && roomActionButton('Clear Grimoire', () =>
          confirmAction('Clear characters and reminders?', 'Clear Grimoire', feedback => act('clearGrimoire', {}, feedback),
            'Seats and chat are kept. The room returns to the lobby.')),
        roomActionButton('Reset game', () => confirmAction('Reset roles, votes, reminders and chat? Seats are retained.', 'Reset game', feedback => act('reset', {}, feedback))),
        room.you.owner && roomActionButton('Close room', () => confirmAction('Close this room for everyone and delete its saved game?', 'Close room', closeRoom),
          { class: 'button small danger' })),
      lockFeedback);
  }

  function scapegoatChoice(candidateId) {
    const scapegoats = players().filter(player => player.id !== candidateId && player.alive
      && player.traveller && player.roleId === 'scapegoat');
    if (!scapegoats.length) return null;
    return select('scapegoat', [['', 'No substitute'], ...asOptions(scapegoats)], '');
  }

  function resolveDayDialog(startNight) {
    const { day, block } = room;
    const candidateId = block?.playerId;
    const feedback = notice();
    const leviathanDeadline = startNight && room.leviathan && day >= 5;
    const mentionNight = startNight && !leviathanDeadline;
    const deadlineReview = leviathanDeadline && h('p', { class: 'fine' },
      'If the Leviathan is still alive, review the game result after resolving the day.');
    async function resolve(fields) {
      if (await act('resolveVote', { expectedDay: day, expectedBlock: block, ...fields }, feedback)
        && confirmDialog.contains(feedback)) confirmDialog.close();
    }
    if (candidateId === storytellerNomineeId) {
      const finish = winner => resolve({ execute: Boolean(winner), ...(winner ? { winner } : { startNight }) });
      confirmDialog.replaceChildren(
        h('h2', { id: 'room-confirm-heading' }, 'Execute the Storyteller?'),
        h('p', {}, blockText() + ' Choose the winning team to confirm the execution.'),
        ...(deadlineReview ? [deadlineReview] : []),
        feedback,
        h('div', { class: 'actions' },
          actionButton('Cancel', () => confirmDialog.close(), { autofocus: true }),
          roomActionButton(results.good, () => finish('good')),
          roomActionButton(results.evil, () => finish('evil')),
          roomActionButton(mentionNight ? 'Begin night without execution' : 'Close without execution', () => finish(null))));
      confirmDialog.showModal();
      return;
    }
    const candidate = person(candidateId);
    const substitute = candidateId && scapegoatChoice(candidateId);
    const leviathanExecution = startNight && candidateId && room.leviathan?.goodExecutions === 1;
    const finish = (execute, dies, registerAsDead = false) => resolve({
      execute, dies, startNight,
      substituteId: execute ? substitute?.value || undefined : undefined,
      ...(registerAsDead && { registerAsDead: true }),
    });
    const register = candidate?.canRegisterAsDead && roomActionButton(
      zombuulExecutionLabel, () => finish(true, true, true), { 'aria-describedby': 'room-apparent-death-help' });
    const registrationHelp = register && h('p', { class: 'fine', id: 'room-apparent-death-help' }, zombuulExecutionHelp);
    if (register && substitute) substitute.addEventListener('change', () => {
      register.hidden = registrationHelp.hidden = Boolean(substitute.value);
    });
    const executionLabel = candidate?.canRegisterAsDead || candidate?.registersAsDead ? 'Execute and kill' : 'Execute';
    const execute = register ? roomActionButton : roomActionPrimary;
    const outcome = candidateId ? nameOf(candidateId) + ' is on the block with ' + block.votes + ' votes.'
      : block?.tied ? 'The vote is tied. There is no player on the block.' : 'There is no qualifying execution vote.';
    confirmDialog.replaceChildren(...[h('h2', { id: 'room-confirm-heading' }, mentionNight ? 'Resolve the day and begin night' : 'Resolve the day'),
      h('p', {}, outcome),
      deadlineReview,
      !leviathanDeadline && leviathanExecution && h('p', { class: 'fine' },
        'If this is the second good execution and the Leviathan is still alive, review the game result before night.'),
      substitute && field('Scapegoat substitute', substitute),
      substitute && h('p', { class: 'fine' }, 'Use the substitute only if the ability applies, including alignment and registration.'),
      registrationHelp,
      feedback,
      h('div', { class: 'actions' },
        actionButton('Cancel', () => confirmDialog.close(), { autofocus: true }),
        candidateId && execute(executionLabel + (mentionNight && !register ? ' and begin night' : ''), () => finish(true, true)),
        register,
        candidateId && roomActionButton('Execute without death' + (mentionNight && !register ? ' and begin night' : ''), () => finish(true, false)),
        roomActionButton(mentionNight ? 'Begin night without execution' : 'Close without execution', () => finish(false, false)))].filter(Boolean));
    confirmDialog.showModal();
  }

  function grimoireFeedback(area, playerId = '') {
    const key = [room.gameId, room.phase, room.day, area, playerId].join(':');
    const existing = content.querySelector('[data-grimoire-feedback="' + CSS.escape(key) + '"]');
    if (existing) return existing;
    const feedback = notice();
    feedback.dataset.grimoireFeedback = key;
    return feedback;
  }

  function needsShownCharacter({ roleId, shownRoleId }) {
    const teams = shownCharacterTeams(roleId);
    if (teams) return !teams.includes(roleFor(shownRoleId)?.team);
    return roleId === 'marionette' && !shownRoleId;
  }

  function focusCharacterSetup() {
    const focus = () => content.querySelector('#character-setup-heading')?.focus();
    if (confirmDialog.open) confirmDialog.addEventListener('close', focus, { once: true });
    else focus();
  }

  function editReviewSeat(entry) {
    activePlayer = entry.playerId;
    drawView(true);
    const target = needsShownCharacter(entry) ? '#player-shown-character' : '#player-actual-character';
    content.querySelector(target)?.focus();
  }

  function grimoire() {
    const seats = players();
    const coreSeats = seats.filter(seat => !seat.traveller);
    const corePlayerCount = coreSeats.filter(seat => !seat.vacant).length;
    const plannedPlayers = plannedCoreSeatCount();
    const waitingForSeats = corePlayerCount < plannedPlayers;
    const travellersSeated = seats.length - coreSeats.length;
    const smallGame = plannedPlayers === 5 || plannedPlayers === 6;
    const selected = person(activePlayer) && room.seats.includes(activePlayer) ? activePlayer : seats[0]?.id;
    const draft = room.roleDraft;
    const draftAssignment = draft?.assignments.find(({ playerId }) => playerId === selected);
    const player = draftAssignment ? { ...person(selected), ...draftAssignment } : person(selected);
    const roles = room.script.roles.filter(role => role.id !== 'lilmonsta' && !['fabled', 'loric', 'traveller'].includes(role.team));
    const travellerRoles = (room.travellerRoles ?? []).filter(role =>
      !seats.some(seat => seat.id !== selected && seat.roleId === role.id));
    const assignable = room.phase === 'lobby' && !draftAssignment ? [...roles, ...travellerRoles]
      : player?.traveller ? travellerRoles : roles;
    const roleOptions = assignable.map(role => [role.id, role.name + ' · ' + teamLabel(role.team)]);
    const bagRoles = roles.filter(role => !bagRoleRestriction(role)
      && (room.setupDemon !== 'lilmonsta' || role.team !== 'demon'));
    const bagRolesById = new Map(bagRoles.map(role => [role.id, role]));
    const plannedTeams = plannedBagTeams(room);
    const bagGroups = [
      ['good', 'Good slots', 'team-townsfolk'],
      ['evil', 'Evil slots', 'team-demon'],
      ['unselected', 'Character slots', 'muted'],
    ].map(([side, label, color]) => {
      const grid = h('div', { class: 'bag-grid' });
      const section = h('section', { class: 'bag-group', 'data-bag-group': side, hidden: true },
        h('h3', { class: color }, label), grid);
      return { side, grid, section };
    });
    const bagTypes = ['townsfolk', 'outsider', 'minion', 'demon'].map(team => [teamLabel(team),
      bagRoles.filter(role => role.team === team)]);
    if (bagDraft.some(id => id && !bagRolesById.has(id))) {
      bagDraft.forEach((id, index) => {
        if (id && !bagRolesById.has(id)) bagDraft[index] = '';
      });
      persistBagDraft();
    }
    const bagFeedback = grimoireFeedback(draft ? 'draft' : 'bag');
    const seatCountFeedback = grimoireFeedback('seat-count');
    const activeNpcs = room.activeNpcs ?? [];
    const selectedBagRoles = () => bagDraft.slice(0, plannedPlayers);
    const bagReference = h('div', {}, renderBagGuide(room, selectedBagRoles(), { planned: true }));

    function bagToken(index) {
      const number = index + 1;
      const team = plannedTeams[index];
      const side = !team ? 'unselected' : ['minion', 'demon'].includes(team) ? 'evil' : 'good';
      const group = bagGroups.find(group => group.side === side);
      const heading = h('legend', { id: 'bag-token-heading-' + number }, 'Token ' + number);
      const type = h('span', { id: 'bag-token-type-' + number, 'data-bag-token-type': true },
        team ? teamLabel(team) : 'Character');
      const card = h('fieldset', { class: 'bag-token', 'data-bag-token': number },
        heading);
      const token = select('bagRole', [['', 'Choose character']], undefined, {
        ...roomAction, id: 'bag-token-' + number, required: true, 'aria-labelledby': type.id + ' ' + heading.id,
        onchange: event => {
          const previous = bagDraft[index];
          const roleId = event.target.value;
          bagDraft[index] = roleId;
          persistBagDraft();
          bagFeedback.textContent = '';
          if (bagRoleChangesOutsiders(previous) || bagRoleChangesOutsiders(roleId)) {
            bagReference.replaceChildren(renderBagGuide(room, selectedBagRoles(), { planned: true }));
          }
        },
      });
      for (const [label, options] of bagTypes) {
        if (!options.length) continue;
        token.append(h('optgroup', { label }, options.map(role => h('option', { value: role.id },
          role.name + (role.setup ? ' · Setup effect' : '')))));
      }
      token.value = bagDraft[index] ?? '';
      card.append(h('label', { class: 'field' }, type, token));
      group.grid.append(card);
      group.section.hidden = false;
      return card;
    }
    const demons = room.script.roles.filter(role => role.team === 'demon');
    const demonSetup = room.phase === 'lobby' && demons.length > 1 && demons.some(role => role.id === 'lilmonsta')
      && field('Demon setup', select('setupDemon', [['', 'Ordinary Demon'], ['lilmonsta', 'Lil’ Monsta']],
        room.setupDemon ?? '', { ...roomAction, onchange: async event => {
          const selection = event.currentTarget;
          if (!await act('setSetupDemon', { roleId: selection.value || null }, bagFeedback)) {
            selection.value = room.setupDemon ?? '';
          }
        } }));
    const fileFeedback = grimoireFeedback('script');
    const orderFeedback = grimoireFeedback('seat-order');
    const files = h('input', { type: 'file', accept: 'application/json,.json', name: 'script' });
    files.addEventListener('change', async () => {
      const file = files.files[0];
      if (!file) return;
      fileFeedback.textContent = '';
      try {
        if (file.size > 240 * 1024) throw new Error('Choose a JSON file smaller than 240 KB.');
        const script = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
        confirmScript(script, file.name);
      } catch (error) {
        fileFeedback.textContent = error instanceof SyntaxError ? 'This file is not valid JSON.' : error.message;
      } finally {
        files.value = '';
      }
    });
    const previousPreset = content.querySelector('#installed-preset');
    const scriptSelect = select('preset', [['', 'Choose a preset']], '', { id: 'installed-preset', 'data-game-id': room.gameId });
    for (const [label, entries] of scriptPresetGroups(presets ?? [], smallGame)) {
      scriptSelect.append(h('optgroup', { label },
        ...entries.map(([index, script]) => h('option', { value: String(index) },
          [script.name, ...scriptPresetTags(script)].join(' · ')))));
    }
    if (previousPreset && previousPreset.dataset.gameId === room.gameId) scriptSelect.value = previousPreset.value;
    const selectedPreset = () => scriptSelect.value ? presets[Number(scriptSelect.value)] : undefined;
    function setupGuide(script) {
      const guide = room.scriptSetupGuides?.[script?.presetId];
      if (!guide) return;
      const previous = content.querySelector(`[data-script-guide="${script.presetId}"]`);
      return h('details', { class: 'role-group', 'data-script-guide': script.presetId, open: previous?.open },
        h('summary', {}, 'Storyteller guide for ' + script.name),
        h('ul', {}, guide.notes.map(note => h('li', {}, note))),
        guide.guide && h('a', { href: guide.guide, target: '_blank', rel: 'noopener noreferrer' }, 'Author’s setup guide'));
    }
    const currentGuide = setupGuide(room.script);
    const presetGuide = h('div');
    function showPresetGuide() {
      const script = selectedPreset();
      const guide = script?.presetId !== room.script.presetId && setupGuide(script);
      presetGuide.replaceChildren(...(guide ? [guide] : []));
      presetGuide.hidden = !guide;
    }
    showPresetGuide();
    scriptSelect.addEventListener('change', showPresetGuide);
    const spectators = room.members.filter(member => member.kind === 'spectator' && member.seatEligible !== false);
    const settings = room.phase === 'lobby' && panel('Script and seats',
      h('p', { class: 'muted' }, 'Current script: ' + room.script.name),
      smallGame && presets?.some(script => script.teensyville === true) && h('p', { class: 'fine' },
        'Teensyville scripts are designed for 5–6 players, excluding Travellers.'),
      h('div', { class: 'compact-form' }, field('Installed preset', scriptSelect), roomActionButton('Use preset', () => {
        const script = selectedPreset();
        if (script) confirmScript(script, script.name, true);
      }), field('Upload Custom Script JSON', files)),
      presetGuide, currentGuide,
      fileFeedback,
      h('ol', { class: 'seat-order' }, seats.map((seat, i) => h('li', {}, h('div', { class: 'seat-order-row' },
        h('span', {}, seat.name), h('div', { class: 'actions' },
          roomActionButton('↑', () => swap(i, i - 1), { disabled: i === 0, 'aria-label': 'Move ' + seat.name + ' earlier' }),
          roomActionButton('↓', () => swap(i, i + 1), { disabled: i === seats.length - 1, 'aria-label': 'Move ' + seat.name + ' later' })))))),
      orderFeedback);
    function swap(from, to) {
      const ids = [...room.seats];
      [ids[from], ids[to]] = [ids[to], ids[from]];
      act('order', { ids }, orderFeedback);
    }
    const previousSeatCount = content.querySelector('#planned-seat-count');
    const seatCount = h('input', {
      ...roomAction, id: 'planned-seat-count', name: 'count', type: 'number', required: true, min: seats.length,
      max: lobbySeatLimit, step: 1, value: roomSeatSlots().length, 'data-game-id': room.gameId,
    });
    if (previousSeatCount && previousSeatCount.dataset.gameId === room.gameId && previousSeatCount.value !== previousSeatCount.defaultValue) {
      seatCount.value = previousSeatCount.value;
    }
    const seatPlan = h('form', { class: 'compact-form', onsubmit: event => {
      event.preventDefault();
      void act('setSeatCount', { count: seatCount.valueAsNumber }, seatCountFeedback);
    } }, field('Planned seats', seatCount),
    h('button', { ...roomAction, class: 'button small', type: 'submit' }, 'Set seats'));
    const seatStatus = corePlayerCount + ' of ' + plannedPlayers + ' player seats filled'
      + (travellersSeated ? ' · ' + travellersSeated + (travellersSeated === 1 ? ' Traveller seated' : ' Travellers seated') : '') + '.';
    const bagTokens = Array.from({ length: plannedPlayers }, (_, index) => bagToken(index));
    const bag = plannedPlayers > 0 && [
      room.script.roles.some(role => role.id === 'lilmonsta') && h('p', { class: 'fine' },
        'If Lil’ Monsta is in play, deal an extra Minion in place of the Demon. At night, open an eligible Minion’s character token and select Lil’ Monsta · Choose Player.'),
      !torInPlay() && roles.some(role => ['drunk', 'lunatic', 'marionette'].includes(role.id)) && h('p', { class: 'fine' },
        'For a hidden character, deal the token the player should see and track their real character with private reminders. ',
        roles.some(role => role.id === 'lunatic') && ['Add ', h('strong', {}, 'Is The Lunatic'),
          ' to that seat before sending Night 1 information. '],
        'To set a different shown character explicitly, use Advanced in review.'),
      h('p', { class: 'fine' }, 'Choose characters to shuffle or assign them by seat.',
        !torInPlay() && ' Players see their characters after you review and send.'),
      plannedTeams.some(Boolean) && h('p', { class: 'fine' }, 'Slot types are suggestions. You can choose any available character in each slot.'),
      h('form', { onsubmit: async event => {
        event.preventDefault();
        if (waitingForSeats) return;
        const roleIds = bagTokens.map(token => token.querySelector('select[name=bagRole]').value);
        bagFeedback.textContent = duplicateBagRoleError(roleIds.map(id => bagRolesById.get(id)).filter(Boolean), activeNpcs);
        if (!bagFeedback.textContent && await act('beginRoleDraft', { roleIds }, bagFeedback)) focusCharacterSetup();
      } }, h('div', { class: 'stack bag-groups' }, bagGroups.map(({ section }) => section)),
      h('div', { class: 'actions' },
        h('button', { ...roomAction, class: 'button small primary', type: 'submit', disabled: waitingForSeats }, 'Shuffle characters'),
        roomActionButton('Assign by seat', async () => {
          if (!await act('beginRoleDraft', {}, bagFeedback)) return;
          const entries = room.roleDraft?.assignments ?? [];
          const entry = entries.find(assignment => assignment.playerId === selected) ?? entries[0];
          if (entry) editReviewSeat(entry);
        }, { disabled: corePlayerCount === 0 }))),
      waitingForSeats && h('p', { class: 'fine' }, 'Fill the planned player seats or remove unused seats before shuffling.'),
      bagReference,
    ];
    const characterSetup = room.phase === 'lobby' && h('section', {
      class: 'panel stack role-bag', id: 'character-setup', 'aria-labelledby': 'character-setup-heading',
    },
    h('h2', { id: 'character-setup-heading', tabindex: -1 }, 'Character setup'),
    torInPlay() && h('p', { class: 'fine' },
      'Tor is active. Set characters in the Grimoire. Players learn their character and alignment privately when they die.'),
    seatPlan, h('p', { class: 'fine', 'data-character-setup-seats': true }, seatStatus), seatCountFeedback,
    (draft || bag) && demonSetup,
    draft ? roleDraftControls(draft, waitingForSeats) : bag || empty('Set the number of seats to plan character tokens.'),
    bagFeedback);
    if (travellerDraft && travellerDraft.gameId !== room.gameId) {
      travellerDraft = undefined;
      travellerStatus.textContent = '';
    }
    const travellers = room.phase !== 'ended' && (spectators.length > 0 || travellerDraft) && travellerControls(spectators, seats);
    return h('div', { class: 'stack' }, room.phase === 'night' && nightControls(seats),
      h('div', { class: 'actions' }, actionButton('Vote history', () => showTab('votes'))),
      npcControls(),
      boomdandyControls(),
      player ? playerControls(player, seats, roleOptions, draftAssignment ? draft : null, waitingForSeats)
        : panel('Grimoire', empty('Players appear here after taking a seat.')),
      travellers, settings, room.phase !== 'lobby' && currentGuide && panel(room.script.name, currentGuide), characterSetup);
  }

  function roleDraftControls(draft, waitingForSeats) {
    const pending = draft.assignments.filter(needsShownCharacter).length;
    const ready = draft.assignments.filter(entry => entry.roleId).length - pending;
    const demons = new Set(draft.assignments.filter(entry => roleFor(entry.roleId)?.team === 'demon').map(entry => entry.playerId));
    const incompatibleDemon = room.setupDemon === 'lilmonsta' && demons.size > 0;
    const tor = torInPlay();
    const sendLabel = tor ? 'Set characters' : 'Send characters';
    return [
      h('p', {}, draft.stale ? 'The seats changed. Edit character selection to start again.'
        : incompatibleDemon ? 'Remove the assigned Demon or select Ordinary Demon setup before sending.'
          : ready + ' of ' + draft.assignments.length + ' seats ready. '
            + (pending ? 'Choose the apparent character for the remaining private assignments.'
              : tor ? 'The characters stay private.' : 'Players see these assignments after you send.')),
      h('ul', { class: 'plain' }, draft.assignments.map(entry => {
        const { playerId, roleId, shownRoleId } = entry;
        const name = nameOf(playerId);
        const label = name + ' · ' + (roleFor(roleId)?.name ?? 'Unassigned');
        const seat = room.seats.indexOf(playerId);
        const previous = room.seats.at(seat - 1);
        const next = room.seats[(seat + 1) % room.seats.length];
        const reviewSeating = roleId === 'marionette' && !draft.stale && demons.size > 0 && seat !== -1
          && !demons.has(previous) && !demons.has(next);
        const needsShown = needsShownCharacter(entry);
        const action = needsShown ? tor ? 'Choose apparent character' : 'Choose shown character' : roleId ? 'Edit' : 'Assign';
        const actionLabel = action + (needsShown ? ' for ' : ' ') + name;
        const shown = roleId && shownRoleId && roleId !== shownRoleId ? roleFor(shownRoleId) : null;
        return h('li', {}, h('div', { class: 'actions' }, h('span', {}, label,
          shown && (tor ? ' · Apparent character ' : ' · Player sees ') + shown.name),
          actionButton(action, () => editReviewSeat(entry), { 'aria-label': actionLabel, disabled: draft.stale })),
          reviewSeating && h('p', { class: 'fine' }, 'For standard Marionette setup, seat ' + name + ' next to a Demon.'));
      })),
      waitingForSeats && h('p', { class: 'fine' }, 'Fill the planned player seats or remove unused seats before sending characters.'),
      h('div', { class: 'actions' },
        roomActionPrimary(sendLabel, () => confirmAction(tor ? 'Set the reviewed characters privately?' : 'Send the reviewed characters to players?', sendLabel,
          async feedback => {
            const sent = await act('sendRoleDraft', { version: draft.version }, feedback);
            if (sent) {
              grimoireFeedback('bag').textContent = tor ? 'Characters set privately.' : 'Characters sent.';
              focusCharacterSetup();
            }
            return sent;
          }),
        { disabled: waitingForSeats || draft.stale || incompatibleDemon || ready !== draft.assignments.length }),
        roomActionButton('Edit character selection', () => confirmAction('Return to character selection?', 'Edit character selection',
          async feedback => {
            const gameId = room.gameId;
            const returned = await act('discardRoleDraft', { version: draft.version }, feedback);
            if (!returned) return false;
            if (room.gameId === gameId && !room.roleDraft && draft.selectedRoleIds) {
              setBagDraft(draft.selectedRoleIds.slice(0, plannedCoreSeatCount()));
              persistBagDraft();
              drawView(true);
            }
            focusCharacterSetup();
            return true;
          }, h('p', {}, 'This clears the unsent seat assignments.')))),
      renderBagGuide(room, draft.assignments.map(entry => entry.roleId)),
    ];
  }

  function fiddlerToken() {
    const role = room.activeNpcs?.find(role => role.id === 'fiddler');
    return role ? npcToken(role) : h('span', { class: 'tag team-fabled' }, 'Fiddler');
  }

  function npcToken(role) {
    return host() && room.phase !== 'ended'
      ? actionButton(role.name, () => openNpcDialog(role.id), {
        id: role.id + '-npc', class: 'button small team-' + role.team, 'aria-haspopup': 'dialog',
      })
      : h('span', { class: 'tag team-' + role.team }, role.name);
  }

  function npcControls() {
    const active = room.activeNpcs ?? [];
    if (room.phase === 'ended' && !active.length) return null;
    return h('section', { class: 'panel room-npcs', 'aria-labelledby': 'room-npcs-heading' },
      h('h2', { id: 'room-npcs-heading' }, 'NPCs'),
      h('div', { class: 'actions' }, active.map(npcToken),
        room.phase !== 'ended' && actionButton('Add NPCs', () => openNpcDialog(null),
          { id: 'add-npcs', 'aria-haspopup': 'dialog' })));
  }

  function openNpcDialog(roleId) {
    selectedNpcId = roleId;
    npcStatus.textContent = '';
    fingerprints.delete('npc-dialog');
    renderNpcDialog();
    npcDialog.showModal();
  }

  function renderNpcDialog() {
    const active = room.activeNpcs ?? [];
    const selected = active.find(role => role.id === selectedNpcId);
    if (!host() || room.phase === 'ended' || (selectedNpcId && !selected)) {
      npcDialog.close();
      return;
    }
    const busy = Boolean(room.nomination || room.pointingVote);
    const canChoose = room.phase === 'day' && !busy;
    changed('npc-dialog', [selectedNpcId, active, room.npcRoles, room.phase, room.dayClosed, room.ferrymanDay, room.canToggleTor, busy], () => {
      const available = (room.npcRoles ?? []).filter(role => !active.some(entry => entry.id === role.id));
      const groups = ['fabled', 'loric'].map(team => {
        const roles = available.filter(role => role.team === team).sort((a, b) => a.name.localeCompare(b.name));
        return roles.length > 0 && h('section', {}, h('h3', { class: 'team-' + team }, teamLabel(team)),
          h('ul', { class: 'plain' }, roles.map(role => h('li', {},
            roomActionButton(role.name, () => changeNpc(role.id, true), {
              disabled: busy || role.id === 'tor' && !room.canToggleTor,
            }),
            h('p', { class: 'fine' }, role.ability)))));
      });
      const current = selected && [
        h('p', {}, selected.ability),
        selected.id === 'fiddler' && h('p', {}, 'Ask the Demon privately to choose a player of the opposing alignment, then announce both finalists. All seated players can choose between them, including the dead. Evil wins a tie.'),
        selected.id === 'fiddler' && roomActionPrimary('Choose Player',
          () => startPointing('fiddler', npcDialog, npcStatus), { disabled: !canChoose }),
        selected.id === 'ferryman' && (room.ferrymanDay !== undefined
          ? h('p', { class: 'fine' }, 'Ghost votes restored on day ' + room.ferrymanDay + '.')
          : roomActionPrimary('Restore spent ghost votes', () => {
            const expectedDay = room.day;
            npcDialog.close();
            confirmAction('Restore ghost votes for the final day?', 'Restore spent ghost votes',
              feedback => act('restoreGhostVotes', { expectedDay }, feedback));
          }, { disabled: !canChoose || room.dayClosed })),
        selected.id === 'gardener' && room.phase === 'lobby' && h('p', { class: 'fine' },
          'Use Assign by seat in Character setup, then review and send the characters.'),
        selected.id === 'tor' && !room.canToggleTor && h('p', { class: 'fine' },
          room.script.presetId === 'the-grand-tor' ? 'Tor is required by this preset.' : 'Set Tor before dealing characters.'),
      ];
      npcDialog.replaceChildren(
        h('h2', { id: 'npc-dialog-heading' }, selected?.name ?? 'Add a Non-Player Character'),
        ...(selected ? current.filter(Boolean) : [h('div', { class: 'night-card-scroll' }, groups,
          !available.length && h('p', {}, 'Every available NPC is in play.'))]),
        npcStatus,
        h('div', { class: 'actions' },
          selected && roomActionButton('Remove ' + selected.name, () => changeNpc(selected.id, false), {
            disabled: busy || selected.id === 'tor' && !room.canToggleTor,
          }),
          actionButton('Close', () => npcDialog.close())));
      if (roomActionPending) syncRoomActionControls();
    });
  }

  async function changeNpc(roleId, enabled) {
    if (!await act('setNpc', { roleId, enabled }, npcStatus)) return;
    if (npcDialog.open) npcDialog.close();
    (document.getElementById(enabled ? roleId + '-npc' : 'add-npcs') ?? content.firstElementChild)?.focus();
  }

  function boomdandyControls() {
    const survivors = room.pointingOptions?.boomdandySurvivors;
    if (!survivors) return null;
    const feedback = grimoireFeedback('boomdandy');
    return panel('Boomdandy',
      h('p', {}, 'Mark the explosion deaths in the Grimoire, then open Choose Player for the surviving players.'),
      roomActionPrimary('Boomdandy · Choose Player', () => startPointing('boomdandy', null, feedback),
        { disabled: Boolean(room.nomination || room.pointingVote) || survivors.length < 2 || survivors.length > 4 }),
      feedback);
  }

  async function startPointing(kind, dialog, feedback) {
    if (!await act('startPointing', { kind }, feedback)) return;
    if (dialog?.open) dialog.close();
    showTab('square');
  }

  function lilMonstaAction(playerId, dialog, feedback) {
    if (!host() || room.phase !== 'night' || !room.pointingOptions?.officialLilMonstaVoterIds?.includes(playerId)) return null;
    if (room.pointingOptions.lilMonstaJinx) return null;
    return roomActionButton('Lil’ Monsta · Choose Player', () => startPointing('lilmonsta', dialog, feedback),
      { disabled: Boolean(room.nomination || room.pointingVote) });
  }

  function travellerControls(spectators, seats) {
    const options = availableTravellers();
    const requested = spectators.find(member => member.travellerRequest);
    const draft = travellerDraft ?? {
      gameId: room.gameId,
      playerId: requested?.id ?? '',
      playerName: requested?.name,
      expectedRequest: requested?.travellerRequest,
      roleId: requested?.travellerRequest ?? '',
      alignment: '',
      afterId: '',
    };
    if (draft.playerId) travellerDraft = draft;
    const selected = spectators.find(member => member.id === draft.playerId);
    if (!spectators.length) {
      return panel('Travellers', h('p', { class: 'fine', role: 'status' },
        draft.playerName ? draft.playerName + ' is no longer available to seat.' : 'No spectators are available to seat.'));
    }
    if (!options.length) {
      return travellerDraft && panel('Travellers', h('p', { class: 'fine', role: 'status' }, 'All Traveller characters are in play.'));
    }
    const requestChanged = selected && draft.expectedRequest !== undefined && selected.travellerRequest !== draft.expectedRequest;
    const roleUnavailable = draft.roleId && !options.some(role => role.id === draft.roleId);
    const positionUnavailable = draft.afterId && !seats.some(member => member.id === draft.afterId);
    const feedback = !selected && draft.playerId ? draft.playerName + ' is no longer available to seat. Choose another spectator.'
      : requestChanged ? selected.name + (selected.travellerRequest ? ' changed' : ' withdrew') + ' their Traveller request.'
        : roleUnavailable ? 'The selected Traveller character is no longer available. Choose another character.'
          : positionUnavailable ? 'The selected seat is no longer available. Choose a new position.' : '';
    const guest = select('travellerPlayer', [['', 'Choose spectator'], ...spectators.map(member => [member.id,
      member.name + (member.travellerRequest ? ' · requested ' + roleFor(member.travellerRequest)?.name : '')])],
    selected?.id ?? '', { required: true, id: 'seat-traveller' });
    const character = select('travellerRole', [['', 'Choose character'], ...options.map(role => [role.id, role.name])],
      roleUnavailable ? '' : draft.roleId, { required: true, id: 'traveller-seat-role' });
    const alignment = select('travellerAlignment', [['', 'Choose privately'], ['good', 'Good'], ['evil', 'Evil']],
      draft.alignment, { required: true, id: 'traveller-seat-alignment' });
    const positionOptions = [['', 'After the last seat'], ...asOptions(seats)];
    if (positionUnavailable) positionOptions.push([draft.afterId, 'Previous seat unavailable']);
    const position = select('travellerPosition', positionOptions, draft.afterId, { id: 'traveller-seat-position' });
    if (positionUnavailable) position.selectedOptions[0].disabled = true;
    const remember = fields => {
      Object.assign(draft, fields);
      travellerDraft = draft;
      travellerStatus.textContent = '';
    };
    guest.addEventListener('change', () => {
      const next = spectators.find(member => member.id === guest.value);
      remember({ playerId: guest.value, playerName: next?.name, expectedRequest: next?.travellerRequest, roleId: next?.travellerRequest ?? '' });
      drawView(true);
    });
    character.addEventListener('change', () => {
      remember({ roleId: character.value });
      if (roleUnavailable) drawView(true);
    });
    alignment.addEventListener('change', () => remember({ alignment: alignment.value }));
    position.addEventListener('change', () => {
      remember({ afterId: position.value });
      if (positionUnavailable) drawView(true);
    });
    const review = requestChanged && actionButton(selected.travellerRequest ? 'Review updated request' : 'Choose role manually', () => {
      remember({ expectedRequest: selected.travellerRequest, roleId: selected.travellerRequest ?? '' });
      drawView(true);
      document.getElementById('traveller-seat-role')?.focus({ preventScroll: true });
    });
    const form = h('form', { class: 'stack traveller-seat-form', onsubmit: async event => {
      event.preventDefault();
      if (feedback || !selected || draft.gameId !== room.gameId) return;
      const { playerId, expectedRequest } = draft;
      const saved = await act('seatTraveller', { playerId, roleId: character.value, alignment: alignment.value,
        afterId: position.value || undefined, expectedRequest }, travellerStatus);
      if (saved && room.gameId === draft.gameId) {
        if (travellerDraft === draft && draft.playerId === playerId) travellerDraft = undefined;
        activePlayer = playerId;
        drawView(true);
      }
    } }, h('div', { class: 'grid two' }, field('Spectator', guest), field('Traveller character', character),
      field('Private alignment', alignment), field('Seat after', position)),
    feedback && h('p', { class: 'fine', role: 'status' }, feedback),
    h('div', { class: 'actions' }, review, h('button', { ...roomAction, class: 'button small primary', type: 'submit',
      disabled: Boolean(room.nomination || feedback || !selected) }, 'Seat Traveller')), travellerStatus);
    return panel('Travellers', form);
  }

  async function chooseNightPlayer(playerId, nightChat, feedback) {
    feedback.textContent = '';
    if (nightChat && nightChat.ownerId !== playerId
      && !(await act('voiceVisitCottage', { playerId: null, chatId: nightChat.id }, feedback))) return false;
    if (room.phase !== 'night') return false;
    if (playerId && !occupiedPlayers().some(({ id }) => id === playerId)) {
      feedback.textContent = 'That player is no longer seated.';
      return false;
    }
    activeNightPlayer = playerId;
    drawView();
    return true;
  }

  function nightConditions(playerId) {
    const player = person(playerId);
    const labels = (room.reminders ?? []).filter(note => note.playerId === playerId && !note.flipped)
      .map(note => note.text.toLowerCase());
    const drunk = player.roleId === 'drunk' || labels.some(label => label === 'is the drunk' || /^drunk(?: [1-3])?$/.test(label));
    const life = player.registersAsDead ? 'Alive · Appears dead to the town' : !player.alive && 'Dead';
    return [life, drunk && 'Drunk', labels.includes('poisoned') && 'Poisoned'].filter(Boolean);
  }

  function zombuulWakeHint(step) {
    if (step?.roleId === 'lunatic') return null;
    const player = step && person(step.playerId);
    if (!(player?.canRegisterAsDead || player?.registersAsDead) || typeof room.dayDeath !== 'boolean') return null;
    return room.dayDeath ? 'Skip this wake. Someone died or appeared to die today.'
      : 'Nobody died today. Wake the Zombuul if their ability is working.';
  }

  function nightControls(seats) {
    const contacts = seats.filter(player => !player.vacant);
    const contactIds = new Set(contacts.map(({ id }) => id));
    const order = room.nightOrder.filter(({ playerId }) => contactIds.has(playerId));
    const nightChat = room.voice?.nightChat;
    const contactId = nightChat?.ownerId ?? activeNightPlayer;
    const selected = contactIds.has(contactId) ? contactId : '';
    const prompts = room.nightPrompts ?? [];
    const observers = new Map((room.wraithObservers ?? []).map(observer => [observer.playerId, observer]));
    const contactFeedback = grimoireFeedback('night-contact');
    const promptStatuses = new Map();
    for (const prompt of prompts) {
      if (prompt.response === null) promptStatuses.set(prompt.playerId, 'Awaiting reply');
      else if (!promptStatuses.has(prompt.playerId)) promptStatuses.set(prompt.playerId, 'Reply received');
    }
    const target = select('nightRecipient', [['', 'Choose a player'], ...contacts.map(({ id, name }) =>
      [id, [name, promptStatuses.get(id)].filter(Boolean).join(' · ')])], selected, {
      id: 'night-player', onchange: async event => {
        const control = event.currentTarget;
        if (!(await chooseNightPlayer(control.value, nightChat, contactFeedback))) control.value = selected;
      },
    });
    const steps = [...(room.nightMilestones ?? []), ...order].sort((a, b) => a.order - b.order);
    const list = h('ol', { class: 'night-order' }, steps.map(step => {
      if (!step.playerId) return h('li', {}, nightMilestone(step, contactIds));
      const { playerId, roleId, abilityRoleId, firstNight, done, skipped } = step;
      const role = roleFor(roleId);
      const ability = roleFor(abilityRoleId) ?? role;
      const instructions = roleId === 'poppygrower' && room.day === 0 && room.nightBriefing.lilMonsta
        ? 'Use the Lil’ Monsta step for this opening wake.'
        : (room.day === 0 || firstNight ? ability?.firstNightReminder : ability?.otherNightReminder)
          ?.replace(/:reminder:/g, '').trim();
      const wakeHint = zombuulWakeHint(step);
      const observer = observers.get(playerId);
      return h('li', {}, button([
        h('strong', {}, [nameOf(playerId), role?.name, ...nightConditions(playerId)].join(' · ')),
        abilityRoleId && h('small', {}, 'Wakes for ' + ability.name),
        (wakeHint || instructions) && h('small', {}, wakeHint || instructions),
        observer && person(playerId).alive
          && h('small', {}, observer.enabled ? wraithEyeStates[observer.mode] : 'Wraith ability suspended'),
        (done || promptStatuses.has(playerId)) && h('small', {}, done ? skipped ? 'Skipped' : 'Done' : promptStatuses.get(playerId)),
      ], () => chooseNightPlayer(playerId, nightChat, contactFeedback), {
        id: 'night-step-' + playerId, class: 'night-order-entry', 'aria-pressed': String(selected === playerId),
      }));
    }));
    return h('section', { class: 'panel night-controls', 'aria-labelledby': 'night-order-heading' },
      h('h2', { id: 'night-order-heading' }, room.day === 0 ? 'First night order' : 'Night order'),
      h('div', { class: 'night-workflow' },
        h('div', {}, h('h3', {}, 'Night checklist'), list),
        h('div', { class: 'stack' }, field('Night contact', target), contactFeedback,
          selected && nightContact(selected, prompts.filter(prompt => prompt.playerId === selected), nightChat,
            order.find(step => step.playerId === selected), observers.get(selected)))));
  }

  function nightMilestone(step, contactIds) {
    if (step.id === 'dusk') return [h('strong', {}, 'Dusk'), h('small', {}, 'Check that everyone has entered their night cottage.')];
    if (step.id === 'dawn') {
      const feedback = grimoireFeedback('dawn');
      return [h('strong', {}, 'Dawn'),
        h('div', { class: 'actions' }, roomActionButton('Begin day', () => beginDay(feedback))), feedback];
    }
    if (step.id === 'tor-opening') return [h('strong', {}, 'Tor · Hidden identities'),
      h('small', {}, 'Use neutral prompts. Players learn their character and alignment privately when they die.')];
    if (step.id === 'poppy-grower-briefing') {
      const briefing = room.nightBriefing;
      const groups = [['minion', briefing.minions], ['demon', briefing.demons.filter(id => !briefing.legion?.includes(id))],
        ['legion', briefing.legion ?? []]];
      const hasRecipients = groups.some(([, ids]) => ids.some(id => contactIds.has(id)));
      return [h('strong', {}, 'Poppy Grower · Team information'),
        h('small', {}, 'Keep team information private until the ability allows introductions.'),
        room.day === 0 && !briefing.lilMonsta && h('div', { class: 'actions' },
          briefing.demons.filter(id => contactIds.has(id) && canSendBluffs(id)).map(id =>
            actionButton('Send bluffs to ' + nameOf(id), () => openNightCard(id, 'bluffs'), { 'aria-haspopup': 'dialog' }))),
        !briefing.lilMonsta && hasRecipients && h('details', { class: 'night-team-reveal',
          open: Boolean(content.querySelector('.night-team-reveal')?.open) }, h('summary', {}, 'Send team information'),
          h('div', { class: 'actions' }, groups.flatMap(([kind, ids]) => ids.filter(id => contactIds.has(id)).map(id =>
            actionButton(nightCardTitles[kind] + ' for ' + nameOf(id), () => openNightCard(id, kind), { 'aria-haspopup': 'dialog' }))))),
        briefing.lilMonsta && h('small', {}, 'Use the Lil’ Monsta wake below for its setup and nightly choices.')];
    }
    if (step.id === 'toymaker-attack') return toymakerNightControls(contactIds);
    if (step.kind) {
      const recipients = step.recipients.filter(id => contactIds.has(id));
      const bluffRecipients = ['demon', 'legion'].includes(step.kind) ? recipients.filter(canSendBluffs) : [];
      const marionettes = step.kind === 'demon' && room.nightBriefing.standard
        ? (room.nightBriefing.marionettes ?? []).filter(id => contactIds.has(id)) : [];
      const teamRecipients = marionettes.length && !room.nightBriefing.minions.length ? [] : recipients;
      const briefingNote = step.kind === 'legion'
        ? room.nightBriefing.magician ? 'Wake Legion in separate groups. Show which players are good and leave out the Magician.'
          : 'Review the other Legion together. Bluffs are optional.'
        : room.nightBriefing.standard ? 'Send each player their private information.'
          : 'Check the script’s setup and jinxes before sending team information.';
      return [h('strong', {}, nightCardTitles[step.kind]),
        h('small', {}, briefingNote),
        teamRecipients.length > 0 && h('div', { class: 'actions' }, teamRecipients.map(id => actionButton('Send to ' + nameOf(id),
          () => openNightCard(id, step.kind), { 'aria-haspopup': 'dialog' }))),
        marionettes.length > 0 && h('div', { class: 'actions' }, recipients.flatMap(id => marionettes.map(playerId =>
          actionButton('Show Marionette to ' + nameOf(id), () => openNightCard(id, 'characters', {
            characterPlayerId: playerId, roleId: 'marionette',
          }), { 'aria-haspopup': 'dialog' })))),
        bluffRecipients.length > 0 && h('div', { class: 'actions' },
          bluffRecipients.map(id => actionButton('Send bluffs to ' + nameOf(id),
            () => openNightCard(id, 'bluffs'), { 'aria-haspopup': 'dialog' })))];
    }
    const role = roleFor(step.roleId);
    const voter = room.pointingOptions?.officialLilMonstaVoterIds?.[0];
    const instructions = (room.day === 0 ? role?.firstNightReminder : role?.otherNightReminder)?.replace(/:reminder:/g, '').trim();
    if (step.id === 'lilmonsta' && room.pointingOptions?.lilMonstaJinx) return lilMonstaJinxControls(contactIds);
    const feedback = step.id === 'lilmonsta' && voter && grimoireFeedback('lil-monsta-milestone', voter);
    return [h('strong', {}, role?.name), instructions && h('small', {}, instructions),
      feedback && h('div', { class: 'actions' }, lilMonstaAction(voter, null, feedback)), feedback];
  }

  function lilMonstaJinxControls(contactIds) {
    const { lilMonstaJinx, lilMonstaBabysitterId, officialLilMonstaVoterIds } = room.pointingOptions;
    const contacts = officialLilMonstaVoterIds.filter(id => contactIds.has(id) && person(id)?.alive);
    const choice = select('lilMonstaBabysitter', [['', 'Choose a living Minion'], ...contacts.map(id => [id, nameOf(id)])],
      lilMonstaBabysitterId ?? '', { required: true });
    const feedback = grimoireFeedback('lil-monsta-jinx');
    const name = lilMonstaJinx === 'magician' ? 'Magician' : 'Poppy Grower';
    const advice = lilMonstaJinx === 'magician' ? 'The Storyteller chooses which Minion babysits.'
      : 'Ask Minions one at a time in private until one accepts. Tell only the babysitter.';
    return [h('strong', {}, 'Lil’ Monsta · ' + name + ' jinx'), h('small', {}, advice),
      contacts.length > 0 && h('div', { class: 'actions' }, contacts.map(id =>
        actionButton('Contact ' + nameOf(id), () => chooseNightPlayer(id, room.voice?.nightChat, feedback)))),
      contacts.length > 0 && h('form', { class: 'stack', onsubmit: async event => {
        event.preventDefault();
        if (await act('setLilMonstaBabysitter', { playerId: choice.value, expectedBabysitterId: lilMonstaBabysitterId,
          ...nightDeliveryContext(choice.value) }, feedback)) {
          feedback.textContent = 'Babysitter marked in the Grimoire.';
        }
      } }, field('Private babysitter', choice),
      h('div', { class: 'actions' }, h('button', { ...roomAction, class: 'button small', type: 'submit' }, 'Mark babysitter'))),
      feedback];
  }

  function toymakerNightControls(contactIds) {
    const text = 'Final Night: No Attack';
    const marker = room.reminders.find(note => note.sourceRoleId === 'toymaker' && note.text === text);
    const available = room.nightBriefing.demons.filter(id => contactIds.has(id));
    const feedback = grimoireFeedback('toymaker-attack');
    return [h('strong', {}, 'Toymaker · Skip one attack'),
      h('small', {}, marker ? nameOf(marker.playerId) + ' still owes a night without attacking.'
        : 'Use this reminder to track the Demon’s required night without an attack.'),
      h('div', { class: 'actions' }, marker && room.day > 0
        ? roomActionButton('Record skipped attack', () => act('removeReminder', { id: marker.id }, feedback))
        : !marker && available.map(playerId => roomActionButton('Mark ' + nameOf(playerId), () =>
          act('reminder', { playerId, text, sourceRoleId: 'toymaker', expectedReplacementId: null }, feedback)))),
      feedback];
  }

  function canViewBluffs() {
    return Boolean(room.bluffs?.length && (host() || !room.nightPrompts?.some(prompt => prompt.card?.kind === 'bluffs')));
  }

  function bluffChoices(playerId) {
    const { demons, bluffs, lunaticIds, lunaticBluffs, customBluffs } = room.nightBriefing;
    return lunaticIds?.includes(playerId) ? lunaticBluffs
      : customBluffs && demons.includes(playerId) ? customBluffs : bluffs;
  }

  function canSendBluffs(playerId) {
    return bluffChoices(playerId).length >= (room.nightBriefing.duplicateBluffs ? 1 : 3);
  }

  function playerBluffs(className) {
    if (host() || !canViewBluffs()) return null;
    const roleIds = room.bluffs?.[0]?.roleIds;
    if (!roleIds?.length) return null;
    return h('section', { class: className, 'aria-label': 'Demon bluffs' },
      h('h3', {}, 'Demon bluffs'), nightCardDetails({ kind: 'bluffs', roleIds }));
  }

  function bluffsPanel() {
    if (!host()) return playerBluffs('panel bluffs-list');
    return panel('Bluffs', h('div', { class: 'bluffs-list' }, room.bluffs.map(({ playerId, roleIds }) =>
      h('section', {}, h('h3', {}, nameOf(playerId)), nightCardDetails({ kind: 'bluffs', roleIds })))));
  }

  function nightCardDetails(card) {
    if (['minion', 'demon', 'legion'].includes(card.kind)) {
      const group = (label, team, names) => h('div', { class: 'night-card-team' },
        h('dt', { class: 'team-' + team }, label),
        h('dd', {}, names.length
          ? h('ul', { class: 'night-card-names', role: 'list' }, names.map(name => h('li', {}, name)))
          : h('span', { class: 'fine' }, 'None')));
      return h('dl', { class: 'night-card-content night-card-teams' }, card.kind === 'legion'
        ? [card.legion.length > 0 && group('Other Legion', 'demon', card.legion),
          card.good.length > 0 && group('Good players', 'townsfolk', card.good)]
        : [card.kind === 'minion' && group(card.demons.length === 1 ? 'Demon' : 'Demons', 'demon', card.demons),
          group(card.kind === 'minion' ? 'Other Minions' : 'Minions', 'minion', card.minions)]);
    }
    if (card.roleIds) {
      const roles = h('ul', { class: 'night-card-roles', role: 'list' }, card.roleIds.map(id => {
        const role = roleFor(id);
        return h('li', {},
          h('span', { class: 'night-card-role-art' }, roleMarker(role)),
          h('span', { class: role && 'team-' + role.team }, role?.name ?? 'Unassigned'));
      }));
      return h('div', { class: 'night-card-content night-card-role-content' },
        card.kind === 'characters' && card.playerName && h('p', { class: 'night-card-subject' }, card.playerName),
        roles);
    }
    if (card.kind === 'grimoire') return grimoireSnapshot(card);
    const value = card.kind !== 'answer' ? card.value : card.value ? 'Yes' : 'No';
    const signal = h('p', { class: 'night-card-value' }, value);
    return card.context ? h('div', { class: 'night-card-content' }, h('p', {}, card.context), signal) : signal;
  }

  function snapshotSeatCount(card) {
    const count = card.players.length;
    return count + (count === 1 ? ' seat' : ' seats');
  }

  function grimoireSnapshot(card) {
    return h('ol', { class: 'snapshot-seats', role: 'list', 'aria-label': 'Grimoire snapshot seats' }, card.players.map(player => {
      const role = roleFor(player.roleId);
      const showsDifferentRole = player.shownRoleId && player.shownRoleId !== player.roleId;
      return h('li', { class: 'snapshot-seat' },
        h('div', { class: 'snapshot-seat-heading' }, h('strong', { class: 'snapshot-seat-name' }, player.name),
          h('span', { class: 'fine snapshot-seat-meta' }, player.alive ? 'Alive' : 'Dead',
            player.alignment && [' · ', h('span', { 'data-alignment': player.alignment }, teamLabel(player.alignment))])),
        h('div', { class: 'snapshot-seat-role' }, roleMarker(role), h('div', {},
          h('strong', {}, role?.name ?? 'Unassigned'),
          showsDifferentRole && h('p', { class: 'fine' }, 'Sees ' + (roleFor(player.shownRoleId)?.name ?? 'Unassigned')))),
        player.reminders.length > 0 && h('ul', { class: 'snapshot-seat-reminders', 'aria-label': 'Reminders for ' + player.name },
          player.reminders.map(note => h('li', {}, note.text, note.flipped && ' (flipped)'))));
    }));
  }

  function nightSeatChoices(label, name, checkedIds) {
    const listClass = name === 'playerId' ? 'snapshot-seat-choices' : 'night-card-scroll';
    return h('fieldset', {}, h('legend', {}, label), h('div', { class: listClass },
      players().map(player => h('label', { class: 'check' },
        h('input', { type: 'checkbox', name, value: player.id, checked: checkedIds.includes(player.id) }), player.name))));
  }

  function nightCardFields(kind, playerId, selection) {
    const { demons, minions, standard, legion, magician, poppyGrower } = room.nightBriefing;
    const prefill = standard || (poppyGrower && !magician);
    if (kind === 'minion') {
      const ownTeam = prefill && minions.includes(playerId);
      return [nightSeatChoices('Show as Demon', 'demonId', ownTeam ? demons : []),
        nightSeatChoices('Show as other Minions', 'minionId', ownTeam ? minions.filter(id => id !== playerId) : [])];
    }
    if (kind === 'demon') return nightSeatChoices('Show as Minions', 'minionId', prefill && demons.includes(playerId) ? minions : []);
    if (kind === 'legion') return [
      nightSeatChoices('Show as other Legion', 'legionId', magician ? [] : legion.filter(id => id !== playerId)),
      magician && nightSeatChoices('Show as good', 'goodId', []),
    ];
    if (kind === 'bluffs' || kind === 'characters') {
      const bluff = kind === 'bluffs';
      const roles = bluff ? bluffChoices(playerId).map(roleFor) : reminderRoles();
      const options = [['', bluff ? 'Choose a character' : 'Choose a role'], ...roles.map(role => [role.id, role.name])];
      if (bluff) return [1, 2, 3].map(index => field('Bluff ' + index, select('roleId', options, '', { required: true })));
      return [field('Choose a player', select('characterPlayerId', [['', 'Choose a player'], ...asOptions(players())],
        selection?.characterPlayerId ?? '', { required: true })),
        field('Choose a role', select('roleId', options, selection?.roleId ?? '', { required: true })),
        field('Choose a second role (optional)', select('roleId', options, ''))];
    }
    if (kind === 'number' || kind === 'answer') {
      return [field('Card title (optional)', h('input', { type: 'text', name: 'title', maxlength: nightCardTextLimits.title })),
        field('Context (optional)', h('input', { type: 'text', name: 'context', maxlength: nightCardTextLimits.context })),
        kind === 'number' ? field('Number', h('input', { type: 'number', name: 'value', min: 0, max: 20, value: 0, required: true }))
          : field('Answer', select('value', [['yes', 'Yes'], ['no', 'No']], 'yes'))];
    }
    const shareable = snapshotReminders(room.reminders);
    return [nightSeatChoices('Seats to include', 'playerId', room.seats),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'includeReminders', checked: true }), 'Include reminders'),
      shareable.length > 0 && h('fieldset', { class: 'snapshot-reminder-choices' }, h('legend', {}, 'Reminders to include'),
        h('div', { class: 'snapshot-reminder-list' }, shareable.map(note => h('label', { class: 'check', 'data-snapshot-seat': note.playerId },
          h('input', { type: 'checkbox', name: 'reminderId', value: note.id, checked: true }),
          nameOf(note.playerId) + ' · ' + note.text + (note.flipped ? ' (flipped)' : '')))))];
  }

  function readNightCard(kind, form) {
    const data = new FormData(form);
    if (kind === 'minion' || kind === 'demon') {
      return { kind, demonIds: data.getAll('demonId'), minionIds: data.getAll('minionId'),
        ...(data.has('confirmTeamReveal') && { confirmTeamReveal: true }) };
    }
    if (kind === 'legion') return { kind, legionIds: data.getAll('legionId'), goodIds: data.getAll('goodId'),
      ...(data.has('confirmTeamReveal') && { confirmTeamReveal: true }) };
    if (kind === 'bluffs' || kind === 'characters') {
      return { kind, roleIds: data.getAll('roleId').filter(Boolean),
        ...(kind === 'characters' && { characterPlayerId: data.get('characterPlayerId') }) };
    }
    if (kind === 'number' || kind === 'answer') {
      return { kind, value: kind === 'number' ? Number(data.get('value')) : data.get('value') === 'yes',
        title: data.get('title'), context: data.get('context') };
    }
    const playerIds = data.getAll('playerId');
    const includeReminders = data.has('includeReminders');
    const sharedSeats = includeReminders ? new Map(snapshotReminders(room.reminders).map(note => [note.id, note.playerId])) : null;
    const reminderIds = includeReminders ? Array.from(form.querySelectorAll('[data-snapshot-seat] input:checked'))
      .filter(input => playerIds.includes(input.parentElement.dataset.snapshotSeat)
        && sharedSeats.get(input.value) === input.parentElement.dataset.snapshotSeat)
      .map(input => input.value) : [];
    return { kind, playerIds, includeReminders, reminderIds };
  }

  function openNightCard(playerId, kind, selection) {
    const delivery = nightDeliveryContext(playerId);
    const recipientChanged = () => !room.seats.includes(playerId)
      || nightDeliveryContext(playerId).expectedOccupancyId !== delivery.expectedOccupancyId;
    const snapshot = kind === 'grimoire';
    let expectedCard;
    let sending = false;
    const preview = h('div', { class: 'night-card-preview' });
    const previewHeading = h('h3', {}, snapshot ? 'Player preview' : 'Preview');
    const fields = nightCardFields(kind, playerId, selection);
    const confirmTeamReveal = room.nightBriefing.poppyGrower && ['minion', 'demon', 'legion'].includes(kind);
    const feedback = notice();
    const sendCard = h('button', { class: 'button small primary', type: 'submit' }, 'Send card');
    const form = h('form', { class: 'stack', oninput: refreshPreview, onsubmit: async event => {
      event.preventDefault();
      if (sendCard.disabled) return;
      if (recipientChanged()) {
        refreshPreview(false);
        return;
      }
      const config = readNightCard(kind, form);
      sending = true;
      sendCard.disabled = true;
      const sent = await act('nightCard', { ...config, playerId, expectedCard, ...delivery }, feedback);
      sending = false;
      if (!nightCardDialog.open || !form.isConnected) return;
      if (sent) nightCardDialog.close();
      else refreshPreview(false);
    } }, snapshot ? h('div', { class: 'snapshot-composer-layout' },
      h('div', { class: 'stack snapshot-options' }, fields),
      h('section', { class: 'snapshot-preview' }, previewHeading, preview))
      : [fields, confirmTeamReveal && h('label', { class: 'check' },
        h('input', { type: 'checkbox', name: 'confirmTeamReveal', required: true }), 'The team should learn this information now'),
        previewHeading, preview],
    h('footer', { class: snapshot ? 'night-card-dialog-footer' : '' }, feedback,
      h('div', { class: 'actions' }, sendCard, actionButton('Cancel', () => nightCardDialog.close()))));

    function refreshPreview(clearFeedback = true) {
      const config = readNightCard(kind, form);
      if (kind === 'grimoire') {
        const choices = form.querySelector('.snapshot-reminder-choices');
        if (choices) {
          for (const label of choices.querySelectorAll('[data-snapshot-seat]')) {
            label.hidden = !config.playerIds.includes(label.dataset.snapshotSeat)
              || !room.reminders.some(note => note.id === label.firstElementChild.value && note.playerId === label.dataset.snapshotSeat);
          }
          choices.hidden = !config.includeReminders || !choices.querySelector('[data-snapshot-seat]:not([hidden])');
        }
      }
      const invalidSeat = [playerId, ...(config.playerIds ?? []), ...(config.demonIds ?? []), ...(config.minionIds ?? []),
        ...(config.legionIds ?? []), ...(config.goodIds ?? []),
        ...(config.characterPlayerId ? [config.characterPlayerId] : [])]
        .some(id => !room.seats.includes(id));
      const roleIds = config.roleIds;
      const allowDuplicates = kind === 'bluffs' && room.nightBriefing.duplicateBluffs;
      const allowedBluffs = kind === 'bluffs' ? bluffChoices(playerId) : null;
      const invalidRole = roleIds && ((!allowDuplicates && new Set(roleIds).size !== roleIds.length)
        || roleIds.some(id => !roleFor(id) || (allowedBluffs && !allowedBluffs.includes(id))));
      const noSelection = (kind === 'grimoire' && !config.playerIds.length)
        || (kind === 'minion' && !config.demonIds.length && !config.minionIds.length)
        || (kind === 'legion' && !config.legionIds.length && !config.goodIds.length);
      const legionSeats = kind === 'legion' && [playerId, ...config.legionIds, ...config.goodIds];
      const duplicateLegionSeat = legionSeats && new Set(legionSeats).size !== legionSeats.length;
      const changedRecipient = recipientChanged();
      const invalid = !form.checkValidity() || changedRecipient || invalidSeat || Boolean(invalidRole) || noSelection || duplicateLegionSeat;
      sendCard.disabled = sending || invalid;
      expectedCard = invalid ? undefined : makeNightCard(room, config);
      if (expectedCard) {
        preview.replaceChildren();
        if (kind === 'number' || kind === 'answer') preview.append(h('strong', {}, nightCardTitle(expectedCard)));
        preview.append(nightCardDetails(expectedCard));
      } else {
        preview.replaceChildren(h('p', { class: 'fine' }, changedRecipient ? 'The recipient’s seat changed. Reopen the card before sending.'
          : invalidSeat ? 'A selected seat has left the game.' : 'Complete the card with valid selections.'));
      }
      if (clearFeedback) feedback.textContent = '';
    }

    const explanation = snapshot
      ? [h('p', { class: 'fine' }, 'The player sees this snapshot until you remove it or end the night. Custom reminders are omitted.')]
      : kind === 'bluffs' && room.nightBriefing.customBluffs && room.nightBriefing.demons.includes(playerId)
        ? [h('p', { class: 'fine' }, 'String Theory can show apparent characters as bluffs. Check the setup guide and review your picks.')] : [];
    nightCardDialog.classList.toggle('night-card-snapshot', snapshot);
    nightCardDialog.replaceChildren(h('h2', { id: 'night-card-heading' }, nightCardTitles[kind] + ' for ' + nameOf(playerId)),
      ...explanation, form);
    refreshPreview();
    nightCardDialog.showModal();
  }

  function quickNightCards(playerId, feedback) {
    const player = person(playerId);
    const { tor, legion, poppyGrower, lilMonsta } = room.nightBriefing;
    const cards = tor ? [] : nightSignalOptions(roleFor(player?.shownRoleId ?? player?.roleId), 'card', room.day);
    const delivery = nightDeliveryContext(playerId);
    return h('details', { id: 'night-quick-cards', open: Boolean(content.querySelector('#night-quick-cards')?.open) },
      h('summary', {}, 'Quick cards'),
      h('div', { class: 'actions night-card-tools' }, Object.entries(nightCardTitles).filter(([kind]) => {
        if (['minion', 'demon', 'legion'].includes(kind)) {
          return !tor && !poppyGrower && !lilMonsta && (kind !== 'legion' || legion?.includes(playerId));
        }
        return !(tor && kind === 'bluffs');
      }).map(([kind, title]) =>
        actionButton(kind === 'grimoire' ? 'Show Grimoire' : title, () => openNightCard(playerId, kind), {
          'aria-haspopup': 'dialog', disabled: kind === 'bluffs' && !canSendBluffs(playerId),
        }))),
      cards.length > 0 && h('div', { class: 'actions', 'aria-label': 'Character night cards' },
        cards.map(label => roomActionButton('Send ' + label, () => act('configuredNightCard', { playerId, label, ...delivery }, feedback)))),
      feedback);
  }

  function nightInvites(chat, talk) {
    const { id: chatId, ownerId, memberIds, invites } = chat;
    const busy = room.voice.nightBusyPlayerIds ?? [];
    const available = occupiedPlayers().filter(player =>
      !busy.includes(player.id) && !memberIds.includes(player.id) && !invites.some(invite => invite.playerId === player.id));
    const draft = nightInviteDraft;
    const pickerOpen = Boolean(draft && available.length);
    const toggle = roomActionButton('Invite players', () => {
      nightInviteDraft = pickerOpen ? undefined : new Set();
      nightInviteStatus.textContent = '';
      drawView(true);
      const focus = pickerOpen ? '#night-invite-toggle' : '#night-invite-picker input';
      content.querySelector(focus)?.focus({ preventScroll: true });
    }, {
      id: 'night-invite-toggle', 'aria-expanded': String(pickerOpen), 'aria-controls': pickerOpen ? 'night-invite-picker' : null,
      disabled: !available.length,
    });
    const joined = h('p', { class: 'fine' }, h('strong', {}, 'In chat'), ' · ',
      nameOf(ownerId) + ', ' + room.you.name + ' (you)');
    const guests = memberIds.filter(id => id !== ownerId && id !== room.you.id);
    const guestList = guests.length > 0 && h('ul', { class: 'night-invites-list', 'aria-label': 'Guests in private night chat' },
      guests.map(playerId => {
        const name = nameOf(playerId);
        return h('li', { class: 'section-head' }, h('span', {}, name),
          roomActionButton('Remove', async () => {
            if (await act('voiceRemoveNightGuest', { chatId, playerId }, nightInviteStatus)) {
              content.querySelector('#night-invite-toggle')?.focus({ preventScroll: true });
            }
          }, { id: 'night-guest-remove-' + playerId, 'aria-label': 'Remove ' + name + ' from private night chat' }));
      }));
    const pending = invites.length > 0 && h('ul', { class: 'night-invites-list', 'aria-label': 'Pending invitations' },
      invites.map(({ id, playerId }) => h('li', { class: 'section-head' },
        h('span', {}, nameOf(playerId) + ' · Invited'),
        roomActionButton('Cancel', async () => {
          if (await act('voiceCancelNightInvite', { inviteId: id }, nightInviteStatus)) {
            content.querySelector('#night-invite-toggle')?.focus({ preventScroll: true });
          }
        }, { id: 'night-invite-cancel-' + playerId, 'aria-label': 'Cancel invitation for ' + nameOf(playerId) }))));
    let picker;
    if (pickerOpen) {
      const selected = () => available.filter(({ id }) => draft.has(id)).map(({ id }) => id);
      const sendInvites = h('button', { ...roomAction, type: 'submit', id: 'night-invite-send',
        class: 'button small primary', disabled: !selected().length }, 'Send invites');
      picker = h('form', { id: 'night-invite-picker', class: 'stack night-invite-picker', onsubmit: async event => {
        event.preventDefault();
        if (sendInvites.disabled || !(await act('voiceInviteNight', { chatId, playerIds: selected() }, nightInviteStatus))) return;
        if (nightInviteDraft !== draft) return;
        nightInviteDraft = undefined;
        drawView(true);
        const focus = content.querySelector('#night-invite-toggle:not(:disabled)') ?? content.querySelector('#night-private-voice');
        focus?.focus({ preventScroll: true });
      } },
      h('fieldset', {}, h('legend', {}, 'Choose players'), h('div', { class: 'night-card-scroll' },
        available.map(({ id, name }) => h('label', { class: 'check' },
          h('input', { ...roomAction, id: 'night-invite-player-' + id, name: 'playerIds', value: id,
            type: 'checkbox', checked: draft.has(id),
            onchange: event => {
              if (event.target.checked) draft.add(id);
              else draft.delete(id);
              sendInvites.disabled = !selected().length;
            } }), name)))),
      h('div', { class: 'actions' }, sendInvites));
    }
    return h('div', { class: 'stack night-invites' }, h('div', { class: 'actions' }, talk, toggle), picker,
      joined, guestList, pending, nightInviteStatus);
  }

  function nightContact(playerId, prompts, nightChat, step, observer) {
    const conditions = nightConditions(playerId);
    const wakeHint = zombuulWakeHint(step);
    const canManageWraith = observer && person(playerId).alive;
    const wakeFeedback = grimoireFeedback('night-wake', playerId);
    const callFeedback = grimoireFeedback('night-call', playerId);
    const cardFeedback = grimoireFeedback('night-card', playerId);
    const promptFeedback = grimoireFeedback('night-prompt', playerId);
    const sentFeedback = grimoireFeedback('night-sent', playerId);
    const delivery = nightDeliveryContext(playerId);
    const saved = nightDrafts.get(playerId);
    const previous = saved?.delivery;
    const draft = previous && previous.expectedGameId === delivery.expectedGameId && previous.expectedDay === delivery.expectedDay
      && previous.expectedOccupancyId === delivery.expectedOccupancyId ? saved : { delivery, text: '', count: '0', excludeSelf: false };
    nightDrafts.set(playerId, draft);
    const count = h('input', { id: 'night-choice-count', type: 'number', name: 'nightChoiceCount', min: 0,
      required: true, value: draft.count, oninput: event => {
        draft.count = event.currentTarget.value;
        updateChoiceLimit();
      } });
    const exclude = h('input', { id: 'night-exclude-self', type: 'checkbox', onchange: event => {
      draft.excludeSelf = event.currentTarget.checked;
      updateChoiceLimit();
    } });
    function updateChoiceLimit() {
      exclude.disabled = !(count.valueAsNumber > 0) || room.seats.length < 2;
      exclude.checked = !exclude.disabled && draft.excludeSelf;
      count.max = String(room.seats.length - Number(exclude.checked));
    }
    updateChoiceLimit();
    const text = h('textarea', { id: 'night-prompt-text', name: 'nightPrompt', rows: 2, maxlength: 500, required: true,
      oninput: event => { draft.text = event.target.value; } }, draft.text);
    const form = h('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      const message = text.value;
      const choice = count.value;
      const excludeSelf = draft.excludeSelf;
      if (await act('nightPrompt', { playerId, text: message, choiceCount: count.valueAsNumber,
        excludeSelf: exclude.checked, ...draft.delivery }, promptFeedback) && nightDrafts.get(playerId) === draft
        && draft.text === message && draft.count === choice && draft.excludeSelf === excludeSelf) {
        nightDrafts.delete(playerId);
        drawView(true);
      }
    } },
    field('Prompt', text), h('div', { class: 'night-prompt-actions' }, field('Players to choose (0 for information)', count),
      h('label', { class: 'check' }, exclude, 'Exclude the recipient’s own seat')),
    h('div', { class: 'actions' }, h('button', { ...roomAction, id: 'night-send-prompt', type: 'submit', class: 'button small' },
      'Send night prompt')), promptFeedback);
    const busy = !nightChat && room.voice?.nightBusyPlayerIds?.includes(playerId);
    const talk = room.voice && roomActionButton(nightChat ? 'End private chat' : 'Talk privately',
      () => act('voiceVisitCottage', nightChat ? { playerId: null, chatId: nightChat.id } : { playerId }, callFeedback),
      { id: 'night-private-voice', disabled: Boolean(busy) });
    const history = prompts.map(prompt => {
      const snapshot = prompt.card?.kind === 'grimoire';
      return h('li', {}, h('p', {}, prompt.card ? nightCardTitle(prompt.card) : prompt.text),
        h('div', { class: 'section-head' }, h('span', { class: 'fine' }, responseLabel(prompt)),
          roomActionButton(snapshot ? 'Remove snapshot' : 'Remove prompt',
            () => act('removeNightPrompt', { promptId: prompt.id }, sentFeedback))));
    });
    return h('div', { class: 'stack' },
      conditions.length > 0 && h('p', { class: 'fine night-contact-conditions' }, conditions.join(' · ')),
      wakeHint && !step.done && h('p', { class: 'fine' }, wakeHint),
      canManageWraith && h('div', { class: 'actions wraith-observer' },
        h('span', { class: 'fine' }, 'Wraith · ', observer.enabled ? wraithEyeStates[observer.mode] : 'Ability suspended'),
        roomActionButton(observer.enabled ? 'Suspend Wraith ability' : 'Restore Wraith ability',
          () => act('setWraithAccess', { playerId, enabled: !observer.enabled }, wakeFeedback), { id: 'wraith-access-' + playerId })),
      step && h('div', { class: 'actions' },
        roomActionButton(step.done ? 'Reopen wake' : 'Mark wake done',
          () => act('nightDone', { playerId, done: !step.done }, wakeFeedback)),
        !step.done && roomActionButton('Skip wake', () => act('nightDone', { playerId, done: true, skipped: true }, wakeFeedback))),
      wakeFeedback,
      nightChat ? nightInvites(nightChat, talk) : talk && h('div', { class: 'actions' }, talk,
        busy && h('span', { class: 'fine' }, nameOf(playerId) + ' is already in a private night chat.')),
      callFeedback, room.nightBriefing && quickNightCards(playerId, cardFeedback), form,
      history.length > 0 && h('ul', { class: 'plain', 'aria-label': 'Sent night prompts' }, history), sentFeedback);
  }

  function playerControls(player, seats, roleOptions, draft, waitingForSeats) {
    const pick = select('player', asOptions(seats), player.id, { onchange: event => {
      activePlayer = event.target.value;
      drawView(true);
      content.querySelector('select[name=player]')?.focus();
    } });
    const isTraveller = roleFor(player.roleId)?.team === 'traveller';
    const actual = select('roleId', [
      ...(!isTraveller || room.phase === 'lobby' ? [['', 'Unassigned']] : []), ...roleOptions,
    ], player.roleId || '', { ...roomAction, id: isTraveller ? 'traveller-edit-character' : 'player-actual-character' });
    if (isTraveller) {
      const scriptIds = new Set(room.script.roles.filter(role => role.team === 'traveller').map(role => role.id));
      const other = h('optgroup', { label: 'Other Travellers' });
      for (const option of Array.from(actual.options)) {
        if (roleFor(option.value)?.team === 'traveller' && !scriptIds.has(option.value)) other.append(option);
      }
      if (other.childElementCount) actual.append(other);
      actual.value = player.roleId;
    }
    const shown = select('shownRoleId', [], undefined, { id: 'player-shown-character' });
    const alignment = select('alignment', [['', 'Use character’s usual alignment'], ['good', 'Good'], ['evil', 'Evil']], player.alignment || '');
    const visibleAlignment = select('shownAlignment', [['', ''], ['good', 'Good'], ['evil', 'Evil']], player.shownAlignment || '');
    const tor = torInPlay() && !isTraveller;
    const shownRoleField = field(tor ? 'Apparent character' : 'Character shown to player', shown);
    const shownAlignmentField = field('Alignment shown to player', visibleAlignment);
    const shownHint = h('p', { class: 'fine', id: 'player-shown-character-help' });
    const advancedShown = h('div', { class: 'stack' }, shownRoleField, shownHint);
    const advanced = h('details', { class: 'panel', open: isTraveller }, h('summary', {}, 'Advanced'),
      h('div', { class: 'stack' }, advancedShown, h('div', { class: 'grid two' },
        field(isTraveller ? 'Private alignment' : 'Actual alignment', alignment), shownAlignmentField)));
    const actualReadout = h('span', { 'data-actual-character-preview': true });
    const shownReadout = h('span', { 'data-shown-character-preview': true });
    const shownSummary = h('p', { class: 'fine' },
      h('strong', {}, draft ? 'Player sees after sending' : 'Player sees after saving'), h('br'), shownReadout);
    const usualAlignment = role => ['minion', 'demon'].includes(role.team) ? 'evil' : 'good';
    const describe = (role, side) => role.name + ' · ' + (side ? teamLabel(side) : 'Alignment unknown');
    function updateAssignmentPreview() {
      const role = roleFor(actual.value);
      const shownRole = roleFor(shown.value);
      const actualSide = role && (alignment.value || usualAlignment(role));
      const sameCharacter = !shownRole || shownRole.id === role?.id;
      const ogre = (shownRole ?? role)?.id === 'ogre';
      const shownSide = ogre ? null : sameCharacter ? actualSide : usualAlignment(shownRole);
      const previewSide = role?.team === 'traveller' ? actualSide : visibleAlignment.value || shownSide;
      visibleAlignment.options[0].textContent = ogre ? 'Keep alignment hidden'
        : sameCharacter ? 'Same as actual alignment' : 'Use shown character’s usual alignment';
      actualReadout.textContent = role ? describe(role, actualSide) : 'Unassigned';
      shownReadout.textContent = shown.required && !shownRole ? 'Choose a character to show'
        : role ? describe(shownRole ?? role, previewSide) : 'Unassigned';
      shownSummary.hidden = tor || !role || sameCharacter && !shown.required && previewSide === actualSide;
    }
    function updateShownControls(savedChoice) {
      const role = roleFor(actual.value);
      const showTeams = shownCharacterTeams(role?.id);
      const pendingMarionette = draft && role?.id === 'marionette' && player.roleId === role.id && !player.shownRoleId;
      const mustChoose = Boolean(showTeams || pendingMarionette);
      const options = roleOptions.filter(([id]) => {
        const shownRole = roleFor(id);
        return shownRole?.team !== 'traveller' && (!showTeams || showTeams.includes(shownRole?.team))
          && (!pendingMarionette || id !== role.id);
      });
      const onlyDemon = !savedChoice && showTeams?.[0] === 'demon' && options.length === 1;
      shown.required = mustChoose;
      shown.replaceChildren(h('option', { value: '' }, mustChoose ? 'Choose a character' : 'Show actual character'),
        ...options.map(([id, label]) => h('option', { value: id }, label)));
      shown.value = onlyDemon ? options[0][0] : savedChoice;
      if (shown.selectedIndex < 0) shown.value = '';
      const hiddenForTraveller = role?.team === 'traveller';
      advancedShown.hidden = hiddenForTraveller;
      shownAlignmentField.hidden = hiddenForTraveller || tor;
      shownHint.hidden = !mustChoose;
      if (mustChoose) {
        advanced.open = true;
        shown.setAttribute('aria-describedby', shownHint.id);
        const kind = showTeams ? showTeams.map(teamLabel).join(' or ') + ' character' : 'character';
        shownHint.textContent = !options.length ? 'There is no available ' + kind + ' to show.'
          : onlyDemon
          ? roleFor(shown.value).name + ' is the only Demon on this script. '
            + (draft ? 'Select Save to review to confirm.' : 'Save the assignment to confirm.')
          : tor ? 'Choose the ' + kind + ' that guides the player’s night prompts.'
            : 'Choose the ' + kind + ' ' + player.name + ' should see.';
      } else shown.removeAttribute('aria-describedby');
      updateAssignmentPreview();
    }
    updateShownControls(player.shownRoleId && player.shownRoleId !== player.roleId ? player.shownRoleId : '');
    actual.addEventListener('change', () => {
      if (!isTraveller || roleFor(actual.value)?.team !== 'traveller') alignment.value = '';
      visibleAlignment.value = '';
      updateShownControls('');
    });
    alignment.addEventListener('change', updateAssignmentPreview);
    visibleAlignment.addEventListener('change', updateAssignmentPreview);
    shown.addEventListener('invalid', () => { advanced.open = true; });
    shown.addEventListener('change', () => {
      visibleAlignment.value = '';
      updateAssignmentPreview();
    });
    const assignmentFeedback = grimoireFeedback('assignment', player.id);
    const reminderFeedback = grimoireFeedback('reminders', player.id);
    const choosePlayer = lilMonstaAction(player.id, null, assignmentFeedback);
    const assignmentLocked = !isTraveller && (draft?.stale || room.roleDraft && !draft
      || !draft && room.phase === 'lobby' && room.activeNpcs?.some(role => role.id === 'gardener'));
    const publicationBlocked = () => !draft && room.phase === 'lobby' && waitingForSeats
      && Boolean(actual.value) && roleFor(actual.value)?.team !== 'traveller';
    const planningHelp = h('p', { class: 'fine' },
      'While player seats are open, use Assign by seat in Character setup to review assignments privately.');
    const saveAssignment = h('button', { ...roomAction, class: 'button small primary', type: 'submit' },
      draft ? 'Save to review' : 'Save assignment');
    function updateAssignmentAvailability() {
      const blocked = publicationBlocked();
      planningHelp.hidden = !blocked;
      saveAssignment.disabled = assignmentLocked || blocked;
    }
    updateAssignmentAvailability();
    actual.addEventListener('change', updateAssignmentAvailability);
    return panel('Player grimoire', field('Seated player', pick),
      choosePlayer && h('div', { class: 'actions' }, choosePlayer),
      h('p', { class: 'fine' }, player.registersAsDead
        ? 'Alive · Appears dead to the town · Ghost vote ' + (player.deadVote ? 'available' : 'spent')
        : player.alive ? 'Alive' : player.deadVote ? 'Dead · vote available' : 'Dead · vote spent'),
      isTraveller && player.alignment === 'evil' && h('p', { class: 'fine' },
        'Privately tell this Traveller who the Demon is when they enter play.'),
      h('form', { class: 'stack', onsubmit: async event => {
        event.preventDefault();
        if (assignmentLocked || publicationBlocked()) return;
        const saved = await act(draft ? 'assignDraftRole' : 'assign', { ...(draft && { version: draft.version }),
          playerId: player.id, roleId: actual.value || null, shownRoleId: shown.value || undefined,
          alignment: alignment.value || undefined, shownAlignment: visibleAlignment.value || undefined }, assignmentFeedback);
        if (saved && draft) focusCharacterSetup();
      } }, field(isTraveller ? 'Change Traveller character' : 'Actual character', actual),
      h('div', { class: 'grid two' },
        h('p', { class: 'fine' }, h('strong', {}, 'Actual'), h('br'), actualReadout),
        shownSummary),
      advanced, planningHelp,
      h('div', { class: 'actions' }, saveAssignment,
        roomActionButton(player.registersAsDead ? 'Record actual death' : player.alive ? 'Mark dead' : 'Revive player',
          () => act('alive', { playerId: player.id, alive: !player.alive && !player.registersAsDead }, assignmentFeedback)),
        player.canRegisterAsDead && roomActionButton('Show as dead (stays alive)',
          () => act('alive', { playerId: player.id, alive: false, registerAsDead: true }, assignmentFeedback)),
        player.registersAsDead && roomActionButton('Show as alive again',
          () => act('alive', { playerId: player.id, alive: true }, assignmentFeedback)),
        room.phase === 'day' && !player.alive && player.roleId === 'banshee' && !player.vacant &&
          roomActionButton(player.bansheeActive ? 'Pause Banshee ability' : 'Confirm Banshee ability', () => {
            const run = feedback => act('setBanshee', { playerId: player.id, active: !player.bansheeActive }, feedback);
            if (player.bansheeActive) return run(assignmentFeedback);
            confirmAction('Confirm the Banshee was killed by the Demon?', 'Confirm Banshee', run,
              h('p', {}, 'This announces the Banshee and allows up to two votes and two nominations.'));
          }, { disabled: voteInProgress() }),
        handoffPhase() && !isTraveller && !player.vacant && roomActionButton('Empty Seat', () => {
          const fields = { seatId: player.id, expectedPlayerId: player.id,
            gameId: room.gameId, expectedOccupancyId: player.occupancyId ?? player.id };
          confirmAction('Empty ' + player.name + '’s seat?', 'Empty Seat', feedback => act('emptySeat', fields, feedback),
            h('p', {}, 'The player will return to spectating. The seat keeps its character and can be claimed.'));
        }, { disabled: voteInProgress(), 'aria-haspopup': 'dialog',
          title: voteInProgress() ? 'Seats can be emptied after the vote.' : null }),
        isTraveller && room.phase !== 'ended' && roomActionButton('Travel out', () => confirmTravelOut(player),
          { disabled: Boolean(room.nomination) }))),
      assignmentFeedback,
      h('div', { class: 'separator' }),
      h('h3', {}, 'Private reminders'),
      reminderControls({ player, players: seats, roles: reminderRoles(), reminders: room.reminders,
        act: (type, fields) => act(type, fields, reminderFeedback),
        marker: roleMarker, favouriteTools: reminderFavouriteTools(reminderFeedback) }),
      reminderFeedback);
  }

  function mayRaiseHand(ballot) {
    if (!ballot || room.you.kind !== 'player' || !ballot.order.includes(room.you.id) ||
      ballot.canRaiseHand === false ||
      (ballot.kind !== 'exile' && !ballot.voudonId && !room.you.alive && !room.you.deadVote && !room.you.bansheeActive)) return false;
    if (ballot.stage === 'defence') return true;
    if (ballot.stage !== 'voting' || !ballot.clock) return false;
    const seatIndex = ballot.order.indexOf(room.you.id);
    const deadline = ballot.clock.startsAt + (seatIndex + 1) * ballot.clock.stepMs;
    return ownVote(ballot) === undefined && voteClockTime(ballot.clock) < deadline;
  }

  function handRaised(ballot) {
    return ballot.handRaised ?? Boolean(ballot.clock?.raisedHands?.includes(room.you.id));
  }

  function ownVote(ballot) {
    return ballot.ownBallot ?? ballot.ballots?.find(({ playerId }) => playerId === room.you.id)?.yes;
  }

  function sameVoteCount(request, ballot) {
    return request && ballot && request.id === ballot.id && request.countId === ballot.countId;
  }

  function voteFields(ballot) {
    return { nominationId: ballot.id, countId: ballot.countId };
  }

  function voteHandNote(ballot) {
    const counted = ownVote(ballot);
    if (counted !== undefined) return voteReceipt(ballot, counted);
    if (sameVoteCount(voteRequest, ballot)) return voteRequest.yes ? 'Raising hand…' : 'Lowering hand…';
    if (ballot.canRaiseHand === false) return 'Only the Voudon and dead players can vote.';
    if (ballot.kind !== 'exile' && !ballot.voudonId && !room.you.alive && !room.you.deadVote && !room.you.bansheeActive) {
      return 'Your ghost vote has been spent.';
    }
    if (!mayRaiseHand(ballot)) return 'Your seat is locked.';
    if (ballot.kind === 'exile') return handRaised(ballot)
      ? 'Support is on. It counts when the clock reaches your seat.' : 'Support is off. Leave it off to pass.';
    if (!handRaised(ballot)) return 'Hand down. Leave it down to pass.';
    return ballot.ownDouble ? 'Two votes raised. They count when the clock reaches your seat.'
      : 'Hand raised. It counts when the clock reaches your seat.';
  }

  function voteReceipt(ballot, counted) {
    if (!counted) return 'Your seat passed.';
    if (ballot.ownGhostVote) return 'Your ghost vote was counted.';
    return ballot.secret ? 'Your vote was counted.' : 'Your hand was counted.';
  }

  function refreshVoteHand() {
    const ballot = room?.nomination;
    if (!squareVote || room?.you.kind !== 'player') return;
    const { toggle, doubleVote, note, shortcut, handFeedback } = squareVote;
    const relatedError = ballot ? sameVoteCount(voteError, ballot) : voteError && voteError.id === room.latestBallot?.id;
    const feedback = relatedError ? voteError.message : '';
    if (handFeedback.textContent !== feedback) handFeedback.textContent = feedback;
    if (!ballot || !['defence', 'voting'].includes(ballot.stage)) {
      shortcut.hidden = true;
      return;
    }
    const key = voice.voteShortcutLabel();
    toggle.setAttribute('aria-keyshortcuts', key);
    const eligible = mayRaiseHand(ballot);
    const raised = sameVoteCount(voteRequest, ballot) ? voteRequest.yes : handRaised(ballot);
    const label = ballot.kind === 'exile' ? raised ? 'Withdraw support' : 'Support exile' : raised ? 'Lower hand' : 'Raise hand';
    if (toggle.textContent !== label) toggle.textContent = label;
    toggle.hidden = !eligible;
    doubleVote.hidden = !eligible || ballot.kind === 'exile' || !room.you.bansheeActive;
    doubleVote.setAttribute('aria-pressed', String(sameVoteCount(voteRequest, ballot) ? Boolean(voteRequest.double) : Boolean(ballot.ownDouble)));
    toggle.setAttribute('aria-pressed', String(raised));
    const next = voteHandNote(ballot);
    if (note.textContent !== next) note.textContent = next;
    shortcut.hidden = !eligible;
    const shortcutText = 'Press ' + key + (ballot.kind === 'exile' ? ' to change support.' : raised ? ' to lower.' : ' to raise.');
    if (shortcut.textContent !== shortcutText) shortcut.textContent = shortcutText;
  }

  async function submitVoteHand(request) {
    try {
      while (voteRequest === request && !stopped && sameVoteCount(request, room.nomination)) {
        const { yes, double } = request;
        if (!await requestAction('vote', { ...voteFields(request), yes, double }) ||
          (request.yes === yes && request.double === double)) break;
      }
    } catch (error) {
      if (voteRequest === request && !stopped) {
        voteError = { id: request.id, countId: request.countId, message: actionError(error) };
      }
    } finally {
      if (voteRequest === request) voteRequest = undefined;
      refreshVoteHand();
    }
  }

  function toggleVoteHand(ballot, twice = false) {
    if (!mayRaiseHand(ballot)) return;
    voteError = undefined;
    if (sameVoteCount(voteRequest, ballot)) {
      voteRequest.yes = twice || !voteRequest.yes;
      voteRequest.double = twice;
      refreshVoteHand();
      return;
    }
    const request = { id: ballot.id, countId: ballot.countId, yes: twice || !handRaised(ballot), double: twice };
    voteRequest = request;
    refreshVoteHand();
    void submitVoteHand(request);
  }

  function toggleVoteWithShortcut(event) {
    // A focused vote button already handles Space through native button activation.
    const allowedControl = event.code === 'Space' ? undefined : squareVote?.toggle;
    if (event.code !== voice.voteShortcut() || !acceptsRoomShortcut(event, allowedControl) || currentTab !== 'square' ||
      document.querySelector('dialog[open]') ||
      !mayRaiseHand(room?.nomination)) return;
    event.preventDefault();
    toggleVoteHand(room.nomination);
  }

  function createSquareVote() {
    const hand = h('div', { class: 'vote-clock-hand', 'aria-hidden': 'true', hidden: true });
    const title = h('strong', { class: 'square-vote-title' });
    const tally = h('span', { class: 'square-vote-tally' });
    const countdown = h('span', { class: 'vote-clock-countdown', 'aria-hidden': 'true' });
    const toggle = mainButton('Raise hand', () => toggleVoteHand(room.nomination), {
      class: 'button small primary vote-hand', 'aria-keyshortcuts': voice.voteShortcutLabel(), hidden: true,
    });
    const doubleVote = actionButton('Raise two votes', () => toggleVoteHand(room.nomination, true), { hidden: true });
    const note = h('span', { class: 'vote-hand-note fine', role: 'status' });
    const shortcut = h('span', { class: 'vote-hand-shortcut fine', hidden: true });
    const handFeedback = notice('vote-hand-feedback fine');
    const receipt = h('span', { class: 'vote-receipt fine', role: 'status', hidden: true });
    const dismiss = actionButton('Dismiss result', () => {
      dismissedBallotResult = room.latestBallot?.id;
      drawSquareVote();
    }, { hidden: true });
    const hub = h('section', { class: 'square-vote-hub', 'aria-label': 'Ballot', tabindex: -1, hidden: true },
      title, countdown, tally, toggle, doubleVote, note, shortcut, handFeedback, receipt, dismiss);
    const controls = h('section', { class: 'square-vote-controls', 'aria-label': 'Town Square nominations', hidden: true });
    const controlFeedback = notice('vote-control-feedback');
    return { hand, title, tally, countdown, toggle, doubleVote, note, shortcut, handFeedback, receipt, dismiss, hub, controls,
      controlFeedback, marks: new Map() };
  }

  function showSeatLife({ seat, life, annotations }, { alive, deadVote }) {
    const label = alive ? 'Alive' : deadVote ? 'Dead · ghost vote available' : 'Dead · ghost vote spent';
    if (life.textContent !== label) {
      life.textContent = label;
      seat.title = label;
      annotations.querySelector('.seat-shroud')?.classList.toggle('seat-shroud-spent', !deadVote);
    }
  }

  function blockText() {
    const { block } = room;
    if (room.blockPrivate) return 'The block result is private.';
    if (!block) return 'No player on the block.';
    const count = block.votes + (block.votes === 1 ? ' vote' : ' votes');
    return block.tied ? 'Tied at ' + count + '. No player on the block.'
      : nameOf(block.playerId) + ' is on the block with ' + count + '.';
  }

  function dayOutcomeText() {
    const execution = room.lastExecution;
    if (execution?.day !== room.day) return 'The day ended without an execution.';
    return executionText(execution);
  }

  function executionText(execution) {
    if (execution.playerId === storytellerNomineeId) return 'The Storyteller was executed.';
    return historicalName(execution.playerId, execution.playerName)
      + (execution.died ? ' was executed and died.' : ' was executed without dying.');
  }

  function ballotTitle(ballot) {
    return nameOf(ballot.nominatorId) + (ballot.kind === 'exile' ? ' calls to exile ' : ' nominates ')
      + historicalName(ballot.nomineeId, ballot.nomineeName);
  }

  function squareVoteMarks(ballot, marked) {
    const raised = new Set(ballot?.clock?.raisedHands ?? (ballot?.handRaised ? [room.you.id] : []));
    const counted = new Map();
    let tally = 0;
    for (const { playerId, yes, weight } of ballot?.ballots ?? []) {
      if (yes) tally += weight ?? 1;
      counted.set(playerId, !yes ? ['', 'Passed', 'pass'] : weight === undefined ? [String(tally), 'Counted yes', 'yes']
        : [weight > 0 ? '+' + weight : String(weight), 'Counted vote with weight ' + weight, 'yes']);
    }
    if (ballot?.ownBallot !== undefined) {
      counted.set(room.you.id, ballot.ownBallot ? ['✓', 'Counted yes', 'yes'] : ['', 'Passed', 'pass']);
    }
    for (const [id, { mark, annotations }] of squareVote.marks) {
      const nominee = id === ballot?.nomineeId;
      const nominator = id === ballot?.nominatorId;
      const role = nominee ? 'Nominee' : nominator ? 'Nominator' : '';
      const active = counted.has(id) || raised.has(id);
      const [symbol, state, kind] = active ? counted.get(id) ?? ['✋', 'Hand raised', 'raised'] : ['', '', 'waiting'];
      const label = [role, state].filter(Boolean).join(' · ');
      mark.hidden = !marked && !active;
      mark.textContent = symbol;
      if (label) {
        mark.setAttribute('aria-label', nameOf(id) + ' · ' + label);
        mark.setAttribute('role', 'img');
        mark.title = label;
      } else {
        mark.removeAttribute('role');
        mark.removeAttribute('aria-label');
        mark.removeAttribute('title');
      }
      mark.dataset.state = kind;
      annotations.toggleAttribute('data-nominee', nominee);
      annotations.toggleAttribute('data-nominator', nominator && !nominee);
      annotations.toggleAttribute('data-next-voter', ballot?.stage === 'voting' && id === ballot.voterId);
    }
  }

  function drawSquareVote() {
    const { hand, title, tally, countdown, hub, toggle, doubleVote, note, receipt, dismiss, controls } = squareVote;
    const current = room.nomination;
    const latest = !room.pointingVote && !room.riot && room.latestBallot;
    const result = latest && latest.id !== dismissedBallotResult ? latest : undefined;
    const ballot = current ?? result;
    changed('square-vote', [current, result, room.block, room.blockPrivate, room.dayClosed, room.lastExecution], () => {
      hub.hidden = !ballot;
      if (!current || !['defence', 'voting'].includes(current.stage)) doubleVote.hidden = true;
      const live = current?.stage === 'voting';
      hand.hidden = !live;
      activeVoteDial = undefined;
      if (live) {
        const { clock: ballotClock, nomineeId } = current;
        const seatCount = room.seats.length;
        const priorSeat = nomineeId === storytellerNomineeId
          ? (room.seats.indexOf(current.order[0]) + seatCount - 1) % seatCount : room.seats.indexOf(nomineeId);
        const startAngle = priorSeat * 360 / seatCount;
        const duration = (ballotClock?.stepMs ?? 1) * seatCount;
        const elapsed = ballotClock ? voteClockTime(ballotClock) - ballotClock.startsAt : 0;
        const paused = ballotClock?.pausedAt !== undefined;
        const sweepAngle = voteSweepAngle(startAngle, elapsed, duration);
        hand.style.setProperty('--vote-sweep-angle', sweepAngle + 'deg');
        if (ballotClock && !paused) {
          activeVoteDial = { hand, clock: ballotClock, startAngle, duration };
          if (voteFrame === undefined) voteFrame = requestAnimationFrame(animateVoteHand);
        }
      }
      squareVoteMarks(ballot, Boolean(ballot?.clock || (!current && result)));
      if (!ballot) return;
      const privateBallot = ballot.secret && !host();
      hub.dataset.stage = current?.stage ?? 'result';
      hub.toggleAttribute('data-paused', current?.clock?.pausedAt !== undefined);
      title.textContent = ballotTitle(ballot);
      const exile = ballot.kind === 'exile';
      const threshold = ballot.threshold + (exile ? ' needed' : ballot.threshold === 1 ? ' vote needed' : ' votes needed');
      const count = ballot.votes + (exile ? ' support' : ballot.votes === 1 ? ' vote' : ' votes')
        + (ballot.countedVotes === 0 ? ' · Counts as zero' : '');
      tally.textContent = privateBallot ? current ? 'Secret ballot' : 'Secret ballot complete'
        : current?.stage === 'defence' ? threshold : count + (live ? ' counted' : '') + ' · ' + threshold;
      const seconds = current?.clock ? Math.ceil((current.clock.startsAt - voteClockTime(current.clock)) / 1000) : 0;
      countdown.setAttribute('aria-hidden', String(live && current.clock?.pausedAt === undefined));
      countdown.textContent = current?.stage === 'defence' ? 'Defence' : current?.stage === 'exile-result' ? 'Exile passed'
        : current?.clock?.pausedAt !== undefined ? 'Paused' : seconds > 0 ? String(seconds) : current ? '' : 'Final count';
      note.hidden = live && room.you.kind !== 'player';
      if (!live) {
        if (current?.stage !== 'defence') toggle.hidden = true;
        const exileResult = { failed: 'Exile failed', died: 'Traveller exiled', survived: 'Traveller survives exile' };
        note.textContent = current?.stage === 'defence' ? 'Waiting for the Storyteller'
          : current ? 'Waiting for the Storyteller to resolve exile'
            : ballot.kind === 'exile' ? exileResult[ballot.exileOutcome] ?? 'Exile resolved'
              : room.dayClosed ? dayOutcomeText() : privateBallot ? 'Only Storytellers see the tally.' : blockText();
      }
      const own = result && !current ? ownVote(result) : undefined;
      receipt.hidden = own === undefined;
      receipt.textContent = own === undefined ? '' : voteReceipt(result, own);
      dismiss.hidden = Boolean(current);
    });
    const ghost = content.querySelector('.ghost-vote-status');
    if (ghost) {
      const ghostStatus = room.you.deadVote ? 'Ghost vote available' : 'Ghost vote spent';
      if (ghost.textContent !== ghostStatus) ghost.textContent = ghostStatus;
    }
    for (const player of players()) showSeatLife(squareVote.marks.get(player.id), player);
    refreshVoteHand();
    changed('square-vote-controls', [current?.id, current?.countId, current?.stage, current?.clock?.pausedAt, room.nominationsOpen, room.dayClosed,
      room.exileTargets, room.block, room.blockPrivate, room.lastExecution, room.phase, room.you.kind, Boolean(room.pointingVote),
       room.legionVoting, room.leviathan, room.day, room.canStartRiot, room.riot], () => {
      if (current && controls.dataset.ballotId !== current.id) {
        squareVote.controlFeedback.textContent = '';
        controls.dataset.ballotId = current.id;
      }
      const travelOut = content.querySelector('[data-travel-out]');
      if (travelOut) travelOut.disabled = Boolean(current || room.pointingVote);
      const actions = [...squareBallotControls(current), !room.riot && leviathanControls(current)].filter(Boolean);
      controls.hidden = !actions.length;
      controls.replaceChildren(...actions);
      updateRiotCountdown();
    });
  }

  function leviathanControls(current) {
    if (!room.leviathan) return null;
    const { day, dayClosed } = room;
    const { goodExecutions } = room.leviathan;
    const executionLimit = goodExecutions >= 2;
    const deadline = day >= 5;
    const suggestResult = executionLimit || deadline && (dayClosed || day > 5);
    return h('div', { class: 'stack' },
      h('h3', {}, 'Leviathan'),
      h('p', { class: 'fine' }, 'Day ' + day + ' · ' + (goodExecutions === null
        ? 'Execution count unavailable for this game' : goodExecutions + '/2 good executions')),
      executionLimit && h('p', { class: 'fine' }, 'Two good executions have been recorded. Review the Evil win condition.'),
      deadline && h('p', { class: 'fine' }, 'If the Leviathan’s ability applies, Evil wins after Day 5.'),
      h('div', { class: 'actions' },
        actionButton('Announce Leviathan', () => openAnnouncement('The Leviathan is in play. It is Day ' + day + '.'),
          { 'aria-haspopup': 'dialog' }),
        suggestResult && !current && !room.pointingVote &&
          roomActionButton('End game', endGame, { 'aria-haspopup': 'dialog' })));
  }

  function voteStartForm(current, feedback) {
    const exile = current.kind === 'exile';
    const reset = current.restartOptions;
    if (!sameVoteCount(voteDraft, current)) {
      voteDraft = { id: current.id, countId: current.countId, seconds: reset?.secondsPerSeat ?? voteSecondsPerSeat,
        voudon: reset?.voudon ?? false,
        legionVote: reset?.legionVote ?? 'automatic', concealLegion: reset?.concealLegion ?? false,
        secret: reset?.secret ?? false, weights: new Map(reset?.weights.map(({ playerId, weight }) => [playerId, weight])) };
    }
    const draft = voteDraft;
    const speed = h('input', { type: 'number', min: 1, max: 10, value: draft.seconds, required: true,
      oninput: event => { draft.seconds = event.target.value; } });
    return h('form', { class: 'vote-start-form stack', onsubmit: event => {
      event.preventDefault();
      voteSecondsPerSeat = speed.valueAsNumber;
      const weights = [...draft.weights].filter(([, weight]) => weight !== 1)
        .map(([playerId, weight]) => ({ playerId, weight }));
      void act('beginVote', { ...voteFields(current), secondsPerSeat: voteSecondsPerSeat,
        secret: draft.secret, weights, voudon: draft.voudon,
        ...(!exile && room.legionVoting?.available && { legionVote: draft.legionVote, concealLegion: draft.concealLegion }),
      }, feedback);
    } },
    field('Seconds per seat', speed),
    !exile && h('p', { class: 'fine vote-secret-indicator', role: 'status', hidden: !draft.secret },
      'Secret ballot · only Storytellers see the tally.'),
    h('div', { class: 'actions' }, h('button', { ...roomAction, type: 'submit', class: 'button small primary' }, 'Start voting'),
      !exile && actionButton('Vote options', () => openVoteOptions(draft), { 'aria-haspopup': 'dialog' }),
      roomActionButton(exile ? 'Cancel exile' : 'Cancel nomination', () => act('cancelVote', voteFields(current), feedback))), feedback);
  }

  function openVoteOptions(draft) {
    const secret = h('input', { type: 'checkbox', checked: draft.secret });
    const suggestions = room.voteSuggestions ?? {};
    const voudon = h('input', { type: 'checkbox', checked: draft.voudon });
    const legion = room.legionVoting;
    const legionVote = legion?.available && select('legionVote', [
      ['automatic', 'Use Legion’s rule'],
      ['count', 'Use the raw tally'],
      ['zero', 'Treat this vote as zero'],
    ], draft.legionVote);
    const concealLegion = legionVote && h('input', { type: 'checkbox', checked: legion.concealed || draft.concealLegion,
      disabled: legion.concealed });
    const inputs = [];
    const weights = h('details', { class: 'vote-options' }, h('summary', {}, 'Vote weights'),
        h('p', { class: 'fine' }, 'One is standard. A Bureaucrat can make a hand count as three and a Thief can make it subtract one. Confirm which effects apply to this vote.'),
        h('div', { class: 'vote-weight-grid' }, occupiedPlayers().map(player => {
          const control = h('input', { type: 'number', min: -20, max: 20, required: true, value: draft.weights.get(player.id) ?? 1 });
          control.addEventListener('invalid', () => { weights.open = true; });
          inputs.push([player.id, control]);
          const cues = room.reminders?.filter(reminder => reminder.playerId === player.id
            && ['bureaucrat', 'thief'].includes(reminder.sourceRoleId)).map(reminder => reminder.text);
          return h('div', {}, field('Vote weight for ' + player.name, control),
            cues?.length && h('small', { class: 'fine' }, cues.join(' · ')));
        })));
    const form = h('form', { class: 'stack', onsubmit: event => {
      event.preventDefault();
      draft.secret = secret.checked;
      draft.voudon = voudon.checked;
      if (legionVote) {
        draft.legionVote = legionVote.value;
        draft.concealLegion = !legion.concealed && concealLegion.checked;
      }
      draft.weights = new Map(inputs.map(([playerId, control]) => [playerId, control.valueAsNumber]));
      const indicator = content.querySelector('.vote-secret-indicator');
      if (indicator) indicator.hidden = !draft.secret;
      confirmDialog.close();
    } },
    (suggestions.secret || suggestions.weights?.length || suggestions.voudonId) &&
      h('div', { class: 'stack' }, h('p', { class: 'fine' }, 'Review the suggested character effects. You can override them before starting the vote.'),
        actionButton('Use suggested effects', () => {
          if (suggestions.secret) secret.checked = true;
          if (suggestions.voudonId) voudon.checked = true;
          for (const { playerId, weight } of suggestions.weights ?? []) {
            const input = inputs.find(([id]) => id === playerId)?.[1];
            if (input) input.value = weight;
          }
          if (suggestions.weights?.length) weights.open = true;
        })),
    h('label', { class: 'check' }, secret, 'Secret ballot'),
    (suggestions.voudonId || draft.voudon) && h('label', { class: 'check' }, voudon, 'Use Voudon voting rules'),
    legionVote && h('div', { class: 'stack' },
      field('Legion vote', legionVote),
      h('label', { class: 'check' }, concealLegion, 'Keep Legion’s execution result private'),
      h('p', { class: 'fine' }, 'Players see the ordinary tally and block for the rest of the day. Resolve day uses the valid execution result.')),
    weights,
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'button small primary' }, 'Save vote options'),
      actionButton('Cancel', () => confirmDialog.close())));
    confirmDialog.replaceChildren(h('h2', { id: 'room-confirm-heading' }, 'Vote options'), form);
    confirmDialog.showModal();
  }

  function ballotHistoryEntry(record) {
    const title = 'Day ' + record.day + ' · ' + historicalName(record.nomineeId, record.nomineeName) + ' · ';
    const exileLabels = { failed: 'Exile failed', died: 'Exiled · died', survived: 'Exiled · survived' };
    const result = record.kind === 'exile' ? exileLabels[record.exileOutcome] + ' · ' + record.votes + ' support'
      : record.votes + ' votes' + (record.countedVotes === 0 ? ' · Counted as zero' : '') + (record.secret ? ' · Secret' : '');
    return h('details', {}, h('summary', {}, title + result + ' / ' + record.threshold + ' needed'),
      h('p', { class: 'fine' }, record.ballots.map(vote => historicalName(vote.playerId, vote.playerName) + ' ' + (vote.yes ? 'yes' : 'pass')
        + (vote.weight === undefined ? '' : ' (' + (vote.weight > 0 ? '+' : '') + vote.weight + ')')).join(' · ')));
  }

  function nominationForm() {
    const feedback = notice('nomination-feedback');
    const canNominateStoryteller = room.script.roles.some(role => role.id === 'atheist');
    const nominees = asOptions(players().filter(player => !player.traveller));
    if (canNominateStoryteller) nominees.push([storytellerNomineeId, 'Storyteller']);
    const nominee = select('nominee', [['', 'Choose a nominee'], ...nominees], '', { required: true });
    const available = occupiedPlayers().filter(player => (player.alive || player.bansheeActive)
      && (!room.butcher || !room.butcher.used && player.id === room.butcher.playerId));
    const nominators = select('nominator', [['', 'Choose a player'], ...asOptions(available)],
      room.butcher && available.length === 1 ? available[0].id : '', { required: true });
    if (canNominateStoryteller) {
      const deadNominators = new Set(available.filter(player => !player.alive).map(player => player.id));
      nominee.addEventListener('change', () => {
        const storyteller = nominee.value === storytellerNomineeId;
        for (const option of nominators.options) option.disabled = storyteller && deadNominators.has(option.value);
        if (storyteller && deadNominators.has(nominators.value)) nominators.value = '';
      });
    }
    return h('form', {
      class: 'stack',
      onchange: () => { feedback.textContent = ''; },
      onsubmit: event => {
        event.preventDefault();
        void act('nominate', { playerId: nominee.value, nominatorId: nominators.value }, feedback);
      },
    }, field('Nominator', nominators), field('Nominee', nominee),
    h('button', { ...roomAction, class: 'button small primary', type: 'submit' }, 'Start nomination'), feedback);
  }

  function updateRiotCountdown() {
    if (currentTab !== 'square' || !room?.riot?.deadlineAt) return;
    const countdown = content.querySelector('[data-riot-countdown]');
    if (!countdown) return;
    const now = timerClockEpoch === undefined ? Date.now() : timerClockEpoch + performance.now();
    const remaining = Math.ceil((room.riot.deadlineAt - now) / 1_000);
    const label = remaining > 0 ? 'Time to nominate: ' + remaining : 'The Storyteller can take over.';
    if (countdown.textContent !== label) countdown.textContent = label;
    const fallback = content.querySelector('[data-riot-fallback]');
    if (fallback) fallback.disabled = remaining > 0;
  }

  function focusRiotControl(selector) {
    if (currentTab === 'square' && document.activeElement === document.body) content.querySelector(selector)?.focus();
  }

  function riotControls() {
    const { riot, gameId } = room;
    const { turnId, nextNominatorId, deadlineAt, lastNomination, finished, suggestedWinner } = riot;
    const recordedNominee = lastNomination?.nomineeName;
    const nextNominator = room.seats.includes(nextNominatorId) ? person(nextNominatorId) : null;
    const status = finished ? 'The Storyteller is confirming the result.'
      : nextNominator?.id === room.you.id ? 'Your turn to nominate. Tell the Storyteller your choice.'
      : nextNominator?.vacant ? `The next nomination belongs to whoever takes ${nextNominator.name}.`
      : nextNominator ? `${nextNominator.name} may nominate next.`
      : nextNominatorId ? 'Waiting for the next nominator.' : 'Waiting for the first nomination.';
    const panel = h('section', { class: 'riot-controls stack', 'aria-labelledby': 'riot-controls-heading' },
      h('h3', { id: 'riot-controls-heading' }, 'Riot nominations'),
      lastNomination && h('p', { class: 'riot-last-nomination' },
        `${lastNomination.nominatorName} nominates ${recordedNominee}. ${recordedNominee} dies.`),
      h('p', { class: 'riot-status', role: 'status' }, status),
      deadlineAt && h('p', { class: 'fine', 'data-riot-countdown': '' }));
    if (!host()) return panel;

    const feedback = notice('riot-feedback');
    if (finished) {
      panel.append(roomActionPrimary('Confirm ' + results[suggestedWinner],
        () => act('finishRiot', { gameId, turnId, winner: suggestedWinner }, feedback), { 'data-riot-finish': '' }), feedback);
      return panel;
    }

    const occupied = occupiedPlayers();
    const available = nextNominatorId ? occupied.filter(player => player.id === nextNominatorId && !player.alive)
      : occupied.filter(player => player.alive);
    const nominators = select('riotNominator', [['', 'Choose a nominator'], ...asOptions(available), ['storyteller', 'Storyteller']],
      available.some(player => player.id === nextNominatorId) ? nextNominatorId : '', { required: true });
    if (deadlineAt) {
      const fallback = nominators.options[nominators.options.length - 1];
      fallback.dataset.riotFallback = '';
      fallback.disabled = true;
    }
    const nominee = select('riotNominee', [['', 'Choose a living player'],
      ...asOptions(occupied.filter(player => player.alive && !player.traveller))], '', { required: true });
    panel.append(h('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      const saved = await act('riotNominate', { gameId, turnId, nominatorId: nominators.value === 'storyteller' ? null : nominators.value,
        playerId: nominee.value }, feedback);
      if (saved && room.gameId === gameId) {
        focusRiotControl(room.riot?.finished ? '[data-riot-finish]' : 'select[name=riotNominee]');
      }
    } }, field('Nominator', nominators), field('Nominee', nominee),
    h('button', { ...roomAction, class: 'button small primary', type: 'submit' }, 'Record Riot nomination'), feedback));
    return panel;
  }

  function executionHighscoreDialog() {
    const score = h('input', { type: 'number', min: 0, max: 800, value: room.executionHighscore ?? '', placeholder: 'Use ballot result' });
    const feedback = notice();
    const form = h('form', { class: 'stack', onsubmit: async event => {
      event.preventDefault();
      if (await act('executionHighscore', { score: score.value === '' ? null : score.valueAsNumber }, feedback)) confirmDialog.close();
    } }, field('Highscore to beat', score), h('p', { class: 'fine' }, 'Leave blank to use the current ballot result. Recorded tallies stay the same.'),
    feedback, h('div', { class: 'actions' }, actionButton('Cancel', () => confirmDialog.close()),
      h('button', { ...roomAction, type: 'submit', class: 'button small primary' }, 'Save highscore')));
    confirmDialog.replaceChildren(h('h2', { id: 'room-confirm-heading' }, 'Execution highscore'), form);
    confirmDialog.showModal();
  }

  function squareBallotControls(current) {
    if (room.phase !== 'day' || room.pointingVote) return [];
    if (room.riot) return [riotControls()];
    const { controlFeedback: feedback } = squareVote;
    const { gameId } = room;
    const startRiot = room.canStartRiot && roomActionPrimary('Start Riot nominations', async () => {
      if (await act('startRiot', { gameId }, feedback) && room.gameId === gameId) focusRiotControl('select[name=riotNominator]');
    });
    const traveller = exileControls(current);
    const butcher = host() && room.dayClosed && room.lastExecution?.day === room.day && !room.butcher &&
      occupiedPlayers().find(player => player.alive && player.roleId === 'butcher');
    const extraNomination = butcher && roomActionButton('Open Butcher nomination', () =>
      confirmAction('Open the Butcher’s extra nomination?', 'Open nomination',
        dialogFeedback => act('openButcherNomination', { playerId: butcher.id }, dialogFeedback),
        h('p', {}, 'The first execution remains recorded. The new count starts with a fresh highscore.')));
    if (!room.nominationsOpen && !current && !room.block && !room.blockPrivate) {
      return [startRiot, startRiot && feedback, traveller, extraNomination, host() && !room.dayClosed && executionOverride()];
    }
    const summary = h('p', { class: 'fine square-vote-block' }, room.dayClosed ? dayOutcomeText()
      : (room.legionVoting?.concealed ? 'Private execution result · ' : '') + blockText());
    const heading = h('h3', {}, current?.kind === 'exile' ? 'Traveller exile' : 'Nominations');
    if (!host()) return [heading, summary, traveller];
    if (current?.stage === 'exile-result') return [heading, summary,
      h('div', { class: 'actions' },
        roomActionPrimary('Confirm exile and death', () => act('resolveExile', { ...voteFields(current), survives: false }, feedback)),
        roomActionButton('Traveller survives', () => act('resolveExile', { ...voteFields(current), survives: true }, feedback))),
      feedback];
    if (current?.stage === 'voting') {
      const paused = current.clock.pausedAt !== undefined;
      return [heading, summary,
        current.secret && h('p', { class: 'fine' }, 'Secret ballot. Only you can see the tally.'),
        h('div', { class: 'actions vote-clock-actions' },
          actionButton(paused ? 'Resume voting' : 'Pause voting', () => act('pauseVote', { ...voteFields(current), paused: !paused }, feedback)),
          roomActionButton('Reset count', () => act('restartVote', voteFields(current), feedback)),
          roomActionButton('Cancel ballot', () => act('cancelVote', voteFields(current), feedback))),
        feedback,
        h('p', { class: 'fine vote-reset-help' }, current.kind === 'exile'
          ? 'Resetting clears all support for this count.'
          : 'Resetting clears raised hands and restores any ghost votes used in this count.')];
    }
    if (current?.stage === 'defence') return [heading, summary,
      h('p', { class: 'fine' }, current.kind === 'exile' ? 'All seated players can support exile.'
        : current.nomineeId === storytellerNomineeId ? 'Hear the case and defence. The count starts with ' + nameOf(current.order[0]) + '.'
          : 'Hear the case and defence before starting the vote.'),
      voteStartForm(current, feedback), current.kind !== 'exile' && executionOverride()];
    if (room.dayClosed) return [heading, summary, traveller, extraNomination];
    return [heading, summary, startRiot, room.nominationsOpen && !room.butcher?.used && nominationForm(), feedback, traveller,
      h('div', { class: 'actions' }, roomActionButton('Resolve day', () => resolveDayDialog(false)),
        actionButton('Execution highscore', executionHighscoreDialog, { 'aria-haspopup': 'dialog' })),
      executionOverride()];
  }

  function hasLiveVote() {
    const pointing = room.pointingVote;
    return Boolean(room.nomination || pointing?.kind === 'boomdandy'
      || (pointing?.kind === 'fiddler' && pointing.stage !== 'challenge'));
  }

  function votes() {
    const live = hasLiveVote();
    const discussion = room.phase === 'day' && !room.dayClosed && !room.nominationsOpen;
    const history = [...room.ballotHistory].reverse();
    return h('div', { class: 'stack' },
      h('div', { class: 'actions' }, actionButton('Back to Grimoire', () => showTab('grim'))),
      panel('Voting',
        live ? empty('The live vote is in Town Square.') : discussion ? empty('Daytime discussion is open.')
          : room.phase !== 'day' ? empty('Nominations open during the day.')
            : room.dayClosed ? empty('Nominations are closed for today.') : empty('Nominations are open in Town Square.'),
        h('p', { class: 'muted' }, blockText()),
        room.lastExecution && h('p', {}, 'Day ' + room.lastExecution.day + ': ' + executionText(room.lastExecution)),
        (live || (room.phase === 'day' && !room.dayClosed)) &&
          actionButton(live ? 'Go to live vote' : 'View in Town Square', () => showTab('square'))),
      panel('Vote history', history.length ? history.map(ballotHistoryEntry)
        : empty('Completed ballots appear here.')));
  }

  function exileControls(current) {
    if (room.phase !== 'day' || current || (!host() && room.you.kind !== 'player')) return null;
    const travellers = players().filter(player => player.traveller && player.alive && !room.exileTargets?.includes(player.id));
    if (!travellers.length) return null;
    const target = select('traveller', [['', 'Choose a Traveller'], ...asOptions(travellers)], '', { required: true });
    const requester = select('exileRequester', [['', 'Choose a player'], ...asOptions(occupiedPlayers())], '', { required: true });
    const feedback = notice('exile-feedback');
    return h('details', { class: 'square-exile-form' }, h('summary', {}, 'Traveller exile'),
      h('form', {
        class: 'stack',
        onchange: () => { feedback.textContent = ''; },
        onsubmit: event => {
          event.preventDefault();
          void act('callExile', { playerId: target.value, nominatorId: host() ? requester.value : undefined }, feedback);
        },
      }, host() && field('Player calling for exile', requester), field('Traveller', target),
      h('button', { type: 'submit', class: 'button small' }, 'Call for exile'), feedback));
  }

  function executionOverride() {
    const candidate = select('executionPlayer', [['', 'Choose a player'], ...asOptions(players().filter(player => !player.traveller))], '', { required: true });
    const dies = h('input', { type: 'checkbox', checked: true });
    return h('details', { class: 'panel' }, h('summary', {}, 'Execution without a vote'),
      h('p', { class: 'fine' }, 'Use this when a character ability causes an execution. It ends nominations for the day.'),
      h('form', { class: 'compact-form', onsubmit: event => {
        event.preventDefault();
        const playerId = candidate.value;
        const causesDeath = dies.checked;
        const { day } = room;
        const substitute = scapegoatChoice(playerId);
        const register = causesDeath && person(playerId)?.canRegisterAsDead
          && h('input', { type: 'checkbox', 'aria-describedby': 'room-apparent-death-help' });
        const registration = register && h('div', {},
          h('label', { class: 'check' }, register, zombuulExecutionLabel),
          h('p', { class: 'fine', id: 'room-apparent-death-help' }, zombuulExecutionHelp));
        if (registration && substitute) substitute.addEventListener('change', () => { registration.hidden = Boolean(substitute.value); });
        confirmAction('Execute ' + nameOf(playerId) + ' without a vote?', 'Execute player',
          feedback => act('executePlayer', { playerId, dies: causesDeath, expectedDay: day, substituteId: substitute?.value || undefined,
            ...(register?.checked && !substitute?.value && { registerAsDead: true }) }, feedback),
          (substitute || registration) && h('div', { class: 'stack' }, registration,
            substitute && field('Scapegoat substitute', substitute),
            substitute && h('p', { class: 'fine' }, 'Use the substitute only if the ability applies, including alignment and registration.')));
      } }, field('Player to execute', candidate), h('label', { class: 'check' }, dies, 'Allow a death from this execution'),
      h('button', { ...roomAction, type: 'submit', class: 'button small' }, 'Execute player')));
  }

  const presetsReady = api('/api/scripts', { signal: AbortSignal.timeout(8000) }).then(data => {
    presets = data.scripts;
    if (room && currentTab === 'grim') drawView();
  }).catch(() => { /* JSON import remains available. */ });
  interval = setInterval(clock, 500);
  document.addEventListener('keydown', toggleVoteWithShortcut);
  const reminderInputEvents = { capture: true, signal: reminderInput.signal };
  const useReminderPointer = event => {
    content.removeAttribute('data-reminder-keyboard');
    content.toggleAttribute('data-reminder-touch', event.pointerType === 'touch');
  };
  document.addEventListener('pointermove', useReminderPointer, { ...reminderInputEvents, passive: true });
  document.addEventListener('pointerdown', useReminderPointer, reminderInputEvents);
  document.addEventListener('keydown', event => {
    if (event.key === 'Tab' || (event.key === 'Escape' && reminderDialog.open)) {
      content.setAttribute('data-reminder-keyboard', '');
    }
  }, reminderInputEvents);
  window.addEventListener('pagehide', pausePresence);
  window.addEventListener('pageshow', resumePresence);
  refresh();
}
