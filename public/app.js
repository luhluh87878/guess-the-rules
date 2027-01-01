import { RULES, getRuleById } from '/shared/rules.js';

const $ = id => document.getElementById(id);

const state = {
  ws: null,
  clientId: sessionStorage.getItem('gtr_clientId') || null,
  roomId: sessionStorage.getItem('gtr_roomId') || null,
  idToken: null,
  user: null,
  room: null,
  serverOffsetMs: 0,
  activeOpTab: 'add',
  singleSearch: '',
  activeSlotIdx: 0,
  fullDraftLocal: [null, null, null, null, null],
  histPage: 'A',
  histRoundA: 1,
  histRoundB: 1,
  firebaseAuth: null
};

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3500);
}

function showView(name) {
  for (const v of ['lobby', 'waiting', 'game', 'ended']) {
    $(`view-${v}`).classList.toggle('hidden', v !== name);
  }
}

function send(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showToast('連線中，請稍候再試');
    return;
  }
  state.ws.send(JSON.stringify(payload));
}

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}`);
  state.ws = ws;

  ws.onopen = () => {
    const nick = $('input-nickname').value.trim() || localStorage.getItem('gtr_nick') || '玩家';
    ws.send(
      JSON.stringify({
        type: 'hello',
        clientId: state.clientId,
        roomId: state.roomId,
        name: nick,
        idToken: state.idToken
      })
    );
  };

  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.serverNow) {
      state.serverOffsetMs = msg.serverNow - Date.now();
    }

    switch (msg.type) {
      case 'identity':
        state.clientId = msg.clientId;
        sessionStorage.setItem('gtr_clientId', msg.clientId);
        break;

      case 'room_state':
        state.room = msg.room;
        state.roomId = msg.room.id;
        sessionStorage.setItem('gtr_roomId', msg.room.id);
        if (msg.room.me?.fullDraft) {
          state.fullDraftLocal = [...msg.room.me.fullDraft];
        }
        if (msg.room.rounds.length > 0) {
          const latest = msg.room.rounds[msg.room.rounds.length - 1].roundNumber;
          if (state.histRoundA < latest) state.histRoundA = latest;
          if (state.histRoundB < latest) state.histRoundB = latest;
        }
        renderRoom();
        break;

      case 'left_room':
        state.room = null;
        state.roomId = null;
        sessionStorage.removeItem('gtr_roomId');
        showView('lobby');
        refreshRooms();
        break;

      case 'error':
        showToast(msg.message);
        break;
    }
  };

  ws.onclose = () => {
    setTimeout(connectWs, 1500);
  };
}

async function initFirebaseClient() {
  try {
    const res = await fetch('/api/config');
    const cfg = await res.json();
    if (!cfg.firebase) return;

    const { initializeApp } = await import('https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js');
    const {
      getAuth,
      GoogleAuthProvider,
      signInWithPopup,
      signOut,
      onAuthStateChanged
    } = await import('https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js');

    const app = initializeApp(cfg.firebase);
    const auth = getAuth(app);
    state.firebaseAuth = { auth, GoogleAuthProvider, signInWithPopup, signOut };

    onAuthStateChanged(auth, async user => {
      if (user) {
        state.user = user;
        state.idToken = await user.getIdToken();
        $('user-display').textContent = user.displayName || user.email;
        $('btn-google-signin').classList.add('hidden');
        $('btn-signout').classList.remove('hidden');
        if (!$('input-nickname').value) {
          $('input-nickname').value = user.displayName || '';
        }
        loadUserStats();
        if (state.ws?.readyState === WebSocket.OPEN) {
          send({ type: 'hello', clientId: state.clientId, name: $('input-nickname').value, idToken: state.idToken });
        }
      } else {
        state.user = null;
        state.idToken = null;
        $('user-display').textContent = '訪客';
        $('btn-google-signin').classList.remove('hidden');
        $('btn-signout').classList.add('hidden');
        renderStats(null);
      }
    });
  } catch (err) {
    console.warn('Firebase client init skipped:', err);
  }
}

async function loadUserStats() {
  if (!state.idToken) return;
  try {
    const res = await fetch('/api/stats', {
      headers: { Authorization: `Bearer ${state.idToken}` }
    });
    if (res.ok) {
      const data = await res.json();
      renderStats(data.stats);
    }
  } catch {
    // ignore
  }
}

function renderStats(stats) {
  if (!stats) {
    $('stat-avg-crack').textContent = '--';
    $('stat-win-rate').textContent = '--';
    $('stat-hit-rate').textContent = '--';
    $('stats-hint').textContent = '登入 Google 帳號即可永久保存雲端統計數據。';
    return;
  }
  $('stat-avg-crack').textContent = stats.avgCrackRounds !== null ? `${stats.avgCrackRounds} 輪` : '--';
  $('stat-win-rate').textContent = stats.winRate !== null ? `${stats.winRate}%` : '--';
  $('stat-hit-rate').textContent = stats.avgHitRate !== null ? `${stats.avgHitRate}%` : '--';
  $('stats-hint').textContent = `已累積 ${stats.gamesPlayed} 場正式對局（勝場 ${stats.gamesWon}）`;
}

async function refreshRooms() {
  try {
    const res = await fetch('/api/rooms');
    const data = await res.json();
    const listEl = $('public-rooms-list');
    if (!data.rooms || data.rooms.length === 0) {
      listEl.innerHTML = '<p class="muted small">目前沒有可加入或觀戰的房間</p>';
      return;
    }
    listEl.innerHTML = '';
    for (const r of data.rooms) {
      const row = document.createElement('div');
      row.className = 'room-row';
      const label = r.mode === 'public' ? '公開配對' : '私人對局';
      const statusTxt = r.status === 'waiting' ? '等待中' : `進行中 (第 ${r.roundNumber} 輪)`;
      row.innerHTML = `
        <div>
          <strong>${label}</strong> <span class="muted small">${statusTxt}</span>
          <div class="muted small">玩家 ${r.playerCount}/6 · 觀戰 ${r.spectatorCount}</div>
        </div>
      `;
      const btn = document.createElement('button');
      btn.className = 'btn btn-secondary btn-sm';
      btn.textContent = r.status === 'waiting' ? '加入' : '觀戰';
      btn.onclick = () => {
        if (r.status === 'waiting') {
          send({ type: 'join_public' });
        } else {
          send({ type: 'join_spectator', roomId: r.id });
        }
      };
      row.appendChild(btn);
      listEl.appendChild(row);
    }
  } catch {
    // ignore
  }
}

function renderRoom() {
  const room = state.room;
  if (!room) {
    showView('lobby');
    return;
  }

  if (room.status === 'waiting') {
    showView('waiting');
    renderWaitingRoom(room);
  } else if (room.status === 'playing') {
    showView('game');
    renderGameView(room);
  } else if (room.status === 'ended') {
    showView('ended');
    renderEndedView(room);
  }
}

function renderWaitingRoom(room) {
  const modeNames = { public: '公開配對', private: '私人房間', solo: '單人測試模式' };
  $('waiting-mode-label').textContent = `模式：${modeNames[room.mode] || room.mode} · 初始數值範圍：${room.minInitial} 至 ${room.maxInitial}`;

  if (room.code) {
    $('waiting-code-pill').classList.remove('hidden');
    $('waiting-code').textContent = room.code;
  } else {
    $('waiting-code-pill').classList.add('hidden');
  }

  const isHost = room.hostId === state.clientId;
  $('host-controls').classList.toggle('hidden', !isHost);
  $('range-settings').classList.toggle('hidden', room.mode === 'public');
  $('btn-start-game').classList.toggle('hidden', !isHost);

  if (isHost) {
    $('input-min-initial').value = room.minInitial;
    $('input-max-initial').value = room.maxInitial;
  }

  const me = room.players.find(p => p.id === state.clientId);
  $('btn-toggle-ready').classList.toggle('hidden', isHost || !me);
  if (me) {
    $('btn-toggle-ready').textContent = me.ready ? '取消準備' : '準備';
  }

  const listEl = $('waiting-players');
  listEl.innerHTML = '';
  for (const p of room.players) {
    const card = document.createElement('div');
    card.className = 'waiting-player-card';
    const roleTag = p.id === room.hostId ? '房主' : p.isAi ? 'AI' : p.ready ? '已準備' : '未準備';
    card.innerHTML = `
      <div>
        <strong>${escapeHtml(p.name)}</strong>
        <div class="muted small">${roleTag}</div>
      </div>
    `;
    if (isHost && p.id !== state.clientId) {
      const kickBtn = document.createElement('button');
      kickBtn.className = 'btn btn-ghost btn-sm';
      kickBtn.textContent = '踢除';
      kickBtn.onclick = () => send({ type: 'kick_player', targetId: p.id });
      card.appendChild(kickBtn);
    }
    listEl.appendChild(card);
  }
}

function renderGameView(room) {
  const isSpectator = room.role === 'spectator';
  $('player-controls-col').classList.toggle('hidden', isSpectator);
  $('tab-hist-b').classList.toggle('hidden', isSpectator);
  $('btn-forfeit').classList.toggle('hidden', isSpectator);
  $('role-badge').textContent = isSpectator ? '觀戰中' : '參賽中';

  $('hud-initial').textContent = room.initialValue;
  $('hud-round').textContent = `第 ${room.roundNumber} 輪`;
  const latestRound = room.rounds[room.rounds.length - 1];
  $('hud-latest-result').textContent = latestRound ? latestRound.result.display : '尚未結算';
  $('spectator-count-label').textContent = `觀戰者：${room.spectatorCount}`;

  // Player order strip
  const orderEl = $('player-order-strip');
  orderEl.innerHTML = '';
  room.playerOrder.forEach((pid, idx) => {
    const p = room.players.find(x => x.id === pid);
    if (!p) return;
    const chip = document.createElement('span');
    chip.className = `order-chip ${!p.online && !p.isAi ? 'offline' : ''}`;
    chip.textContent = `${idx + 1}. ${p.name}${p.forfeited ? ' (已退出)' : !p.online && !p.isAi ? ' (離線)' : ''}`;
    orderEl.appendChild(chip);
  });

  if (!isSpectator && room.me) {
    const sg = room.me.singleGuess ? getRuleById(room.me.singleGuess)?.label : null;
    $('my-single-badge').textContent = sg ? `已選擇：${sg}` : '尚未選擇（視為不猜）';
    $('full-round-status').textContent = room.me.fullSubmittedThisRound ? '本輪已提交（可隨時修改）' : '尚未提交';
    renderSingleRuleGrid();
    renderFullSlots();
  }

  renderHistoryA();
  if (!isSpectator) {
    renderHistoryB();
  }
}

function renderSingleRuleGrid() {
  const grid = $('single-rule-grid');
  const q = state.singleSearch.trim().toLowerCase();
  const filtered = RULES.filter(r => {
    if (q) return r.searchTokens.includes(q);
    return r.op === state.activeOpTab;
  });

  const currentGuess = state.room?.me?.singleGuess || null;
  grid.innerHTML = '';
  for (const r of filtered) {
    const btn = document.createElement('button');
    btn.className = `rule-btn ${currentGuess === r.id ? 'selected' : ''}`;
    btn.textContent = r.label;
    btn.onclick = () => send({ type: 'submit_single', ruleId: r.id });
    grid.appendChild(btn);
  }
}

function renderFullSlots() {
  const container = $('full-slots');
  container.innerHTML = '';

  state.fullDraftLocal.forEach((ruleId, idx) => {
    const rule = ruleId ? getRuleById(ruleId) : null;
    const box = document.createElement('div');
    box.className = `slot-box ${state.activeSlotIdx === idx ? 'active' : ''} ${rule ? 'filled' : ''}`;
    box.draggable = true;
    box.onclick = () => {
      state.activeSlotIdx = idx;
      renderFullSlots();
    };

    box.ondragstart = e => {
      e.dataTransfer.setData('text/plain', String(idx));
    };
    box.ondragover = e => e.preventDefault();
    box.ondrop = e => {
      e.preventDefault();
      const fromIdx = Number(e.dataTransfer.getData('text/plain'));
      if (!Number.isNaN(fromIdx) && fromIdx !== idx) {
        const copy = [...state.fullDraftLocal];
        [copy[fromIdx], copy[idx]] = [copy[idx], copy[fromIdx]];
        state.fullDraftLocal = copy;
        renderFullSlots();
      }
    };

    const idxEl = document.createElement('span');
    idxEl.className = 'slot-index';
    idxEl.textContent = `順序 ${idx + 1}`;

    const valEl = document.createElement('span');
    valEl.className = 'slot-val';
    valEl.textContent = rule ? rule.label : '空';

    const actions = document.createElement('div');
    actions.className = 'slot-actions';

    if (idx > 0) {
      const up = document.createElement('button');
      up.className = 'slot-mini-btn';
      up.textContent = '◀';
      up.title = '往前移';
      up.onclick = e => {
        e.stopPropagation();
        [state.fullDraftLocal[idx - 1], state.fullDraftLocal[idx]] = [state.fullDraftLocal[idx], state.fullDraftLocal[idx - 1]];
        renderFullSlots();
      };
      actions.appendChild(up);
    }

    const clr = document.createElement('button');
    clr.className = 'slot-mini-btn';
    clr.textContent = '×';
    clr.title = '清空此格';
    clr.onclick = e => {
      e.stopPropagation();
      state.fullDraftLocal[idx] = null;
      renderFullSlots();
    };
    actions.appendChild(clr);

    if (idx < 4) {
      const dn = document.createElement('button');
      dn.className = 'slot-mini-btn';
      dn.textContent = '▶';
      dn.title = '往後移';
      dn.onclick = e => {
        e.stopPropagation();
        [state.fullDraftLocal[idx + 1], state.fullDraftLocal[idx]] = [state.fullDraftLocal[idx], state.fullDraftLocal[idx + 1]];
        renderFullSlots();
      };
      actions.appendChild(dn);
    }

    box.append(idxEl, valEl, actions);
    container.appendChild(box);
  });

  populateFullSelect();
}

function populateFullSelect() {
  const sel = $('full-select');
  const q = $('full-search').value.trim().toLowerCase();
  const filtered = q ? RULES.filter(r => r.searchTokens.includes(q)) : RULES;
  sel.innerHTML = '<option value="">-- 選擇規則填入目前欄位 --</option>';
  for (const r of filtered) {
    const opt = document.createElement('option');
    opt.value = r.id;
    opt.textContent = r.label;
    sel.appendChild(opt);
  }
}

function renderHistoryA() {
  const rounds = state.room?.rounds || [];
  const sel = $('select-round-a');
  sel.innerHTML = '';

  if (rounds.length === 0) {
    sel.innerHTML = '<option>尚無已結算輪次</option>';
    $('hist-a-body').innerHTML = '<p class="muted">第 1 輪進行中，時間結束後將統一判定並公開結果。</p>';
    return;
  }

  for (const r of rounds) {
    const opt = document.createElement('option');
    opt.value = r.roundNumber;
    opt.textContent = `第 ${r.roundNumber} 輪 (結果: ${r.result.display})`;
    sel.appendChild(opt);
  }

  if (state.histRoundA < 1) state.histRoundA = 1;
  if (state.histRoundA > rounds.length) state.histRoundA = rounds.length;
  sel.value = String(state.histRoundA);

  const round = rounds.find(r => r.roundNumber === state.histRoundA) || rounds[rounds.length - 1];
  const isSpectator = state.room.role === 'spectator';

  const statusText = { hit: '猜中 (+1)', miss: '猜錯 (加入運算)', none: '未猜測' };
  const rowsHtml = round.submissions
    .map((s, idx) => {
      const ruleLabel = !isSpectator && s.singleGuess ? getRuleById(s.singleGuess)?.label : isSpectator ? '（觀戰保密）' : '—';
      const statusCls = `status-${s.singleStatus}`;
      const fullBadge = !isSpectator && s.fullCorrect !== undefined
        ? (s.fullCorrect ? '<span class="badge badge-accent">完整答案正確</span>' : '')
        : '';
      return `
        <div class="hist-sub-row">
          <span>${idx + 1}. <strong>${escapeHtml(s.playerName)}</strong></span>
          <span>${ruleLabel}</span>
          <span class="${statusCls}">${statusText[s.singleStatus]} ${fullBadge}</span>
        </div>
      `;
    })
    .join('');

  $('hist-a-body').innerHTML = `
    <div class="hist-result-banner">
      <span>第 ${round.roundNumber} 輪公開運算結果</span>
      <strong style="font-size:1.3rem; color:#6ee7b7">${round.result.display}</strong>
    </div>
    ${rowsHtml}
  `;
}

function renderHistoryB() {
  const hist = state.room?.me?.myFullHistory || [];
  const sel = $('select-round-b');
  sel.innerHTML = '';

  if (hist.length === 0) {
    sel.innerHTML = '<option>尚無提交紀錄</option>';
    $('hist-b-body').innerHTML = '<p class="muted">尚無完整答案判定紀錄。</p>';
    return;
  }

  hist.forEach((h, i) => {
    const opt = document.createElement('option');
    opt.value = i + 1;
    opt.textContent = `第 ${h.roundNumber} 輪`;
    sel.appendChild(opt);
  });

  if (state.histRoundB < 1) state.histRoundB = 1;
  if (state.histRoundB > hist.length) state.histRoundB = hist.length;
  sel.value = String(state.histRoundB);

  const entry = hist[state.histRoundB - 1];
  const slotsHtml = entry.fullAnswer
    .map((id, idx) => `<span class="badge">${idx + 1}: ${id ? getRuleById(id)?.label : '空'}</span>`)
    .join(' ');

  $('hist-b-body').innerHTML = `
    <div class="hist-result-banner">
      <span>第 ${entry.roundNumber} 輪完整答案</span>
      <strong class="${entry.fullCorrect ? 'status-hit' : 'status-miss'}">${entry.fullCorrect ? '全部正確 (+15)' : '錯誤 (0)'}</strong>
    </div>
    <div style="display:flex; gap:8px; flex-wrap:wrap">${slotsHtml}</div>
  `;
}

function renderEndedView(room) {
  const rulesEl = $('revealed-rules-list');
  rulesEl.innerHTML = '';
  (room.hiddenRules || []).forEach((id, idx) => {
    const pill = document.createElement('div');
    pill.className = 'revealed-pill';
    pill.textContent = `${idx + 1}. ${getRuleById(id)?.label || id}`;
    rulesEl.appendChild(pill);
  });

  const tbody = $('rankings-tbody');
  tbody.innerHTML = '';
  for (const r of room.rankings || []) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><strong>#${r.rank}</strong></td>
      <td>${escapeHtml(r.name)}${r.forfeited ? ' (已退出)' : ''}</td>
      <td><strong>${r.score}</strong></td>
      <td>${r.crackedRound ? `第 ${r.crackedRound} 輪` : '未破解'}</td>
      <td>${r.hitCount} 次</td>
      <td>${r.fullSubmitCount} 次</td>
    `;
    tbody.appendChild(tr);
  }
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// Timer loop
setInterval(() => {
  if (state.room?.status === 'playing' && state.room.roundEndsAt) {
    const now = Date.now() + state.serverOffsetMs;
    const remSec = Math.max(0, Math.ceil((state.room.roundEndsAt - now) / 1000));
    $('hud-timer').textContent = `${remSec}s`;
  }
}, 250);

