// =============================================
// ARROWMATCH — Set-System Mode
// 3 arrows per set → server decides winner → next set or 5:5 shoot-off.
//
// Depends on: core/state.js, core/api.js, core/event-bus.js,
//             match/match-state.js, match/score-input.js, match/bot.js
// =============================================

const _setTiebreakPollTimers = {};
const _setResolutionPollTimers = {};

function _scheduleSetResolutionRecovery(matchId, attempt = 0) {
  if (_setResolutionPollTimers[matchId]) return;
  _setResolutionPollTimers[matchId] = setTimeout(async () => {
    delete _setResolutionPollTimers[matchId];
    const ms = STATE.activeMatches[matchId];
    if (!ms || ms.complete || ms._pendingSetNumber === undefined || attempt >= 60) return;
    await _fetchAndResolveMatch(matchId, false);
    const current = STATE.activeMatches[matchId];
    if (current && !current.complete && current._pendingSetNumber !== undefined) {
      _scheduleSetResolutionRecovery(matchId, attempt + 1);
    }
  }, 1000);
}

function _scheduleSetTiebreakRecovery(matchId, attempt = 0) {
  if (_setTiebreakPollTimers[matchId]) return;
  _setTiebreakPollTimers[matchId] = setTimeout(async () => {
    delete _setTiebreakPollTimers[matchId];
    const ms = STATE.activeMatches[matchId];
    if (!ms || ms.complete || !ms._pendingTiebreak || attempt >= 60) return;
    await _fetchAndResolveMatch(matchId, false);
    const current = STATE.activeMatches[matchId];
    if (current && !current.complete && current._pendingTiebreak) {
      _scheduleSetTiebreakRecovery(matchId, attempt + 1);
    }
  }, 1000);
}

// Opponent finished their set — update the waiting state without resubmitting.
EventBus.on(EVENT_TYPES.WS_OPP_SET_DONE, ({ matchId, set_number, set_total }) => {
  const ms       = STATE.activeMatches[matchId];
  const isActive = STATE.currentMatchId === matchId;
  if (!ms) return;

  if (ms._pendingSetNumber !== undefined) {
    // The opponent's submission resolves the set on the server. Do not resend
    // our already-cleared input; that used to POST arrows: [] and produce 422.
    if (ms.complete) delete ms._pendingSetNumber;
    if (isActive) {
      _setNumpadDisabled(true);
      _setStatus(`Set ${set_number || ms._pendingSetNumber}: both submissions received — calculating result…`);
    }
    // Recover the authoritative next set when both near-simultaneous POSTs
    // missed each other's rows and no set_resolved event was emitted.
    _fetchAndResolveMatch(matchId);
    _scheduleSetResolutionRecovery(matchId);
  } else if (isActive) {
    const totalStr = set_total !== undefined ? ` (${set_total} pts)` : '';
    _setStatus(`${ms.oppName} submitted set ${set_number || ''}${totalStr} — waiting for your arrows…`);
    _setNumpadDisabled(false);
  } else {
    showToast(`${ms.oppName || 'Opponent'} submitted set ${set_number || ''}.`, 'info');
    _fetchAndResolveMatch(matchId);
  }
});

// Live scoreboard update when both players submitted a set
EventBus.on(EVENT_TYPES.WS_SET_RESOLVED, ({ matchId, set_number, scores, winner_id, next_first }) => {
  const ms       = STATE.activeMatches[matchId];
  const isActive = STATE.currentMatchId === matchId;
  if (!ms || !scores) return;
  if (ms.complete || ms.currentSet > set_number + 1) return;
  if (ms.currentSet === set_number + 1 && ms._preparedSet === ms.currentSet) return;

  const myId    = STATE.userId;
  const myData  = scores[myId]  || { total: 0, pts: 0 };
  const oppId   = Object.keys(scores).find(id => id !== myId);
  const oppData = oppId ? (scores[oppId] || { total: 0, pts: 0 }) : { total: 0, pts: 0 };

  ms.setMyScore = myData.pts;
  ms.setOppScore = oppData.pts;
  ms.currentSet  = set_number + 1;
  ms.firstToAct  = next_first;
  delete ms._pendingSetNumber;
  _syncInputStage(ms);
  ms.setArrowValues = [];
  saveMatchState();

  if (isActive) {
    // The cells keep the old set until _nextSet(), but new input starts empty.
    arrowValues = new Array(3).fill(null);
    activeArrowIndex = 0;
    refreshSetScore();
    _showOppSetArrows(oppData.total, []);
    const youWon  = winner_id === myId;
    const oppWon  = winner_id && winner_id !== myId;
    const label   = youWon ? 'You win this set!'
                  : oppWon ? `${ms.oppName} wins this set`
                  :           'Set drawn — 1 pt each';
    const youFirst = next_first === myId;
    const nextMsg  = youFirst
      ? 'You shoot first next set.'
      : `${ms.oppName} shoots first next set.`;
    _setStatus(`Set ${set_number}: ${myData.total}–${oppData.total} — ${label}  [${myData.pts}:${oppData.pts}]  ${nextMsg}`);
    // Brief pause so player reads the result before cells reset
    setTimeout(() => _nextSet(set_number, matchId), 1500);
  }
});

