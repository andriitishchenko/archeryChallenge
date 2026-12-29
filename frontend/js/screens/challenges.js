// =============================================
// ARROWMATCH — Challenges Screen
// List, new, my challenges, filters, invite links, matchmaking.
// Subscribes to EventBus for real-time challenge feed + matchmaking.
//
// Depends on: core/state.js, core/api.js, core/utils.js, core/event-bus.js,
//             match/match-state.js, match/bot.js
// =============================================

// ── Challenge feed ────────────────────────────────────────────────────────────

EventBus.on(EVENT_TYPES.WS_NEW_CHALLENGE, ({ challenge }) => {
  if (challenge.creator_id === STATE.userId) return;
  if (!_challengePassesFilters(challenge)) return;
  if (STATE.challenges.some(c => c.id === challenge.id)) return;
  STATE.challenges.unshift(challenge);
  if (STATE.currentScene === 'list-challenge') renderChallengeList();
});

EventBus.on(EVENT_TYPES.WS_CHALLENGE_REMOVED, ({ challenge_id }) => {
  const idx = STATE.challenges.findIndex(c => c.id === challenge_id);
  if (idx !== -1) {
    STATE.challenges.splice(idx, 1);
    if (STATE.currentScene === 'list-challenge') renderChallengeList();
  }
});

// Refresh my-challenges when a scene change brings us there
EventBus.on(EVENT_TYPES.APP_SCENE_CHANGE, ({ scene }) => {
  if (scene === 'my-challenges') refreshMyChallenges();
  if (scene === 'list-challenge') refreshChallengeList();
});

// ── Matchmaking ───────────────────────────────────────────────────────────────

let _matchmakingPending = false;
let _matchmakingRequest = 0;
let _challengeListRefreshSeq = 0;
EventBus.on(EVENT_TYPES.APP_SESSION_CLEARED, () => {
  _matchmakingPending = false;
  _matchmakingRequest++;
  _myChallengesRefreshSeq++;
  _challengeListRefreshSeq++;
  _resetFindOpponent();
  const invite  = document.getElementById('invite-msg');
  const counter = document.getElementById('msg-chars');
  if (invite) invite.value = '';
  if (counter) counter.textContent = '0';
});

function _resetFindOpponent() {
  const btn      = document.querySelector('.find-btn');
  const statusEl = document.getElementById('find-status');
  if (btn) { btn.disabled = false; btn.textContent = 'Find Opponent'; }
  if (statusEl) statusEl.textContent = '';
}

// The server removes a search when its connection closes. Start it again after a
// reconnect. The pause lets a match that was found before the disconnect arrive first.
EventBus.on(EVENT_TYPES.WS_CONNECTED, () => {
  if (!_matchmakingPending) return;
  const request = _matchmakingRequest;
  setTimeout(() => {
    if (_matchmakingPending && request === _matchmakingRequest) _sendMatchmakingRequest();
  }, 1000);
});

EventBus.on(EVENT_TYPES.WS_MM_STATUS, ({ message }) => {
  const statusEl = document.getElementById('find-status');
  if (statusEl) statusEl.innerHTML = `<span class="spinner"></span> ${escHtml(message)}`;
});

EventBus.on(EVENT_TYPES.WS_MM_MATCHED, ({ match_id, challenge_id, opponent, is_bot, scoring, arrow_count, distance }) => {
  // Ignore late duplicate responses after this request already produced a
  // match or switched to the local fallback. A late human match is stored on
  // the server and its opponent waits, so keep it in the background.
  if (!_matchmakingPending) {
    if (is_bot || !scoring || STATE.activeMatches[match_id]) return;
    startMatch({
      id: challenge_id || `quick-${match_id}`, matchId: match_id, name: opponent?.name || 'Opponent',
      distance, scoring, arrowCount: scoring === 'sets' ? 3 : arrow_count, _background: true,
    });
    showToast(`${opponent?.name || 'Opponent'} is ready for a quick match. See My Challenges.`, 'info');
    return;
  }
  _matchmakingPending = false;
  const statusEl = document.getElementById('find-status');
  const btn      = document.querySelector('.find-btn');
  if (statusEl) statusEl.textContent = '';
  if (btn) { btn.disabled = false; btn.textContent = 'Find Opponent'; }
  const matchSettings = is_bot
    ? getBotMatchSettings()
    : scoring ? { ...getQuickMatchSettings(opponent?.bow_type || opponent?.bowType), scoring, arrowCount: scoring === 'sets' ? 3 : arrow_count } : getQuickMatchSettings(opponent?.bow_type || opponent?.bowType);
  startMatch({
    // Equal IDs mark a challenge that still waits for an opponent.
    id:         is_bot ? match_id : challenge_id || `quick-${match_id}`,
    matchId:    match_id,
    name:       opponent?.name || 'Opponent',
    distance:   distance || STATE.profile?.preferredDist || '30m',
    ...matchSettings,
    skill_level: opponent?.skill_level,
    isBot:      is_bot === true,
  });
});

