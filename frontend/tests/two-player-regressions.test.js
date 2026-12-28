const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { harness } = require('./review-helpers.cjs');

const toasts = (h) => h.events.filter((e) => e[0] === 'toast').map((e) => e[1]);
const scenes = (h) => h.events.filter((e) => e[0] === 'scene').map((e) => e[1]);
const settle = () => new Promise((resolve) => setImmediate(resolve));
const runTimers = (h, delay) => {
  for (const [id, timer] of [...h.timers]) {
    if (timer.delay !== delay) continue;
    h.timers.delete(id);
    timer.fn();
  }
};

function waitingChallenge(h, id = 'waiting') {
  const ms = h.match(id);
  ms.challengeId = id;
  return ms;
}

for (const challengeId of ['challenge-1', undefined]) {
  test(`a human quick match never looks like a waiting challenge (challenge ID: ${challengeId})`, () => {
    const h = harness(['screens/challenges.js']);
    const started = [];
    h.context.startMatch = (data) => started.push(data);
    h.context.getQuickMatchSettings = () => ({ scoring: 'sets', arrowCount: 3 });
    h.run('_matchmakingPending = true');
    h.bus.emit(h.types.WS_MM_MATCHED, {
      match_id: 'match-1', challenge_id: challengeId, opponent: { name: 'Bo' },
      is_bot: false, scoring: 'sets', arrow_count: null, distance: '30m',
    });
    assert.equal(started.length, 1);
    assert.equal(started[0].matchId, 'match-1');
    assert.notEqual(started[0].id, started[0].matchId);
  });
}

test('a late human quick match stays in the background', () => {
  const h = harness(['screens/challenges.js']);
  const started = [];
  h.context.startMatch = (data) => started.push(data);
  h.bus.emit(h.types.WS_MM_MATCHED, {
    match_id: 'late', challenge_id: 'c', opponent: { name: 'Bo' },
    is_bot: false, scoring: 'total', arrow_count: 18, distance: '30m',
  });
  assert.equal(started.length, 1);
  assert.equal(started[0]._background, true);
});

test('a used invite leaves the address, and a joined match opens instead of a second join', async () => {
  const h = harness(['screens/challenges.js']);
  h.state.profile = { name: 'Me' };
  h.state.userId = 'me';
  h.context.location.search = '?c=c1&x=1';
  const urls = [];
  h.context.window.history.replaceState = (_, __, url) => urls.push(url);
  const started = [], opened = [], posts = [];
  h.context.startMatch = (data) => started.push(data);
  h.context.switchToMatch = (id) => opened.push(id);
  h.context.api = async (method) => {
    if (method === 'POST') { posts.push(1); return { challenge_id: 'c1', match_id: 'm1', scoring: 'total' }; }
    return { id: 'c1', creator_id: 'other', is_active: true };
  };
  await h.context.handleChallengeLink('c1');
  assert.equal(started[0].matchId, 'm1');
  assert.deepEqual(urls, ['/?x=1']);

  h.state.activeMatches.m1 = { id: 'm1', challengeId: 'c1' };
  await h.context.handleChallengeLink('c1');
  assert.deepEqual(opened, ['m1']);
  assert.equal(posts.length, 1);
});

test('a deleted waiting challenge closes its entry but a joined match stays', () => {
  const h = harness(['match/match-state.js']);
  h.match('joined');
  waitingChallenge(h);
  h.context._closeWaitingChallenge('joined');
  h.context._closeWaitingChallenge('waiting');
  assert.deepEqual(Object.keys(h.state.activeMatches), ['joined']);
  assert.deepEqual(scenes(h), ['my-challenges']);
});

