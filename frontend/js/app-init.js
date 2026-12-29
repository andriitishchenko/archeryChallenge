// =============================================
// ARROWMATCH — App Init & Navigation
// Entry point, session restore, scene routing.
// Subscribes to APP_MATCH_STARTED and APP_SESSION_READY via EventBus.
//
// Depends on: core/state.js, core/api.js, core/utils.js, core/event-bus.js,
//             match/match-state.js,
//             screens/challenges.js, screens/settings.js, screens/history.js
// =============================================

document.addEventListener('DOMContentLoaded', init);

function init() {
  loadCountries();
  _registerNavigationSubscriptions();
  _installNavigationGuard();
  restoreSession();
  setupInviteMessageCounter();
  window.addEventListener('online', async () => {
    if (!_isLocalGuest() || !await _connectLocalGuest()) return;
    // Replace the offline example challenges with real ones.
    if (STATE.currentScene === 'list-challenge') refreshChallengeList();
  });
}

// ── Accidental navigation protection ─────────────────────────────────────────

let _allowNavigation = false;
let _allowNavigationTimer = null;
let _navigationGuarded = false;   // the current history entry is the guard entry

function _hasActiveMatchToProtect() {
  return Object.values(STATE.activeMatches).some(ms => ms && !ms.complete);
}

function _confirmLeavingActiveMatch() {
  if (!_hasActiveMatchToProtect()) return true;
  return window.confirm('You have an active match. Are you sure you want to leave?');
}

function _installNavigationGuard() {
  // beforeunload uses the browser's native wording. Modern browsers ignore
  // custom text, but returnValue is still required to request confirmation.
  window.addEventListener('beforeunload', (event) => {
    if (_allowNavigation) {
      _allowNavigation = false;
      return;
    }
    if (!_hasActiveMatchToProtect()) return;
    event.preventDefault();
    event.returnValue = '';
  });

  // An active match adds a same-URL history entry, so browser/device Back can be
  // confirmed before the document is unloaded. Cancelling restores the entry;
  // confirming proceeds to the previous page. A reload keeps the entry.
  _navigationGuarded = Boolean(window.history.state?.arrowmatchNavigationGuard);
  window.addEventListener('popstate', (event) => {
    const leftGuard = _navigationGuarded;
    _navigationGuarded = Boolean(event.state?.arrowmatchNavigationGuard);
    if (_allowNavigation) {
      _allowNavigation = false;
      return;
    }
    if (!leftGuard || _navigationGuarded) return;
    if (_hasActiveMatchToProtect()) {
      if (!_confirmLeavingActiveMatch()) { _syncNavigationGuard(); return; }
      _allowNavigation = true;
      // There can be no previous page. Then the page stays open and needs its guard again.
      clearTimeout(_allowNavigationTimer);
      _allowNavigationTimer = setTimeout(() => {
        _allowNavigation = false;
        _syncNavigationGuard();
      }, 1000);
    }
    // The guard entry shows the same page. One Back press must leave it.
    window.history.back();
  });
  _syncNavigationGuard();
}

function _syncNavigationGuard() {
  if (_navigationGuarded || !_hasActiveMatchToProtect()) return;
  _navigationGuarded = true;
  window.history.pushState(
    { ...(window.history.state || {}), arrowmatchNavigationGuard: true }, '', window.location.href);
}

// ── Navigation EventBus subscriptions ────────────────────────────────────────

