import { api, button, h, notice } from './ui.mjs';

export function createUsersDrawer({ endpoint, getRoom, act, confirm, restoreFocus, getVolume, setVolume }) {
  const loadingText = 'Loading room members…';
  const refreshError = 'Could not refresh the room members list. Retrying…';
  const feedback = notice();
  const volumeHint = h('p', { class: 'fine room-members-volume-hint' });
  const list = h('ul', { class: 'room-users-list', 'aria-label': 'Members and seats' });
  const close = button('Close', () => drawer.close(), { class: 'button small', autofocus: true });
  const drawer = h('dialog', { class: 'panel room-users-drawer', 'aria-labelledby': 'room-users-heading' },
    h('div', { class: 'section-head' }, h('h2', { id: 'room-users-heading' }, 'Room members'), close),
    feedback, volumeHint, list);
  let poll;
  let request;
  let fingerprint;
  const sliders = new Map();

  function volumeControl(id, name, volume) {
    const saved = sliders.get(id);
    if (saved && saved.name === name) return saved.element;
    const slider = h('input', { id: 'room-volume-' + id, type: 'range', min: 0, max: 100,
      value: Math.round(volume * 100), 'aria-label': 'Volume for ' + name });
    const percent = h('output', { 'aria-hidden': 'true' }, slider.value + '%');
    slider.addEventListener('input', () => {
      percent.value = slider.value + '%';
      setVolume(id, Number(slider.value) / 100);
    });
    const element = h('label', { class: 'field voice-volume room-member-volume' }, h('span', {}, 'Volume'), slider, percent);
    sliders.set(id, { name, element });
    return element;
  }

  function renderUser(user, room, volume) {
    const { id, name, kind, seat, owner, invitationPending } = user;
    const role = kind === 'host' ? owner ? 'Room owner' : 'Co-Storyteller'
      : kind === 'spectator' ? '' : 'Seat ' + seat;
    const presence = user.connected ? 'Connected' : kind === 'player' ? 'Disconnected, seat reserved' : 'Disconnected';
    const status = kind === 'vacant' ? role : [role, presence].filter(Boolean).join(' · ');
    const canManage = room.you.owner && !owner && kind !== 'vacant';
    const canRemove = kind === 'spectator' || (kind === 'player' && room.phase !== 'ended');
    const awaitingVote = kind === 'player' && Boolean(room.nomination || room.pointingVote);
    const controls = [];
    function command(label, type, fields = { memberId: id }, options = {}) {
      return button(label, async () => {
        if (await act(type, fields, feedback)) void refresh();
      }, { id: type + '-' + id, class: 'button small', 'aria-label': label + ' ' + name,
        'data-room-action': true, ...options });
    }
    function confirmCommand(label, question, type, fields, detail, options = {}) {
      return button(label, () => confirm(question, label, async confirmationFeedback => {
        const saved = await act(type, fields, confirmationFeedback);
        if (saved) void refresh();
        return saved;
      }, detail && h('p', {}, detail)), {
        id: type + '-' + id, class: 'button small', 'aria-label': label + ' ' + name,
        'aria-haspopup': 'dialog', ...options,
      });
    }
    if (canManage && kind === 'spectator') {
      controls.push(invitationPending
        ? command('Cancel invitation', 'cancelStorytellerInvite', { memberId: id },
          { 'aria-label': 'Cancel invitation for ' + name })
        : command('Invite as co-Storyteller', 'inviteStoryteller', { memberId: id },
          { 'aria-label': 'Invite ' + name + ' as co-Storyteller' }));
    }
    if (canManage && kind === 'host') {
      controls.push(confirmCommand('Revoke co-Storyteller', 'Revoke access for ' + name + '?',
        'revokeStoryteller', { memberId: id }, name + ' will return to spectating for this game.'));
      controls.push(confirmCommand('Hand over room', 'Hand the room over to ' + name + '?',
        'handOverRoom', { memberId: id }, name + ' will manage membership and room closure. You will become a co-Storyteller.'));
    }
    if (canManage && canRemove) {
      controls.push(confirmCommand('Remove user', 'Remove ' + name + ' from the room?',
        'removeMember', { playerId: id, gameId: room.gameId, expectedOccupancyId: user.occupancyId },
        kind === 'player' && room.phase !== 'lobby'
          ? user.traveller ? 'Their Traveller leaves play.' : 'Their character and game state will stay in the empty seat.'
          : undefined,
        { disabled: awaitingVote, title: awaitingVote ? 'Finish the current vote first.' : null }));
    }
    return h('li', { class: 'room-user' },
      h('div', {}, h('strong', {}, name, kind === 'spectator' ? ' (Spectator)' : '', id === room.you.id ? ' (you)' : ''),
        h('p', { class: 'fine' }, status)),
      volume !== null && volumeControl(id, name, volume),
      controls.length > 0 && h('div', { class: 'actions' }, controls));
  }

  async function refresh() {
    if (!drawer.open || request) return;
    const loading = new AbortController();
    request = loading;
    try {
      const { users } = await api(endpoint + '/users', {
        signal: AbortSignal.any([loading.signal, AbortSignal.timeout(6_000)]),
      });
      const room = getRoom();
      if (!drawer.open || !room || loading.signal.aborted) return;
      if ([loadingText, refreshError].includes(feedback.textContent)) feedback.textContent = '';
      const volumes = new Map(users.filter(user => user.connected && user.id !== room.you.id)
        .map(user => [user.id, getVolume(user.id)]));
      volumeHint.textContent = volumes.size ? 'Volume changes affect only what you hear.'
        : 'Volume controls appear when another member connects.';
      const next = JSON.stringify([users, room.phase, room.gameId, room.you.owner, room.nomination?.id, room.pointingVote?.id]);
      if (next === fingerprint) return;
      if (list.querySelector('input[type=range]:active')) return;
      fingerprint = next;
      for (const id of sliders.keys()) if (volumes.get(id) == null) sliders.delete(id);
      const focused = list.contains(document.activeElement) ? document.activeElement.id : null;
      const rank = { host: 0, player: 1, vacant: 1, spectator: 2 };
      const sorted = users.toSorted((first, second) => rank[first.kind] - rank[second.kind]
        || Number(second.owner ?? false) - Number(first.owner ?? false)
        || (first.seat ?? 0) - (second.seat ?? 0) || first.name.localeCompare(second.name));
      list.replaceChildren(...sorted.map(user => renderUser(user, room, volumes.get(user.id) ?? null)));
      if (focused) (document.getElementById(focused) ?? close).focus({ preventScroll: true });
    } catch (error) {
      if (loading.signal.aborted) return;
      if (error.status === 401 || error.status === 403 || error.status === 404) drawer.close();
      else feedback.textContent = refreshError;
    } finally {
      if (request === loading) request = null;
    }
  }

  drawer.addEventListener('close', () => {
    clearInterval(poll);
    request?.abort();
    request = null;
    if (getRoom()) restoreFocus();
  });
  return {
    element: drawer,
    open() {
      if (drawer.open || !getRoom()) return;
      fingerprint = undefined;
      sliders.clear();
      volumeHint.textContent = '';
      list.replaceChildren();
      feedback.textContent = loadingText;
      drawer.showModal();
      void refresh();
      poll = setInterval(refresh, 2_000);
    },
    update() {
      void refresh();
    },
    close() {
      if (drawer.open) drawer.close();
    },
  };
}
