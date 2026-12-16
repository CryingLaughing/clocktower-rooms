import { renderResources } from './resources.mjs';
import { mountRoom } from './room.mjs';
import { forgetRoomNotes, roomsWithSeatNotes } from './seat-notes.mjs';
import {
  api, button, codePattern, entryCard, field, forgetRoom, h, intro, notice, recentRooms, rememberRoom,
  scriptDetails, scriptPresetGroups,
} from './ui.mjs';

const root = document.querySelector('#main');
const path = location.pathname.replace(/\/+$/, '') || '/';
const params = new URLSearchParams(location.search);
const maxDisplayName = 16;
const links = document.querySelectorAll('.masthead nav a');
for (const link of links) if (link.pathname === path) link.setAttribute('aria-current', 'page');

function link(label, href, style = '') {
  return h('a', { href, class: 'button ' + style }, label);
}

function rememberedName() {
  try { return localStorage.getItem('clocktower.name') || ''; } catch { return ''; }
}

function rememberName(value) {
  try { localStorage.setItem('clocktower.name', value); } catch { /* Browsers may block persistent preferences. */ }
}

function resumeLabel(info) {
  if (info.kind === 'host') return 'Resume as Storyteller';
  return info.name ? 'Resume as ' + info.name : 'Resume game';
}

