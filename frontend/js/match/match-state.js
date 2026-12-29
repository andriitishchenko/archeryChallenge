// =============================================
// ARROWMATCH — Match State Manager
// Owns all match state mutations and business logic.
// Reacts to EventBus events; emits APP_* events for UI to react.
// NEVER touches the DOM directly — all UI updates go through EventBus.
//
// Flow:
//   WS event → EventBus → this module → mutates STATE → emits APP event → UI reacts
//
// Depends on: core/state.js, core/api.js, core/utils.js,
//             core/event-bus.js, core/ws.js, match/bot.js
// =============================================

// Per-match bot-fallback timers: { [matchId]: timerId }
const _botFallbackTimers = {};
const _totalRecoveryTimers = {};

function _scheduleTotalRecovery(matchId, attempt = 0) {
  if (_totalRecoveryTimers[matchId] || attempt >= 60) return;
  _totalRecoveryTimers[matchId] = setTimeout(async () => {
    delete _totalRecoveryTimers[matchId];
    const ms = STATE.activeMatches[matchId];
    if (!ms || ms.complete || ms.isBot) return;
    await _fetchAndResolveMatch(matchId, false);
    const current = STATE.activeMatches[matchId];
    if (current && (current._tiebreakRequired ? current._tiebreakSubmitted : current._totalMyScore != null))
      _scheduleTotalRecovery(matchId, attempt + 1);
  }, 1000);
}

// ── Status retry ──────────────────────────────────────────────────────────────

const _statusRetryTimers = {};
function _retryStatusLater(matchId) {
  if (_statusRetryTimers[matchId]) return;
  _statusRetryTimers[matchId] = setTimeout(() => {
    delete _statusRetryTimers[matchId];
    if (STATE.currentMatchId === matchId && STATE.currentScene === 'challenge') _fetchAndResolveMatch(matchId);
  }, 5000);
}

function _showStatusUnavailable(matchId) {
  if (STATE.currentMatchId !== matchId || STATE.currentScene !== 'challenge') return;
  renderMatchScene();
  _setNumpadDisabled(true);
  _setStatus('Could not load match status. Trying again…');
  _retryStatusLater(matchId);
}

// ── Start / complete / forfeit ────────────────────────────────────────────────

function startMatch(challenge, isCreator = false) {
  const myName     = STATE.profile?.name || 'You';
  const oppName    = challenge.creator_name || challenge.name || 'Opponent';
  const scoring    = challenge.scoring     || 'total';
  const arrowCount = challenge.arrow_count || challenge.arrowCount || STATE.arrowCount || 18;
  const dist       = challenge.distance    || '30m';
  const matchId    = challenge.matchId     || challenge.id;
  const background = challenge._background || false;

  const newMs = {
    id: matchId,
    challengeId:   challenge.id,
    myName, oppName, scoring, arrowCount, dist,
    matchType: challenge.match_type || 'live',
    discipline: challenge.discipline || 'target',
    rounds:        challenge.rounds || null,
    arrowsPerRound: challenge.arrowsPerRound || null,
    bowType:       challenge.bowType || challenge.bow_type || null,
    isBot:         challenge.isBot || false,
    oppSkill:      challenge.skill_level || challenge.oppSkill || null,
    arrowValues:   [],
    setMyScore:    0, setOppScore: 0, currentSet: 1, setArrowValues: [],
    complete:      false, isCreator,
    _oppSubmitNotified: false,
    _bgNotified:        false,
  };
  _syncInputStage(newMs);

  STATE.activeMatches[matchId] = newMs;
  if (!background) STATE.completionMatchId = null;
  if (!background) {
    STATE.currentMatchId = matchId;
    // A new match must never inherit the input buffer of the match that was
    // displayed immediately before it (especially when switching from a
    // completed match or another parallel match).
    arrowValues = [];
    activeArrowIndex = 0;
  }

  saveMatchState();
  EventBus.emit(EVENT_TYPES.APP_MATCH_STARTED, { matchId, matchState: newMs, background });

  if (isCreator && !challenge.isBot && challenge.matchId) {
    _scheduleBotFallback(challenge);
  }
}

function saveMatchState() {
  const toSave = {};
  for (const [id, ms] of Object.entries(STATE.activeMatches)) {
    if (!ms.complete) toSave[id] = ms;
  }
  localStorage.setItem('arrowmatch_active_matches', JSON.stringify(toSave));
}

// ── Match restore / switch ────────────────────────────────────────────────────

