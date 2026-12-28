const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { harness } = require('./review-helpers.cjs');

const MATCH = ['match/match-state.js', 'match/score-input.js', 'match/total-mode.js', 'match/set-mode.js'];
const plain = (value) => JSON.parse(JSON.stringify(value));
const settle = () => new Promise((resolve) => setImmediate(resolve));
const failure = (status) => Object.assign(new Error(`status ${status}`), { status });
const runTimers = (h, delay) => {
  for (const [id, timer] of [...h.timers]) {
    if (timer.delay !== delay) continue;
    h.timers.delete(id);
    timer.fn();
  }
};
const shoot = (h, ...values) => values.forEach((v) => h.context.numInput(v));
const posts = (h) => h.calls.filter(([method]) => method === 'POST');

function game(files = MATCH) {
  const h = harness(files);
  h.calls = [];
  h.status = {};
  h.reply = () => null;
  h.context.api = async (method, url, body) => {
    h.calls.push([method, url, body]);
    return method === 'GET' && url.endsWith('/status') ? h.status : h.reply(url, body);
  };
  if (files === MATCH) h.context.saveToHistory = () => {};
  h.context.sendMatchMessage = () => {};
  return h;
}

test('switching after a background completion does not carry arrows', () => {
  const h = game();
  h.match('b', 'total');
  h.match('a', 'total');
  h.context.renderMatchScene();
  shoot(h, 10, 9);
  h.state.currentScene = 'my-challenges';
  h.context.completeMatch(10, 20, 'a', 'opponent');
  h.context.switchToMatch('b');
  assert.deepEqual(plain(h.state.activeMatches.b.arrowValues), []);
  assert.deepEqual(plain(h.run('arrowValues')), [null, null, null]);
});

test('partial input returns after a match switch', () => {
  const h = game();
  h.match('b', 'total');
  h.match('a', 'total');
  h.context.renderMatchScene();
  shoot(h, 10, 9);
  h.context.switchToMatch('b');
  h.context.switchToMatch('a');
  assert.deepEqual(plain(h.run('arrowValues.slice(0, 2)')), [10, 9]);
});

for (const scoring of ['total', 'sets']) {
  test(`submitted shoot-off arrow is not resent after reload (${scoring})`, async () => {
    const h = game();
    const sets = scoring === 'sets';
    h.storage.set('arrowmatch_active_matches', JSON.stringify({ one: {
      scoring, currentSet: 6, _tiebreakRound: 1, _inputStage: 'shoot-off-1', _unsentStage: 'shoot-off-1',
      setArrowValues: sets ? [9] : [], _tiebreakInput: sets ? [] : [9],
    } }));
    h.context.api = async (method, url, body) => {
      h.calls.push([method, url, body]);
      if (url === '/api/my-challenges') {
        return [{ id: 'c', match_id: 'one', scoring, tiebreak_required: true, tiebreak_match_id: 'child', arrow_count: 18 }];
      }
      return {
        status: 'active', scoring: sets ? 'sets' : 'tiebreak', set_tiebreak: sets, current_set: 6,
        tiebreak_match_id: sets ? null : 'child', tiebreak_round: 2, my_submitted: false, opp_submitted: false,
      };
    };
    h.context.showScene = (name) => { h.state.currentScene = name; };
    await h.context.restoreActiveMatchesFromServer();
    await h.context._fetchAndResolveMatch('one');
    runTimers(h, 600);
    await settle();
    assert.equal(posts(h).length, 0);
    assert.deepEqual(plain(h.run('arrowValues')), [null]);

    shoot(h, 7);
    runTimers(h, 600);
    await settle();
    assert.equal(posts(h).length, 1);
    assert.equal(posts(h)[0][2].tiebreak_round, 2);
  });
}

test('stage change in background clears the input', () => {
  const h = game();
  const ms = h.match('one');
  ms.currentSet = 5;
  h.context.renderMatchScene();
  shoot(h, 10, 9, 8);
  h.state.currentMatchId = null;
  h.bus.emit(h.types.WS_SET_TIEBREAK_STARTED, { matchId: 'one', tiebreak_round: 1 });
  assert.equal(ms._tiebreak, true);
  assert.deepEqual(plain(ms.setArrowValues), []);
  assert.equal(ms._unsentStage, undefined);
});