function entry(initialMode) {
  const home = initialMode === 'home';
  const joining = initialMode === 'join';
  const hosting = initialMode === 'host';
  let pending = false;
  let hostPasswordRequired;
  let showCredential = false;
  const startingCode = (params.get('code') || '').trim().toUpperCase();
  const heading = home ? 'Enter the Town Square' : joining ? 'Join a game' : 'Host a game';
  const pageHeading = h('h1', {}, heading);
  if (!home) document.title = heading + ' · Clocktower Rooms';
  const formMessage = notice('entry-status');
  const name = h('input', {
    name: 'name', maxlength: maxDisplayName, autocomplete: 'nickname', required: true,
    value: rememberedName(), placeholder: 'Your display name',
    onchange: (event) => rememberName(event.target.value.trim()),
  });
  const credentialLabel = home ? 'Room code or hosting password' : joining ? 'Room code' : 'Hosting password';
  const credential = h('input', {
    id: 'entry-credential', name: hosting ? 'hostPassword' : 'code', type: joining ? 'text' : 'password',
    maxlength: joining ? 16 : null, value: joining && codePattern.test(startingCode) ? startingCode : '',
    autocapitalize: joining ? 'characters' : 'none', spellcheck: 'false',
    autocomplete: hosting ? 'current-password' : 'off',
  });
  const visibility = home && button('Show', () => {
    showCredential = !showCredential;
    updateCredential();
  }, { class: 'button small', 'aria-controls': credential.id, 'aria-label': 'Show entered text' });
  const credentialField = home
    ? h('div', { class: 'field' }, h('label', { for: credential.id }, credentialLabel),
      h('div', { class: 'entry-credential' }, credential, visibility))
    : field(credentialLabel, credential);
  const joinSubmit = !hosting && h('button', { class: 'button primary', type: 'submit' }, 'Join game');
  const hostSubmit = !joining && h('button', { class: hosting ? 'button primary' : 'button', type: 'submit' }, 'Host game');
  const submits = [joinSubmit, hostSubmit].filter(Boolean);
  const actions = h('div', { class: 'actions' }, submits);
  const resume = h('div', { class: 'entry-resume', hidden: true });
  const description = hosting ? 'Create a room and share its code with your players.'
    : joining ? 'Enter your room code. Claim a seat in the room to play, or stay unseated to watch.'
      : 'Choose a display name to host a game or join one with a room code. Once inside, claim a seat to play or stay unseated to watch.';
  const introText = h('p', { class: 'lede' }, description);

  function updateCredential() {
    if (hosting) {
      credentialField.hidden = credential.disabled = !hostPasswordRequired;
    } else if (home) {
      credential.type = hostPasswordRequired !== false && !showCredential ? 'password' : 'text';
      visibility.hidden = hostPasswordRequired === false;
      visibility.textContent = showCredential ? 'Hide' : 'Show';
      visibility.setAttribute('aria-label', showCredential ? 'Hide entered text' : 'Show entered text');
    }
  }
  updateCredential();

  function showResume(room) {
    const info = rememberRoom(room);
    pageHeading.textContent = 'Resume your game';
    document.title = 'Resume your game · Clocktower Rooms';
    const saved = info.kind === 'host' ? 'Your Storyteller session'
      : info.kind === 'player' ? 'Your seat' : 'Your spectator session';
    resume.replaceChildren(h('p', { class: 'lede' }, saved + ' in ' + info.title + ' is saved in this browser.'),
      h('div', { class: 'actions' }, link(resumeLabel(info), '/room/' + room.code, 'primary'),
        link('Use a different room code', '/join')));
    resume.hidden = false;
    form.hidden = true;
    introText.hidden = true;
  }

  async function findSeat(roomCode) {
    try {
      const { room } = await api('/api/rooms/' + roomCode, { signal: AbortSignal.timeout(8000) });
      return room;
    } catch (error) {
      if (error.status === 401 || error.status === 404) forgetRoom(roomCode);
      if (error.status === 404) forgetRoomNotes(roomCode);
      if (error.status === 401) return null;
      throw error;
    }
  }

  async function enter(event) {
    event.preventDefault();
    if (pending) return;
    const displayName = name.value.trim().replace(/\s+/gu, ' ');
    if (!displayName) {
      formMessage.textContent = 'Enter your display name.';
      name.focus();
      return;
    }
    const host = hosting || (home && event.submitter === hostSubmit);
    const roomCode = host ? '' : credential.value.trim().toUpperCase();
    const hostPassword = host ? credential.value : '';
    if (host ? hostPasswordRequired === true && !hostPassword : !codePattern.test(roomCode)) {
      formMessage.textContent = host ? 'Enter the hosting password.' : 'Enter a valid room code.';
      credential.focus();
      return;
    }
    pending = true;
    for (const control of submits) control.disabled = true;
    formMessage.textContent = host ? 'Creating your game…' : 'Joining…';
    try {
      const existing = host ? null : await findSeat(roomCode);
      if (existing) {
        showResume(existing);
        return;
      }
      if (displayName.length > maxDisplayName) {
        formMessage.textContent = 'Use ' + maxDisplayName + ' characters or fewer for your display name.';
        name.focus();
        return;
      }
      rememberName(displayName);
      const response = host
        ? await api('/api/rooms', { method: 'POST', body: { name: 'Town Square', hostName: displayName, hostPassword, manualSeating: true },
          signal: AbortSignal.timeout(8000) })
        : await api('/api/rooms/' + roomCode + '/join', {
          method: 'POST', body: { name: displayName, spectator: true }, signal: AbortSignal.timeout(8000),
        });
      rememberRoom(response.room);
      location.assign('/room/' + response.room.code);
    } catch (error) {
      formMessage.textContent = error.message;
      if (host && error.status === 403) {
        hostPasswordRequired = true;
        showCredential = false;
        updateCredential();
        credential.focus();
      }
    } finally {
      for (const control of submits) control.disabled = false;
      pending = false;
    }
  }

  const form = h('form', { class: 'entry-form', onsubmit: enter }, field('Display name', name), credentialField, actions, formMessage);
  root.replaceChildren(entryCard('CLOCKTOWER ROOMS', pageHeading, introText, resume, form));

  if (!joining) {
    api('/api/config', { signal: AbortSignal.timeout(8000) }).then(config => {
      hostPasswordRequired = config.hostPasswordRequired === true;
      updateCredential();
    }).catch(() => { /* The hosting endpoint still checks its password. */ });
  }

  if (joining && credential.value) {
    findSeat(startingCode).then(room => {
      if (!room || pending || credential.value !== startingCode) return;
      showResume(room);
    }).catch(error => {
      if (error.status === 404 && !pending && credential.value === startingCode) formMessage.textContent = error.message;
    });
  }

  if (!home) return;
  const recentList = h('ul', { class: 'resume-games' });
  const recentPanel = h('section', { class: 'panel resume', hidden: true }, h('h2', {}, 'Resume a game'), recentList);
  root.append(recentPanel);
  let recentTimer;
  let checkingRecent = false;
  let checkOlderNotes = true;
  let renderedRecent;

  async function checkOlderRoomNotes(recentCodes) {
    for (const roomCode of roomsWithSeatNotes()) {
      if (codePattern.test(roomCode) && !recentCodes.has(roomCode)) {
        try { await findSeat(roomCode); } catch { /* An unavailable room is handled by findSeat. */ }
      }
    }
  }

  async function checkRecentRooms() {
    clearTimeout(recentTimer);
    if (document.hidden || checkingRecent) return;
    checkingRecent = true;
    const recent = recentRooms();
    if (checkOlderNotes) {
      checkOlderNotes = false;
      void checkOlderRoomNotes(new Set(recent.map(([roomCode]) => roomCode)));
    }
    // A home-page lookup must not count as presence or keep the game open.
    const checks = await Promise.allSettled(recent.map(([roomCode]) => findSeat(roomCode)));
    const available = recent.filter((_, index) => checks[index].status === 'fulfilled' && checks[index].value);
    const fingerprint = JSON.stringify(available);
    if (fingerprint !== renderedRecent) {
      recentList.replaceChildren(...available.map(([roomCode, info]) => h('li', {},
        link(resumeLabel(info), '/room/' + roomCode), h('span', { class: 'fine' }, info.title + ' · ' + roomCode))));
      renderedRecent = fingerprint;
    }
    recentPanel.hidden = !available.length;
    checkingRecent = false;
    if (!document.hidden && recentRooms().length) recentTimer = setTimeout(checkRecentRooms, 5000);
  }

  void checkRecentRooms();
  document.addEventListener('visibilitychange', checkRecentRooms);
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      recentPanel.hidden = true;
      void checkRecentRooms();
    }
  });
}

