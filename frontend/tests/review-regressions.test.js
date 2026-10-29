const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./review-helpers.cjs');

test('a delayed network failure cannot enable an old session local fallback', async () => {
  const h = harness(['core/api.js']);
  h.state.userId = 'old';
  let reject;
  h.context.fetch = () =>
    new Promise((_, fail) => {
      reject = fail;
    });
  const request = h.context.api('PUT', '/api/profile', { name: 'Old profile' });
  h.state.userId = 'new';
  reject(Error('offline'));
  await assert.rejects(request, (error) => error.status === 409);
});

test('a failed DELETE reports failure instead of confirming deletion', async () => {
  const h = harness(['core/api.js']);
  h.context.fetch = async () => {
    throw Error('offline');
  };
  await assert.rejects(
    h.context.api('DELETE', '/api/challenges/one'),
    (error) => error.status === 0,
  );
  assert.equal(await h.context.api('GET', '/api/challenges'), null);
});

for (const staleEvent of ['close', 'message'])
  test(`old browser socket ${staleEvent} cannot affect its replacement`, () => {
    const h = harness(['core/api.js', 'core/ws.js']);
    h.state.accessToken = 'token';
    h.state.userId = 'user';
    h.run('WS.connect()');
    const old = h.Socket.instances[0];
    old.open();
    h.run('WS.reconnect()');
    const current = h.Socket.instances[1];
    current.open();
    let delivered = 0;
    h.bus.on(h.types.WS_MATCH_COMPLETE, () => delivered++);
    if (staleEvent === 'close') old.onclose({ code: 1000, reason: '' });
    else
      old.onmessage({
        data: JSON.stringify({ type: 'match_complete', match_id: 'one' }),
      });
    assert.equal(h.run('WS.status()'), 'open');
    assert.equal(delivered, 0);
  });

test('session replacement does not start a reconnect fight', () => {
  const h = harness(['core/api.js', 'core/ws.js']);
  h.state.accessToken = 'token';
  h.run('WS.connect()');
  const ws = h.Socket.instances[0];
  ws.open();
  ws.readyState = 3;
  ws.onclose({ code: 4000, reason: 'Session replaced' });
  assert.equal([...h.timers.values()].filter((t) => !t.interval).length, 0);
});

test('set response belongs to original match after selection changes', async () => {
  const h = harness(['match/set-mode.js']),
    a = h.match('one');
  h.run('arrowValues=[8,8,8]');
  let reply;
  h.context.api = () => new Promise((resolve) => (reply = resolve));
  const pending = h.context.resolveSet();
  const b = h.match('two');
  h.run('arrowValues=[9,null,null]');
  reply({ set_number: 1, both_submitted: false, judge_status: 'waiting' });
  await pending;
  assert.equal(a._pendingSetNumber, 1);
  assert.equal(b._pendingSetNumber, undefined);
  assert.equal(h.run('arrowValues[0]'), 9);
});

test('a delayed set transition cannot clear another match or clear the next stage twice', () => {
  const h = harness(['match/set-mode.js']),
    a = h.match('one');
  a.currentSet = 2;
  h.match('two');
  h.run('arrowValues=[9,null,null]');
  h.context._nextSet(1, 'one');
  assert.equal(h.run('arrowValues[0]'), 9);
  h.state.currentMatchId = 'one';
  h.context._nextSet(1, 'one');
  h.run('arrowValues=[10,null,null]');
  h.context._nextSet(1, 'one');
  assert.equal(h.run('arrowValues[0]'), 10);
});

test('equal bot shoot-off permits another submission', async () => {
  const h = harness(['match/set-mode.js']),
    m = h.match();
  m.isBot = true;
  m._tiebreak = true;
  m.setMyScore = m.setOppScore = 5;
  h.run('arrowValues=[9]');
  await h.context.resolveTiebreak();
  assert.equal(m._tiebreakSubmitting, false);
});

