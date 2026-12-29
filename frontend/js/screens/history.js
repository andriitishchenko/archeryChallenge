// =============================================
// ARROWMATCH — History Screen
// Stats, achievements, match history list.
// Depends on: core/state.js, core/api.js, core/utils.js
// =============================================

function saveToHistory(ms) {
  const entry = {
    id:       `h-${Date.now()}`,
    myName:   ms.myName  || STATE.profile?.name || 'You',
    oppName:  ms.oppName || 'Opponent',
    dist:     ms.dist,
    scoring:  ms.scoring,
    arrowCount: ms.arrowCount ?? null,
    isBot:    ms.isBot === true,
    myScore:  ms.myFinalScore  || 0,
    oppScore: ms.oppFinalScore || 0,
    result:   ms.result || ((ms.myFinalScore || 0) > (ms.oppFinalScore || 0) ? 'win'
            : (ms.myFinalScore || 0) < (ms.oppFinalScore || 0) ? 'loss' : 'draw'),
    date:     new Date().toISOString(),
  };
  STATE.history.unshift(entry);
  if (STATE.history.length > 100) STATE.history.pop();
  localStorage.setItem('arrowmatch_history', JSON.stringify(STATE.history));
}

let _historyRefreshSeq = 0;
EventBus.on(EVENT_TYPES.APP_SESSION_CLEARED, () => { _historyRefreshSeq++; });
async function refreshHistory() {
  // A session change increases the sequence. The user ID is not enough: an offline
  // guest gets a server ID during the first successful request.
  const seq = ++_historyRefreshSeq;
  let serverAchievements = null;
  let serverRanking = null;
  try {
    const [histData, achData, rankingData] = await Promise.all([
      api('GET', '/api/history?limit=30'),
      api('GET', '/api/achievements'),
      api('GET', '/api/ranking/me'),
    ]);
    if (seq !== _historyRefreshSeq) return;
    if (histData) {
      // Bot matches exist only on this device.
      const botMatches = STATE.history.filter(h => h.isBot);
      const serverMatches = histData.map(h => ({
        id:              h.match_id,
        myName:          STATE.profile?.name || 'You',
        oppName:         h.opponent_name,
        dist:            h.distance,
        scoring:         h.scoring,
        arrowCount:      h.arrow_count ?? null,
        myScore:         h.my_score || 0,
        oppScore:        h.opponent_score || 0,
        tbMyArrow:       h.tiebreak_my_arrow  ?? null,
        tbOppArrow:      h.tiebreak_opp_arrow ?? null,
        result:          h.result,
        date:            h.date,
      }));
      STATE.history = [...serverMatches, ...botMatches]
        .sort((a, b) => parseServerDate(b.date) - parseServerDate(a.date)).slice(0, 100);
      localStorage.setItem('arrowmatch_history', JSON.stringify(STATE.history));
    }
    if (achData) serverAchievements = achData;
    if (rankingData) serverRanking = rankingData;
  } catch {}
  if (seq !== _historyRefreshSeq) return;

  renderStats(serverRanking);
  renderAchievements(serverAchievements);
  renderHistoryList();
}

function renderStats(serverRanking = null) {
  const avgScore = serverRanking?.avg_score || 0;
  const wins = serverRanking?.wins || 0;
  const rating = serverRanking?.rating || 0;
  document.getElementById('stat-avg').textContent  = serverRanking?.matches_played ? avgScore : '—';
  document.getElementById('stat-wins').textContent = wins;
  document.getElementById('stat-rank').textContent = rating;
}

function renderAchievements(serverBadges = null) {
  let badges;
  if (serverBadges && Array.isArray(serverBadges)) {
    badges = serverBadges.map(b => ({ icon: b.icon, label: b.label, earned: b.earned }));
  } else {
    const total = STATE.history.length;
    let streak = 0;
    let maxStreak = 0;
    for (const h of STATE.history) {
      if (h.result === 'win') {
        streak++;
        maxStreak = Math.max(maxStreak, streak);
      } else {
        streak = 0;
      }
    }
    badges = [
      { icon: '🔥', label: '5 Win Streak',  earned: maxStreak >= 5   },
      { icon: '⚡', label: '10 Win Streak', earned: maxStreak >= 10  },
      { icon: '👑', label: '25 Win Streak', earned: maxStreak >= 25  },
      { icon: '🎯', label: '10 Matches',    earned: total  >= 10  },
      { icon: '🏹', label: '50 Matches',    earned: total  >= 50  },
      { icon: '🌟', label: '100 Matches',   earned: total  >= 100 },
    ];
  }
  document.getElementById('achievements-grid').innerHTML = badges.map(b => `
    <div class="achievement-badge ${b.earned ? 'earned' : ''}">
      <span class="badge-icon">${b.icon}</span>
      <span class="badge-label">${b.label}</span>
    </div>`).join('');
}

function renderHistoryList() {
  const container = document.getElementById('history-list');
  if (STATE.history.length === 0) {
    container.innerHTML = '<div class="empty-state"><div class="empty-icon">◷</div><p class="empty-text">No matches played yet</p></div>';
    return;
  }
  const icons = { win: '✓', loss: '✗', draw: '=' };
  container.innerHTML = STATE.history.slice(0, 30).map(h => {
    const myName   = escHtml(h.myName  || STATE.profile?.name || 'You');
    const oppName  = escHtml(h.oppName || 'Opponent');
    const scoring  = h.scoring === 'sets' ? 'Sets' : 'Total';
    const scoreStr = h.tbMyArrow != null
      ? `${h.myScore} – ${h.oppScore} · 🎯 ${h.tbMyArrow} vs ${h.tbOppArrow}`
      : `${h.myScore} – ${h.oppScore}`;
    const icon     = icons[h.result] || '?';
    return `
    <div class="history-item ${h.result}">
      <div class="hi-result-icon ${h.result}">${icon}</div>
      <div class="hi-info">
        <div class="hi-matchup">${myName} <span class="hi-vs">vs</span> ${oppName}</div>
        <div class="hi-score-line">${scoreStr}</div>
        <div class="hi-meta">${h.dist || '—'} · ${scoring} · ${formatDate(parseServerDate(h.date))}</div>
      </div>
      <div class="hi-result-label ${h.result}">${h.result.toUpperCase()}</div>
    </div>`;
  }).join('');
}
