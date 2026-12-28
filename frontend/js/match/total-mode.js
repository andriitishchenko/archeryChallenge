// =============================================
// ARROWMATCH — Total-Score Mode
// Enter all arrows → submit → wait for opponent result.
// Uses _fetchAndResolveMatch() from match-state.js (unified status fetch).
//
// Depends on: core/state.js, core/api.js, core/event-bus.js,
//             match/match-state.js, match/score-input.js, match/bot.js
// =============================================

// Opponent submitted their total score (match socket)
EventBus.on(EVENT_TYPES.WS_OPP_SCORE_DONE, ({ matchId }) => {
  const ms = STATE.activeMatches[matchId];
  if (!ms) return;
  if (STATE.currentMatchId === matchId) {
    _setStatus(`${ms.oppName} submitted their score — calculating result…`);
  }
  _fetchAndResolveMatch(matchId);
});

// Out-of-band: opponent submitted in any match (user socket)
EventBus.on(EVENT_TYPES.WS_OPP_SCORE_SUBMITTED, ({ matchId, opponent_name }) => {
  const ms = STATE.activeMatches[matchId];
  if (!ms || ms._oppSubmitNotified) return;
  ms._oppSubmitNotified = true;
  if (STATE.currentMatchId === matchId) {
    _setStatus(`${opponent_name || ms.oppName} submitted their score — calculating result…`);
  }
  _fetchAndResolveMatch(matchId);
});

// tiebreak_started fires both on first tiebreak AND on reset (equal scores again)
EventBus.on(EVENT_TYPES.WS_TIEBREAK_STARTED, ({ matchId: tbMatchId, parentMatchId, tiebreak_round }) => {
  const matchId = parentMatchId || tbMatchId;
  const ms = STATE.activeMatches[matchId];
  if (!ms) return;

  const round = tiebreak_round ?? 1;
  // The submission response or a status refresh can open this round first.
  // A dashboard refresh sets only the flag, so the input stage must match too.
  const currentRound = ms._tiebreakRound ?? 1;
  if (ms._tiebreakRequired && tiebreak_round != null
    && (round < currentRound || (round === currentRound && ms._inputStage === _inputStage(ms)))) return;

  ms._totalSubmitting   = false;
  ms._oppSubmitNotified = false;
  ms._tiebreakRequired  = true;
  ms._tiebreakSubmitted = false;
  ms._tiebreakMatchId   = tbMatchId;
  ms._tiebreakRound     = round;
  _syncInputStage(ms);
  ms._tiebreakInput = [];

  if (STATE.currentMatchId !== matchId) {
    saveMatchState();
    showToast(`${ms.oppName || 'Opponent'} — sudden death started.`, 'info');
    return;
  }

  arrowValues           = [null];
  activeArrowIndex      = 0;

  saveMatchState();
  renderMatchScene();
  _setNumpadDisabled(false);
  _setStatus('');
  showToast('Sudden death — shoot one arrow!', 'info');
});

// ── Total-score submission ────────────────────────────────────────────────────