function switchToMatch(matchId) {
  let ms = STATE.activeMatches[matchId];

  if (!ms) {
    api('GET', '/api/my-challenges').then(data => {
      const challenges = Array.isArray(data) ? data : [];
      const ch = challenges.find(c => c.match_id === matchId);
      if (!ch) {
        _removeActiveMatch(matchId);
        if (STATE.currentScene === 'my-challenges') refreshMyChallenges();
        showToast('Match no longer active', 'error');
        return;
      }
      STATE.activeMatches[matchId] = {
        id: matchId, challengeId: ch.id,
        myName: STATE.profile?.name || 'You', oppName: ch.opponent_name || 'Opponent',
        scoring: ch.scoring, arrowCount: ch.arrow_count || 18, dist: ch.distance,
        matchType: ch.match_type, discipline: ch.discipline || 'target',
        isBot: false, isCreator: ch.is_creator ?? true, complete: false, firstToAct: null,
        challengeKind: 'normal', arrowValues: [], setArrowValues: [],
        setMyScore: 0, setOppScore: 0, currentSet: 1,
        _tiebreakRequired: (ch.scoring !== 'sets' && ch.tiebreak_required) || false,
        _tiebreakMatchId:  ch.tiebreak_match_id || null,
      };
      switchToMatch(matchId);
    }).catch(() => showToast('Could not resume match', 'error'));
    return;
  }

  if (ms.complete) {
    _removeActiveMatch(matchId);
    if (STATE.currentScene === 'my-challenges') refreshMyChallenges();
    showToast('Match no longer active', 'info');
    return;
  }

  // Each input is stored in its match at once. Do not copy the shared input
  // buffer here: it can still hold arrows of a match that completed in the background.
  STATE.currentMatchId = matchId;
  STATE.completionMatchId = null;

  showScene('challenge');
  EventBus.emit(EVENT_TYPES.APP_MATCH_SWITCHED, { matchId, matchState: ms });
}

// A waiting live challenge uses its challenge ID as a temporary match ID.
function _closeWaitingChallenge(challengeId) {
  const ms = STATE.activeMatches[challengeId];
  if (!ms || ms.isBot || ms.id !== ms.challengeId) return;
  const displayed = STATE.currentMatchId === challengeId && STATE.currentScene === 'challenge';
  _removeActiveMatch(challengeId);
  if (displayed) showScene('my-challenges');
}

function _removeActiveMatch(matchId) {
  if (_botFallbackTimers[matchId]) {
    clearTimeout(_botFallbackTimers[matchId]);
    delete _botFallbackTimers[matchId];
  }
  delete STATE.activeMatches[matchId];
  if (STATE.currentMatchId === matchId) {
    const remaining      = Object.keys(STATE.activeMatches);
    STATE.currentMatchId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
  }
  saveMatchState();
  EventBus.emit(EVENT_TYPES.APP_ACTIVE_MATCHES_CHANGED, {
    activeMatches: STATE.activeMatches, currentMatchId: STATE.currentMatchId,
  });
}

// ── Match completion ──────────────────────────────────────────────────────────

function completeMatch(myScore, oppScore, targetMatchId, result = null, tiebreakArrows = null) {
  const mid = targetMatchId || STATE.currentMatchId;
  const ms  = STATE.activeMatches[mid];
  if (!ms) return;

  const wasDisplayed = (mid === STATE.currentMatchId && STATE.currentScene === 'challenge');
  if (wasDisplayed) STATE.completionMatchId = mid;

  ms.complete      = true;
  ms.myFinalScore  = myScore;
  ms.oppFinalScore = oppScore;
  ms.result        = result === 'me' ? 'win'
                    : result === 'opponent' ? 'loss' : result;
  if (tiebreakArrows) ms._tiebreakArrows = tiebreakArrows;

  const completed = {
    id: ms.id, oppName: ms.oppName, scoring: ms.scoring,
    arrowCount: ms.arrowCount, dist: ms.dist,
    matchType: ms.matchType || 'live', isBot: ms.isBot,
  };
  STATE.completedMatches[ms.id] = completed;
  STATE.lastCompletedMatch = completed;

  _removeActiveMatch(mid);
  if (wasDisplayed) STATE.currentMatchId = null;
  saveToHistory(ms);

  // Refresh status for remaining background matches
  for (const [id, m] of Object.entries(STATE.activeMatches)) {
    if (!m.complete && !m.isBot && m.id && !m.id.startsWith('local-')) {
      _fetchAndResolveMatch(id);
    }
  }

  EventBus.emit(EVENT_TYPES.APP_MATCH_COMPLETE, {
    matchId: mid, matchState: ms, myScore, oppScore,
    result: ms.result, tiebreakArrows: ms._tiebreakArrows || null, wasDisplayed,
  });
}

