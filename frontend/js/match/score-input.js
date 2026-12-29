// =============================================
// ARROWMATCH — Score Input UI
// Arrow cell rendering, numpad handlers, match scene layout.
// Handles all match-scene DOM — the only module that touches match overlay HTML.
//
// Subscribes to:
//   APP_MATCH_STARTED, APP_MATCH_SWITCHED, APP_MATCH_COMPLETE
//   APP_FORFEIT_REQUESTED (two-step confirm logic lives here)
//   APP_REMATCH_* events (overlay state management)
//   APP_SHOW_REMATCH_REQUEST, APP_OPP_NAME_UPDATE
//   WS_OPP_ARROW (live arrow indicator)
//
// Depends on: core/state.js, core/event-bus.js, core/utils.js,
//             match/match-state.js, match/total-mode.js, match/set-mode.js,
//             core/ws.js
// =============================================

// ── EventBus: match lifecycle ─────────────────────────────────────────────────

let _pendingScoreSubmitTimer = null;

EventBus.on(EVENT_TYPES.WS_CONNECTED, () => {
  const ms = STATE.matchState;
  if (!ms || ms.complete || ms.isBot || STATE.currentScene !== 'challenge') return;
  // Individual live-arrow messages are intentionally transient. Replay the
  // whole local snapshot after reconnect so an arrow skipped while the socket
  // was opening cannot leave a permanent gap for the opponent.
  _sendLiveArrowPreview(ms, arrowValues, null, null);
});

function _cancelPendingScoreSubmission() {
  if (_pendingScoreSubmitTimer) {
    clearTimeout(_pendingScoreSubmitTimer);
    _pendingScoreSubmitTimer = null;
  }
}

function _scheduleScoreSubmission(callback) {
  _cancelPendingScoreSubmission();
  _pendingScoreSubmitTimer = setTimeout(() => {
    _pendingScoreSubmitTimer = null;
    callback();
  }, 600);
}

// Send a complete series again after a reload, a match switch, or a lost connection.
// A series that the server rejected needs new input first.
EventBus.on(EVENT_TYPES.APP_MATCH_INPUT_READY, ({ matchId }) => {
  const ms = STATE.matchState;
  if (ms?.id === matchId) _resumeInput(ms);
});

function _resumeInput(ms) {
  if (ms.isBot && ms._botShadow?.round === _botShadowRoundName(ms)
      && ms._botShadow.arrows?.some(v => v != null)) {
    if (ms.scoring === 'sets' && !ms._tiebreak) _showOppSetLive(ms.oppName, ms._botShadow.arrows);
    else _showOpponentArrowIndicator(ms.oppName, ms._botShadow.arrows);
  }
  if (!ms._inputRejected) _submitFilledInput(ms);
}

function _submitFilledInput(ms) {
  // Only input of the current stage that the server has not accepted can be sent.
  if (!ms || ms._unsentStage !== _inputStage(ms)) return;
  if (_pendingScoreSubmitTimer || STATE.matchState !== ms || STATE.currentScene !== 'challenge') return;
  if (_inputLocked(ms) || !arrowValues.length || !arrowValues.every(v => v != null)) return;
  _scheduleScoreSubmission(() => {
    // A match switch cancels the pending submission; this identity guard
    // also protects against a stale callback during a rapid navigation.
    if (STATE.matchState !== ms || ms._unsentStage !== _inputStage(ms)) return;
    if (ms.scoring !== 'sets') checkTotalComplete();
    else if (ms._tiebreak)     resolveTiebreak();
    else                       resolveSet();
  });
}

// No answer, a restarting server behind a proxy, or a request limit can pass.
function _isTemporaryError(error) {
  const status = error?.status;
  return status === 0 || status === 429 || (status >= 500 && status !== 501);
}