EventBus.on(EVENT_TYPES.WS_MM_CANCELLED, () => {
  if (_matchmakingPending && document.querySelector('.find-btn')?.disabled) {
    _fallbackFindOpponent();
  }
});

EventBus.on(EVENT_TYPES.WS_MM_ERROR, ({ message }) => {
  if (!_matchmakingPending) return;
  _matchmakingPending = false;
  const statusEl = document.getElementById('find-status');
  const btn = document.querySelector('.find-btn');
  if (statusEl) statusEl.textContent = '';
  if (btn) { btn.disabled = false; btn.textContent = 'Find Opponent'; }
  showToast(message || 'Could not start matchmaking', 'error');
});

// Another match started during a search. Stop the search so it cannot replace
// that match later.
EventBus.on(EVENT_TYPES.APP_MATCH_STARTED, ({ background }) => {
  const btn = document.querySelector('.find-btn');
  if (background || !btn?.disabled) return;
  _matchmakingPending = false;
  _matchmakingRequest++;
  disconnectMatchmaking();
  btn.disabled = false;
  btn.textContent = 'Find Opponent';
  const statusEl = document.getElementById('find-status');
  if (statusEl) statusEl.textContent = '';
});

// ── Quick Find ────────────────────────────────────────────────────────────────

function findOpponent() {
  if (!STATE.profile) { showToast('Complete your profile first', 'error'); showScene('settings'); return; }
  _matchmakingPending = true;
  const request = ++_matchmakingRequest;
  const btn = document.querySelector('.find-btn');
  btn.disabled    = true;
  btn.textContent = 'Searching…';
  _sendMatchmakingRequest();
  setTimeout(() => {
    if (request === _matchmakingRequest && _matchmakingPending && document.querySelector('.find-btn')?.disabled) {
      _fallbackFindOpponent();
    }
  }, 15000);
}

function _sendMatchmakingRequest() {
  if (!STATE.profile) return;
  connectMatchmaking({
    user_id:     STATE.userId,
    name:        STATE.profile.name,
    gender:      STATE.profile.gender,
    age:         STATE.profile.age,
    bow_type:    STATE.profile.bowType,
    skill_level: STATE.profile.skillLevel,
    country:     STATE.profile.country,
  });
}

function _fallbackFindOpponent() {
  _matchmakingPending = false;
  const request = ++_matchmakingRequest;
  disconnectMatchmaking();
  const statusEl = document.getElementById('find-status');
  const btn      = document.querySelector('.find-btn');
  const messages = [
    'Connecting to matchmaking…', 'Scanning for opponents…',
    'Applying filters…', 'Almost there…', 'Generating bot challenger…',
  ];
  let idx = 0;
  if (statusEl) statusEl.innerHTML = `<span class="spinner"></span> ${messages[0]}`;
  const t = setInterval(() => {
    if (request !== _matchmakingRequest) { clearInterval(t); return; }
    idx++;
    if (idx >= messages.length) {
      clearInterval(t);
      if (btn) { btn.disabled = false; btn.textContent = 'Find Opponent'; }
      if (statusEl) statusEl.textContent = '';
      startMatch(generateBotOpponent());
    } else {
      if (statusEl) statusEl.innerHTML = `<span class="spinner"></span> ${messages[idx]}`;
    }
  }, 900);
}

