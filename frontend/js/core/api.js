// =============================================
// ARROWMATCH — API Layer
// Central fetch helper, token management.
// Depends on: core/state.js
// =============================================

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function _redactForConsole(value) {
  if (Array.isArray(value)) return value.map(_redactForConsole);
  if (!value || typeof value !== 'object') return value;

  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const sensitive = /token|password|secret|authorization/i.test(key);
    return [key, sensitive ? '[redacted]' : _redactForConsole(item)];
  }));
}

function _logApiRequest(method, path, body, headers, retry = false) {
  console.info('[API →] request', {
    method,
    url: `${API_BASE}${path}`,
    retry,
    headers: _redactForConsole(headers),
    body: _redactForConsole(body),
  });
}

/**
 * Central API helper.
 * Handles auth headers, token refresh on 401, and JSON parsing.
 * Read requests can use cached state on network failure. Mutations report failure.
 */
async function api(method, path, body = null, { skipAuth = false, allowOffline = false } = {}) {
  const readOnly = ['GET', 'HEAD'].includes(method.toUpperCase());
  // An offline guest has no token. Get one first. Without it the server would answer
  // 401, and the app would treat the local session as invalid.
  if (!skipAuth && typeof _isLocalGuest === 'function' && _isLocalGuest() && !await _connectLocalGuest()) {
    if (readOnly || allowOffline) return null;
    throw new ApiError('Could not connect. Try again.', 0);
  }
  const sessionId = STATE.userId;
  const sessionIsCurrent = () => skipAuth || STATE.userId === sessionId;
  const hasBody = body !== null && body !== undefined;
  const headers = {};
  if (!skipAuth && STATE.accessToken) {
    headers['Authorization'] = `Bearer ${STATE.accessToken}`;
  }
  if (hasBody) headers['Content-Type'] = 'application/json';

  // Build fetch options — never send a body on GET/HEAD/DELETE
  const bodyless = ['GET', 'HEAD', 'DELETE'].includes(method.toUpperCase());
  const fetchOpts = (overrideHeaders) => ({
    method,
    headers: overrideHeaders || headers,
    body: (!bodyless && hasBody) ? JSON.stringify(body) : undefined,
  });
  const sendRequest = (requestHeaders, retry = false) => {
    _logApiRequest(method, path, body, requestHeaders, retry);
    return fetch(`${API_BASE}${path}`, fetchOpts(requestHeaders));
  };

  let resp;
  try {
    resp = await sendRequest(headers);
  } catch (err) {
    if (!sessionIsCurrent()) throw new ApiError('Session changed. Try again.', 409);
    console.warn('[API ×] request failed', { method, path, error: err.message });
    if (readOnly || allowOffline) return null;
    throw new ApiError('Could not connect. Try again.', 0);
  }
  if (!sessionIsCurrent()) throw new ApiError('Session changed. Try again.', 409);

  // 401 → attempt token refresh once
  if (resp.status === 401 && STATE.refreshToken && !skipAuth) {
    const refreshed = await _tryRefresh();
    if (!sessionIsCurrent()) throw new ApiError('Session changed. Try again.', 409);
    if (refreshed === true) {
      const retryHeaders = { ...headers, 'Authorization': `Bearer ${STATE.accessToken}` };
      try { resp = await sendRequest(retryHeaders, true); }
      catch {
        if (!sessionIsCurrent()) throw new ApiError('Session changed. Try again.', 409);
        if (readOnly || allowOffline) return null;
        throw new ApiError('Could not connect. Try again.', 0);
      }
    } else if (refreshed === false) {
      _clearSession();
      showScene('entry');
      showToast('Session expired. Please sign in again.', 'error');
      throw new ApiError('Session expired. Please sign in again.', 401);
    } else {
      if (readOnly || allowOffline) return null;
      throw new ApiError('Could not refresh the session. Try again.', 0);
    }
  }
  if (!sessionIsCurrent()) throw new ApiError('Session changed. Try again.', 409);

  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    try { detail = (await resp.json()).detail || detail; } catch {}
    if (Array.isArray(detail)) detail = detail.map(item => item.msg || 'Invalid input').join('; ');
    throw new ApiError(detail, resp.status);
  }

  if (resp.status === 204) return null;
  const data = await resp.json();
  if (!sessionIsCurrent()) throw new ApiError('Session changed. Try again.', 409);
  return data;
}

let _refreshPromise = null;
async function _tryRefresh() {
  if (_refreshPromise) return _refreshPromise;
  const identity = STATE.userId, refresh = STATE.refreshToken;
  if (!refresh) return false;
  const work = (async () => {
    try {
      const data = await api('POST', '/api/auth/refresh', { refresh_token: refresh }, { skipAuth: true });
      if (STATE.userId !== identity || STATE.refreshToken !== refresh) return null;
      if (!data) return null;
      _storeTokens(data.access_token, data.refresh_token);
      WS.reconnect();
      return true;
    } catch (error) {
      if (STATE.userId !== identity || STATE.refreshToken !== refresh) return null;
      return error.status === 401 || error.status === 404 ? false : null;
    }
  })();
  _refreshPromise = work;
  try { return await work; } finally { if (_refreshPromise === work) _refreshPromise = null; }
}

function _storeTokens(access, refresh) {
  STATE.accessToken  = access;
  STATE.refreshToken = refresh;
  localStorage.setItem('arrowmatch_access_token', access);
  if (refresh) localStorage.setItem('arrowmatch_refresh_token', refresh);
}

function _clearSession() {
  _refreshPromise = null;
  WS.disconnect();
  STATE.userId       = null;
  STATE.accessToken  = null;
  STATE.refreshToken = null;
  STATE.user         = null;
  STATE.profile      = null;
  STATE.activeMatches = {};
  STATE.currentMatchId = null;
  STATE.activeChallengeId = null;
  STATE.challenges = [];
  STATE.myChallenges = [];
  STATE.history = [];
  STATE.completedMatches = {};
  STATE.pendingRematches = {};
  STATE.lastCompletedMatch = null;
  STATE.completionMatchId = null;
  arrowValues = [];
  activeArrowIndex = 0;
  for (const key of ['access_token', 'refresh_token', 'userid', 'user', 'profile', 'active_matches', 'my_challenges', 'history', 'match_state'])
    localStorage.removeItem(`arrowmatch_${key}`);
  if (typeof EventBus !== 'undefined' && typeof EVENT_TYPES !== 'undefined')
    EventBus.emit(EVENT_TYPES.APP_SESSION_CLEARED, {});
}