// Keep the input and try again with a longer pause after each failure.
const MAX_SUBMIT_RETRIES = 20;
let _submitRetryTimer = null;
function _retrySubmissionLater(ms) {
  _setNumpadDisabled(false);
  if (_submitRetryTimer) clearTimeout(_submitRetryTimer);
  _submitRetryTimer = null;
  const attempt = ms._submitRetries || 0;
  if (attempt >= MAX_SUBMIT_RETRIES) {
    _setStatus('Could not send your arrows. Delete the last arrow and enter it again.');
    return;
  }
  ms._submitRetries = attempt + 1;
  _setStatus('No connection. Your arrows are saved. Trying again…');
  _submitRetryTimer = setTimeout(() => {
    _submitRetryTimer = null;
    _submitFilledInput(ms);
  }, Math.min(3000 * 2 ** attempt, 30000));
}

// The user changed the input of the current stage.
function _markUnsent(ms) {
  _syncInputStage(ms);
  ms._unsentStage = _inputStage(ms);
  ms._inputRejected = false;
  ms._submitRetries = 0;
}

EventBus.on(EVENT_TYPES.APP_MATCH_STARTED, ({ matchState, restored, background }) => {
  if (!background) _cancelPendingScoreSubmission();
  // On a page reload, wait for the authoritative status response before
  // rendering. The dashboard can briefly contain stale pre-tiebreak data.
  if (background || restored) {
    if (restored) {
      _oppIndicatorHide();
      _setNumpadDisabled(true);
      _setStatus('Restoring match…');
    }
    return;
  }
  // A newly displayed match has its own opponent stream. Clear the previous
  // match's live-arrow summary when switching from a completed/parallel match.
  _oppIndicatorHide();
  renderMatchScene();  // renderMatchScene already restores arrowValues from matchState
  _resetRematchUI();
});

EventBus.on(EVENT_TYPES.APP_MATCH_SWITCHED, ({ matchState }) => {
  _cancelPendingScoreSubmission();
  // The opponent-results element is shared by all match views. Do not carry
  // the previous match's live arrow summary into the match being resumed.
  _oppIndicatorHide();
  matchState._oppTotalArrows = [];
  matchState._oppSetArrows = [];
  renderMatchScene();
  // A bot match has no status response that continues the input later.
  if (matchState.isBot) _resumeInput(matchState);
});

EventBus.on(EVENT_TYPES.WS_OPP_ARROW, ({ matchId, arrow_index, value, arrows }) => {
  if (STATE.currentMatchId !== matchId) return;
  const ms = STATE.matchState;
  if (!ms) return;

  if (ms.scoring === 'total') {
    const preview = Array.isArray(arrows) ? [...arrows] : (ms._oppTotalArrows || []);
    if (!Array.isArray(arrows)) preview[arrow_index] = value;
    ms._oppTotalArrows = preview;
    saveMatchState();
    if (preview.some(v => v != null)) _showOpponentArrowIndicator(ms.oppName, preview);
    else _oppIndicatorHide();
  } else if (ms.scoring === 'sets') {
    // arrow_index is the position within the current set (0, 1, 2)
    const setArrows = Array.isArray(arrows) ? [...arrows] : (ms._oppSetArrows || []);
    if (!Array.isArray(arrows)) setArrows[arrow_index] = value;
    ms._oppSetArrows = setArrows;
    if (setArrows.some(v => v != null)) _showOppSetLive(ms.oppName, setArrows);
    else _oppIndicatorHide();
  }
});