// Event listeners
$('input-nickname').value = localStorage.getItem('gtr_nick') || '';
$('input-nickname').addEventListener('change', e => {
  localStorage.setItem('gtr_nick', e.target.value.trim());
  if (state.ws?.readyState === WebSocket.OPEN) {
    send({ type: 'hello', clientId: state.clientId, name: e.target.value.trim(), idToken: state.idToken });
  }
});

$('btn-google-signin').onclick = async () => {
  if (!state.firebaseAuth) return showToast('Firebase Auth 尚未就緒');
  const { auth, GoogleAuthProvider, signInWithPopup } = state.firebaseAuth;
  try {
    await signInWithPopup(auth, new GoogleAuthProvider());
  } catch (err) {
    showToast(`登入失敗：${err.message}`);
  }
};

$('btn-signout').onclick = async () => {
  if (!state.firebaseAuth) return;
  await state.firebaseAuth.signOut(state.firebaseAuth.auth);
};

$('btn-join-public').onclick = () => send({ type: 'join_public' });
$('btn-create-private').onclick = () => send({ type: 'create_room', mode: 'private' });
$('btn-create-solo').onclick = () => send({ type: 'create_room', mode: 'solo' });

$('btn-join-code').onclick = () => {
  const code = $('input-room-code').value.trim().toUpperCase();
  if (!code) return showToast('請輸入房間代碼');
  send({ type: 'join_code', code });
};