async function checkTotalComplete() {
  const ms    = STATE.matchState;
  if (!ms || ms.complete) return;
  const count = ms._tiebreakRequired ? 1 : ms.arrowCount;
  const wasTiebreak = ms._tiebreakRequired;
  const stage = _inputStage(ms);
  if (!arrowValues.slice(0, count).every(v => v !== null)) return;
  if (ms._totalSubmitting) return;

  const myScore = arrowValues.slice(0, count).reduce((a, b) => a + b, 0);
  _setNumpadDisabled(true);
  ms._totalSubmitting = true;

  if (ms.isBot) {
    const botArrows = botShadowFinalize(ms, myScore, count);
    _showOpponentArrowIndicator(ms.oppName, botArrows);
    const botScore = botArrows.reduce((sum, value) => sum + value, 0);
    if (myScore === botScore) {
      if (ms._tiebreakRequired) _doBotTiebreak(ms._botTiebreakBaseScore || 0);
      else                      _doBotTiebreak(myScore);
    } else if (ms._tiebreakRequired) {
      const baseScore = ms._botTiebreakBaseScore || 0;
      const winner = myScore > botScore ? 'me' : 'opponent';
      completeMatch(
        baseScore,
        baseScore,
        ms.id,
        winner,
        { my: myScore, opp: botScore },
      );
    } else {
      completeMatch(myScore, botScore, ms.id);
    }
    return;
  }

  const result = await _submitScoreToServer(arrowValues.slice(0, count));
  if (STATE.activeMatches[ms.id] !== ms || ms.complete) return;
  const isActive = STATE.currentMatchId === ms.id;
  if (!result) { ms._totalSubmitting = false; if (isActive) _setNumpadDisabled(Boolean(_inputLocked(ms))); return; }
  _markAccepted(ms, stage);
  if (!wasTiebreak) { ms._seriesSubmitted = true; ms._totalMyScore = myScore; }
  saveMatchState();
  if (!isActive) { ms._totalSubmitting = false; await _fetchAndResolveMatch(ms.id); return; }

  if (result.scoring === 'tiebreak' || result.tiebreak_required) {
    // The event of the next round arrived before this response.
    if (wasTiebreak && result.tiebreak_waiting && result.tiebreak_round < ms._tiebreakRound) return;
    if (result.tiebreak_waiting) {
      // The other player has not submitted this round yet. Keep the arrow
      // visible and lock the input instead of treating the response as a
      // tied round that needs another arrow immediately.
      ms._totalSubmitting   = false;
      ms._tiebreakSubmitted = true;
      ms._tiebreakRequired  = true;
      ms._tiebreakMatchId   = result.tiebreak_match_id || ms._tiebreakMatchId;
      ms._tiebreakRound     = result.tiebreak_round ?? ms._tiebreakRound ?? 1;
      _syncInputStage(ms);
      saveMatchState();
      _setStatus(`Score submitted — waiting for ${ms.oppName}…`);
      _scheduleTotalRecovery(ms.id);
      return;
    }

    // Main score tied — tiebreak match created. Player has NOT yet shot tiebreak arrow.
    ms._totalSubmitting   = false;
    ms._tiebreakRequired  = true;
    ms._tiebreakSubmitted = false;  // player still needs to shoot
    ms._tiebreakMatchId   = result.tiebreak_match_id || null;
    ms._tiebreakRound     = result.tiebreak_round ?? (wasTiebreak ? (ms._tiebreakRound ?? 1) + 1 : 1);
    // The start event can open the round first. Keep an arrow entered since then.
    _syncInputStage(ms);
    saveMatchState();
    renderMatchScene();   // switches UI to 1-arrow mode
    _setNumpadDisabled(false);
    _setStatus('Tied! Sudden death — shoot one arrow. Highest wins.');
    showToast('Sudden death — shoot one arrow!', 'info');
    return;
  }

  if (result.match_complete) {
    _setStatus('');
    await _fetchAndResolveMatch(ms.id);
    return;
  }

  _setStatus(`Score submitted (${myScore}). Waiting for ${ms.oppName}…`);
  ms._totalMyScore = myScore;
  await _fetchAndResolveMatch(ms.id);
}

// ── Bot tiebreak ──────────────────────────────────────────────────────────────

function _doBotTiebreak(baseScore) {
  const ms = STATE.matchState;
  if (!ms) return;

  if (ms._tiebreakRequired) ms._tiebreakRound = (ms._tiebreakRound ?? 1) + 1;
  ms._tiebreakRequired = true;
  _syncInputStage(ms);
  ms._tiebreakInput = [];
  ms._tiebreakSubmitted = false;
  ms._botTiebreakBaseScore = baseScore;
  ms._totalSubmitting = false;
  ms._botShadow = null;
  arrowValues = [null];
  activeArrowIndex = 0;
  _oppIndicatorHide();
  renderMatchScene();
  _setNumpadDisabled(false);
  _setStatus('Tiebreak — sudden death! Shoot one arrow.');
}