EventBus.on(EVENT_TYPES.APP_MATCH_COMPLETE, ({ wasDisplayed, myScore, oppScore, result, tiebreakArrows, matchState }) => {
  if (!wasDisplayed) return;
  const decidingArrows = tiebreakArrows || matchState?._tiebreakArrows || null;

  // Render the exact bot array used for the result so the displayed arrows and
  // result cannot disagree after the match completes.
  if (matchState?.isBot && Array.isArray(matchState._botFinalArrows)) {
    if (matchState.scoring === 'sets' && !matchState._tiebreak) {
      _showOppSetLive(matchState.oppName, matchState._botFinalArrows, matchState);
    } else {
      _showOpponentArrowIndicator(matchState.oppName, matchState._botFinalArrows, matchState);
    }
  }

  let icon, title;
  if (result === 'win')       { icon = '🏆'; title = 'You Win!'; }
  else if (result === 'loss') { icon = '😤'; title = 'Better luck next time'; }
  else if (result === 'draw') { icon = '🤝'; title = "It's a Draw!"; }
  else {
    if (myScore > oppScore)      { icon = '🏆'; title = 'You Win!'; }
    else if (oppScore > myScore) { icon = '😤'; title = 'Better luck next time'; }
    else                         { icon = '🤝'; title = "It's a Draw!"; }
  }

  const resultEl = document.getElementById('complete-result');
  resultEl.replaceChildren();
  const resultLine = document.createElement('div');
  resultLine.textContent = matchState.scoring === 'sets'
    ? `Set points: ${myScore}–${oppScore}`
    : `Score: ${myScore} vs ${oppScore}`;
  resultEl.appendChild(resultLine);

  if (decidingArrows?.my != null && decidingArrows?.opp != null) {
    const tiebreakLine = document.createElement('div');
    tiebreakLine.textContent = `Sudden death: ${decidingArrows.my}–${decidingArrows.opp}`;
    resultEl.appendChild(tiebreakLine);
  }

  document.getElementById('complete-icon').textContent   = icon;
  document.getElementById('complete-title').textContent  = title;
  document.getElementById('match-complete').classList.remove('hidden');
  _setNumpadDisabled(true);
  _setStatus('');
  document.getElementById('forfeit-btn')?.classList.add('hidden');

  // The card is shared. Remove the rematch state of the previous match, but keep
  // a proposal for this match that arrived before its result.
  _resetRematchUI();
  const proposal = Object.entries(STATE.pendingRematches).find(([, p]) => p.id === matchState.id);
  if (proposal) {
    EventBus.emit(EVENT_TYPES.APP_SHOW_REMATCH_REQUEST, {
      matchId: proposal[0], proposerName: proposal[1].oppName || 'Opponent',
    });
  }
});

// ── EventBus: opponent name ───────────────────────────────────────────────────

EventBus.on(EVENT_TYPES.APP_OPP_NAME_UPDATE, ({ matchId, name }) => {
  if (STATE.currentMatchId !== matchId) return;
  const el = document.getElementById('ch-opp-name');
  if (el) el.textContent = name;
});

// ── EventBus: forfeit two-step confirm ────────────────────────────────────────

let _forfeitConfirming = false;
let _forfeitTimer      = null;
let _forfeitMatchId    = null;   // match with an open confirmation or request

EventBus.on(EVENT_TYPES.APP_FORFEIT_REQUESTED, () => {
  const btn = document.getElementById('forfeit-btn');
  if (!btn) return;

  if (!_forfeitConfirming) {
    _forfeitConfirming      = true;
    _forfeitMatchId         = STATE.currentMatchId;
    btn.textContent         = 'Confirm forfeit?';
    btn.style.background    = 'rgba(242,96,96,0.25)';
    _forfeitTimer = setTimeout(() => {
      _forfeitConfirming   = false;
      _forfeitMatchId      = null;
      btn.textContent      = '✕ Forfeit';
      btn.style.background = '';
    }, 4000);
  } else {
    clearTimeout(_forfeitTimer);
    _forfeitConfirming   = false;
    btn.textContent      = 'Forfeiting…';
    btn.disabled         = true;
    btn.style.background = '';
    EventBus.emit(EVENT_TYPES.APP_FORFEIT_CONFIRMED, {});
  }
});

EventBus.on(EVENT_TYPES.APP_FORFEIT_FAILED, () => {
  const btn = document.getElementById('forfeit-btn');
  if (btn) { btn.textContent = '✕ Forfeit'; btn.disabled = false; }
  _forfeitConfirming = false;
  _forfeitMatchId = null;
});