$('btn-spectate-code').onclick = () => {
  const code = $('input-room-code').value.trim().toUpperCase();
  if (!code) return showToast('請輸入房間代碼');
  send({ type: 'join_spectator', code });
};

$('btn-refresh-rooms').onclick = refreshRooms;

$('btn-save-range').onclick = () => {
  send({
    type: 'update_settings',
    minInitial: Number($('input-min-initial').value),
    maxInitial: Number($('input-max-initial').value)
  });
  showToast('已更新初始數值範圍');
};

$('btn-add-ai').onclick = () => {
  send({ type: 'add_ai', difficulty: $('select-ai-diff').value });
};

$('btn-toggle-ready').onclick = () => {
  const me = state.room?.players.find(p => p.id === state.clientId);
  send({ type: 'set_ready', ready: !(me?.ready) });
};

$('btn-start-game').onclick = () => send({ type: 'start_game' });
$('btn-leave-waiting').onclick = () => send({ type: 'leave_waiting' });

$('btn-forfeit').onclick = () => {
  if (confirm('確定要主動退出嗎？主動退出後將無法重新加入，且本場不計入統計。')) {
    send({ type: 'forfeit' });
  }
};

$('btn-back-lobby').onclick = () => {
  state.room = null;
  state.roomId = null;
  sessionStorage.removeItem('gtr_roomId');
  showView('lobby');
  refreshRooms();
};