test('a complete unsent series is submitted again after a lost connection', async () => {
  const h = harness(['match/score-input.js', 'match/set-mode.js']);
  const ms = h.match('one');
  ms.setArrowValues = [9, 9, 8];
  ms._unsentStage = 'set-1';
  let calls = 0;
  h.context.api = async () => { calls++; throw Object.assign(new Error('offline'), { status: 0 }); };
  h.run('arrowValues = [9, 9, 8]');
  h.bus.emit(h.types.APP_MATCH_INPUT_READY, { matchId: 'one' });
  runTimers(h, 600);
  await settle();
  assert.equal(calls, 1);
  runTimers(h, 3000);
  runTimers(h, 600);
  await settle();
  assert.equal(calls, 2);
  assert.equal(JSON.stringify(h.run('arrowValues')), '[9,9,8]');
});

test('a rejected or incomplete series is not submitted automatically', () => {
  const h = harness(['match/score-input.js', 'match/set-mode.js']);
  const ms = h.match('one');
  ms.setArrowValues = [9, 9, null];
  h.run('arrowValues = [9, 9, null]');
  h.bus.emit(h.types.APP_MATCH_INPUT_READY, { matchId: 'one' });
  h.run('arrowValues = [9, 9, 8]');
  ms._inputRejected = true;
  h.bus.emit(h.types.APP_MATCH_INPUT_READY, { matchId: 'one' });
  assert.equal([...h.timers.values()].filter((t) => t.delay === 600).length, 0);
});

test('rematch notices refresh a visible dashboard and show names as plain text', () => {
  const h = harness(['match/match-state.js']);
  let refreshes = 0;
  h.context.refreshMyChallenges = () => refreshes++;
  h.state.currentScene = 'my-challenges';
  h.bus.emit(h.types.WS_REMATCH_PROPOSED, { matchId: 'm', originalMatchId: 'm', proposed_by: 'Bo & Co' });
  h.bus.emit(h.types.WS_REMATCH_DECLINED, { matchId: 'm', declined_by: 'Bo & Co' });
  assert.equal(refreshes, 2);
  assert.ok(toasts(h).every((text) => text.includes('Bo & Co')));
});

test('a replaced session tells the user, and a normal disconnect does not', () => {
  const h = harness();
  h.run(fs.readFileSync(path.join(__dirname, '../js/app-init.js'), 'utf8'));
  h.context.showToast = (...args) => h.events.push(['toast', ...args]);
  h.run('_registerNavigationSubscriptions()');
  h.bus.emit(h.types.WS_DISCONNECTED, { channel: 'user', code: 1006 });
  assert.equal(toasts(h).length, 0);
  h.bus.emit(h.types.WS_DISCONNECTED, { channel: 'user', code: 4000 });
  assert.match(toasts(h)[0], /another tab or device/);
});

test('an expired match loads its stored result', () => {
  const h = harness();
  h.run(fs.readFileSync(path.join(__dirname, '../js/app-init.js'), 'utf8'));
  const loaded = [];
  h.context._fetchAndResolveMatch = (id) => loaded.push(id);
  h.context._closeWaitingChallenge = () => {};
  h.match('one');
  h.run('_registerNavigationSubscriptions()');
  h.bus.emit(h.types.WS_CHALLENGE_EXPIRED, { matchId: 'one', you_lost: false });
  assert.deepEqual(loaded, ['one']);
  assert.ok(h.state.activeMatches.one);
});

test('country and chip filters request a new list', () => {
  const h = harness(['screens/challenges.js']);
  const urls = [];
  h.context.api = async (_, url) => { urls.push(url); return []; };
  h.context.setCountryFilter('PT');
  assert.equal(h.state.filters.country, 'PT');
  assert.match(urls[0], /country=PT/);
  assert.equal(h.element('filter-badge').textContent, 'Active');
});

test('the sign-in link from a password form always opens the sign-in form', () => {
  const h = harness(['screens/auth.js']);
  h.context.showForgotPassword();
  assert.equal(h.element('entry-form-login').classList.contains('hidden'), true);
  h.context.showSignIn();
  assert.equal(h.element('entry-form-login').classList.contains('hidden'), false);
  assert.equal(h.element('entry-form-forgot').classList.contains('hidden'), true);
});