// Set-system sudden death starts on the server when five sets finish tied.
// The event is also needed by a player who has already left the match screen.
EventBus.on(EVENT_TYPES.WS_SET_TIEBREAK_STARTED, ({ matchId, scores, next_first, tiebreak_round }) => {
  const ms = STATE.activeMatches[matchId];
  if (!ms) return;

  const currentRound = ms._tiebreakRound ?? 1;
  const round = tiebreak_round ?? currentRound;
  if (ms._tiebreak && round < currentRound) return;
  // The submission response or a status refresh can open this round first.
  // A dashboard refresh sets only the flag, so the input stage must match too.
  const alreadyOpen = ms._tiebreak && tiebreak_round === currentRound && ms._inputStage === _inputStage(ms);
  if (!alreadyOpen) {
    ms._tiebreak = true;
    ms._tiebreakRound = round;
    ms._pendingTiebreak = false;
    delete ms._pendingSetNumber;
    _syncInputStage(ms);
  }
  if (scores) {
    const myData = scores[STATE.userId];
    const oppId = Object.keys(scores).find(id => id !== STATE.userId);
    const oppData = oppId ? scores[oppId] : null;
    if (myData) ms.setMyScore = myData.pts;
    if (oppData) ms.setOppScore = oppData.pts;
  }
  if (next_first) ms.firstToAct = next_first;
  saveMatchState();
  if (alreadyOpen) {
    // Keep an arrow that is already entered in this round.
  } else if (STATE.currentMatchId === matchId) {
    _startTiebreak();
  } else {
    showToast(`${ms.oppName || 'Opponent'} — sudden death started.`, 'info');
  }
  // The event is a fast notification, while /status is authoritative. A
  // client can receive this event after a stale local set score was rendered;
  // refresh immediately so both scoreboards show the same 5:5 state.
  _fetchAndResolveMatch(matchId);
});

// Opponent finished their tiebreak arrow
EventBus.on(EVENT_TYPES.WS_OPP_TIEBREAK_DONE, ({ matchId }) => {
  const ms       = STATE.activeMatches[matchId];
  const isActive = STATE.currentMatchId === matchId;
  if (!ms) return;

  // The opponent's arrow unlocks this round for us. Never submit a second
  // copy of our arrow from this notification.
  if (ms._pendingTiebreak) {
    ms._pendingTiebreak = true;
    if (isActive) {
      _setNumpadDisabled(true);
      _setStatus(`Tiebreak: both arrows received — calculating result…`);
    }
    _scheduleSetTiebreakRecovery(matchId);
    return;
  }
  if (isActive) {
    _setNumpadDisabled(false);
    _setStatus(`${ms.oppName} already shot — shoot your arrow!`);
  } else {
    showToast(`${ms.oppName || 'Opponent'} shot a sudden-death arrow.`, 'info');
  }
});

// ── Set resolution ────────────────────────────────────────────────────────────