test('dashboard refresh keeps object identity, in-flight flags, and server shoot-off state', async () => {
  const h = harness(['screens/challenges.js']),
    m = h.match();
  m._setSubmitting = true;
  h.context.api = async () => [
    {
      id: m.challengeId,
      match_id: m.id,
      scoring: 'sets',
      tiebreak_required: true,
      distance: '30m',
    },
  ];
  await h.context.refreshMyChallenges();
  assert.equal(h.state.activeMatches.one, m);
  assert.equal(m._setSubmitting, true);
  assert.equal(m._tiebreak, true);
});

test('temporary refresh failure preserves session credentials', async () => {
  const h = harness(['core/api.js']);
  h.state.userId = 'user';
  h.state.accessToken = 'old';
  h.state.refreshToken = 'refresh';
  h.context.fetch = async (url) => {
    if (url.endsWith('/refresh')) throw Error('offline');
    return {
      status: 401,
      ok: false,
      json: async () => ({ detail: 'expired' }),
    };
  };
  assert.equal(await h.context.api('GET', '/api/profile'), null);
  assert.equal(h.state.accessToken, 'old');
  assert.equal(h.state.refreshToken, 'refresh');
});

test('ending a session clears owned gameplay data and preserves unrelated storage', () => {
  const h = harness(['core/api.js']);
  h.match();
  h.state.profile = { name: 'Private' };
  h.storage.set('arrowmatch_profile', 'private');
  h.storage.set('arrowmatch_history', 'private');
  h.storage.set('other-app', 'keep');
  h.context._clearSession();
  assert.equal(Object.keys(h.state.activeMatches).length, 0);
  assert.equal(h.storage.has('arrowmatch_profile'), false);
  assert.equal(h.storage.has('arrowmatch_history'), false);
  assert.equal(h.storage.get('other-app'), 'keep');
});

test('failed human join does not launch a synthetic match', async () => {
  const h = harness(['screens/challenges.js']);
  h.state.profile = { name: 'Me' };
  let launches = 0;
  h.context.startMatch = () => launches++;
  h.context.generateMockOpponent = (id) => ({ id });
  h.context.api = async () => null;
  await h.context.joinChallenge('server-id');
  assert.equal(launches, 0);
});

test('failed forfeit leaves the active match recoverable', async () => {
  const h = harness(['match/match-state.js']),
    m = h.match();
  h.context.api = async () => null;
  h.context.saveToHistory = () => {};
  await h.context._executeForfeit();
  assert.equal(m.complete, false);
  assert.ok(h.state.activeMatches.one);
});

test('completed total submission asks for authoritative status even without socket delivery', async () => {
  const h = harness(['match/total-mode.js']);
  h.match('one', 'total');
  h.run('arrowValues=[8,8,8]');
  h.context._submitScoreToServer = async () => ({ match_complete: true });
  let recovered;
  h.context._fetchAndResolveMatch = async (id) => {
    recovered = id;
  };
  await h.context.checkTotalComplete();
  assert.equal(recovered, 'one');
});

test('pending total shoot-off recovery remains locked', async () => {
  const h = harness(['match/match-state.js']),
    m = h.match('one', 'total');
  h.context.api = async () => ({
    status: 'active',
    scoring: 'tiebreak',
    my_submitted: true,
    opp_submitted: false,
    tiebreak_my_arrow: 9,
    tiebreak_opp_arrow: null,
    tiebreak_match_id: 'child',
  });
  await h.context._fetchAndResolveMatch('one');
  assert.equal(m._tiebreakSubmitted, true);
  assert.equal(h.events.filter((e) => e[0] === 'disabled').at(-1)[1], true);
});

test('a failed profile validation preserves the prior profile and stays on settings', async () => {
  const h = harness(['screens/settings.js']);
  h.state.profile = { name: 'Original' };
  h.element('s-name').value = 'Changed';
  h.element('s-age').value = '21–49';
  h.element('s-country').value = 'Portugal';
  h.context.document.querySelector = (selector) =>
    selector.includes('gender')
      ? { value: 'Male' }
      : selector.includes('bow')
        ? { textContent: 'Recurve' }
        : { textContent: 'Master' };
  h.context.api = async () => {
    throw Object.assign(new Error('Invalid name'), { status: 422 });
  };
  await h.context.saveSettings();
  assert.equal(h.state.profile.name, 'Original');
  assert.equal(
    h.events.some((e) => e[0] === 'scene'),
    false,
  );
});