// ── EventBus: rematch overlay ─────────────────────────────────────────────────

EventBus.on(EVENT_TYPES.APP_REMATCH_PENDING, () => {
  document.getElementById('complete-actions')?.classList.add('hidden');
  document.getElementById('rematch-pending')?.classList.remove('hidden');
});

EventBus.on(EVENT_TYPES.APP_REMATCH_PENDING_CANCEL, () => {
  document.getElementById('complete-actions')?.classList.remove('hidden');
  document.getElementById('rematch-pending')?.classList.add('hidden');
});

EventBus.on(EVENT_TYPES.APP_REMATCH_ACCEPTED_LOCAL, () => {
  document.getElementById('rematch-request')?.classList.add('hidden');
});

EventBus.on(EVENT_TYPES.APP_REMATCH_ACCEPTED_FAIL, () => {
  document.getElementById('rematch-request')?.classList.remove('hidden');
});

EventBus.on(EVENT_TYPES.APP_REMATCH_DECLINED_LOCAL, () => {
  document.getElementById('rematch-request')?.classList.add('hidden');
  document.getElementById('complete-actions')?.classList.remove('hidden');
});

EventBus.on(EVENT_TYPES.APP_REMATCH_OVERLAY_HIDE, () => {
  document.getElementById('match-complete')?.classList.add('hidden');
});

EventBus.on(EVENT_TYPES.APP_REMATCH_ACTIONS_SHOW, () => {
  document.getElementById('complete-actions')?.classList.remove('hidden');
});

EventBus.on(EVENT_TYPES.APP_SHOW_REMATCH_REQUEST, ({ matchId, proposerName }) => {
  const requestEl = document.getElementById('rematch-request');
  const textEl    = document.getElementById('rematch-request-text');
  const actionsEl = document.getElementById('complete-actions');
  if (!requestEl) return;
  if (textEl) textEl.textContent = `${proposerName} wants a rematch!`;
  actionsEl?.classList.add('hidden');
  requestEl.classList.remove('hidden');
  // Store match id for accept/decline
  requestEl.dataset.matchId = matchId;
  const prev = STATE.lastCompletedMatch;
  if (prev) prev._rematchMatchId = matchId;
});

// ── Scene render ──────────────────────────────────────────────────────────────