test('arrows entered before the delayed next set are kept', () => {
  const h = game();
  const ms = h.match('one');
  h.state.userId = 'me';
  h.context.renderMatchScene();
  h.run('arrowValues = [1, 1, 1]; activeArrowIndex = 2');
  h.bus.emit(h.types.WS_SET_RESOLVED, {
    matchId: 'one', set_number: 1, scores: { me: { total: 3, pts: 0 }, other: { total: 9, pts: 2 } }, winner_id: 'other',
  });
  h.bus.emit(h.types.WS_OPP_SET_DONE, { matchId: 'one', set_number: 2 });
  shoot(h, 9, 8);
  runTimers(h, 1500);
  assert.deepEqual(plain(h.run('arrowValues')), [9, 8, null]);
  assert.deepEqual(plain(ms.setArrowValues.slice(0, 2)), [9, 8]);
});

test('a repeated shoot-off start event keeps an arrow of the same round', () => {
  const h = game();
  const ms = h.match('one');
  h.bus.emit(h.types.WS_SET_TIEBREAK_STARTED, { matchId: 'one', tiebreak_round: 2 });
  shoot(h, 9);
  h.bus.emit(h.types.WS_SET_TIEBREAK_STARTED, { matchId: 'one', tiebreak_round: 2 });
  h.bus.emit(h.types.WS_SET_TIEBREAK_STARTED, { matchId: 'one', tiebreak_round: 1 });
  assert.equal(ms._tiebreakRound, 2);
  assert.deepEqual(plain(ms.setArrowValues), [9]);
});

for (const scoring of ['total', 'sets']) {
  test(`a start event opens the shoot-off after an early dashboard refresh (${scoring})`, () => {
    const h = game();
    const ms = h.match('one', scoring);
    ms.currentSet = 5;
    ms._inputStage = scoring === 'sets' ? 'set-5' : 'series';
    h.context.renderMatchScene();
    h.run('arrowValues = [9, 9, 8]');
    ms.setArrowValues = [9, 9, 8];
    // The dashboard can report the shoot-off before the event arrives.
    ms._tiebreak = scoring === 'sets';
    ms._tiebreakRequired = scoring === 'total';
    const [event, payload] = scoring === 'sets'
      ? [h.types.WS_SET_TIEBREAK_STARTED, { matchId: 'one' }]
      : [h.types.WS_TIEBREAK_STARTED, { matchId: 'child', parentMatchId: 'one' }];
    h.bus.emit(event, { ...payload, tiebreak_round: 1 });
    assert.equal(ms._inputStage, 'shoot-off-1');
    assert.deepEqual(plain(h.run('arrowValues')), [null]);
  });
}

test('a late waiting response does not return a total shoot-off to the previous round', async () => {
  const h = game();
  const ms = h.match('one', 'total');
  h.bus.emit(h.types.WS_TIEBREAK_STARTED, { matchId: 'child', parentMatchId: 'one', tiebreak_round: 1 });
  h.reply = () => {
    h.bus.emit(h.types.WS_TIEBREAK_STARTED, { matchId: 'child', parentMatchId: 'one', tiebreak_round: 2 });
    return { scoring: 'tiebreak', tiebreak_required: true, tiebreak_waiting: true, tiebreak_round: 1 };
  };
  shoot(h, 9);
  runTimers(h, 600);
  await settle();
  assert.equal(ms._tiebreakRound, 2);
  assert.equal(ms._tiebreakSubmitted, false);
});

for (const [name, scoring, prepare, arrows] of [
  ['total series', 'total', () => {}, [9, 9, 8]],
  ['set', 'sets', () => {}, [9, 9, 8]],
  ['set shoot-off', 'sets', (ms) => { ms._tiebreak = true; }, [9]],
]) {
  test(`502, 503 and 429 keep the input and retry (${name})`, async () => {
    const h = game();
    const ms = h.match('one', scoring);
    prepare(ms);
    h.context.renderMatchScene();
    const statuses = [502, 503, 429];
    h.reply = () => { throw failure(statuses[posts(h).length - 1]); };
    shoot(h, ...arrows);
    runTimers(h, 600);
    await settle();
    for (const [index, pause] of [3000, 6000].entries()) {
      assert.equal(posts(h).length, index + 1);
      runTimers(h, pause);
      runTimers(h, 600);
      await settle();
    }
    assert.equal(posts(h).length, 3);
    assert.deepEqual(plain(h.run('arrowValues')), arrows);
    assert.ok([...h.timers.values()].some((t) => t.delay === 12000));
  });
}