// ── Forfeit ───────────────────────────────────────────────────────────────────

async function forfeitMatch() {
  const ms = STATE.matchState;
  if (!ms || ms.complete) return;

  // Two-tap confirmation handled in score-input.js via APP_FORFEIT_CONFIRM event
  EventBus.emit(EVENT_TYPES.APP_FORFEIT_REQUESTED, { matchId: ms.id });
}

// Called by score-input.js after user confirms via the button
async function _executeForfeit() {
  const ms = STATE.matchState;
  if (!ms || ms.complete) return;

  if (ms.isBot) {
    showToast('You forfeited. Better luck next time!', 'info');
    _forfeitAndExit(ms);
    return;
  }

  try {
    const response = await api('POST', `/api/matches/${ms.id}/forfeit`);
    if (!response) throw new Error('Could not connect. Try again.');
    showToast('You forfeited. Better luck next time!', 'info');
    await _fetchAndResolveMatch(ms.id);
    if (STATE.currentMatchId === ms.id || STATE.completionMatchId === ms.id) showScene('my-challenges');
  } catch (e) {
    showToast(e.message || 'Forfeit failed — try again', 'error');
    EventBus.emit(EVENT_TYPES.APP_FORFEIT_FAILED, {});
  }
}

function _forfeitAndExit(ms) {
  ms.result = 'loss';
  ms.complete = true; ms.myFinalScore = 0; ms.oppFinalScore = 1;
  _removeActiveMatch(ms.id);
  saveToHistory(ms);
  showScene('my-challenges');
}

// ── Rematch ───────────────────────────────────────────────────────────────────

async function proposeRematch() {
  const prev = STATE.completedMatches[STATE.completionMatchId] || STATE.lastCompletedMatch;
  if (!prev) { showToast('No completed match found', 'error'); return; }

  if (prev.isBot) { _startBotRematch(prev); return; }

  EventBus.emit(EVENT_TYPES.APP_REMATCH_PENDING, {});

  try {
    const data = await api('POST', `/api/matches/${prev.id}/rematch`);
    if (!data) throw new Error('Could not propose rematch');
    if (data?.new_match_id) {
      prev._rematchMatchId = data.new_match_id;
      STATE.pendingRematches[data.new_match_id] = prev;
    }
  } catch (e) {
    showToast(e.message || 'Could not propose rematch', 'error');
    EventBus.emit(EVENT_TYPES.APP_REMATCH_PENDING_CANCEL, {});
  }
}

async function acceptRematch() {
  const overlayRematchId = document.getElementById('rematch-request')?.dataset.matchId;
  const prev = STATE.pendingRematches[overlayRematchId] || STATE.lastCompletedMatch;
  if (!prev) { showToast('No completed match found', 'error'); return; }

  const rematchMatchId = prev._rematchMatchId || overlayRematchId;
  if (!rematchMatchId) { showToast('Rematch match not found', 'error'); return; }

  EventBus.emit(EVENT_TYPES.APP_REMATCH_ACCEPTED_LOCAL, {});
  try {
    const data = await api('POST', `/api/matches/${rematchMatchId}/rematch/accept`);
    if (!data) throw new Error('Could not accept rematch');
    if (data?.new_match_id) {
      _launchRematchMatch({
        new_match_id: data.new_match_id, new_challenge_id: data.new_challenge_id,
        opponent_name: data.opponent_name || prev.oppName,
        scoring: data.scoring || prev.scoring, distance: data.distance || prev.dist,
        arrow_count: data.arrow_count || prev.arrowCount,
        match_type: data.match_type || prev.matchType || 'live',
      }, prev);
    }
  } catch (e) {
    showToast(e.message || 'Could not accept rematch', 'error');
    EventBus.emit(EVENT_TYPES.APP_REMATCH_ACCEPTED_FAIL, {});
  }
}

async function declineRematch() {
  const overlayRematchId = document.getElementById('rematch-request')?.dataset.matchId;
  const prev = STATE.pendingRematches[overlayRematchId] || STATE.lastCompletedMatch;
  const rematchMatchId = prev?._rematchMatchId || overlayRematchId;
  if (!rematchMatchId) { showToast('Rematch match not found', 'error'); return; }
  try {
    const response = await api('POST', `/api/matches/${rematchMatchId}/rematch/decline`);
    if (!response) throw new Error('Could not decline rematch');
    delete STATE.pendingRematches[rematchMatchId];
    EventBus.emit(EVENT_TYPES.APP_REMATCH_DECLINED_LOCAL, {});
    showToast('Rematch declined', 'info');
  } catch (error) { showToast(error.message || 'Could not decline rematch', 'error'); }
}

