const assert = require('node:assert/strict');
const test = require('node:test');
const { harness } = require('./review-helpers.cjs');

const fire = (h, delay) => {
  for (const [id, timer] of [...h.timers]) {
    if (timer.delay !== delay) continue;
    h.timers.delete(id);
    timer.fn();
  }
};
const notices = (h) => [...h.elements.values()]
  .filter((e) => /^toast /.test(e.className || '')).map((e) => e.textContent);
// core/utils.js reads HTML back from an element. The test document does not escape it.
const plainHtml = (h) => { h.context.escHtml = (value) => String(value); };
const plain = (value) => JSON.parse(JSON.stringify(value));
const BOT_FILES = ['core/api.js', 'match/bot.js', 'match/match-state.js', 'match/score-input.js',
  'match/total-mode.js', 'match/set-mode.js', 'screens/history.js'];

function botMatch(h, scoring = 'sets') {
  return Object.assign(h.match('bot-1', scoring), {
    challengeId: 'bot-1', isBot: true, oppName: 'Robo', oppSkill: 'Skilled',
  });
}

// ── Restore ──────────────────────────────────────────────────────────────────

test('a restore keeps the local drafts beside the server challenges', async () => {
  const h = harness(['match/match-state.js']);
  h.context.api = async () => [{ id: 'server-1', match_type: 'live' }];
  h.state.myChallenges = [{ id: 'old-server' }, { id: 'local-1', is_local: true }];
  await h.run('restoreActiveMatchesFromServer()');
  assert.deepEqual(plain(h.state.myChallenges.map((c) => c.id)), ['server-1', 'local-1']);
  assert.match(h.storage.get('arrowmatch_my_challenges'), /local-1/);
});

test('an offline restore does not duplicate the drafts', async () => {
  const h = harness(['match/match-state.js']);
  h.context.api = async () => null;
  h.state.myChallenges = [{ id: 'local-1', is_local: true }];
  await h.run('restoreActiveMatchesFromServer()');
  assert.equal(h.state.myChallenges.length, 1);
});

for (const [name, progress, kept] of [
  ['between two sets', { currentSet: 2, setMyScore: 2 }, true],
  ['before the first shoot-off arrow', { _tiebreak: true, setMyScore: 5, setOppScore: 5 }, true],
  ['without progress', {}, false],
]) {
  test(`a bot match ${name} is ${kept ? 'restored' : 'not restored'}`, async () => {
    const h = harness(['match/match-state.js']);
    h.context.api = async () => [];
    h.storage.set('arrowmatch_active_matches', JSON.stringify({
      b: { id: 'b', isBot: true, scoring: 'sets', currentSet: 1, setMyScore: 0, setOppScore: 0,
        arrowValues: [], setArrowValues: [], ...progress },
    }));
    await h.run('restoreActiveMatchesFromServer()');
    assert.equal(Boolean(h.state.activeMatches.b), kept);
  });
}

// ── Bot matches ──────────────────────────────────────────────────────────────

test('My Challenges shows a card for each active bot match', async () => {
  const h = harness(['match/match-state.js', 'screens/challenges.js']);
  plainHtml(h);
  h.context.api = async () => [];
  botMatch(h);
  h.state.currentScene = 'my-challenges';
  await h.run('refreshMyChallenges()');
  const html = h.element('my-challenges-list').innerHTML;
  assert.match(html, /switchToMatch\('bot-1'\)/);
  assert.match(html, /vs Robo/);
  assert.doesNotMatch(html, /No challenges yet/);
  // The card is not a challenge, so it is not stored as one.
  assert.equal(h.state.myChallenges.length, 0);
});

test('a filled bot series is submitted after the user returns to the match', () => {
  const h = harness(BOT_FILES);
  const ms = botMatch(h);
  h.run('renderMatchScene()');
  for (const value of [9, 9, 9]) h.run(`numInput(${value})`);
  // The user leaves before the correction window ends, then opens the match again.
  h.run(`switchToMatch('bot-1')`);
  assert.match(h.element('opponent-results').textContent, /Robo: \[\d+, \d+, \d+\]/);
  fire(h, 600);
  assert.equal(ms.currentSet, 2);
});

test('the bot average uses the real arrow count of each match', () => {
  const h = harness(BOT_FILES);
  h.state.history = [
    { scoring: 'total', myScore: 252, arrowCount: 36 },
    { scoring: 'total', myScore: 24, arrowCount: 3 },
    { scoring: 'total', myScore: 252 },
  ];
  assert.equal(h.run('_botAveragePerArrow()'), 7.5);
});