function renderMatchScene() {
  const ms = STATE.matchState;
  if (!ms) return;

  _setNumpadDisabled(false);
  // match-status is shared by all match views. Clear the previous match's
  // waiting/submission message before the current match is rendered; the
  // authoritative status refresh will set the new message afterwards. A challenge
  // without an opponent has no status request, so its message is set here.
  _setStatus(!ms.isBot && ms.id === ms.challengeId ? 'Waiting for opponent to join…' : '');

  document.getElementById('ch-my-name').textContent  = ms.myName;
  document.getElementById('ch-opp-name').textContent = ms.oppName;
  document.getElementById('ch-dist').textContent     = ms.dist;

  const isTiebreak = ms._tiebreakRequired === true;
  const isSetTiebreak = ms.scoring === 'sets' && ms._tiebreak === true;
  const isTotal    = ms.scoring === 'total' || isTiebreak;
  const arrowCount = isTiebreak ? 1 : ms.arrowCount;

  document.getElementById('total-score-ui').classList.toggle('hidden', !isTotal);
  document.getElementById('set-score-ui').classList.toggle('hidden', isTotal);

  if (isTotal) {
    buildArrowRows(arrowCount);
    const savedValues = isTiebreak ? (ms._tiebreakInput || []) : (ms.arrowValues || []);
    arrowValues      = savedValues.length ? [...savedValues] : new Array(arrowCount).fill(null);
    activeArrowIndex = arrowValues.findIndex(v => v === null);
    if (activeArrowIndex === -1) activeArrowIndex = arrowCount - 1;
    refreshArrowCells();
    updateTotalSum();
    if (isTiebreak) _setStatus('Sudden death — shoot one arrow! Highest wins.');
  } else {
    buildSetArrowRow(isSetTiebreak ? 1 : 3);
    arrowValues = ms.setArrowValues?.length
      ? [...ms.setArrowValues] : new Array(isSetTiebreak ? 1 : 3).fill(null);
    activeArrowIndex = arrowValues.findIndex(v => v === null);
    if (activeArrowIndex === -1) activeArrowIndex = arrowValues.length - 1;
    refreshSetArrowCells();
    document.getElementById('set-my-name').textContent  = ms.myName;
    document.getElementById('set-opp-name').textContent = ms.oppName;
    refreshSetScore();
    // Restore set progress label from state (currentSet is synced from server on page load)
    const progressEl = document.getElementById('set-progress');
    if (progressEl) {
      progressEl.textContent = isSetTiebreak
        ? 'Tiebreak — sudden death'
        : `Set ${ms.currentSet ?? 1}`;
    }
  }

  document.getElementById('match-complete').classList.add('hidden');

  const forfeitBtn = document.getElementById('forfeit-btn');
  if (forfeitBtn) {
    // A challenge without an opponent has no match to forfeit. Delete it in Mine.
    forfeitBtn.classList.toggle('hidden', ms.complete || (!ms.isBot && ms.id === ms.challengeId));
    // A status refresh of the same match must not cancel the confirmation.
    if (_forfeitMatchId !== ms.id) {
      forfeitBtn.textContent = '✕ Forfeit';
      forfeitBtn.disabled    = false;
      forfeitBtn.style.background = '';
      _forfeitConfirming = false;
      _forfeitMatchId    = null;
      if (_forfeitTimer) { clearTimeout(_forfeitTimer); _forfeitTimer = null; }
    }
  }
  _setNumpadDisabled(Boolean(_inputLocked(ms)));
}

function _resetRematchUI() {
  document.getElementById('complete-actions')?.classList.remove('hidden');
  document.getElementById('rematch-pending')?.classList.add('hidden');
  document.getElementById('rematch-request')?.classList.add('hidden');
}

// ── Arrow cell builders ───────────────────────────────────────────────────────

function buildArrowRows(count) {
  const container = document.getElementById('arrow-rows');
  const rowCount  = Math.ceil(count / 3);
  let html = '';
  for (let r = 0; r < rowCount; r++) {
    const start = r * 3;
    html += `<div class="arrow-row">
      <span class="arrow-row-num">${r + 1}</span>
      <div class="arrow-inputs">`;
    for (let i = 0; i < 3; i++) {
      const idx = start + i;
      html += idx < count
        ? `<div class="arrow-cell" id="ac-${idx}" onclick="activateCell(${idx})" ondblclick="deleteCell(${idx})"></div>`
        : `<div class="arrow-cell" style="visibility:hidden"></div>`;
    }
    html += `</div><span class="row-sum" id="rs-${r}"></span></div>`;
  }
  container.innerHTML = html;
}

function buildSetArrowRow(count = 3) {
  const container = document.getElementById('set-arrow-row');
  container.innerHTML = '';
  for (let i = 0; i < count; i++) {
    const cell     = document.createElement('div');
    cell.className = 'arrow-cell';
    cell.id        = `sac-${i}`;
    cell.onclick   = () => activateSetCell(i);
    cell.ondblclick = () => deleteCell(i);
    container.appendChild(cell);
  }
  // NOTE: callers are responsible for setting arrowValues before calling refreshSetArrowCells()
}

function activateCell(idx) {
  const nextEmpty = arrowValues.findIndex(v => v === null);
  if (nextEmpty !== -1 && idx > nextEmpty) return;
  activeArrowIndex = idx;
  refreshArrowCells();
}

function activateSetCell(idx) {
  const nextEmpty = arrowValues.findIndex(v => v === null);
  if (nextEmpty !== -1 && idx > nextEmpty) return;
  activeArrowIndex = idx;
  refreshSetArrowCells();
}