function _launchRematchMatch(data, prev) {
  if (STATE.activeMatches[data.new_match_id]) return;
  EventBus.emit(EVENT_TYPES.APP_REMATCH_OVERLAY_HIDE, {});
  const inActiveMatch = STATE.currentScene === 'challenge'
    && STATE.currentMatchId && STATE.activeMatches[STATE.currentMatchId]
    && !STATE.activeMatches[STATE.currentMatchId].complete;
  startMatch({
    id:         data.new_challenge_id || `rematch-${Date.now()}`,
    matchId:    data.new_match_id,
    name:       data.opponent_name || prev.oppName,
    scoring:    data.scoring       || prev.scoring,
    distance:   data.distance      || prev.dist,
    arrowCount: data.arrow_count   || prev.arrowCount,
    match_type: data.match_type    || 'live',
    _background: inActiveMatch,
  });
  // An accepted rematch launched from My Challenges has no navigation event
  // from that screen. Make the foreground transition explicit; a rematch
  // accepted while another match is displayed remains in the background.
  if (!inActiveMatch && STATE.currentScene !== 'challenge') showScene('challenge');
}

function _startBotRematch(prev) {
  EventBus.emit(EVENT_TYPES.APP_REMATCH_OVERLAY_HIDE, {});
  startMatch({
    id: `rematch-${Date.now()}`, name: prev.oppName, isBot: true,
    distance: prev.dist, scoring: prev.scoring, arrowCount: prev.arrowCount,
  });
  if (STATE.currentScene !== 'challenge') showScene('challenge');
}

// ── Bot fallback ──────────────────────────────────────────────────────────────

function _scheduleBotFallback(challenge) {
  const matchId   = challenge.matchId || challenge.id;
  const BOT_WAIT  = 2 * 60 * 1000;
  const startTime = Date.now();

  if (_botFallbackTimers[matchId]) {
    clearTimeout(_botFallbackTimers[matchId]);
    delete _botFallbackTimers[matchId];
  }

  function updateCountdown() {
    const ms = STATE.activeMatches[matchId];
    if (!ms || ms.complete || ms._opponentJoined) return;
    const elapsed   = Date.now() - startTime;
    const remaining = Math.max(0, Math.ceil((BOT_WAIT - elapsed) / 1000));
    const mins = Math.floor(remaining / 60);
    const secs = String(remaining % 60).padStart(2, '0');
    if (STATE.currentMatchId === matchId) {
      EventBus.emit(EVENT_TYPES.APP_OPP_NAME_UPDATE, {
        matchId, name: remaining > 0 ? `Waiting for opponent (${mins}:${secs})` : 'Connecting bot…',
      });
    }
    if (remaining > 0) requestAnimationFrame(updateCountdown);
  }
  requestAnimationFrame(updateCountdown);

  _botFallbackTimers[matchId] = setTimeout(() => {
    delete _botFallbackTimers[matchId];
    const ms = STATE.activeMatches[matchId];
    if (!ms || ms.complete || ms._opponentJoined) return;
    const bot      = generateBotOpponent();
    bot.distance   = challenge.distance    || ms.dist       || '30m';
    bot.scoring    = challenge.scoring     || ms.scoring    || 'total';
    bot.arrowCount = challenge.arrow_count || ms.arrowCount || 18;
    ms.oppName = bot.name;
    ms.isBot   = true;
    saveMatchState();
    EventBus.emit(EVENT_TYPES.APP_OPP_NAME_UPDATE, { matchId, name: bot.name });
    showToast(`No opponent joined — ${bot.name} is challenging you!`, 'info');
  }, BOT_WAIT);
}

// ── Status fetch (single unified function) ────────────────────────────────────

/**
 * Fetch /api/matches/{id}/status once and resolve if complete.
 * Used both for background matches and as the post-submit poll.
 * Replaces: _fetchMatchStatus (match-state.js) + _fetchAndResolve (total-mode.js).
 */