test('history entries keep the arrow count', async () => {
  const h = harness(['screens/history.js']);
  plainHtml(h);
  h.run(`saveToHistory({ scoring: 'total', arrowCount: 6, myFinalScore: 48, oppFinalScore: 40, isBot: true })`);
  assert.equal(h.state.history[0].arrowCount, 6);
  h.context.api = async (method, path) => path.startsWith('/api/history')
    ? [{ match_id: 'm', scoring: 'total', arrow_count: 12, my_score: 90, opponent_score: 80,
      result: 'win', date: '2026-01-01T00:00:00' }] : null;
  await h.run('refreshHistory()');
  assert.deepEqual(plain(h.state.history.map((x) => x.arrowCount)), [6, 12]);
});

// ── Set input and results ────────────────────────────────────────────────────

test('set input goes to the first empty cell after a correction', () => {
  const h = harness(BOT_FILES);
  h.context.sendMatchMessage = () => {};
  h.match('one', 'sets');
  h.run('renderMatchScene()');
  // Two deleted arrows leave the second cell active while the first one is empty.
  for (const code of ['numInput(1)', 'numInput(2)', 'deleteCell(0)', 'deleteCell(1)',
    'numInput(5)', 'numInput(6)', 'numInput(7)']) h.run(code);
  assert.deepEqual(plain(h.run('arrowValues')), [6, 5, 7]);
});

test('a set answer without the opponent total shows no false draw', () => {
  const h = harness(['match/match-state.js', 'match/set-mode.js']);
  const shown = [];
  h.context._showOppSetArrows = (total) => shown.push(total);
  const ms = h.match('one', 'sets');
  h.run(`_applySetResult({ set_number: 1, both_submitted: true, my_set_total: 27, opp_set_total: null,
    set_winner: null, my_set_points: 2, opp_set_points: 0 }, 'one')`);
  assert.deepEqual(notices(h), []);
  assert.deepEqual(shown, []);
  assert.equal(ms.currentSet, 2);
  assert.equal(ms.setMyScore, 2);
});

test('a waiting challenge shows its status in each view', () => {
  const h = harness(BOT_FILES);
  const ms = h.match('wait', 'total');
  ms.challengeId = 'wait';
  h.run('renderMatchScene()');
  assert.equal(h.element('match-status').textContent, 'Waiting for opponent to join…');
  ms.challengeId = 'other';
  h.run('renderMatchScene()');
  assert.equal(h.element('match-status').textContent, '');
});

// ── Session ──────────────────────────────────────────────────────────────────

test('the end of a session clears the forms and the search button', () => {
  const h = harness(['match/bot.js', 'screens/settings.js', 'screens/challenges.js']);
  const chip = h.element('chip'), radio = h.element('radio'), find = h.element('find');
  chip.classList.add('active');
  radio.checked = true;
  find.disabled = true;
  h.context.document.querySelector = (q) => (q === '.find-btn' ? find : null);
  h.context.document.querySelectorAll = (q) => (q.includes('.chip') ? [chip] : [radio]);
  const fields = ['s-name', 's-age', 's-country', 'acc-email', 'acc-password', 'invite-msg'];
  for (const id of fields) h.element(id).value = 'previous user';
  h.element('msg-chars').textContent = '13';
  h.bus.emit(h.types.APP_SESSION_CLEARED, {});
  for (const id of fields) assert.equal(h.element(id).value, '', id);
  assert.equal(chip.classList.contains('active'), false);
  assert.equal(radio.checked, false);
  assert.equal(find.disabled, false);
  assert.equal(find.textContent, 'Find Opponent');
  assert.equal(h.element('msg-chars').textContent, '0');
});

test('a reconnect starts a pending search again, but not a finished one', () => {
  const h = harness(['match/bot.js', 'screens/challenges.js']);
  const searches = [], find = h.element('find');
  h.context.document.querySelector = () => find;
  h.context.connectMatchmaking = (profile) => searches.push(profile);
  h.context.disconnectMatchmaking = () => {};
  h.context.startMatch = () => {};
  h.state.profile = { name: 'Archer', bowType: 'Recurve' };
  h.run('findOpponent()');
  h.bus.emit(h.types.WS_CONNECTED, {});
  fire(h, 1000);
  assert.equal(searches.length, 2);
  // The match was found during the disconnect and arrives right after the reconnect.
  h.bus.emit(h.types.WS_CONNECTED, {});
  h.bus.emit(h.types.WS_MM_MATCHED, { match_id: 'm', challenge_id: 'c', scoring: 'sets', arrow_count: 3 });
  fire(h, 1000);
  assert.equal(searches.length, 2);
});

function offlineGuest(online = true) {
  const h = harness(['core/api.js', 'screens/auth.js']);
  const requests = [], server = { online };
  h.context.fetch = async (url, options) => {
    if (!server.online) throw Error('offline');
    requests.push([options.method, url, options.headers.Authorization || null, options.body]);
    const body = url === '/api/guest'
      ? { user_id: 'server-id', access_token: 'access', refresh_token: 'refresh' } : { ok: true };
    return { ok: true, status: 200, json: async () => body };
  };
  h.state.userId = 'AM-LOCAL';
  h.state.user = { isGuest: true, email: null };
  h.state.profile = { name: 'Archer', gender: 'Male', age: '21–49', bowType: 'Recurve',
    skillLevel: 'Skilled', country: 'Portugal' };
  h.state.history = [{ id: 'h-1', isBot: true }];
  return { h, requests, server };
}