test('a failed invite join cannot become a fake match', async () => {
  const h = harness(['screens/challenges.js']);
  h.state.profile = { name: 'Me' };
  let launches = 0;
  h.context.startMatch = () => launches++;
  h.context.api = async () => {
    throw Object.assign(new Error('Full'), { status: 409 });
  };
  await h.context.handleChallengeLink('private-id');
  assert.equal(launches, 0);
});

test('duplicate set events and HTTP results cannot erase input already entered for the next set', () => {
  const h = harness(['match/set-mode.js']),
    m = h.match();
  m.currentSet = 2;
  m._preparedSet = 2;
  m.setArrowValues = [10, null, null];
  h.run('arrowValues=[10,null,null]');
  h.bus.emit(h.types.WS_SET_RESOLVED, {
    matchId: 'one',
    set_number: 1,
    scores: { me: { total: 24, pts: 2 } },
    winner_id: 'me',
  });
  h.context._applySetResult(
    {
      both_submitted: true,
      set_number: 1,
      my_set_points: 2,
      opp_set_points: 0,
    },
    'one',
  );
  assert.equal(h.run('arrowValues[0]'), 10);
  assert.equal(m.setArrowValues[0], 10);
});

test('pending set cells cannot be edited through a double-click or numpad callback', () => {
  const h = harness(['match/score-input.js']),
    m = h.match();
  m._pendingSetNumber = 1;
  m.setArrowValues = [8, 8, 8];
  h.run('arrowValues=[8,8,8]');
  h.context.deleteCell(0);
  h.context.numInput(10);
  assert.equal(h.run('arrowValues[0]'), 8);
});

test('status refresh keeps unsubmitted input on the same stage and preserves a recorded shoot-off arrow', async () => {
  const h = harness(['match/match-state.js', 'match/score-input.js']);
  const m = h.match();
  m.setArrowValues = [9, null, null];
  h.context.api = async () => ({
    status: 'active',
    scoring: 'sets',
    current_set: 1,
    my_set_points: 0,
    opp_set_points: 0,
    my_submitted: false,
    opp_submitted: false,
  });
  await h.context._fetchAndResolveMatch('one');
  assert.equal(h.run('arrowValues[0]'), 9);
  h.context.api = async () => ({
    status: 'active',
    scoring: 'sets',
    set_tiebreak: true,
    current_set: 6,
    my_set_points: 5,
    opp_set_points: 5,
    my_submitted: true,
    opp_submitted: false,
    tiebreak_my_arrow: 8,
  });
  await h.context._fetchAndResolveMatch('one');
  assert.equal(h.run('arrowValues[0]'), 8);
  assert.equal(m._pendingTiebreak, true);
});

test('a late refresh response from an old identity cannot replace current tokens', async () => {
  const h = harness(['core/api.js']);
  h.state.userId = 'old';
  h.state.accessToken = 'old-access';
  h.state.refreshToken = 'old-refresh';
  let release;
  h.context.fetch = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const pending = h.context._tryRefresh();
  h.state.userId = 'new';
  h.state.accessToken = 'new-access';
  h.state.refreshToken = 'new-refresh';
  release({
    ok: true,
    status: 200,
    json: async () => ({
      access_token: 'late-access',
      refresh_token: 'late-refresh',
    }),
  });
  await pending;
  assert.equal(h.state.accessToken, 'new-access');
  assert.equal(h.state.refreshToken, 'new-refresh');
});

test('the latest challenge-list request wins after filters change', async () => {
  const h = harness(['screens/challenges.js']),
    replies = [];
  h.context.api = () => new Promise((resolve) => replies.push(resolve));
  const first = h.context.refreshChallengeList(),
    second = h.context.refreshChallengeList();
  replies[1]([]);
  await second;
  replies[0]([{ id: 'stale' }]);
  await first;
  assert.equal(h.state.challenges.length, 0);
});