test('a refused series is not sent again without new input', async () => {
  const h = game();
  h.match('one');
  h.status = { status: 'active', scoring: 'sets', current_set: 1, my_submitted: false };
  h.context.renderMatchScene();
  h.reply = () => { throw failure(409); };
  shoot(h, 9, 9, 8);
  runTimers(h, 600);
  await settle();
  runTimers(h, 600);
  await settle();
  assert.equal(posts(h).length, 1);
});

test('rematch overlay resets between matches', () => {
  const h = game();
  const hidden = (id) => h.element(id).classList.contains('hidden');
  h.match('a', 'total');
  h.context.completeMatch(1, 2, 'a', 'opponent');
  h.bus.emit(h.types.APP_REMATCH_PENDING, {});
  assert.equal(hidden('rematch-pending'), false);
  h.match('b', 'total');
  h.context.completeMatch(2, 1, 'b', 'me');
  assert.equal(hidden('rematch-pending'), true);
  assert.equal(hidden('complete-actions'), false);

  // The proposal can arrive before the result of the same match.
  h.match('c', 'total');
  h.bus.emit(h.types.WS_REMATCH_PROPOSED, { matchId: 'new', originalMatchId: 'c', proposed_by: 'Bo' });
  h.context.completeMatch(2, 1, 'c', 'me');
  assert.equal(hidden('rematch-request'), false);
  assert.equal(h.element('rematch-request').dataset.matchId, 'new');
});

test('login restores active matches before it opens an invite', async () => {
  const h = game(['screens/auth.js']);
  const order = [];
  Object.assign(h.context, {
    validateEmail: () => true, _storeTokens() {}, _clearSession() {}, _serverProfileToLocal: (p) => p,
    restoreActiveMatchesFromServer: async () => { order.push('restore'); },
    handleChallengeLink: async (id) => { order.push(id); },
  });
  h.context.location.search = '?c=invite';
  h.element('login-email').value = 'archer@example.test';
  h.element('login-password').value = 'made-up-value';
  h.reply = (url) => (url === '/api/profile' ? { name: 'Me' } : { user_id: 'me' });
  await h.context.handleLogin();
  assert.deepEqual(order, ['restore', 'invite']);
});

test('a restored match does not show the arrows of an earlier opponent', () => {
  const h = game();
  const ms = h.match('one', 'total');
  h.context._showOpponentArrowIndicator('Bot', [10, 7, 9]);
  h.bus.emit(h.types.APP_MATCH_STARTED, { matchId: 'one', matchState: ms, restored: true });
  assert.equal(h.element('opponent-results').textContent, '');
});

test('forfeit confirmation survives a status refresh', async () => {
  const h = game();
  h.match('b', 'total');
  h.match('a', 'total');
  h.status = { status: 'active', scoring: 'total', my_submitted: false };
  h.bus.emit(h.types.APP_FORFEIT_REQUESTED, {});
  await h.context._fetchAndResolveMatch('a');
  assert.equal(h.element('forfeit-btn').textContent, 'Confirm forfeit?');
  h.context.switchToMatch('b');
  assert.equal(h.element('forfeit-btn').textContent, '✕ Forfeit');
});

test('submitted total series cannot be edited', async () => {
  const h = game();
  const ms = h.match('one', 'total');
  ms.arrowValues = [9, 9, 8];
  h.status = { status: 'active', scoring: 'total', my_submitted: true, my_score: 26 };
  await h.context._fetchAndResolveMatch('one');
  h.context.deleteCell(1);
  h.context.numDel();
  assert.deepEqual(plain(ms.arrowValues), [9, 9, 8]);

  h.status = { status: 'active', scoring: 'tiebreak', tiebreak_match_id: 'child', tiebreak_round: 1, my_submitted: false };
  await h.context._fetchAndResolveMatch('one');
  shoot(h, 7);
  assert.deepEqual(plain(ms._tiebreakInput), [7]);
});

