import { button, field, h, notice, select } from './ui.mjs';

const normalButton = (label, click, attributes = {}) =>
  button(label, click, { class: 'button small', ...attributes });
const primaryButton = (label, click, attributes = {}) =>
  button(label, click, { class: 'button small primary', ...attributes });

export function createPointingBoard({ act, nameOf, onClose }) {
  const element = h('section', { class: 'pointing-vote', 'aria-label': 'Pointing vote', hidden: true });
  const officialControls = h('section', {
    class: 'pointing-vote official-pointing', 'aria-label': 'Choose Player', hidden: true,
  });
  const arrows = svg('svg', { class: 'pointing-arrows', 'aria-hidden': 'true', hidden: '' });
  const arrowPaths = svg('g');
  const markers = svg('defs');
  markers.append(arrowMarker('pointing-arrowhead'), arrowMarker('pointing-arrowhead-own'));
  arrows.append(markers, arrowPaths);
  const seats = new Map();
  let vote;
  let viewerId;
  let fingerprint;
  let countdown;
  let feedback;
  let busy = false;

  function seatButton({ id, name }) {
    const target = button(h('span', { 'aria-hidden': 'true' }, '☞'), async () => {
      if (busy || !vote?.canPoint) return;
      busy = true;
      try {
        await act('pointAtPlayer', { voteId: vote.id, playerId: vote.yourChoiceId === id ? null : id }, feedback);
      } finally {
        busy = false;
      }
    }, { class: 'pointing-seat', 'aria-label': 'Point at ' + name, 'aria-pressed': 'false', title: 'Point at ' + name, hidden: true });
    seats.set(id, target);
    return target;
  }

  function tick() {
    if (!countdown) return;
    const seconds = Math.max(0, Math.ceil((vote.countdownEndsAt - Date.now()) / 1000));
    const text = seconds ? 'Freezing in ' + seconds + (seconds === 1 ? ' second' : ' seconds') : 'Freezing…';
    if (countdown.textContent !== text) countdown.textContent = text;
  }

  function drawArrows() {
    const choices = vote?.official ? vote.choices : [];
    arrows.toggleAttribute('hidden', !choices?.length);
    if (!choices?.length) {
      arrowPaths.replaceChildren();
      return;
    }
    const board = arrows.getBoundingClientRect();
    if (!board.width || !board.height) return;
    arrows.setAttribute('viewBox', `0 0 ${board.width} ${board.height}`);
    const positions = new Map();
    for (const { from, to } of choices) {
      for (const id of [from, to]) {
        if (positions.has(id)) continue;
        const token = seats.get(id)?.parentElement;
        if (!token) continue;
        const rect = token.getBoundingClientRect();
        positions.set(id, {
          x: rect.x + rect.width / 2 - board.x,
          y: rect.y + rect.height / 2 - board.y,
          radius: rect.width / 2,
        });
      }
    }
    arrowPaths.replaceChildren(...choices.flatMap(({ from, to }) => {
      const origin = positions.get(from);
      const target = positions.get(to);
      if (!origin || !target) return [];
      const own = from === viewerId;
      return [svg('path', {
        class: 'pointing-arrow' + (own ? ' pointing-arrow-own' : ''),
        'data-from': from,
        'data-to': to,
        d: from === to ? pointingLoop(origin, board) : pointingPath(origin, target),
        'marker-end': own ? 'url(#pointing-arrowhead-own)' : 'url(#pointing-arrowhead)',
      })];
    }));
  }

  function drawOfficial(host, action) {
    const locked = vote.stage === 'locked';
    const boomdandy = vote.kind === 'boomdandy';
    const choices = vote.choices ?? [];
    const totals = new Map();
    for (const { to } of choices) totals.set(to, (totals.get(to) ?? 0) + 1);
    const high = Math.max(0, ...totals.values());
    const leaders = high ? vote.candidateIds.filter(id => totals.get(id) === high).map(nameOf) : [];
    const label = locked ? (leaders.length > 1 ? 'Chosen players' : 'Chosen player') : 'Current selection';
    if (vote.countdownEndsAt !== undefined) countdown = h('p', { class: 'fine pointing-countdown', role: 'status' });
    const close = async () => {
      if (await action('closePointingVote')) onClose?.();
    };
    officialControls.replaceChildren(...[
      h('h3', {}, 'Choose Player'),
      h('p', { class: 'fine' }, boomdandy ? 'Boomdandy' : vote.kind === 'fiddler' ? 'Fiddler' : 'Lil’ Monsta'),
      (host || locked) && h('p', { class: 'pointing-prompt', role: 'status' },
        boomdandy && locked && leaders.length !== 1 ? 'No player dies. The day ends.'
          : [h('strong', {}, label), ' · ' + (leaders.join(', ') || 'None')]),
      vote.yourChoiceId ? h('p', { class: 'fine', role: 'status' }, 'You pointed at ' + nameOf(vote.yourChoiceId) + '.')
        : vote.canPoint ? h('p', { class: 'fine' }, 'Click a seat to point.') : '',
      countdown,
      choices.length > 0 && h('ul', { class: 'sr-only', 'aria-label': 'Pointing choices' },
        choices.map(({ from, to }) => h('li', {}, nameOf(from) + ' points at ' + nameOf(to)))),
      host && h('div', { class: 'pointing-actions' },
        !locked && normalButton('Countdown', () => action('countdownPointingVote'), {
          disabled: vote.countdownEndsAt !== undefined, 'data-room-action': true,
        }),
        boomdandy && locked && primaryButton(leaders.length === 1 ? 'Apply death' : 'End the day', async () => {
          if (await action('resolveBoomdandyVote')) onClose?.();
        }, { 'data-room-action': true }),
        boomdandy && locked && leaders.length === 1 && normalButton('Resolve without death', async () => {
          if (await action('resolveBoomdandyVote', { dies: false })) onClose?.();
        }, { 'data-room-action': true }),
        normalButton(boomdandy ? 'Cancel choice' : 'Close', close, { 'data-room-action': true })),
    ].filter(Boolean));
    drawArrows();
  }

  function update(room) {
    if (vote?.id !== room.pointingVote?.id) feedback = notice('pointing-feedback');
    vote = room.pointingVote;
    viewerId = room.you.id;
    const result = room.fiddlerResult ?? room.lilMonstaResult;
    for (const [id, target] of seats) {
      target.hidden = !vote?.canPoint || !vote.candidateIds.includes(id);
      target.setAttribute('aria-pressed', String(vote?.yourChoiceId === id));
    }
    const next = JSON.stringify([vote, result]);
    if (next === fingerprint) return;
    fingerprint = next;
    const active = document.activeElement;
    const panel = vote?.official ? officialControls : element;
    const focusKey = panel.contains(active) ? active.name || active.textContent : null;
    const previousBabysitter = element.querySelector('[name="babysitter"]')?.value;
    countdown = undefined;
    officialControls.hidden = !vote?.official;
    element.hidden = Boolean(vote?.official) || (!vote && !result);
    const voteId = vote?.id;
    const voteFeedback = feedback;
    const action = (type, fields = {}) => act(type, { voteId, ...fields }, voteFeedback);
    if (vote?.official) {
      drawOfficial(room.you.kind === 'host', action);
      officialControls.append(voteFeedback);
      focusControl(panel, focusKey);
      tick();
      return;
    }
    drawArrows();
    if (!vote) {
      element.replaceChildren(...(room.fiddlerResult ? [
        h('h3', {}, 'Fiddler result'),
        h('p', {}, nameOf(result.winnerId) + ' wins.' + (result.tied ? ' Evil wins the tie.' : '')),
        h('p', { class: 'fine' }, countSummary(result.counts, nameOf)),
      ] : room.lilMonstaResult ? [
        h('h3', {}, 'Lil’ Monsta result'),
        h('p', {}, result.playerId === room.you.id ? 'You are babysitting Lil’ Monsta.' : nameOf(result.playerId) + ' is babysitting.'),
      ] : []));
      return;
    }

    const host = room.you.kind === 'host';
    const fiddler = vote.kind === 'fiddler';
    const challenge = vote.stage === 'challenge';
    const locked = vote.stage === 'locked';
    const namedChoice = vote.yourChoiceId && nameOf(vote.yourChoiceId);
    const challengeChoice = challenge && host && vote.choices[0]?.to;
    const counts = (vote.counts ?? []).filter(entry => fiddler || entry.count);
    const unanimous = !fiddler && host && vote.voterIds.length > 0
      && counts.some(entry => entry.count === vote.voterIds.length);
    const agreed = unanimous && counts.find(entry => entry.count === vote.voterIds.length)?.playerId;
    const babysitter = !fiddler && host && locked && select('babysitter',
      [['', 'Choose a player'], ...vote.candidateIds.map(id => [id, nameOf(id)])],
      agreed || previousBabysitter || '', { disabled: Boolean(agreed) });
    const tellBabysitter = babysitter && h('input', { type: 'checkbox', checked: true });
    const confirm = babysitter && primaryButton('Confirm babysitter',
      () => action('resolvePointingVote', { playerId: babysitter.value, tellBabysitter: tellBabysitter.checked }),
      { disabled: !babysitter.value });
    if (babysitter) babysitter.addEventListener('change', () => {
      confirm.disabled = !babysitter.value;
      voteFeedback.textContent = '';
    });
    if (vote.countdownEndsAt !== undefined) countdown = h('p', { class: 'fine pointing-countdown', role: 'status' });

    const prompt = challenge ? host ? challengeChoice ? nameOf(challengeChoice) + ' was chosen privately.' : 'Waiting for the Demon’s private choice.'
      : 'Point at an opposing player to challenge.'
      : locked ? 'Selections frozen.'
        : fiddler ? vote.candidateIds.map(nameOf).join(' vs ') : 'Point at a player to choose a babysitter.';
    element.replaceChildren(
      h('h3', {}, fiddler ? 'Fiddler' : 'Lil’ Monsta'),
      h('p', { class: 'pointing-prompt' }, prompt),
      namedChoice ? h('p', { class: 'fine', role: 'status' }, 'You pointed at ' + namedChoice + '.')
        : vote.canPoint ? h('p', { class: 'fine' }, 'Click a seat to point.') : '',
      !challenge && (locked || !fiddler) && counts.length ? h('p', { class: 'fine' }, countSummary(counts, nameOf)) : '',
      countdown || '',
      host ? h('div', { class: 'pointing-actions' },
        challenge && primaryButton('Open Fiddler vote', () => action('openFiddlerVote'), { disabled: !challengeChoice }),
        !challenge && !locked && normalButton('Countdown', () => action('countdownPointingVote'),
          { disabled: vote.countdownEndsAt !== undefined }),
        !challenge && !locked && normalButton('Freeze', () => action('freezePointingVote')),
        locked && fiddler && primaryButton('Declare winner', () => action('resolvePointingVote')),
        babysitter && field('Babysitter', babysitter),
        tellBabysitter && h('label', { class: 'check' }, tellBabysitter, 'Tell the babysitter'),
        confirm,
        normalButton('Cancel vote', () => action('cancelPointingVote'))) : '',
      voteFeedback);
    focusControl(panel, focusKey);
    tick();
  }

  return { element, officialControls, arrows, drawArrows, seatButton, update, tick };
}