async function resolveSet() {
  const ms = STATE.matchState;
  if (!ms || ms._setSubmitting) return;
  if (!ms.isBot && ms.id === ms.challengeId) {
    _setStatus('Waiting for opponent to join before you can submit…');
    return;
  }

  ms._setSubmitting = true;
  const myArrows  = arrowValues.filter(v => v !== null);

  // Guard: all arrows must be filled before submitting
  if (myArrows.length === 0 || myArrows.length < arrowValues.length) {
    ms._setSubmitting = false;
    return;
  }

  const myTotal   = myArrows.reduce((a, b) => a + b, 0);
  const setNumber = ms.currentSet;

  _setNumpadDisabled(true);
  _setStatus(`Set ${setNumber}: waiting for opponent…`);

  if (ms.isBot) {
    const botArrows = botShadowFinalize(ms, myTotal, arrowValues.length);
    _showOppSetLive(ms.oppName, botArrows);
    const botTotal  = botArrows.reduce((a, b) => a + b, 0);
    _resolveSetLocally(myTotal, botTotal, setNumber, ms);
    ms._setSubmitting = false;
    return;
  }

  try {
    const result = await api('POST', `/api/matches/${ms.id}/set`, {
      set_number: setNumber, arrows: myArrows,
    });
    ms._setSubmitting = false;
    if (!result) throw Object.assign(new Error('Could not connect. Try again.'), { status: 0 });
    if (STATE.activeMatches[ms.id] !== ms || ms.complete) return;
    _markAccepted(ms, `set-${setNumber}`);
    _applySetResult(result, ms.id);
  } catch (e) {
    ms._setSubmitting = false;
    if (STATE.activeMatches[ms.id] !== ms || ms.complete) return;
    if (STATE.currentMatchId !== ms.id) { showToast(e.message || 'Could not submit set', 'error'); return; }
    if (e?.status === 404) {
      ms._setSubmitting = false;
      _setNumpadDisabled(true);
      _setStatus('This match is no longer available.');
      return;
    }
    if (_isTemporaryError(e)) { _retrySubmissionLater(ms); return; }
    ms._inputRejected = true;
    if (e?.status !== 422) showToast(e.message || 'Could not submit set', 'error');
    await _fetchAndResolveMatch(ms.id);
  }
}

function _resolveSetLocally(myTotal, oppTotal, setNumber, ms) {
  let myPts = 0, oppPts = 0, winner;
  if (myTotal > oppTotal)      { myPts = 2; winner = 'me'; }
  else if (oppTotal > myTotal) { oppPts = 2; winner = 'opponent'; }
  else                          { myPts = 1; oppPts = 1; winner = 'draw'; }

  ms.setMyScore  += myPts;
  ms.setOppScore += oppPts;
  ms.currentSet++;
  refreshSetScore();

  const label = winner === 'me'       ? '✓ You win this set!'
              : winner === 'opponent' ? `${ms.oppName} wins this set`
              :                         'Set draw — 1 pt each';
  showToast(`Set ${setNumber}: ${myTotal} vs ${oppTotal} — ${label}`,
    winner === 'me' ? 'success' : 'info');

  if (ms.setMyScore === 5 && ms.setOppScore === 5) {
    _startTiebreak();
  } else if (ms.setMyScore >= 6 || ms.setOppScore >= 6) {
    completeMatch(ms.setMyScore, ms.setOppScore, ms.id);
  } else {
    _nextSet(setNumber);
  }
  saveMatchState();
}