// ── Cell refresh ──────────────────────────────────────────────────────────────

function refreshArrowCells() {
  const ms    = STATE.matchState;
  if (!ms) return;
  const count = ms._tiebreakRequired ? 1 : ms.arrowCount;
  for (let i = 0; i < count; i++) {
    const cell = document.getElementById(`ac-${i}`);
    if (!cell) continue;
    const v = arrowValues[i];
    cell.className = 'arrow-cell';
    if (i === activeArrowIndex) cell.classList.add('active');
    if (v !== null) {
      cell.textContent = v;
      if      (v === 10) cell.classList.add('filled-10');
      else if (v === 9)  cell.classList.add('filled-9');
      else if (v === 8)  cell.classList.add('filled-8');
      else               cell.classList.add('filled');
    } else { cell.textContent = ''; }
  }
  const rowCount = Math.ceil(count / 3);
  for (let r = 0; r < rowCount; r++) {
    const start  = r * 3;
    const end    = Math.min(start + 3, count);
    const filled = arrowValues.slice(start, end).filter(v => v !== null);
    const rsEl   = document.getElementById(`rs-${r}`);
    if (rsEl) rsEl.textContent = filled.length === (end - start)
      ? filled.reduce((a, b) => a + b, 0) : '';
  }
}

function refreshSetArrowCells() {
  for (let i = 0; i < 3; i++) {
    const cell = document.getElementById(`sac-${i}`);
    if (!cell) continue;
    const v = arrowValues[i];
    cell.className = 'arrow-cell';
    if (i === activeArrowIndex) cell.classList.add('active');
    if (v !== null) {
      cell.textContent = v;
      if      (v === 10) cell.classList.add('filled-10');
      else if (v === 9)  cell.classList.add('filled-9');
      else if (v === 8)  cell.classList.add('filled-8');
      else               cell.classList.add('filled');
    } else { cell.textContent = ''; }
  }
}

function updateTotalSum() {
  const sum = arrowValues.filter(v => v !== null).reduce((a, b) => a + b, 0);
  document.getElementById('total-sum').textContent = sum;
}

function refreshSetScore() {
  const ms = STATE.matchState;
  if (!ms) return;
  document.getElementById('set-my-score') .textContent = ms.setMyScore  ?? 0;
  document.getElementById('set-opp-score').textContent = ms.setOppScore ?? 0;
}

// ── Numpad handlers ───────────────────────────────────────────────────────────

function numInput(val) {
  if (_inputLocked(STATE.matchState)) return;
  _markUnsent(STATE.matchState);
  if (STATE.matchState?.scoring === 'sets') numInputSet(val);
  else                                      numInputTotal(val);
  saveMatchState();
}

function numInputTotal(val) {
  const ms    = STATE.matchState;
  const count = ms._tiebreakRequired ? 1 : ms.arrowCount;
  if (activeArrowIndex >= count) return;
  const prevIdx = activeArrowIndex;
  arrowValues[activeArrowIndex] = val;
  if (!ms._tiebreakRequired) ms.arrowValues = [...arrowValues];
  else ms._tiebreakInput = [...arrowValues];
  const next = arrowValues.findIndex(v => v === null);
  activeArrowIndex = next === -1 ? count - 1 : next;
  refreshArrowCells();
  updateTotalSum();
  _sendLiveArrowPreview(ms, arrowValues, prevIdx, val);
  if (ms.isBot) {
    const shadow = botShadowShoot(ms, prevIdx, val, count);
    _showOpponentArrowIndicator(ms.oppName, shadow);
  }
  // Leave a short correction window after the final tap. This matters on
  // touch devices where an accidental tap otherwise submits immediately
  // and disables DEL before the player can correct it.
  _cancelPendingScoreSubmission();
  _submitFilledInput(ms);
}