function focusControl(panel, focusKey) {
  if (!focusKey) return;
  const controls = [...panel.querySelectorAll('button:not(:disabled), select:not(:disabled)')];
  const replacement = controls.find(control => (control.name || control.textContent) === focusKey);
  (replacement ?? (panel.classList.contains('official-pointing') ? controls[0] : undefined))?.focus({ preventScroll: true });
}

function svg(tag, attributes = {}) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function arrowMarker(id) {
  const marker = svg('marker', { id, viewBox: '0 0 12 12', markerWidth: 4, markerHeight: 4, refX: 11, refY: 6, orient: 'auto' });
  marker.append(svg('path', { d: 'M0 0 L12 6 L0 12 L3 6 Z' }));
  return marker;
}

function pointingPath(from, to) {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const dx = (to.x - from.x) / distance;
  const dy = (to.y - from.y) / distance;
  const start = Math.min(from.radius + 3, distance * .34);
  const end = Math.min(to.radius + 3, distance * .34);
  const bend = Math.min(18, distance * .13);
  const arc = [(from.x + to.x) / 2 - dy * bend, (from.y + to.y) / 2 + dx * bend];
  return `M${from.x + dx * start} ${from.y + dy * start} Q${arc.join(' ')} ${to.x - dx * end} ${to.y - dy * end}`;
}

function pointingLoop(seat, board) {
  const x = board.width / 2 - seat.x;
  const y = board.height / 2 - seat.y;
  const distance = Math.hypot(x, y) || 1;
  const dx = x / distance;
  const dy = y / distance;
  const edge = seat.radius * .72 + 3;
  const bow = seat.radius + 22;
  const point = (inward, sideways) =>
    `${seat.x + dx * inward - dy * sideways} ${seat.y + dy * inward + dx * sideways}`;
  return `M${point(edge, edge)} C${point(bow, edge * 2)} ${point(bow, -edge * 2)} ${point(edge, -edge)}`;
}

function countSummary(counts, nameOf) {
  return counts.map(({ playerId, count }) => nameOf(playerId) + ' ' + count).join(' · ');
}