test('a waiting challenge shows its own scene', async () => {
  const h = game();
  h.run(fs.readFileSync(path.join(__dirname, '../js/app-init.js'), 'utf8'));
  const other = h.match('other', 'total');
  other.arrowValues = [10, 10, 10];
  h.context.renderMatchScene();
  const waiting = h.match('waiting', 'total');
  waiting.challengeId = 'waiting';
  waiting.oppName = 'Waiting for opponent';
  await h.context._refreshMatchScene();
  assert.equal(h.element('ch-opp-name').textContent, 'Waiting for opponent');
  assert.deepEqual(plain(h.run('arrowValues')), [null, null, null]);
});

test('a second tap on Create Challenge sends one request', async () => {
  const h = game(['screens/challenges.js']);
  h.state.profile = { name: 'Me' };
  h.context.document.querySelector = () => ({ dataset: { val: '30m' }, textContent: '30m' });
  let release;
  h.context.api = async (method) => {
    if (method === 'POST') { h.calls.push([method]); await new Promise((resolve) => { release = resolve; }); throw failure(400); }
    return [];
  };
  const first = h.context.createChallenge();
  await h.context.createChallenge();
  await settle();
  assert.equal(posts(h).length, 1);
  assert.equal(h.element('create-challenge-btn').disabled, true);
  release();
  await first;
  assert.equal(h.element('create-challenge-btn').disabled, false);
});

test('bot matches stay in the history with server matches', async () => {
  const h = game(['screens/history.js']);
  h.context.saveToHistory({ isBot: true, oppName: 'Bot', myFinalScore: 9, oppFinalScore: 8 });
  h.context.saveToHistory({ isBot: false, oppName: 'Bo', myFinalScore: 9, oppFinalScore: 8 });
  h.reply = (url) => (url.startsWith('/api/history')
    ? [{ match_id: 'm', opponent_name: 'Bo', result: 'win', date: '2026-01-01 10:00:00' }] : null);
  h.context.api = async (method, url) => h.reply(url);
  await h.context.refreshHistory();
  await h.context.refreshHistory();
  assert.deepEqual(plain(h.state.history.map((x) => x.oppName)), ['Bot', 'Bo']);
});

test('a repeated bot shoot-off starts with an empty cell', async () => {
  const h = game();
  const ms = h.match('one', 'total');
  ms.isBot = true;
  h.context.botShadowShoot = () => [];
  h.context._doBotTiebreak(27);
  shoot(h, 9);
  runTimers(h, 600);
  await settle();
  assert.equal(ms.complete, false);
  assert.equal(ms._tiebreakRound, 2);
  assert.deepEqual(plain(h.run('arrowValues')), [null]);
});

function socket() {
  const h = harness(['core/api.js']);
  const listeners = {};
  h.context.document.addEventListener = (name, fn) => { listeners[name] = fn; };
  h.context.window.addEventListener = (name, fn) => { listeners[name] = fn; };
  h.context.document.visibilityState = 'visible';
  delete h.context.WS;
  h.run(fs.readFileSync(path.join(__dirname, '../js/core/ws.js'), 'utf8'));
  h.state.userId = 'me';
  h.state.accessToken = 'made-up-value';
  h.run('WS.connect()');
  h.Socket.instances[0].open();
  return { h, listeners };
}

test('a silent socket is replaced, and an answered ping keeps it', () => {
  const { h, listeners } = socket();
  listeners.visibilitychange();
  h.Socket.instances[0].onmessage({ data: '{"type":"pong"}' });
  runTimers(h, 10_000);
  assert.equal(h.Socket.instances.length, 1);
  listeners.online();
  runTimers(h, 10_000);
  assert.equal(h.Socket.instances.length, 2);
});

test('a replaced tab does not take the session back after a token refresh', async () => {
  const { h, listeners } = socket();
  await h.Socket.instances[0].onclose({ code: 4000 });
  h.run('WS.reconnect()');
  listeners.visibilitychange();
  assert.equal(h.Socket.instances.length, 1);
  h.run('WS.connect()');
  assert.equal(h.Socket.instances.length, 2);
});