function _registerNavigationSubscriptions() {
  EventBus.on(EVENT_TYPES.APP_MATCH_STARTED, ({ matchId, restored, background }) => {
    _updateResumeTab();
    _syncNavigationGuard();
    if (!restored && !background) showScene('challenge');
  });

  EventBus.on(EVENT_TYPES.APP_ACTIVE_MATCHES_CHANGED, () => {
    _updateResumeTab();
    _syncNavigationGuard();
  });

  EventBus.on(EVENT_TYPES.APP_SESSION_READY, () => {
    WS.connect();
  });

  // The server keeps one live connection per user and does not reconnect the old one.
  EventBus.on(EVENT_TYPES.WS_DISCONNECTED, ({ code }) => {
    if (code === 4000) showToast('ArrowMatch was opened in another tab or device. Reload to get live updates here.', 'info');
  });

  EventBus.on(EVENT_TYPES.WS_OPP_SCORE_SUBMITTED, ({ matchId, opponent_name }) => {
    const ms = STATE.activeMatches[matchId];
    if (!ms) return;
    if (STATE.currentMatchId !== matchId && !ms._bgNotified) {
      ms._bgNotified = true;
      showToast(`${opponent_name || ms.oppName || 'Opponent'} submitted their score!`, 'info');
      _updateResumeTab();
    }
  });

  EventBus.on(EVENT_TYPES.WS_OPPONENT_FORFEITED, ({ matchId, opponent_name }) => {
    const ms = STATE.activeMatches[matchId];
    if (!ms) return;
    if (STATE.currentMatchId !== matchId || STATE.currentScene !== 'challenge') {
      showToast(`${opponent_name || 'Opponent'} forfeited — you win!`, 'success');
      _updateResumeTab();
    }
  });

  EventBus.on(EVENT_TYPES.APP_MATCH_COMPLETE, ({
    wasDisplayed, matchState, myScore, oppScore, result,
  }) => {
    // score-input.js owns the completion overlay for the currently displayed
    // match. Background matches need an independent notification because their
    // overlay is not visible while the user is on another screen.
    if (wasDisplayed || !matchState) return;

    const opponent = matchState.oppName || 'Opponent';
    const score    = `${myScore}–${oppScore}`;
    const outcome  = result === 'win' || result === 'loss' || result === 'draw'
      ? result : myScore > oppScore ? 'win' : myScore < oppScore ? 'loss' : 'draw';
    const message  = outcome === 'win'
      ? `${opponent} — you win (${score})!`
      : outcome === 'loss'
        ? `${opponent} — you lose (${score}).`
        : `${opponent} — draw (${score}).`;
    showToast(message, outcome === 'win' ? 'success' : outcome === 'loss' ? 'error' : 'info');
    _updateResumeTab();
    if (STATE.currentScene === 'my-challenges') refreshMyChallenges();
  });

  EventBus.on(EVENT_TYPES.WS_CHALLENGE_EXPIRED, ({ matchId, challengeId, you_lost, reason }) => {
    showToast(reason || (you_lost ? 'Time expired — you lost.' : 'Your opponent timed out — you win!'),
      you_lost ? 'error' : 'info');
    // The server stored the result before this event. Load it so the open match
    // shows its completion card instead of a dead input screen.
    if (matchId && STATE.activeMatches[matchId]) _fetchAndResolveMatch(matchId);
    if (challengeId) _closeWaitingChallenge(challengeId);
    if (STATE.currentScene === 'my-challenges') refreshMyChallenges();
  });
}

// ── Scene navigation ──────────────────────────────────────────────────────────

function showScene(name) {
  if (name === 'challenge' && !STATE.matchState) {
    const remaining = Object.keys(STATE.activeMatches);
    if (remaining.length) STATE.currentMatchId = remaining[remaining.length - 1];
  }
  _updateResumeTab();
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.scene === name);
  });
  document.querySelectorAll('.scene').forEach(s => s.classList.remove('active'));
  const scene = document.getElementById(`scene-${name}`);
  if (!scene) return;
  scene.classList.add('active');
  STATE.currentScene = name;
  updateNavTitle();

  EventBus.emit(EVENT_TYPES.APP_SCENE_CHANGE, { scene: name });

  if (name === 'settings')       refreshSettings();
  if (name === 'new-challenge')  {
    applyDefaultMatchSettings();
    updateDeadlineVisibility();
  }
  if (name === 'challenge')      _refreshMatchScene();
  if (name === 'history')        refreshHistory();

  document.getElementById('back-btn').classList.toggle('hidden', name !== 'challenge');
}

function goBack() {
  if (_confirmLeavingActiveMatch()) showScene('list-challenge');
}

async function _refreshMatchScene() {
  const ms = STATE.matchState;
  if (!ms) return;
  if (ms.isBot || ms.id.startsWith('local-')) {
    // Bot matches are local-only and have no server status to restore. A
    // restored bot with local input must remain usable after reload.
    if (STATE.currentMatchId === ms.id) {
      renderMatchScene();
      EventBus.emit(EVENT_TYPES.APP_MATCH_INPUT_READY, { matchId: ms.id });
    }
    return;
  }
  // Show this match at once. The scene can still hold the cells of another match.
  renderMatchScene();
  _setNumpadDisabled(true);
  if (ms.id === ms.challengeId) {
    _setStatus('Waiting for opponent to join…');
    return;
  }
  await _fetchAndResolveMatch(ms.id);
}

function updateNavTitle() {
  const titles = {
    entry: '', settings: 'Settings',
    'list-challenge': 'ArrowMatch', 'new-challenge': 'New Challenge',
    'my-challenges': 'My Challenges', challenge: 'Match', history: 'History',
  };
  const el = document.getElementById('nav-title');
  if (el) el.textContent = titles[STATE.currentScene] || '';
  const isEntry = STATE.currentScene === 'entry';
  document.getElementById('topnav').classList.toggle('hidden', isEntry);
  document.getElementById('bottomnav').classList.toggle('hidden', isEntry);
}

