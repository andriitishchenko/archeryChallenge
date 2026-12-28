// =============================================
// ARROWMATCH — Global State & Config
// Loaded first. Components READ from STATE; only dedicated managers WRITE to it.
// Mutations that affect other modules always go through EventBus.emit().
// =============================================

// ── Config ────────────────────────────────────────────────────────────────────
const API_BASE = '';  // same-origin
const WS_BASE  = (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host;

// ── Application state ─────────────────────────────────────────────────────────
const STATE = {
  userId:       null,
  accessToken:  null,
  refreshToken: null,
  user:         null,   // { email, isGuest }
  profile:      null,   // { name, gender, age, bowType, skillLevel, country }
  currentScene: 'entry',
  activeChallengeId: null,
  currentMatchType:  'live',
  currentScoring:    'total',
  arrowCount:        18,
  // Multi-match: { [matchId]: matchState }
  activeMatches:  {},
  currentMatchId: null,
  challenges:     [],
  myChallenges:   [],
  history:            [],
  lastCompletedMatch: null,   // preserved after match ends so rematch flow can reference it
  completedMatches:   {},     // completed match snapshots keyed by match id
  pendingRematches:   {},     // rematch id → completed-match snapshot/metadata
  completionMatchId:  null,   // match whose completion overlay is currently visible
  filters: {
    skill:   ['Beginner', 'Skilled', 'Master'],
    gender:  ['Male', 'Female'],
    bow:     ['Recurve', 'Compound', 'Barebow'],
    dist:    ['18m', '25m', '30m', '50m', '60m', '70m', '90m'],
    country: ''
  }
};

// Convenience accessor — STATE.matchState ↔ activeMatches[currentMatchId]
Object.defineProperty(STATE, 'matchState', {
  get() { return STATE.activeMatches[STATE.currentMatchId] ?? null; },
  set(v) {
    if (v && v.id) {
      STATE.activeMatches[v.id] = v;
      STATE.currentMatchId = v.id;
    }
  }
});

// ── Score-input globals ───────────────────────────────────────────────────────
// Owned by match/score-input.js; declared here so all modules share the same ref.
let activeArrowIndex = 0;
let arrowValues      = [];

// ── Input stage ───────────────────────────────────────────────────────────────

// One stage accepts one series: the base series, one set, or one shoot-off round.
function _inputStage(ms) {
  if (ms.scoring === 'sets') return ms._tiebreak ? `shoot-off-${ms._tiebreakRound ?? 1}` : `set-${ms.currentSet || 1}`;
  return ms._tiebreakRequired ? `shoot-off-${ms._tiebreakRound ?? 1}` : 'series';
}

// Arrows belong to the stage in which they were shot. Drop them when it ends,
// so that they cannot be submitted in a later stage.
function _syncInputStage(ms) {
  const stage = _inputStage(ms);
  const previous = ms._inputStage;
  ms._inputStage = stage;
  if (previous === undefined || previous === stage) return false;
  ms.setArrowValues = [];
  ms._tiebreakInput = [];
  delete ms._unsentStage;
  ms._inputRejected = false;
  ms._submitRetries = 0;
  // A status request that started in the previous stage is out of date.
  ms._statusRequestSeq = (ms._statusRequestSeq || 0) + 1;
  return true;
}

// The server stored the input of this stage. Do not send it again.
function _markAccepted(ms, stage) {
  if (ms._unsentStage === stage) delete ms._unsentStage;
  ms._statusRequestSeq = (ms._statusRequestSeq || 0) + 1;
}