async function _fetchAndResolveMatch(matchId, scheduleRecovery = true) {
  const ms = STATE.activeMatches[matchId];
  if (!ms || ms.complete || ms.isBot || ms.id === ms.challengeId) return;
  try {
    const seq = (ms._statusRequestSeq || 0) + 1;
    ms._statusRequestSeq = seq;
    const status = await api('GET', `/api/matches/${ms.id}/status`);
    if (STATE.activeMatches[matchId] !== ms || ms._statusRequestSeq !== seq) return;
    if (!status) { _showStatusUnavailable(matchId); return; }
    const isTiebreak = status.scoring === 'tiebreak';
    const isSets = status.scoring === 'sets' || ms.scoring === 'sets';
    const setTiebreak = isSets && status.set_tiebreak === true;
    const stageChanged = Boolean(ms._tiebreakRequired) !== isTiebreak || Boolean(ms._tiebreak) !== setTiebreak
      || (isSets && ms.currentSet !== status.current_set);
    const previousPending = ms._tiebreakSubmitted || ms._pendingTiebreak;
    const isActive = STATE.currentMatchId === matchId && STATE.currentScene === 'challenge';
    ms._tiebreakRequired = isTiebreak;
    ms._tiebreak = setTiebreak;
    ms._tiebreakMatchId = status.tiebreak_match_id || null;
    if (status.tiebreak_round != null) ms._tiebreakRound = status.tiebreak_round;
    ms.firstToAct = status.first_to_act ?? ms.firstToAct;
    if (stageChanged) { ms._totalSubmitting = false; ms._setSubmitting = false; ms._tiebreakSubmitting = false; }
    if (isSets) {
      ms.setMyScore = status.my_set_points ?? ms.setMyScore ?? 0;
      ms.setOppScore = status.opp_set_points ?? ms.setOppScore ?? 0;
      ms.currentSet = status.current_set ?? ms.currentSet ?? 1;
      _syncInputStage(ms);
      if (stageChanged || (setTiebreak && previousPending && !status.my_submitted)) ms.setArrowValues = [];
      if (setTiebreak && status.tiebreak_my_arrow != null) ms.setArrowValues = [status.tiebreak_my_arrow];
      ms._pendingTiebreak = setTiebreak && status.my_submitted;
      if (!setTiebreak && status.my_submitted) ms._pendingSetNumber = ms.currentSet;
      else delete ms._pendingSetNumber;
      ms._oppSetArrows = status.opp_current_set_arrows || [];
    } else {
      _syncInputStage(ms);
      ms._totalMyScore = status.my_score ?? ms._totalMyScore;
      ms._seriesSubmitted = isTiebreak || Boolean(status.my_submitted);
      ms._tiebreakSubmitted = isTiebreak && status.my_submitted;
      if (isTiebreak) {
        if (stageChanged || (previousPending && !status.my_submitted)) ms._tiebreakInput = [];
        if (status.tiebreak_my_arrow != null) ms._tiebreakInput = [status.tiebreak_my_arrow];
      }
    }
    if (status.my_submitted) delete ms._unsentStage;
    saveMatchState();
    if (status.status === 'complete' && status.result) {
      const myFinal = isSets ? status.my_set_points ?? 0 : status.my_score ?? ms._totalMyScore ?? 0;
      const oppFinal = isSets ? status.opp_set_points ?? 0 : status.opp_score ?? 0;
      const arrows = status.tiebreak_my_arrow != null && status.tiebreak_opp_arrow != null
        ? { my: status.tiebreak_my_arrow, opp: status.tiebreak_opp_arrow } : null;
      completeMatch(myFinal, oppFinal, matchId, status.result, arrows);
      return;
    }
    if (isActive) {
      if (stageChanged) _oppIndicatorHide();
      renderMatchScene();
      if (isSets && !setTiebreak) ms._preparedSet = ms.currentSet;
      const locked = status.status !== 'active' || status.my_submitted || ms._setSubmitting || ms._totalSubmitting || ms._tiebreakSubmitting;
      _setNumpadDisabled(Boolean(locked));
      if (status.status === 'waiting') _setStatus('Waiting for opponent to join…');
      else if (status.my_submitted) _setStatus(`Score submitted — waiting for ${ms.oppName}…`);
      else if (status.opp_submitted) _setStatus(`${ms.oppName} already submitted — shoot your arrows!`);
      else _setStatus(status.judge_status || '');
      if (isSets && !setTiebreak && ms._oppSetArrows.length) _showOppSetLive(ms.oppName, ms._oppSetArrows);
      if (!locked) EventBus.emit(EVENT_TYPES.APP_MATCH_INPUT_READY, { matchId });
    }
    if (scheduleRecovery && isSets && status.my_submitted) {
      if (setTiebreak) _scheduleSetTiebreakRecovery(matchId);
      else _scheduleSetResolutionRecovery(matchId);
    }
    if (scheduleRecovery && !isSets && status.my_submitted) _scheduleTotalRecovery(matchId);
  } catch (error) {
    if (STATE.activeMatches[matchId] !== ms) return;
    if (error.status === 404 || error.status === 403) {
      const displayed = STATE.currentMatchId === matchId && STATE.currentScene === 'challenge';
      _removeActiveMatch(matchId);
      if (displayed) { showToast('Match is no longer available', 'info'); showScene('my-challenges'); }
    } else _showStatusUnavailable(matchId);
  }
}