// ── Challenge List ────────────────────────────────────────────────────────────

async function refreshChallengeList() {
  const refreshSeq = ++_challengeListRefreshSeq;
  const container = document.getElementById('challenge-list');
  container.innerHTML = `<div class="empty-state"><span class="spinner"></span></div>`;
  try {
    const f = STATE.filters;
    const params = new URLSearchParams();
    f.skill.forEach(v  => params.append('skill', v));
    f.gender.forEach(v => params.append('gender', v));
    f.bow.forEach(v    => params.append('bow', v));
    f.dist.forEach(v   => params.append('dist', v));
    if (f.country) params.set('country', f.country);
    const data = await api('GET', `/api/challenges?${params}`);
    if (refreshSeq !== _challengeListRefreshSeq) return;
    if (data) { STATE.challenges = data; renderChallengeList(); return; }
  } catch (e) {
    console.warn('Could not load challenges:', e.message);
  }
  if (refreshSeq !== _challengeListRefreshSeq) return;
  if (STATE.challenges.length === 0) STATE.challenges = generateMockChallenges();
  renderChallengeList();
}

function renderChallengeList() {
  const container = document.getElementById('challenge-list');
  const list      = STATE.challenges;
  if (list.length === 0) {
    container.innerHTML = `<div class="empty-state"><div class="empty-icon">🎯</div><p class="empty-text">No open challenges match your filters</p></div>`;
    return;
  }
  container.innerHTML = list.map(_renderChallengeCard).join('');
}

function _renderChallengeCard(c) {
  const name   = c.creator_name   || c.name       || 'Archer';
  const gender = c.creator_gender || c.gender      || '—';
  const age    = c.creator_age    || c.age         || '—';
  const bow    = c.creator_bow_type   || c.bowType  || '—';
  const skill  = c.creator_skill_level || c.skillLevel || '—';
  const dist   = c.distance || '—';
  const msg    = c.invite_message || c.msg || '';
  const date   = parseServerDate(c.created_at || c.createdAt);
  return `
  <div class="challenge-card" onclick="joinChallenge('${c.id}')">
    <div class="ch-card-top">
      <span class="ch-card-name">${escHtml(name)}</span>
      <span class="ch-card-date">${getTimeAgo(date)}</span>
    </div>
    <div class="ch-card-tags">
      <span class="ch-tag dist">${dist}</span>
      <span class="ch-tag">${bow}</span>
      <span class="ch-tag">${skill}</span>
      <span class="ch-tag">${gender}</span>
      <span class="ch-tag">${age}</span>
    </div>
    ${msg ? `<div class="ch-card-msg">"${escHtml(msg)}"</div>` : ''}
    <div class="ch-card-action">
      <button class="btn-join" onclick="event.stopPropagation(); joinChallenge('${c.id}')">Join</button>
    </div>
  </div>`;
}

async function joinChallenge(id) {
  if (!STATE.profile) { showToast('Complete your profile first', 'error'); showScene('settings'); return; }
  try {
    const data = await api('POST', `/api/challenges/${id}/join`);
    if (data?.match_id) {
      startMatch({
        id:         data.challenge_id,
        matchId:    data.match_id,
        name:       data.creator_name || 'Opponent',
        scoring:    data.scoring      || 'total',
        distance:   data.distance     || '30m',
        arrowCount: data.arrow_count  || 18,
        match_type: data.match_type,
      });
      return;
    }
  } catch (e) {
    if (![0, 404].includes(e.status) || !id.startsWith('mock-')) { showToast(e.message || 'Could not join', 'error'); return; }
  }
  if (!id.startsWith('mock-')) { showToast('Could not join. Reconnect and try again.', 'error'); return; }
  const ch = STATE.challenges.find(c => c.id === id) || generateMockOpponent(id);
  startMatch({
    id:         ch.id,        matchId:    ch.matchId,
    name:       ch.creator_name || ch.name || 'Opponent',
    scoring:    ch.scoring   || 'total',
    distance:   ch.distance  || '30m',
    arrowCount: ch.arrow_count || ch.arrowCount || 18,
    match_type: ch.match_type,
    isBot: true,
  });
}