function numInputSet(val) {
  const ms     = STATE.matchState;
  const maxIdx = arrowValues.length - 1;
  if (activeArrowIndex > maxIdx) return;
  const prevIdx = activeArrowIndex;
  arrowValues[activeArrowIndex] = val;
  ms.setArrowValues = [...arrowValues];
  const next = arrowValues.findIndex(v => v === null);
  activeArrowIndex = next === -1 ? maxIdx : next;
  refreshSetArrowCells();
  // Stream arrow to opponent (arrow_index is set-relative: 0, 1, 2)
  _sendLiveArrowPreview(ms, arrowValues, prevIdx, val);
  if (ms.isBot) {
    const shadow = botShadowShoot(ms, prevIdx, val, arrowValues.length);
    if (ms._tiebreak) _showOpponentArrowIndicator(ms.oppName, shadow);
    else              _showOppSetLive(ms.oppName, shadow);
  }
  _cancelPendingScoreSubmission();
  _submitFilledInput(ms);
}

function numDel() {
  _cancelPendingScoreSubmission();
  const ms = STATE.matchState;
  if (_inputLocked(ms)) return;
  let target = activeArrowIndex;
  if (arrowValues[target] === null) {
    for (let i = target - 1; i >= 0; i--) {
      if (arrowValues[i] !== null) { target = i; break; }
    }
  }
  deleteCell(target);
}

function deleteCell(idx) {
  const ms = STATE.matchState;
  if (_inputLocked(ms)) return;
  if (!Number.isInteger(idx) || idx < 0 || idx >= arrowValues.length || arrowValues[idx] === null) return;

  _cancelPendingScoreSubmission();
  _markUnsent(ms);
  arrowValues[idx] = null;
  if (ms.scoring === 'sets') {
    ms.setArrowValues = [...arrowValues];
  } else if (!ms._tiebreakRequired) {
    ms.arrowValues = [...arrowValues];
  } else ms._tiebreakInput = [...arrowValues];
  activeArrowIndex = idx;
  _sendLiveArrowPreview(ms, arrowValues, idx, null);
  if (ms.isBot) {
    const shadow = botShadowDelete(ms, idx, arrowValues.length);
    if (shadow.some(value => value !== null)) {
      if (ms.scoring === 'sets' && !ms._tiebreak) _showOppSetLive(ms.oppName, shadow);
      else                      _showOpponentArrowIndicator(ms.oppName, shadow);
    } else {
      _oppIndicatorHide();
    }
  }
  if (ms.scoring === 'sets') refreshSetArrowCells();
  else {
    refreshArrowCells();
    updateTotalSum();
  }
  saveMatchState();
}

function _inputLocked(ms) {
  return !ms || ms.complete || ms._totalSubmitting || ms._setSubmitting || ms._tiebreakSubmitting
    || (ms._seriesSubmitted && !ms._tiebreakRequired)
    || ms._tiebreakSubmitted || ms._pendingTiebreak || ms._pendingSetNumber !== undefined
    || (!ms.isBot && ms.id === ms.challengeId);
}

// ── Score submission ──────────────────────────────────────────────────────────