test('an offline guest gets one server identity and keeps the local data', async () => {
  const { h, requests } = offlineGuest();
  await Promise.all([h.run(`api('GET', '/api/history')`), h.run(`api('GET', '/api/achievements')`)]);
  assert.equal(requests.filter(([, url]) => url === '/api/guest').length, 1);
  const profile = requests.find(([, url]) => url === '/api/profile');
  assert.equal(profile[0], 'PUT');
  assert.equal(JSON.parse(profile[3]).bow_type, 'Recurve');
  assert.equal(requests.at(-1)[2], 'Bearer access');
  assert.equal(h.state.userId, 'server-id');
  assert.equal(h.storage.get('arrowmatch_userid'), 'server-id');
  assert.equal(h.state.history.length, 1);
  assert.equal(h.state.profile.name, 'Archer');
});

test('an offline guest without a connection keeps the local session', async () => {
  const { h, requests } = offlineGuest(false);
  assert.equal(await h.run(`api('GET', '/api/profile')`), null);
  await assert.rejects(h.run(`api('POST', '/api/challenges', {})`), { status: 0 });
  assert.equal(requests.length, 0);
  assert.equal(h.state.userId, 'AM-LOCAL');
});

test('account creation links the server guest of an offline user', async () => {
  const { h, requests } = offlineGuest();
  h.context.updateSettingsAccountSection = () => {};
  h.element('acc-email').value = 'new@arrowmatch.com';
  h.element('acc-password').value = 'strong-pass-1';
  await h.run('handleCreateAccount()');
  const register = requests.find(([, url]) => url === '/api/auth/register');
  assert.equal(JSON.parse(register[3]).existing_user_id, 'server-id');
});

test('a reload keeps the session of an offline guest', async () => {
  const { h } = offlineGuest(false);
  h.run(require('node:fs').readFileSync(require.resolve('../js/app-init.js'), 'utf8'));
  h.context.restoreActiveMatchesFromServer = async () => {};
  h.storage.set('arrowmatch_userid', 'AM-LOCAL');
  h.storage.set('arrowmatch_user', JSON.stringify({ isGuest: true }));
  h.storage.set('arrowmatch_profile', JSON.stringify({ name: 'Archer' }));
  h.state.userId = h.state.user = h.state.profile = null;
  await h.run('restoreSession()');
  assert.equal(h.state.userId, 'AM-LOCAL');
  assert.equal(h.state.profile.name, 'Archer');
});

// ── Browser Back ─────────────────────────────────────────────────────────────

function navigation() {
  const h = harness(['match/match-state.js', 'app-init.js']);
  const listeners = {}, entries = [null];
  const nav = { answer: true, asked: 0, left: false, entries };
  Object.assign(h.context.window, {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    confirm: () => { nav.asked++; return nav.answer; },
    history: {
      get state() { return entries.at(-1); },
      pushState: (state) => entries.push(state),
      replaceState() {},
      back() {
        if (entries.length === 1) { nav.left = true; return; }
        entries.pop();
        listeners.popstate({ state: entries.at(-1) });
      },
    },
  });
  nav.back = () => h.context.window.history.back();
  h.run('_registerNavigationSubscriptions(); _installNavigationGuard()');
  return { h, nav };
}

test('one Back press leaves the app when no match is active', () => {
  const { nav } = navigation();
  nav.back();
  assert.equal(nav.left, true);
  assert.equal(nav.asked, 0);
});

test('an active match guards Back until the user confirms', () => {
  const { h, nav } = navigation();
  h.match('one');
  h.bus.emit(h.types.APP_ACTIVE_MATCHES_CHANGED, {});
  h.bus.emit(h.types.APP_ACTIVE_MATCHES_CHANGED, {});
  assert.equal(nav.entries.length, 2);
  nav.answer = false;
  nav.back();
  assert.deepEqual([nav.asked, nav.left, nav.entries.length], [1, false, 2]);
  nav.answer = true;
  nav.back();
  assert.equal(nav.left, true);
  // The page stayed open, so the match gets its guard again.
  fire(h, 1000);
  assert.equal(nav.entries.length, 2);
});

test('one Back press leaves the app after the match ends', () => {
  const { h, nav } = navigation();
  h.match('one');
  h.bus.emit(h.types.APP_ACTIVE_MATCHES_CHANGED, {});
  h.state.activeMatches = {};
  nav.back();
  assert.equal(nav.left, true);
  assert.equal(nav.asked, 0);
});