async function scriptsPage() {
  document.title = 'Scripts · Clocktower Rooms';
  const scriptsRoot = h('div', { class: 'script-stack' }, notice());
  scriptsRoot.firstChild.textContent = 'Loading the local catalogue…';
  root.replaceChildren(intro('CHARACTER REFERENCE', 'Scripts', 'Browse the character sets installed on this server. Storytellers can import custom script JSON from the Grimoire.'),
    scriptsRoot, h('p', { class: 'fine' }, 'Use your game materials for complete rules and character interactions.'));
  try {
    const { scripts } = await api('/api/scripts');
    scriptsRoot.replaceChildren(...scriptPresetGroups(scripts).map(([label, entries]) =>
      h('section', { class: 'script-stack' }, h('h2', {}, label),
        ...entries.map(([, script]) => scriptDetails(script)))));
  } catch (error) {
    scriptsRoot.firstChild.textContent = error.message;
  }
}

if (path === '/') entry('home');
else if (path === '/host' || path === '/join') entry(path.slice(1));
else if (path === '/scripts') scriptsPage();
else if (path === '/resources') {
  document.title = 'Resources · Clocktower Rooms';
  renderResources(root);
} else if (/^\/room\/[a-z0-9]{6,16}$/i.test(path)) mountRoom(root, path.split('/').at(-1).toUpperCase());
else root.replaceChildren(intro('404', 'This page has wandered off', 'Use the main navigation or return to the town square.'), link('Back to home', '/', 'primary'));