// ── Server-authoritative restore on page load ─────────────────────────────────

function _hasBotRecoveryProgress(ms) {
  const hasValue = values => Array.isArray(values)
    && values.some(value => value !== null && value !== undefined);
  // Between two sets the input is empty, but the finished sets are progress.
  return ms?.currentSet > 1 || ms?.setMyScore > 0 || ms?.setOppScore > 0
    || Boolean(ms?._tiebreak || ms?._tiebreakRequired)
    || hasValue(ms?.arrowValues)
    || hasValue(ms?.setArrowValues)
    || hasValue(ms?._botShadow?.playerArrows);
}

async function restoreActiveMatchesFromServer() {
  const savedLocal = {};
  try {
    const raw = localStorage.getItem('arrowmatch_active_matches');
    if (raw) {
      for (const [id, ms] of Object.entries(JSON.parse(raw))) {
        if (!ms.complete) savedLocal[id] = ms;
      }
    }
  } catch {}

  let serverChallenges = null;
  try {
    const data = await api('GET', '/api/my-challenges');
    if (Array.isArray(data)) serverChallenges = data;
  } catch {}
  const serverAvailable = Array.isArray(serverChallenges);
  if (!serverAvailable) serverChallenges = Array.isArray(STATE.myChallenges) ? STATE.myChallenges : [];

  const serverMatches = serverChallenges.filter(c => c.match_id && !c.rematch_pending);
  // The server does not know the drafts that were saved on this device.
  const drafts = serverAvailable && Array.isArray(STATE.myChallenges)
    ? STATE.myChallenges.filter(c => c?.is_local) : [];

  STATE.activeMatches = {};
  STATE.myChallenges  = [...serverChallenges, ...drafts];
  localStorage.setItem('arrowmatch_my_challenges', JSON.stringify(STATE.myChallenges));

  for (const ch of serverMatches) {
    const local = savedLocal[ch.match_id] || {};
    STATE.activeMatches[ch.match_id] = {
      id: ch.match_id, challengeId: ch.id,
      myName: STATE.profile?.name || 'You', oppName: ch.opponent_name || 'Opponent',
      scoring: ch.scoring, arrowCount: ch.arrow_count || 18, dist: ch.distance,
      matchType: ch.match_type, discipline: ch.discipline || 'target',
      isBot: false, isCreator: ch.is_creator ?? true, complete: false, firstToAct: null,
      challengeKind: 'normal',
      _tiebreakRequired: (ch.scoring !== 'sets' && ch.tiebreak_required) || false,
      _tiebreak:         (ch.scoring === 'sets' && ch.tiebreak_required) || false,
      _tiebreakMatchId:  ch.tiebreak_match_id || null,
      arrowValues:    local.arrowValues    || [],
      setArrowValues: local.setArrowValues || [],
      setMyScore:     local.setMyScore     || 0,
      setOppScore:    local.setOppScore    || 0,
      currentSet:     local.currentSet     || 1,
      _tiebreakInput: local._tiebreakInput || [],
      _tiebreakRound: local._tiebreakRound,
      _seriesSubmitted: local._seriesSubmitted || false,
      _inputStage:    local._inputStage,
      _unsentStage:   local._unsentStage,
      _oppSubmitNotified: false, _bgNotified: false,
    };
  }

  // Keep offline bot matches
  for (const [id, ms] of Object.entries(savedLocal)) {
    if (!ms.complete && !STATE.activeMatches[id] && ((!serverAvailable && !ms.isBot) || (ms.isBot && _hasBotRecoveryProgress(ms)))) {
      // A request that was open during the reload has no response handler now.
      ms._totalSubmitting = ms._setSubmitting = ms._tiebreakSubmitting = false;
      STATE.activeMatches[id] = ms;
    }
  }

  saveMatchState();

  const restoredCount = serverMatches.length;
  if (restoredCount > 0 || Object.keys(STATE.activeMatches).length > 0) {
    const ids = Object.keys(STATE.activeMatches);
    STATE.currentMatchId = ids[ids.length - 1];
    EventBus.emit(EVENT_TYPES.APP_ACTIVE_MATCHES_CHANGED, {
      activeMatches: STATE.activeMatches, currentMatchId: STATE.currentMatchId,
    });
    if (restoredCount > 0) {
      showToast(`${restoredCount} active match${restoredCount > 1 ? 'es' : ''} restored`, 'info');
    }
    EventBus.emit(EVENT_TYPES.APP_MATCH_STARTED, {
      matchId: STATE.currentMatchId, matchState: STATE.matchState, restored: true,
    });
    // showScene('challenge') → triggers _refreshMatchScene() which fetches fresh
    // status from server and restores set-points, currentSet, firstToAct before rendering.
    showScene('challenge');
  } else {
    STATE.currentMatchId = null;
    showScene('list-challenge');
  }
}