// Single rule UI events
$('op-tabs').addEventListener('click', e => {
  const btn = e.target.closest('.op-tab');
  if (!btn) return;
  state.activeOpTab = btn.dataset.op;
  document.querySelectorAll('.op-tab').forEach(b => b.classList.toggle('active', b === btn));
  renderSingleRuleGrid();
});

$('single-search').addEventListener('input', e => {
  state.singleSearch = e.target.value;
  renderSingleRuleGrid();
});

$('btn-no-guess').onclick = () => send({ type: 'submit_single', ruleId: null });

// Full answer UI events
$('full-search').addEventListener('input', populateFullSelect);
$('full-select').addEventListener('change', e => {
  if (!e.target.value) return;
  state.fullDraftLocal[state.activeSlotIdx] = e.target.value;
  if (state.activeSlotIdx < 4) state.activeSlotIdx++;
  e.target.value = '';
  renderFullSlots();
});

$('btn-clear-full').onclick = () => {
  state.fullDraftLocal = [null, null, null, null, null];
  renderFullSlots();
};

$('btn-submit-full').onclick = () => {
  send({ type: 'submit_full', slots: state.fullDraftLocal });
  showToast('已鎖定完整答案（本輪結束前仍可修改）');
};

// History tabs & nav
document.querySelectorAll('.hist-tab').forEach(tab => {
  tab.onclick = () => {
    state.histPage = tab.dataset.hist;
    document.querySelectorAll('.hist-tab').forEach(t => t.classList.toggle('active', t === tab));
    $('hist-page-a').classList.toggle('hidden', state.histPage !== 'A');
    $('hist-page-b').classList.toggle('hidden', state.histPage !== 'B');
  };
});