test('offline restoration retains cached human matches without claiming a server result', async () => {
  const h = harness(['match/match-state.js']);
  const cached = h.match('cached', 'total');
  h.storage.set('arrowmatch_active_matches', JSON.stringify({ cached }));
  h.context.api = async () => null;
  await h.context.restoreActiveMatchesFromServer();
  assert.ok(h.state.activeMatches.cached);
  assert.equal(h.state.activeMatches.cached.complete, false);
});

test('a background opponent join does not replace the visible match', () => {
  const h = harness(['match/match-state.js']);
  const waiting = h.match('waiting');
  waiting.id = waiting.challengeId;
  delete h.state.activeMatches.waiting;
  h.state.activeMatches[waiting.id] = waiting;
  h.match('visible');
  h.bus.emit(h.types.WS_OPPONENT_JOINED, {
    challengeId: waiting.challengeId,
    match_id: 'joined',
    opponent_name: 'Opponent',
  });
  assert.equal(h.state.currentMatchId, 'visible');
  assert.ok(h.state.activeMatches.joined);
  assert.equal(
    h.events.some((e) => e[0] === 'scene'),
    false,
  );
});

test('an HTTP rematch response cannot reset a match already launched by its socket event', () => {
  const h = harness(['match/match-state.js']),
    m = h.match('rematch');
  m.setArrowValues = [9, null, null];
  h.context._launchRematchMatch(
    { new_match_id: 'rematch', new_challenge_id: 'new-ch' },
    { scoring: 'sets' },
  );
  assert.equal(h.state.activeMatches.rematch, m);
  assert.equal(m.setArrowValues[0], 9);
});

test('rematch proposal uses the displayed completion instead of a newer background completion', async () => {
  const h = harness(['match/match-state.js']);
  h.state.completedMatches.shown = { id: 'shown' };
  h.state.completionMatchId = 'shown';
  h.state.lastCompletedMatch = { id: 'background' };
  let requested;
  h.context.api = async (method, path) => {
    requested = path;
    return { new_match_id: 'pending' };
  };
  await h.context.proposeRematch();
  assert.equal(requested, '/api/matches/shown/rematch');
});

test('expired socket authentication tries refresh and clears rejected sessions', async () => {
  const h = harness(['core/api.js', 'core/ws.js']);
  h.state.userId = 'user';
  h.state.accessToken = 'expired';
  h.state.refreshToken = 'expired-refresh';
  h.run('WS.connect()');
  const ws = h.Socket.instances[0];
  ws.open();
  let attempts = 0;
  h.context._tryRefresh = async () => {
    attempts++;
    return false;
  };
  ws.readyState = 3;
  await ws.onclose({ code: 4001, reason: 'Unauthorized' });
  assert.equal(attempts, 1);
  assert.equal(h.state.accessToken, null);
});

test('server UTC timestamps retain their timezone and zero averages stay visible', () => {
  const h = harness(['screens/history.js']);
  assert.equal(
    h.context.parseServerDate('2026-07-01T12:00:00').toISOString(),
    '2026-07-01T12:00:00.000Z',
  );
  assert.equal(
    h.context.parseServerDate('2026-07-01T12:00:00+02:00').toISOString(),
    '2026-07-01T10:00:00.000Z',
  );
  h.context.renderStats({
    matches_played: 1,
    avg_score: 0,
    wins: 0,
    rating: 10,
  });
  assert.equal(h.element('stat-avg').textContent, 0);
});

test('a background join refreshes visible dashboard cards without navigation', () => {
  const h = harness(['match/match-state.js']);
  h.state.myChallenges = [{ id: 'waiting', scoring: 'total', distance: '30m' }];
  h.state.currentScene = 'my-challenges';
  let refreshes = 0;
  h.context.refreshMyChallenges = () => refreshes++;
  h.bus.emit(h.types.WS_OPPONENT_JOINED, {
    challengeId: 'waiting',
    match_id: 'joined',
    opponent_name: 'Opponent',
  });
  assert.equal(refreshes, 1);
  assert.equal(h.state.currentScene, 'my-challenges');
});