// ── EventBus subscriptions ────────────────────────────────────────────────────

EventBus.on(EVENT_TYPES.WS_OPPONENT_JOINED, (payload) => {
  const { challengeId, match_id: realMatchId, opponent_name, matchId } = payload;
  const lookupId = challengeId || matchId;
  let ms = STATE.activeMatches[lookupId];

  if (!ms) {
    const ch = STATE.myChallenges.find(c => c.id === lookupId);
    if (ch) {
      ms = {
        id: lookupId, challengeId: lookupId,
        myName: STATE.profile?.name || 'You', oppName: opponent_name || 'Opponent',
        scoring: ch.scoring || 'total', arrowCount: ch.arrow_count || 18,
        dist: ch.distance || '30m', matchType: ch.match_type,
        isBot: false, isCreator: true, complete: false,
        arrowValues: [], setArrowValues: [], setMyScore: 0, setOppScore: 0, currentSet: 1,
        _oppSubmitNotified: false, _bgNotified: false,
      };
      STATE.activeMatches[lookupId] = ms;
    } else { return; }
  }

  ms._opponentJoined = true;
  if (_botFallbackTimers[lookupId]) {
    clearTimeout(_botFallbackTimers[lookupId]);
    delete _botFallbackTimers[lookupId];
  }

  if (realMatchId && realMatchId !== lookupId) {
    ms.id = realMatchId; ms.oppName = opponent_name || ms.oppName;
    STATE.activeMatches[realMatchId] = ms;
    delete STATE.activeMatches[lookupId];
    if (STATE.currentMatchId === lookupId) STATE.currentMatchId = realMatchId;
    saveMatchState();
  }

  const activeMatchId = realMatchId || lookupId;
  const foreground = STATE.currentScene === 'challenge'
    && (STATE.currentMatchId === activeMatchId || STATE.currentMatchId === lookupId);
  showToast(`${opponent_name || 'Opponent'} joined your challenge!`, 'success');
  if (foreground) {
    STATE.currentMatchId = activeMatchId;
    showScene('challenge');
  } else if (STATE.currentScene === 'my-challenges') refreshMyChallenges();
  saveMatchState();
  EventBus.emit(EVENT_TYPES.APP_ACTIVE_MATCHES_CHANGED, {activeMatches:STATE.activeMatches,currentMatchId:STATE.currentMatchId});

  EventBus.emit(EVENT_TYPES.APP_OPP_NAME_UPDATE, {
    matchId: activeMatchId, name: opponent_name || ms.oppName,
  });
});

EventBus.on(EVENT_TYPES.WS_OPPONENT_FORFEITED, ({ matchId }) => {
  if (!STATE.activeMatches[matchId]) return;
  _fetchAndResolveMatch(matchId);
});

EventBus.on(EVENT_TYPES.WS_CONNECTED, () => {
  for (const ms of Object.values(STATE.activeMatches))
    if (!ms.isBot && !ms.complete && ms.id !== ms.challengeId) _fetchAndResolveMatch(ms.id);
});

EventBus.on(EVENT_TYPES.WS_OPPONENT_DISCONNECTED, ({ matchId }) => {
  if (STATE.currentMatchId === matchId) showToast('Opponent disconnected', 'error');
});

EventBus.on(EVENT_TYPES.WS_REMATCH_PROPOSED, ({
  matchId, originalMatchId, proposed_by, scoring, distance, arrow_count, match_type,
}) => {
  const prev = STATE.completedMatches[originalMatchId] || STATE.lastCompletedMatch;
  if (prev) prev._rematchMatchId = matchId;
  STATE.pendingRematches[matchId] = {
    ...(prev || {}),
    id: originalMatchId || prev?.id || null,
    oppName: proposed_by || prev?.oppName || 'Opponent',
    scoring: scoring || prev?.scoring || 'total',
    dist: distance || prev?.dist || '30m',
    arrowCount: arrow_count || prev?.arrowCount || 18,
    matchType: match_type || prev?.matchType || 'live',
    _rematchMatchId: matchId,
  };
  const onCompleteScreen = STATE.currentScene === 'challenge'
    && (!originalMatchId || STATE.completionMatchId === originalMatchId)
    && !document.getElementById('match-complete')?.classList.contains('hidden');
  if (onCompleteScreen) {
    EventBus.emit(EVENT_TYPES.APP_SHOW_REMATCH_REQUEST, {
      matchId, proposerName: proposed_by || prev?.oppName || 'Opponent',
    });
    return;
  }
  showToast(`${proposed_by || 'Opponent'} wants a rematch! Check My Challenges.`, 'info');
  if (STATE.currentScene === 'my-challenges') refreshMyChallenges();
});