// ── New Challenge ─────────────────────────────────────────────────────────────

function selectChip(btn, group) {
  btn.closest('.chip-group').querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
  btn.classList.add('active');
}

function selectMatchType(btn) {
  document.querySelectorAll('.match-type-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  STATE.currentMatchType = btn.dataset.type;
  updateDeadlineVisibility();
}

function selectScoring(btn) {
  document.querySelectorAll('.toggle-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  STATE.currentScoring = btn.dataset.scoring;
  document.getElementById('scoring-total-opts').classList.toggle('hidden', STATE.currentScoring !== 'total');
  document.getElementById('scoring-sets-opts').classList.toggle('hidden',  STATE.currentScoring !== 'sets');
}

function applyDefaultMatchSettings() {
  const settings = getBotMatchSettings();
  STATE.currentScoring = settings.scoring;
  STATE.arrowCount = settings.arrowCount;

  document.querySelectorAll('.toggle-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.scoring === settings.scoring);
  });
  document.getElementById('scoring-total-opts')?.classList.toggle('hidden', settings.scoring !== 'total');
  document.getElementById('scoring-sets-opts')?.classList.toggle('hidden', settings.scoring !== 'sets');
  const arrowsEl = document.getElementById('arrows-count');
  if (arrowsEl) arrowsEl.textContent = settings.arrowCount;
}

function changeArrows(delta) {
  STATE.arrowCount = Math.max(3, Math.min(36, STATE.arrowCount + delta));
  document.getElementById('arrows-count').textContent = STATE.arrowCount;
}

function updateDeadlineVisibility() {
  document.getElementById('deadline-card').classList.toggle('hidden', STATE.currentMatchType !== 'scheduled');
}

function setupInviteMessageCounter() {
  const ta = document.getElementById('invite-msg');
  if (!ta) return;
  ta.addEventListener('input', () => {
    document.getElementById('msg-chars').textContent = ta.value.length;
  });
}

let _creatingChallenge = false;
async function createChallenge() {
  // A second tap must not create a second challenge.
  if (_creatingChallenge) return;
  const btn = document.getElementById('create-challenge-btn');
  _creatingChallenge = true;
  if (btn) btn.disabled = true;
  try { await _createChallenge(); }
  finally {
    _creatingChallenge = false;
    if (btn) btn.disabled = false;
  }
}

async function _createChallenge() {
  if (!STATE.profile) { showToast('Complete your profile first', 'error'); showScene('settings'); return; }
  const distChip = document.querySelector('#dist-chips .chip.active');
  if (!distChip) { showToast('Select a distance', 'error'); return; }

  const type      = STATE.currentMatchType;
  const scoring   = STATE.currentScoring;
  const isPrivate = document.getElementById('is-private-toggle')?.checked || false;
  const msg       = document.getElementById('invite-msg').value.trim();
  let deadline    = null;

  if (type === 'scheduled') {
    const raw = document.getElementById('challenge-deadline').value;
    if (!raw) { showToast('Set a deadline', 'error'); return; }
    const date = new Date(raw);
    if (!(date.getTime() > Date.now())) { showToast('Deadline must be in the future', 'error'); return; }
    deadline = date.toISOString();
  }

  const payload = {
    match_type:     type,
    scoring,
    distance:       distChip.textContent.trim(),
    arrow_count:    STATE.arrowCount,
    invite_message: msg || null,
    deadline,
    is_private:     isPrivate,
  };

  let challengeId;
  try {
    const data = await api('POST', '/api/challenges', payload);
    if (!data) throw Object.assign(new Error('Could not connect'), { status: 0 });
    challengeId = data.id;
    STATE.myChallenges.unshift(data);
  } catch (error) {
    if (error.status !== 0) { showToast(error.message || 'Could not create challenge', 'error'); return; }
    challengeId = `local-${Date.now()}`;
    STATE.myChallenges.unshift({ id: challengeId, ...payload, is_active: false, is_local: true, created_at: new Date().toISOString() });
    localStorage.setItem('arrowmatch_my_challenges', JSON.stringify(STATE.myChallenges));
    showToast('Saved as a local draft. Reconnect and create it again to share.', 'info');
    showScene('my-challenges');
    return;
  }
  localStorage.setItem('arrowmatch_my_challenges', JSON.stringify(STATE.myChallenges));

  if (isPrivate) {
    copyToClipboard(buildChallengeLink(challengeId));
    showToast('Private link copied to clipboard!', 'success');
    showScene('my-challenges');
  } else if (type === 'live') {
    startMatch({
      id: challengeId, name: 'Waiting for opponent…',
      distance: distChip.textContent.trim(), scoring, arrowCount: STATE.arrowCount,
    }, true);
  } else {
    showScene('my-challenges');
    showToast('Challenge created!', 'success');
  }
}

function buildChallengeLink(id) {
  return `${location.origin}${location.pathname}?c=${id}`;
}

// ── My Challenges ─────────────────────────────────────────────────────────────

let _myChallengesRefreshSeq = 0;

async function refreshMyChallenges() {
  const refreshSeq = ++_myChallengesRefreshSeq;
  const container = document.getElementById('my-challenges-list');
  container.innerHTML = `<div class="empty-state"><span class="spinner"></span></div>`;

  let challenges = [], fromServer = false;
  try {
    const data = await api('GET', '/api/my-challenges');
    fromServer = Array.isArray(data);
    if (fromServer) challenges = [...data, ...STATE.myChallenges.filter(c => c.is_local)];
    else challenges = STATE.myChallenges;
  } catch (e) {
    console.warn('Could not load my challenges:', e.message);
    challenges = STATE.myChallenges;
  }

  // A completion event can trigger a newer refresh while an older request is
  // still in flight. Never let the older response restore a stale card/state.
  if (refreshSeq !== _myChallengesRefreshSeq) return;

  STATE.myChallenges = challenges;
  localStorage.setItem('arrowmatch_my_challenges', JSON.stringify(challenges));

  // Sync active match state from server
  for (const ch of challenges) {
    if (!ch.match_id || ch.rematch_pending) continue;
    const existing = STATE.activeMatches[ch.match_id];
    const updated = {
      ...existing,
      arrowValues:    existing?.arrowValues    || [],
      setArrowValues: existing?.setArrowValues || [],
      setMyScore:     existing?.setMyScore     || 0,
      setOppScore:    existing?.setOppScore    || 0,
      currentSet:     existing?.currentSet     || 1,
      id: ch.match_id, challengeId: ch.id,
      myName:  STATE.profile?.name || 'You', oppName: ch.opponent_name || 'Opponent',
      scoring: ch.scoring, arrowCount: ch.arrow_count || 18, dist: ch.distance,
      matchType: ch.match_type, discipline: ch.discipline || 'target',
      isBot: false, isCreator: ch.is_creator ?? true, complete: false, firstToAct: null,
      challengeKind: 'normal',
      _tiebreakRequired: ch.scoring !== 'sets'
        && (ch.tiebreak_required || existing?._tiebreakRequired || false),
      _tiebreak:         (ch.scoring === 'sets' && ch.tiebreak_required) || existing?._tiebreak || false,
      _tiebreakMatchId:  ch.tiebreak_match_id || existing?._tiebreakMatchId || null,
      firstToAct:         existing?.firstToAct || null,
      _oppSetArrows:      existing?._oppSetArrows || [],
      // Keep transient match flags when this screen refreshes the dashboard.
      // They are needed by the websocket handlers for a match that continues
      // while the user is viewing another screen.
      _opponentJoined:    existing?._opponentJoined    || false,
      _oppSubmitNotified: existing?._oppSubmitNotified || false,
      _bgNotified:        existing?._bgNotified        || false,
      _totalSubmitting:   existing?._totalSubmitting   || false,
      _totalMyScore:      existing?._totalMyScore,
      _tiebreakSubmitted: existing?._tiebreakSubmitted || false,
      _pendingSetNumber:  existing?._pendingSetNumber,
      _pendingTiebreak:   existing?._pendingTiebreak   || false,
    };
    STATE.activeMatches[ch.match_id] = existing ? Object.assign(existing, updated) : updated;
  }

  // Drop waiting entries for challenges that were deleted, expired, or joined.
  if (fromServer) {
    for (const [id, ms] of Object.entries(STATE.activeMatches)) {
      const displayed = STATE.currentScene === 'challenge' && STATE.currentMatchId === id;
      if (!displayed && !challenges.some(c => c.id === id && !c.match_id)) _closeWaitingChallenge(id);
    }
  }

  const serverMatchIds = new Set(challenges.filter(c => c.match_id).map(c => c.match_id));
  for (const [mid, ms] of Object.entries(STATE.activeMatches)) {
    if (!ms.isBot && !ms.complete && ms.id !== ms.challengeId && !serverMatchIds.has(mid)) {
      // The dashboard omits completed matches. Reconcile through the
      // authoritative status endpoint so a missed websocket completion still
      // records history and removes the local Resume entry.
      _fetchAndResolveMatch(mid);
    }
  }
  saveMatchState();
  EventBus.emit(EVENT_TYPES.APP_ACTIVE_MATCHES_CHANGED, {
    activeMatches: STATE.activeMatches, currentMatchId: STATE.currentMatchId,
  });

  container.innerHTML = [..._activeBotMatches(challenges), ...challenges].map(_renderMyChCard).join('')
    || `<div class="empty-state"><div class="empty-icon">◈</div><p class="empty-text">No challenges yet. Create one!</p></div>`;
}

// Bot matches exist only on this device. Show them here, or a user with several
// matches can open only the current one. Do not store them as challenges.
function _activeBotMatches(challenges) {
  return Object.values(STATE.activeMatches)
    .filter(ms => ms.isBot && !ms.complete && !challenges.some(c => c.id === ms.challengeId))
    .map(ms => ({
      id: ms.challengeId, match_id: ms.id, opponent_name: ms.oppName, scoring: ms.scoring,
      distance: ms.dist, arrow_count: ms.arrowCount, match_type: 'bot',
    }));
}

function _renderMyChCard(ch) {
  const scoring  = ch.scoring || 'total';
  const dist     = ch.distance || '—';
  const arrows   = ch.arrow_count;
  const title    = `${dist} · ${scoring === 'sets' ? 'Set System' : (arrows + ' arrows')}`;
  const typeTag  = escHtml(ch.match_type || '—');

  // Rematch pending card
  if (ch.rematch_pending && ch.match_id) {
    const oppName    = escHtml(ch.opponent_name || 'Opponent');
    const matchId    = escHtml(ch.match_id);
    const isProposer = ch.is_creator;
    const actionRow  = isProposer
      ? `<div class="rematch-pending-row">
           <span class="active-match-label">⏳ Waiting for ${oppName} to accept…</span>
           <button class="btn-sm btn-danger" onclick="cancelRematchFromList('${matchId}')">Cancel</button>
         </div>`
      : `<div class="rematch-pending-row">
           <span class="active-match-label">🏹 ${oppName} wants a rematch</span>
           <div class="rematch-pending-actions">
             <button class="btn-sm btn-primary-sm" onclick="acceptRematchFromList('${matchId}')">Accept</button>
             <button class="btn-sm btn-danger"     onclick="declineRematchFromList('${matchId}')">Decline</button>
           </div>
         </div>`;
    return `
    <div class="my-ch-card has-active-match rematch-pending-card">
      <div class="my-ch-header">
        <span class="my-ch-title">Rematch · ${title}</span>
        <span class="my-ch-type">${typeTag}</span>
      </div>
      ${actionRow}
    </div>`;
  }

  let actionRow = '';
  if (ch.match_id) {
    const oppName = escHtml(ch.opponent_name || '');
    const tbLabel = ch.tiebreak_required ? ' 🎯 Tiebreak' : '';
    const matchId = escHtml(ch.match_id);
    actionRow = `
    <div class="active-match-row" onclick="switchToMatch('${matchId}')">
      <span class="active-match-label">vs ${oppName}${tbLabel}</span>
      <button class="active-match-resume" onclick="switchToMatch('${matchId}');event.stopPropagation()">Resume →</button>
    </div>`;
  } else if (ch.is_active) {
    actionRow = `
    <div class="active-match-row waiting-row" onclick="openWaitingChallenge('${ch.id}')">
      <span class="active-match-label"><span class="spinner"></span> Waiting for opponent…</span>
      <button class="active-match-resume" onclick="openWaitingChallenge('${ch.id}');event.stopPropagation()">Open →</button>
    </div>`;
  }

  const actions = `
    <div class="my-ch-actions">
      ${ch.is_private && !ch.is_local ? `<button class="btn-sm btn-copy" onclick="copyPrivateLink('${ch.id}')">Copy Link</button>` : ''}
      <button class="btn-sm btn-danger" onclick="deleteChallenge('${ch.id}')">Delete</button>
    </div>`;

  return `
  <div class="my-ch-card${ch.match_id ? ' has-active-match' : ''}">
    <div class="my-ch-header">
      <span class="my-ch-title">${title}</span>
      <span class="my-ch-type">${typeTag}</span>
    </div>
    ${actionRow}
    ${!ch.match_id ? actions : ''}
  </div>`;
}

async function acceptRematchFromList(rematchMatchId) {
  try {
    const data = await api('POST', `/api/matches/${rematchMatchId}/rematch/accept`);
    if (data?.new_match_id) {
      const prev = STATE.pendingRematches[rematchMatchId] || STATE.lastCompletedMatch || {};
      delete STATE.pendingRematches[rematchMatchId];
      _launchRematchMatch({
        new_match_id: data.new_match_id,
        new_challenge_id: data.new_challenge_id,
        opponent_name: data.opponent_name || prev.oppName || 'Opponent',
        scoring:    data.scoring       || prev.scoring || 'total',
        distance:   data.distance      || prev.dist    || '30m',
        arrow_count: data.arrow_count   || prev.arrowCount || 18,
        match_type: data.match_type    || 'live',
      }, prev);
    }
  } catch (e) {
    showToast(e.message || 'Could not accept rematch', 'error');
  }
}

async function declineRematchFromList(rematchMatchId) {
  try {
    const data = await api('POST', `/api/matches/${rematchMatchId}/rematch/decline`);
    if (!data) throw new Error('Could not decline rematch');
    showToast('Rematch declined', 'info');
    refreshMyChallenges();
  } catch (e) {
    showToast(e.message || 'Could not decline rematch', 'error');
  }
}

async function cancelRematchFromList(rematchMatchId) {
  try {
    const data = await api('POST', `/api/matches/${rematchMatchId}/rematch/cancel`);
    if (!data) throw new Error('Could not cancel rematch');
    delete STATE.pendingRematches[rematchMatchId];
    if (STATE.lastCompletedMatch?._rematchMatchId === rematchMatchId) {
      delete STATE.lastCompletedMatch._rematchMatchId;
    }
    EventBus.emit(EVENT_TYPES.APP_REMATCH_PENDING_CANCEL, {});
    showToast('Rematch cancelled', 'info');
    refreshMyChallenges();
  } catch (e) {
    showToast(e.message || 'Could not cancel rematch', 'error');
    refreshMyChallenges();
  }
}

function openWaitingChallenge(challengeId) {
  const ch = STATE.myChallenges.find(c => c.id === challengeId);
  if (!ch) return;
  const existingMs = Object.values(STATE.activeMatches).find(
    ms => !ms.complete && (ms.challengeId === challengeId || ms.id === challengeId)
  );
  if (!existingMs) {
    startMatch({
      id: challengeId, name: 'Waiting for opponent…',
      distance: ch.distance || '30m', scoring: ch.scoring || 'total',
      arrowCount: ch.arrow_count || 18, match_type: ch.match_type,
    }, true);
  } else {
    switchToMatch(existingMs.id);
  }
}

async function deleteChallenge(id) {
  try {
    if (!STATE.myChallenges.some(ch => ch.id === id && ch.is_local)) await api('DELETE', `/api/challenges/${id}`);
    STATE.myChallenges = STATE.myChallenges.filter(c => c.id !== id);
    localStorage.setItem('arrowmatch_my_challenges', JSON.stringify(STATE.myChallenges));
    _closeWaitingChallenge(id);
    showToast('Challenge deleted', 'info');
    refreshMyChallenges();
  } catch (e) {
    showToast(e.message || 'Delete failed', 'error');
  }
}

function copyPrivateLink(id) {
  copyToClipboard(buildChallengeLink(id));
  showToast('Link copied!', 'success');
}

// ── Invite link handler ───────────────────────────────────────────────────────

// Remove a used invite from the address. A reload must not open it again.
function _clearInviteParam() {
  const params = new URLSearchParams(location.search);
  params.delete('c');
  const query = params.toString();
  window.history.replaceState(window.history.state, '', `${location.pathname}${query ? `?${query}` : ''}`);
}

async function handleChallengeLink(code) {
  if (!STATE.profile) { showScene('settings'); showToast('Complete your profile to join this challenge.', 'info'); return; }
  showToast('Opening challenge…', 'info');
  showUI();
  try {
    const ch = await api('GET', `/api/challenges/${code}`);
    if (ch) {
      const joinedMatch = Object.values(STATE.activeMatches).find(ms => ms.challengeId === ch.id && ms.id !== ch.id);
      if (joinedMatch) { _clearInviteParam(); switchToMatch(joinedMatch.id); return; }
      if (ch.creator_id === STATE.userId) {
        _clearInviteParam();
        showToast('This is your own challenge — you cannot join it as an opponent', 'error');
        showScene('my-challenges');
        return;
      }
      if (ch.is_active !== false) {
        try {
          const joined = await api('POST', `/api/challenges/${ch.id}/join`);
          if (joined?.match_id) {
            _clearInviteParam();
            startMatch({
              id:         joined.challenge_id,   matchId:    joined.match_id,
              name:       joined.creator_name || ch.creator_name || 'Challenger',
              scoring:    joined.scoring      || ch.scoring      || 'total',
              distance:   joined.distance     || ch.distance     || '30m',
              arrowCount: joined.arrow_count  || ch.arrow_count  || 18,
              match_type: joined.match_type   || ch.match_type,
            });
            return;
          }
        } catch (joinErr) {
          if (joinErr?.status > 0) {
            if (joinErr.status === 400) _clearInviteParam();
            showToast(joinErr.message || 'Cannot join this challenge', 'error');
            showScene('list-challenge');
            return;
          }
        }
      } else _clearInviteParam();
    }
    showToast('Challenge is unavailable. Reconnect or ask for a new link.', 'error');
    showScene('list-challenge');
  } catch (error) {
    if (error.status === 404) _clearInviteParam();
    showToast(error.message || 'Could not open challenge', 'error');
    showScene('list-challenge');
  }
}

// ── Filters ───────────────────────────────────────────────────────────────────

function toggleFilter(btn) {
  const filter = btn.dataset.filter;
  const val    = btn.dataset.val;
  btn.classList.toggle('active');
  const key = { skill: 'skill', gender: 'gender', bow: 'bow', dist: 'dist' }[filter];
  if (!key) return;
  if (btn.classList.contains('active')) {
    if (!STATE.filters[key].includes(val)) STATE.filters[key].push(val);
  } else {
    STATE.filters[key] = STATE.filters[key].filter(v => v !== val);
  }
  updateFilterBadge();
  refreshChallengeList();
}

function setCountryFilter(country) {
  STATE.filters.country = country;
  updateFilterBadge();
  refreshChallengeList();
}

function updateFilterBadge() {
  const allSelected =
    STATE.filters.skill.length  === 3 &&
    STATE.filters.gender.length === 2 &&
    STATE.filters.bow.length    === 3 &&
    STATE.filters.dist.length   === 7 &&
    !STATE.filters.country;
  document.getElementById('filter-badge').textContent = allSelected ? 'All' : 'Active';
}

function _challengePassesFilters(ch) {
  const f = STATE.filters;
  if (f.skill.length  && !f.skill.includes(ch.creator_skill_level))  return false;
  if (f.gender.length && !f.gender.includes(ch.creator_gender))       return false;
  if (f.bow.length    && !f.bow.includes(ch.creator_bow_type))        return false;
  if (f.dist.length   && !f.dist.includes(ch.distance))               return false;
  if (f.country       && ch.creator_country !== f.country)            return false;
  return true;
}