$('btn-prev-round-a').onclick = () => {
  state.histRoundA = Math.max(1, state.histRoundA - 1);
  renderHistoryA();
};
$('btn-next-round-a').onclick = () => {
  state.histRoundA = Math.min(state.room?.rounds.length || 1, state.histRoundA + 1);
  renderHistoryA();
};
$('select-round-a').onchange = e => {
  state.histRoundA = Number(e.target.value);
  renderHistoryA();
};
$('search-round-a').onchange = e => {
  const n = Number(e.target.value);
  if (n >= 1) {
    state.histRoundA = n;
    renderHistoryA();
  }
};

$('btn-prev-round-b').onclick = () => {
  state.histRoundB = Math.max(1, state.histRoundB - 1);
  renderHistoryB();
};
$('btn-next-round-b').onclick = () => {
  state.histRoundB = Math.min(state.room?.me?.myFullHistory.length || 1, state.histRoundB + 1);
  renderHistoryB();
};
$('select-round-b').onchange = e => {
  state.histRoundB = Number(e.target.value);
  renderHistoryB();
};

// Touch swipe support on history pages
let touchStartX = 0;
$('hist-page-a').addEventListener('touchstart', e => { touchStartX = e.changedTouches[0].screenX; });
$('hist-page-a').addEventListener('touchend', e => {
  const dx = e.changedTouches[0].screenX - touchStartX;
  if (dx > 50) $('btn-prev-round-a').click();
  else if (dx < -50) $('btn-next-round-a').click();
});

// Boot
initFirebaseClient();
connectWs();
refreshRooms();