EventBus.on(EVENT_TYPES.WS_REMATCH_ACCEPTED, (payload) => {
  const { matchId, ...data } = payload;
  const prev = STATE.pendingRematches[data.match_id] || STATE.lastCompletedMatch || {};
  if (STATE.activeMatches[data.match_id]) return; // dedup
  delete STATE.pendingRematches[data.match_id];
  EventBus.emit(EVENT_TYPES.APP_REMATCH_PENDING_CANCEL, {});
  showToast(`${data.opponent_name || prev.oppName || 'Opponent'} accepted the rematch!`, 'success');
  _launchRematchMatch({
    new_match_id: data.match_id, new_challenge_id: data.challenge_id,
    opponent_name: data.opponent_name || prev.oppName,
    scoring: data.scoring || prev.scoring, distance: data.distance || prev.dist,
    arrow_count: data.arrow_count || prev.arrowCount,
    match_type: data.match_type || prev.matchType || 'live',
  }, prev);
});

EventBus.on(EVENT_TYPES.WS_MATCH_READY, (payload) => {
  const prev = STATE.pendingRematches[payload.matchId] || STATE.lastCompletedMatch || {};
  if (STATE.activeMatches[payload.matchId]) return; // dedup
  delete STATE.pendingRematches[payload.matchId];
  EventBus.emit(EVENT_TYPES.APP_REMATCH_OVERLAY_HIDE, {});
  showToast(`${payload.opponent_name || prev.oppName || 'Opponent'} is ready for a rematch!`, 'success');
  _launchRematchMatch({
    new_match_id: payload.matchId, new_challenge_id: payload.challengeId,
    opponent_name: payload.opponent_name || prev.oppName,
    scoring: payload.scoring || prev.scoring, distance: payload.distance || prev.dist,
    arrow_count: payload.arrow_count || prev.arrowCount,
    match_type: payload.match_type || prev.matchType || 'live',
  }, prev);
});

EventBus.on(EVENT_TYPES.WS_REMATCH_DECLINED, ({ matchId, declined_by }) => {
  const prev = STATE.pendingRematches[matchId] || STATE.lastCompletedMatch || {};
  delete STATE.pendingRematches[matchId];
  // Do not change the result card of another match.
  if (!prev.id || !STATE.completionMatchId || prev.id === STATE.completionMatchId) {
    EventBus.emit(EVENT_TYPES.APP_REMATCH_PENDING_CANCEL, {});
    EventBus.emit(EVENT_TYPES.APP_REMATCH_ACTIONS_SHOW, {});
  }
  showToast(`${declined_by || prev.oppName || 'Opponent'} declined the rematch`, 'info');
  if (STATE.currentScene === 'my-challenges') refreshMyChallenges();
});

EventBus.on(EVENT_TYPES.WS_REMATCH_CANCELLED, ({ matchId, cancelled_by }) => {
  const prev = STATE.pendingRematches[matchId] || STATE.lastCompletedMatch || {};
  delete STATE.pendingRematches[matchId];
  if (STATE.lastCompletedMatch?._rematchMatchId === matchId) {
    delete STATE.lastCompletedMatch._rematchMatchId;
  }
  const requestEl = document.getElementById('rematch-request');
  if (requestEl?.dataset.matchId === matchId) {
    requestEl.classList.add('hidden');
    document.getElementById('complete-actions')?.classList.remove('hidden');
  }
  showToast(`${cancelled_by || prev.oppName || 'Opponent'} cancelled the rematch`, 'info');
  if (typeof refreshMyChallenges === 'function') refreshMyChallenges();
});

EventBus.on(EVENT_TYPES.WS_ERROR, ({ matchId }) => {
  if (matchId !== 'matchmaking' && STATE.currentMatchId === matchId) {
    showToast('Live connection error — continuing offline', 'error');
  }
});

// Server confirms match is complete
EventBus.on(EVENT_TYPES.WS_MATCH_COMPLETE, ({ matchId }) => {
  _fetchAndResolveMatch(matchId);
});

// Confirm forfeit (fired by score-input.js after button confirm)
EventBus.on(EVENT_TYPES.APP_FORFEIT_CONFIRMED, () => {
  _executeForfeit();
});