async function _submitScoreToServer(arrows) {
  const ms = STATE.matchState;
  if (!ms?.id || ms.isBot) return true;
  if (!ms.isBot && ms.id === ms.challengeId) {
    _setStatus('Waiting for opponent to join…');
    _setNumpadDisabled(false);
    return null;
  }
  const clean = arrows
    .map((v, i) => ({ arrow_index: i, value: v }))
    .filter(a => a.value !== null && a.value !== undefined);
  if (clean.length === 0) { _setNumpadDisabled(false); return null; }

  try {
    // The parent match keeps the original arrow count (for example, 6),
    // while every sudden-death round belongs to the 1-arrow child match.
    // Submit directly to that child so a repeated tiebreak round cannot be
    // validated as a normal 6-arrow score.
    const targetMatchId = ms._tiebreakRequired && ms._tiebreakMatchId
      ? ms._tiebreakMatchId
      : ms.id;
    return await api('POST', `/api/matches/${targetMatchId}/score`, {
      arrows: clean,
      // The server refuses an arrow of a closed shoot-off round.
      ...(ms._tiebreakRequired ? { tiebreak_round: ms._tiebreakRound ?? 1 } : {}),
    });
  } catch (e) {
    if (STATE.matchState !== ms) { showToast(e.message || 'Could not submit score', 'error'); return null; }
    if (e?.status === 404) {
      _setNumpadDisabled(true);
      _setStatus('This match is no longer available.');
      return null;
    }
    if (_isTemporaryError(e)) { ms._totalSubmitting = false; _retrySubmissionLater(ms); return null; }
    ms._inputRejected = true;
    showToast(e.message || 'Could not submit score — try again', 'error');
    _setNumpadDisabled(false);
    _setStatus('');
    // The stage can be closed or already submitted on the server.
    if (e?.status === 409 || e?.status === 400) { ms._totalSubmitting = false; await _fetchAndResolveMatch(ms.id); }
    return null;
  }
}

// ── Status / numpad helpers ───────────────────────────────────────────────────

function _setStatus(msg) {
  const el = document.getElementById('match-status');
  if (el) { el.textContent = msg; el.classList.toggle('hidden', !msg); }
}

function _setNumpadDisabled(disabled) {
  document.querySelectorAll('.num-btn').forEach(b => { b.disabled = disabled; });
}

function _sendLiveArrowPreview(ms, values, changedIndex, changedValue) {
  if (!ms?.id || ms.id === ms.challengeId) return;
  sendMatchMessage({
    type: 'arrow',
    arrow_index: changedIndex,
    value: changedValue,
    arrows: [...values],
  }, ms.id);
}

// ── Opponent live indicator ───────────────────────────────────────────────────

function _oppIndicatorShow(text) {
  const el = document.getElementById('opponent-results');
  if (!el) return;
  el.classList.remove('hidden');
  el.classList.add('has-data');
  el.textContent = text;
}

function _oppIndicatorHide() {
  const el = document.getElementById('opponent-results');
  if (!el) return;
  el.classList.add('hidden');
  el.classList.remove('has-data');
  el.textContent = '';
}

// Total mode: "Brave: [10, 10, 10]: 30" — static until the match changes.
function _showOpponentArrowIndicator(oppName, arrows, matchState = STATE.matchState) {
  const ms = matchState;
  const count = ms?._tiebreakRequired ? 1 : (ms?.arrowCount || arrows.length);
  const slots = Array.from({ length: count }, (_, i) =>
    arrows[i] != null ? arrows[i] : '–'
  );
  const total = arrows
    .filter(v => v != null)
    .reduce((sum, value) => sum + value, 0);
  _oppIndicatorShow(`${oppName}: [${slots.join(', ')}]: ${total}`);
}

// Sets mode post-resolve summary: "Brave: 10 9 10 = 29 pts"
function _showOppSetArrows(oppTotal, arrows) {
  const ms = STATE.matchState;
  const arrowStr = arrows.length ? arrows.join(' ') + ' = ' : '';
  _oppIndicatorShow(`${ms?.oppName || 'Opp'}: ${arrowStr}${oppTotal} pts`);
}

/**
 * Sets mode live progress: "Brave: [10, 9, –]: 19"
 * setArrows: sparse array indexed 0-2, missing values shown as –
 * Static — stays until _nextSet() clears it.
 */
function _showOppSetLive(oppName, setArrows, matchState = STATE.matchState) {
  const slots  = (matchState?._tiebreak ? [0] : [0, 1, 2]).map(i => setArrows[i] != null ? setArrows[i] : '–');
  const filled = setArrows.filter(v => v != null);
  const total  = filled.reduce((a, b) => a + b, 0);
  const totalStr = filled.length > 0 ? `: ${total}` : '';
  _oppIndicatorShow(`${oppName}: [${slots.join(', ')}]${totalStr}`);
}