function showUI() {
  document.getElementById('topnav').classList.remove('hidden');
  document.getElementById('bottomnav').classList.remove('hidden');
  updateNavTitle();
}

// ── Resume tab ────────────────────────────────────────────────────────────────

function _updateResumeTab() {
  const count = Object.values(STATE.activeMatches).filter(ms => !ms.complete).length;
  const tab   = document.getElementById('resume-tab');
  const badge = document.getElementById('match-count-badge');
  if (!tab) return;
  tab.classList.toggle('hidden', count === 0);
  if (badge) {
    badge.textContent = count > 1 ? count : '';
    badge.classList.toggle('hidden', count <= 1);
  }
}

// ── Session restore ───────────────────────────────────────────────────────────

async function restoreSession() {
  const savedUserId  = localStorage.getItem('arrowmatch_userid');
  const savedAccess  = localStorage.getItem('arrowmatch_access_token');
  const savedRefresh = localStorage.getItem('arrowmatch_refresh_token');
  const savedUser    = localStorage.getItem('arrowmatch_user');
  const savedProfile = localStorage.getItem('arrowmatch_profile');
  const savedMyCh    = localStorage.getItem('arrowmatch_my_challenges');
  const savedHistory = localStorage.getItem('arrowmatch_history');
  const safeParse    = (raw, fallback = null) => {
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  };

  STATE.myChallenges = safeParse(savedMyCh, []);
  if (!Array.isArray(STATE.myChallenges)) STATE.myChallenges = [];
  STATE.history      = safeParse(savedHistory, []);
  if (!Array.isArray(STATE.history)) STATE.history = [];

  const urlParams     = new URLSearchParams(window.location.search);
  const challengeCode = urlParams.get('c');
  const resetToken    = new URLSearchParams(window.location.hash.slice(1)).get('reset_token');

  if (resetToken) {
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
    showScene('entry');
    showResetPasswordForm(resetToken);
    return;
  }

  // A guest that started offline has no token yet. api() gets one when possible.
  const localGuest = !savedAccess && !savedRefresh && safeParse(savedUser)?.isGuest === true;
  if (savedUserId && (savedAccess || localGuest)) {
    STATE.userId       = savedUserId;
    STATE.accessToken  = savedAccess || null;
    STATE.refreshToken = savedRefresh || null;
    STATE.user         = safeParse(savedUser);
    STATE.profile      = safeParse(savedProfile);

    try {
      const me = await api('GET', '/api/auth/me');
      if (me) {
        STATE.user = { email: me.email, isGuest: me.is_guest };
        localStorage.setItem('arrowmatch_user', JSON.stringify(STATE.user));
      }
    } catch (e) {
      if (e.status === 401 || e.status === 404) {
        _clearSession(); _clearLocalChallengesAndMatches(); showScene('entry'); return;
      }
    }

    try {
      const serverProfile = await api('GET', '/api/profile');
      if (serverProfile) {
        STATE.profile = _serverProfileToLocal(serverProfile);
        localStorage.setItem('arrowmatch_profile', JSON.stringify(STATE.profile));
      }
    } catch (e) {
      if (e.status === 404) {
        STATE.profile = null; localStorage.removeItem('arrowmatch_profile');
      } else if (e.status === 401) {
        _clearSession(); _clearLocalChallengesAndMatches(); showScene('entry'); return;
      }
    }

    showUI();
    EventBus.emit(EVENT_TYPES.APP_SESSION_READY, { userId: STATE.userId });

    await restoreActiveMatchesFromServer();
    if (challengeCode) await handleChallengeLink(challengeCode);
  } else {
    showScene('entry');
  }
}

function _clearLocalChallengesAndMatches() {
  WS.disconnect();
  STATE.activeMatches  = {};
  STATE.currentMatchId = null;
  STATE.myChallenges   = [];
  STATE.challenges     = [];
  STATE.history        = [];
  STATE.lastCompletedMatch = null;
  STATE.completedMatches   = {};
  STATE.pendingRematches   = {};
  STATE.completionMatchId  = null;
  localStorage.removeItem('arrowmatch_active_matches');
  localStorage.removeItem('arrowmatch_my_challenges');
  localStorage.removeItem('arrowmatch_history');
  localStorage.removeItem('arrowmatch_match_state');
}