function _applySetResult(result, targetMatchId) {
  const mid      = targetMatchId || STATE.currentMatchId;
  const ms       = STATE.activeMatches[mid];
  if (!ms || !result || ms.complete) return;
  if (!result.match_complete && result.both_submitted && ms.currentSet === result.set_number + 1 && ms._preparedSet === ms.currentSet) return;
  if (!result.both_submitted && ms.currentSet > result.set_number) return;
  if (!result.match_complete && (ms.currentSet > result.set_number + 1 || (ms._tiebreak && !result.tiebreak_required))) return;
  const isActive = mid === STATE.currentMatchId;

  if (!result.both_submitted) {
    ms._pendingSetNumber = result.set_number;
    if (isActive) {
      // Clear cells and lock numpad — wait for opponent's WS_OPP_SET_DONE
      arrowValues       = new Array(arrowValues.length || 3).fill(null);
      ms.setArrowValues = [];
      activeArrowIndex  = 0;
      buildSetArrowRow();
      refreshSetArrowCells();
      _setNumpadDisabled(true);
      _setStatus(result.judge_status || `Set ${result.set_number}: your arrows recorded. Waiting for ${ms.oppName}…`);
    }
    _scheduleSetResolutionRecovery(mid);
    return;
  }

  const setNumber    = result.set_number;
  delete ms._pendingSetNumber;
  ms.setMyScore      = result.my_set_points;
  ms.setOppScore     = result.opp_set_points;
  ms.currentSet      = setNumber + 1;
  if (result.next_first_to_act) ms.firstToAct = result.next_first_to_act;
  // The start event can open the shoot-off before this response.
  const alreadyOpen = ms._tiebreak === true && ms._inputStage === _inputStage(ms);
  if (result.tiebreak_required) {
    ms._tiebreak = true;
    ms._tiebreakRound = result.tiebreak_round ?? ms._tiebreakRound ?? 1;
  }
  if (!result.match_complete) _syncInputStage(ms);

  const myName  = ms.myName  || STATE.profile?.name || 'You';
  const oppName = ms.oppName || 'Opponent';
  const winner  = result.set_winner;
  const label   = winner === 'me'       ? `${myName} wins this set!`
                : winner === 'opponent' ? `${oppName} wins this set`
                :                         'Set drawn — 1 pt each';
  // An answer to a late or repeated set has no opponent total. The live event
  // already showed the result of that set.
  const hasTotals = result.opp_set_total != null;
  if (hasTotals) showToast(`Set ${setNumber}: ${myName} ${result.my_set_total} – ${oppName} ${result.opp_set_total} — ${label}`,
    winner === 'me' ? 'success' : 'info');

  if (isActive) {
    refreshSetScore();
    if (hasTotals) _showOppSetArrows(result.opp_set_total, []);
    if (hasTotals && !result.match_complete && !result.tiebreak_required) {
      const youFirst = result.next_first_to_act === STATE.userId;
      const nextMsg  = youFirst ? 'You shoot first next set.' : `${oppName} shoots first next set.`;
      _setStatus(`Set ${setNumber}: ${myName} ${result.my_set_total} – ${oppName} ${result.opp_set_total} — ${label}  [${result.my_set_points}:${result.opp_set_points}]  ${nextMsg}`);
    }
    if      (result.tiebreak_required) {
      if (!alreadyOpen) _startTiebreak();
      // Confirm the transition from the server so a stale local 5:5 score
      // cannot remain beside the sudden-death UI.
      _fetchAndResolveMatch(mid);
    }
    else if (result.match_complete)    completeMatch(ms.setMyScore, ms.setOppScore, mid, result.match_result ?? null);
    else                               _nextSet(setNumber);
  } else if (result.match_complete) {
    completeMatch(ms.setMyScore, ms.setOppScore, mid, result.match_result ?? null);
  } else if (result.tiebreak_required) {
    saveMatchState();
    showToast(`${oppName} — sudden death started.`, 'info');
  }
  saveMatchState();
}

function _nextSet(prevSetNumber, matchId = STATE.currentMatchId) {
  const ms = STATE.activeMatches[matchId];
  if (!ms || ms.complete || STATE.currentMatchId !== matchId || ms._tiebreak || ms.currentSet !== prevSetNumber + 1 || ms._preparedSet === ms.currentSet) return;
  ms._preparedSet = ms.currentSet;
  delete ms._pendingSetNumber;
  ms._oppSetArrows  = [];   // reset live opponent arrows for new set
  // A fast opponent can open the input before this delayed call. Keep arrows
  // that the user already entered for the new set.
  if (ms._unsentStage !== _inputStage(ms)) {
    arrowValues       = new Array(3).fill(null);
    ms.setArrowValues = [];
    activeArrowIndex  = 0;
    buildSetArrowRow();
    refreshSetArrowCells();
  }
  _setNumpadDisabled(Boolean(ms._setSubmitting));
  _oppIndicatorHide();  // clear previous set's indicator
  document.getElementById('set-progress').textContent = `Set ${ms.currentSet}`;
  if (ms.firstToAct) {
    const youFirst = ms.firstToAct === STATE.userId;
    _setStatus(youFirst
      ? `Set ${ms.currentSet}: you shoot first. [${ms.setMyScore}:${ms.setOppScore}]`
      : `Set ${ms.currentSet}: ${ms.oppName} shoots first. [${ms.setMyScore}:${ms.setOppScore}]`);
  } else {
    _setStatus('');
  }
}

function _startTiebreak() {
  const ms = STATE.matchState;
  ms._tiebreak      = true;
  _syncInputStage(ms);
  ms._pendingTiebreak = false;
  ms._tiebreakSubmitting = false;
  ms._botShadow = null;
  arrowValues       = [null];
  ms.setArrowValues = [];
  activeArrowIndex  = 0;
  buildSetArrowRow(1);
  refreshSetArrowCells();
  _setNumpadDisabled(false);
  _setStatus('');
  document.getElementById('set-progress').textContent = 'Tiebreak — sudden death';
  showToast('Tied at 5:5! One arrow decides — highest score wins.', 'info');
  saveMatchState();
}

async function resolveTiebreak() {
  const ms      = STATE.matchState;
  const myArrow = arrowValues[0];
  if (!ms || myArrow === null || ms._tiebreakSubmitting) return;

  ms._tiebreakSubmitting = true;
  _setNumpadDisabled(true);
  _setStatus('Tiebreak: waiting for opponent…');

  if (ms.isBot) {
    const botArrows = botShadowFinalize(ms, myArrow, 1);
    const botArrow = botArrows[0];
    _showOpponentArrowIndicator(ms.oppName, botArrows);
    if (myArrow === botArrow) {
      showToast(`Both shot ${myArrow}! Shoot again.`, 'info');
      ms._botShadow = null;
      ms._tiebreakSubmitting = false;
      ms._tiebreakRound = (ms._tiebreakRound ?? 1) + 1;
      _syncInputStage(ms);
      saveMatchState();
      arrowValues = [null]; activeArrowIndex = 0;
      refreshSetArrowCells(); _setNumpadDisabled(false); _setStatus('');
      return;
    }
    const myWins = myArrow > botArrow;
    completeMatch(
      ms.setMyScore  + (myWins  ? 1 : 0),
      ms.setOppScore + (!myWins ? 1 : 0),
      ms.id,
      myWins ? 'me' : 'opponent',
      { my: myArrow, opp: botArrow },
    );
    return;
  }

  const round = ms._tiebreakRound ?? 1;
  try {
    const result = await api('POST', `/api/matches/${ms.id}/set`, {
      set_number: 0, arrows: [myArrow], tiebreak_round: round,
    });
    if (!result) throw Object.assign(new Error('Could not connect. Try again.'), { status: 0 });
    if (STATE.activeMatches[ms.id] !== ms || ms.complete) return;
    _markAccepted(ms, `shoot-off-${round}`);
    // The event of the next round arrived before this response.
    if (!result.match_complete && (ms._tiebreakRound ?? 1) > round) { ms._tiebreakSubmitting = false; return; }
    if (!result.both_submitted) {
      if (STATE.currentMatchId === ms.id) _setStatus(`Tiebreak: waiting for ${ms.oppName}…`);
      ms._pendingTiebreak = true;
      ms._tiebreakSubmitting = false;
      _scheduleSetTiebreakRecovery(ms.id);
      return;
    }
    if (result.tiebreak_required) {
      showToast('Both shot equal! Shoot one more arrow.', 'info');
      ms._pendingTiebreak = false;
      ms._tiebreakSubmitting = false;
      ms._tiebreakRound = result.tiebreak_round ?? round + 1;
      _syncInputStage(ms);
      ms.setArrowValues = [];
      saveMatchState();
      if (STATE.currentMatchId === ms.id) {
        arrowValues = [null]; activeArrowIndex = 0;
        refreshSetArrowCells(); _setNumpadDisabled(false); _setStatus('');
      }
      return;
    }
    if (STATE.currentMatchId === ms.id) _setStatus('');
    ms._tiebreakSubmitting = false;
    completeMatch(
      result.my_set_points, result.opp_set_points, ms.id,
      result.match_result ?? null,
      { my: result.my_set_total, opp: result.opp_set_total },
    );
  } catch (e) {
    ms._tiebreakSubmitting = false;
    if (STATE.activeMatches[ms.id] !== ms || ms.complete) return;
    if (STATE.currentMatchId !== ms.id) { showToast(e.message || 'Could not submit tiebreak', 'error'); return; }
    if (e?.status === 404) {
      _setNumpadDisabled(true);
      _setStatus('This match is no longer available.');
      return;
    }
    if (_isTemporaryError(e)) { _retrySubmissionLater(ms); return; }
    ms._inputRejected = true;
    if (e?.status !== 422) showToast(e.message || 'Could not submit tiebreak', 'error');
    await _fetchAndResolveMatch(ms.id);
  }
}
