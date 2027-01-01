import { RULES, getRuleById, applyRule } from '/shared/rules.js';
import { deserializeRational, formatRational } from '/shared/rational.js';

const $ = id => document.getElementById(id);

const state = {
  ws: null,
  clientId: sessionStorage.getItem('gtr_clientId') || null,
  roomId: sessionStorage.getItem('gtr_roomId') || null,
  idToken: null,
  user: null,
  room: null,
  serverOffsetMs: 0,
  subview: 'main', // 'main' | 'single' | 'exclude' | 'full' | 'hist-a' | 'hist-b'
  singleOpTab: 'add',
  singleSearch: '',
  excludeOpTab: 'add',
  excludeSearch: '',
  excludedRules: new Set(),
  fullOpTab: 'add',
  fullSearch: '',
  activeSlotIdx: 0,
  fullDraftLocal: [null, null, null, null],
  histRoundA: 0,
  histRoundB: 1,
  firebaseAuth: null
};

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function showView(name) {
  for (const v of ['lobby', 'waiting', 'game', 'ended']) {
    $(`view-${v}`).classList.toggle('hidden', v !== name);
  }
}

function showSubview(name) {
  state.subview = name;
  for (const sv of ['main', 'single', 'exclude', 'full', 'hist-a', 'hist-b']) {
    $(`subview-${sv}`).classList.toggle('hidden', sv !== name);
  }
  if (state.room?.status === 'playing') {
    if (name === 'single') renderSinglePicker();
    if (name === 'exclude') renderExcludePicker();
    if (name === 'full') renderFullEditor();
    if (name === 'hist-a') renderHistoryA();
    if (name === 'hist-b') renderHistoryB();
  }
}

function toggleExcludeRule(ruleId) {
  if (!ruleId) return;
  const label = getRuleById(ruleId)?.label || ruleId;
  if (state.excludedRules.has(ruleId)) {
    state.excludedRules.delete(ruleId);
    showToast(`已取消排除：${label}`);
  } else {
    state.excludedRules.add(ruleId);
    showToast(`已排除：${label}`);
  }
  if (state.room?.status === 'playing') {
    renderGameView(state.room);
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

      case 'room_state': {
        const isNewRoom = !state.room || state.room.id !== msg.room.id;
        state.room = msg.room;
        state.roomId = msg.room.id;
        sessionStorage.setItem('gtr_roomId', msg.room.id);

        if (isNewRoom) {
          state.histRoundA = 0;
          state.histRoundB = 1;
          state.subview = 'main';
          state.excludedRules.clear();
        }
        if (msg.room.me?.fullDraft && (isNewRoom || state.subview !== 'full')) {
          state.fullDraftLocal = [...msg.room.me.fullDraft];
        }
        if (msg.room.rounds.length > 0) {
          const latest = msg.room.rounds[msg.room.rounds.length - 1].roundNumber;
          if (state.histRoundA < latest) state.histRoundA = latest;
          if (state.histRoundB < latest) state.histRoundB = latest;
        }
        renderRoom();
        break;
      }

      case 'left_room':
        state.room = null;
        state.roomId = null;
        state.subview = 'main';
        sessionStorage.removeItem('gtr_roomId');
        showView('lobby');
        refreshRooms();
        break;

      case 'error':
        showToast(msg.message);
        break;
    }
  };

  ws.onclose = () => setTimeout(connectWs, 1500);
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
        if (r.status === 'waiting') send({ type: 'join_public' });
        else send({ type: 'join_spectator', roomId: r.id });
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
  const modeNames = { public: '隨機配對', private: '私人房間', solo: '單人模式' };
  const rc = room.ruleCount || 4;
  $('waiting-mode-label').textContent = `${modeNames[room.mode] || room.mode} · 數字範圍 ${room.minInitial}～${room.maxInitial} · ${rc} 條規則`;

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
    $('select-rule-count').value = String(rc);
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
    const roleTag = p.id === room.hostId ? '房主' : p.isAi ? '電腦' : p.ready ? '已準備' : '等待中';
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

  // HUD
  $('hud-initial').textContent = room.initialValue;
  $('hud-rule-count').textContent = `${room.ruleCount || 4} 條`;
  $('hud-round-label').textContent = `第 ${room.roundNumber} 輪`;
  const latestRound = room.rounds[room.rounds.length - 1];
  $('hud-result-label').textContent = latestRound ? `第 ${latestRound.roundNumber} 輪結果` : '基礎結果';
  $('hud-latest-result').textContent = latestRound
    ? latestRound.result.display
    : (room.baselineResult?.display ?? '--');

  $('role-badge').textContent = isSpectator ? '觀戰中' : '遊戲中';
  $('spectator-count-label').textContent = `觀戰 ${room.spectatorCount}`;

  // Hide player-only nav buttons for spectators
  $('btn-nav-single').classList.toggle('hidden', isSpectator);
  $('btn-nav-full').classList.toggle('hidden', isSpectator);
  $('btn-nav-hist-b').classList.toggle('hidden', isSpectator);
  $('btn-nav-exclude').classList.toggle('hidden', isSpectator);
  $('btn-forfeit').classList.toggle('hidden', isSpectator);

  // Main Screen: Player Order + Previous Round Choice
  const listEl = $('main-player-list');
  listEl.innerHTML = '';

  if (latestRound) {
    $('main-order-sub').textContent = `第 ${latestRound.roundNumber} 輪各玩家猜測（點規則可排除）`;
  } else {
    $('main-order-sub').textContent = `第 ${room.roundNumber} 輪進行中`;
  }

  room.playerOrder.forEach((pid, idx) => {
    const p = room.players.find(x => x.id === pid);
    if (!p) return;
    const isMe = pid === state.clientId;
    const row = document.createElement('div');
    row.className = `player-choice-row ${isMe ? 'is-me' : ''} ${!p.online && !p.isAi ? 'offline' : ''}`;

    let choiceText = '等待首輪';
    let hasChoiceStyle = false;
    let prevRuleId = null;

    if (latestRound) {
      const prevSub = latestRound.submissions.find(s => s.playerId === pid);
      if (isSpectator) {
        choiceText = prevSub?.singleStatus === 'none' ? '上輪：不猜' : '上輪：已猜測';
      } else {
        prevRuleId = prevSub?.singleGuess || null;
        const prevRule = prevRuleId ? getRuleById(prevRuleId)?.label : '不猜';
        choiceText = `上輪：${prevRule}`;
        hasChoiceStyle = Boolean(prevRuleId);
      }
    }

    const statusSuffix = p.forfeited ? ' (已退出)' : !p.online && !p.isAi ? ' (離線)' : '';
    const leftDiv = document.createElement('div');
    leftDiv.innerHTML = `<span class="order-num">${idx + 1}</span><strong>${escapeHtml(p.name)}</strong><span class="muted small">${statusSuffix}</span>`;

    const pill = document.createElement('span');
    const isExcluded = prevRuleId && state.excludedRules.has(prevRuleId);
    pill.className = `choice-pill ${hasChoiceStyle ? 'chosen' : ''} ${!isSpectator && prevRuleId ? 'clickable' : ''} ${isExcluded ? 'excluded' : ''}`;
    pill.textContent = choiceText;
    if (!isSpectator && prevRuleId) {
      pill.title = isExcluded ? '點擊取消排除' : '點擊排除';
      pill.onclick = () => toggleExcludeRule(prevRuleId);
    }

    row.append(leftDiv, pill);
    listEl.appendChild(row);
  });

  // Render Independent Reference Calculation Box (Baseline + All Submitted Rules)
  renderReferenceCalc(room, latestRound, isSpectator);

  // Update Nav Tile Status Subtitles & Right-side single-guess pill
  if (!isSpectator && room.me) {
    const sg = room.me.singleGuess ? getRuleById(room.me.singleGuess)?.label : '不猜';
    $('nav-single-status').textContent = `這輪：${sg}`;
    const rc = room.ruleCount || 4;
    const filledCount = state.fullDraftLocal.filter(Boolean).length;
    $('nav-full-status').textContent = `草稿 ${filledCount} / ${rc} · ${room.me.fullSubmittedThisRound ? '已送出' : '未送出'}`;
    $('nav-exclude-status').textContent = `已排除 ${state.excludedRules.size} 條`;
  }
  $('nav-hista-status').textContent = `共 ${1 + room.rounds.length} 筆`;
  if (!isSpectator && room.me) {
    const totalCombos = room.rounds.reduce((acc, r) => acc + (r.anonymousFullCombos?.length || 0), 0);
    $('nav-histb-status').textContent = `共 ${totalCombos} 組`;
  }

  // Re-render currently open subview
  showSubview(state.subview);
}

function renderReferenceCalc(room, latestRound, isSpectator) {
  const card = $('ref-calc-card');
  card.classList.toggle('hidden', isSpectator);
  if (isSpectator) return;

  const formulaEl = $('ref-calc-formula');
  const badgeEl = $('ref-calc-badge');

  if (!latestRound || !room.baselineResult) {
    badgeEl.textContent = '第 1 輪結算後顯示';
    formulaEl.innerHTML = '<span class="muted small">第 1 輪結算後顯示</span>';
    return;
  }

  // Independent calculation: start from baselineResult, apply every submitted rule in playerOrder
  let curr = deserializeRational(room.baselineResult);
  const tokens = [`<span class="ref-num">${escapeHtml(room.baselineResult.display)}</span>`];

  for (const s of latestRound.submissions) {
    if (!s.singleGuess) continue;
    const rule = getRuleById(s.singleGuess);
    if (!rule) continue;
    curr = applyRule(curr, rule);
    const valStr = rule.value < 0 ? `(${rule.value})` : `${rule.value}`;
    tokens.push(`<span class="ref-op">${rule.symbol}</span>`);
    tokens.push(`<span class="ref-num">${valStr}</span>`);
  }

  const refDisplay = formatRational(curr);
  tokens.push('<span class="ref-eq">=</span>');
  tokens.push(`<span class="ref-res">${escapeHtml(refDisplay)}</span>`);

  badgeEl.textContent = `第 ${latestRound.roundNumber} 輪：${refDisplay}`;
  formulaEl.innerHTML = tokens.join('');
}

function renderSinglePicker() {
  const currentGuess = state.room?.me?.singleGuess || null;
  const currentLabel = currentGuess ? getRuleById(currentGuess)?.label : '不猜';
  $('single-current-pill').textContent = `目前：${currentLabel}`;

  const q = state.singleSearch.trim().toLowerCase();
  const filtered = RULES.filter(r => (q ? r.searchTokens.includes(q) : r.op === state.singleOpTab));

  const grid = $('single-rule-grid');
  const frag = document.createDocumentFragment();
  for (const r of filtered) {
    const isExcluded = state.excludedRules.has(r.id);
    const btn = document.createElement('button');
    btn.className = `rule-btn ${currentGuess === r.id ? 'selected' : ''} ${isExcluded ? 'excluded' : ''}`;
    btn.textContent = r.label;
    btn.disabled = isExcluded;
    btn.onclick = () => {
      if (state.excludedRules.has(r.id)) return;
      send({ type: 'submit_single', ruleId: r.id });
      showToast(`已選擇：${r.label}`);
      showSubview('main');
    };
    frag.appendChild(btn);
  }
  grid.replaceChildren(frag);
}

function renderExcludePicker() {
  $('exclude-count-pill').textContent = `已排除 ${state.excludedRules.size} 條`;
  const q = state.excludeSearch.trim().toLowerCase();
  const filtered = RULES.filter(r => (q ? r.searchTokens.includes(q) : r.op === state.excludeOpTab));

  const grid = $('exclude-rule-grid');
  const frag = document.createDocumentFragment();
  for (const r of filtered) {
    const isExcluded = state.excludedRules.has(r.id);
    const btn = document.createElement('button');
    btn.className = `rule-btn ${isExcluded ? 'excluded' : ''}`;
    btn.textContent = r.label;
    btn.onclick = () => toggleExcludeRule(r.id);
    frag.appendChild(btn);
  }
  grid.replaceChildren(frag);
}

function renderFullEditor() {
  const ruleCount = state.room?.ruleCount || 4;
  if (state.fullDraftLocal.length !== ruleCount) {
    state.fullDraftLocal = new Array(ruleCount).fill(null);
  }
  if (state.activeSlotIdx >= ruleCount) state.activeSlotIdx = ruleCount - 1;

  $('full-editor-title').textContent = `填寫完整答案（${ruleCount} 條）`;
  const isLocked = Boolean(state.room?.me?.fullSubmittedThisRound);
  $('full-round-badge').textContent = isLocked ? '已送出（可修改）' : '尚未送出';

  const container = $('full-slots');
  container.style.setProperty('--slot-count', String(ruleCount));
  container.innerHTML = '';

  state.fullDraftLocal.forEach((ruleId, idx) => {
    const rule = ruleId ? getRuleById(ruleId) : null;
    const box = document.createElement('div');
    box.className = `slot-box ${state.activeSlotIdx === idx ? 'active' : ''} ${rule ? 'filled' : ''}`;
    box.dataset.slotIdx = String(idx);

    let pressTimer = null;
    let isDragging = false;
    let dropTargetIdx = null;
    let startX = 0;
    let startY = 0;

    const cleanupDrag = () => {
      clearTimeout(pressTimer);
      pressTimer = null;
      box.style.touchAction = '';
      box.classList.remove('slot-dragging');
      container.querySelectorAll('.slot-drop-target').forEach(el => el.classList.remove('slot-drop-target'));
    };

    box.addEventListener('pointerdown', e => {
      if (e.target.closest('.slot-mini-btn')) return;
      startX = e.clientX;
      startY = e.clientY;
      isDragging = false;
      dropTargetIdx = null;

      pressTimer = setTimeout(() => {
        isDragging = true;
        box.style.touchAction = 'none';
        box.classList.add('slot-dragging');
        try { box.setPointerCapture(e.pointerId); } catch {}
      }, 240);
    });

    box.addEventListener('pointermove', e => {
      if (!isDragging) {
        if (pressTimer && Math.hypot(e.clientX - startX, e.clientY - startY) > 12) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
        return;
      }
      const els = document.elementsFromPoint(e.clientX, e.clientY);
      const hoveredSlot = els.find(el => el.classList?.contains('slot-box') && Number(el.dataset.slotIdx) !== idx);
      container.querySelectorAll('.slot-drop-target').forEach(el => el.classList.remove('slot-drop-target'));
      if (hoveredSlot) {
        dropTargetIdx = Number(hoveredSlot.dataset.slotIdx);
        hoveredSlot.classList.add('slot-drop-target');
      } else {
        dropTargetIdx = null;
      }
    });

    box.addEventListener('pointerup', () => {
      if (isDragging) {
        const target = dropTargetIdx;
        cleanupDrag();
        isDragging = false;
        if (target !== null && target !== idx) {
          [state.fullDraftLocal[idx], state.fullDraftLocal[target]] = [state.fullDraftLocal[target], state.fullDraftLocal[idx]];
          state.activeSlotIdx = target;
          showToast(`已調換第 ${idx + 1} 步與第 ${target + 1} 步`);
        }
        renderFullEditor();
      } else {
        cleanupDrag();
        state.activeSlotIdx = idx;
        renderFullEditor();
      }
    });

    box.addEventListener('pointercancel', () => {
      isDragging = false;
      cleanupDrag();
    });

    const idxEl = document.createElement('span');
    idxEl.className = 'slot-index';
    idxEl.textContent = `第 ${idx + 1} 步`;

    const valEl = document.createElement('span');
    valEl.className = 'slot-val';
    valEl.textContent = rule ? rule.label : '點選填入';

    const actions = document.createElement('div');
    actions.className = 'slot-actions';

    if (idx > 0) {
      const up = document.createElement('button');
      up.className = 'slot-mini-btn';
      up.textContent = '◀';
      up.onclick = e => {
        e.stopPropagation();
        [state.fullDraftLocal[idx - 1], state.fullDraftLocal[idx]] = [state.fullDraftLocal[idx], state.fullDraftLocal[idx - 1]];
        state.activeSlotIdx = idx - 1;
        renderFullEditor();
      };
      actions.appendChild(up);
    }

    const clr = document.createElement('button');
    clr.className = 'slot-mini-btn';
    clr.textContent = '×';
    clr.onclick = e => {
      e.stopPropagation();
      state.fullDraftLocal[idx] = null;
      state.activeSlotIdx = idx;
      renderFullEditor();
    };
    actions.appendChild(clr);

    if (idx < ruleCount - 1) {
      const dn = document.createElement('button');
      dn.className = 'slot-mini-btn';
      dn.textContent = '▶';
      dn.onclick = e => {
        e.stopPropagation();
        [state.fullDraftLocal[idx + 1], state.fullDraftLocal[idx]] = [state.fullDraftLocal[idx], state.fullDraftLocal[idx + 1]];
        state.activeSlotIdx = idx + 1;
        renderFullEditor();
      };
      actions.appendChild(dn);
    }

    box.append(idxEl, valEl, actions);
    container.appendChild(box);
  });

  // Interactive rule grid for full answer (no <select> dropdown!)
  const q = state.fullSearch.trim().toLowerCase();
  const filtered = RULES.filter(r => (q ? r.searchTokens.includes(q) : r.op === state.fullOpTab));
  const grid = $('full-rule-grid');
  const frag = document.createDocumentFragment();
  for (const r of filtered) {
    const isExcluded = state.excludedRules.has(r.id);
    const btn = document.createElement('button');
    btn.className = `rule-btn ${state.fullDraftLocal[state.activeSlotIdx] === r.id ? 'selected' : ''} ${isExcluded ? 'excluded' : ''}`;
    btn.textContent = r.label;
    btn.disabled = isExcluded;
    btn.onclick = () => {
      if (state.excludedRules.has(r.id)) return;
      state.fullDraftLocal[state.activeSlotIdx] = r.id;
      const nextEmpty = state.fullDraftLocal.findIndex((v, i) => i > state.activeSlotIdx && !v);
      if (nextEmpty !== -1) state.activeSlotIdx = nextEmpty;
      else if (state.activeSlotIdx < ruleCount - 1) state.activeSlotIdx++;
      renderFullEditor();
    };
    frag.appendChild(btn);
  }
  grid.replaceChildren(frag);
}

function renderHistoryA() {
  const rounds = state.room?.rounds || [];
  const sel = $('select-round-a');
  sel.innerHTML = '';

  const opt0 = document.createElement('option');
  opt0.value = '0';
  opt0.textContent = `開局基準（結果：${state.room?.baselineResult?.display ?? '--'}）`;
  sel.appendChild(opt0);

  for (const r of rounds) {
    const opt = document.createElement('option');
    opt.value = String(r.roundNumber);
    opt.textContent = `第 ${r.roundNumber} 輪（結果：${r.result.display}）`;
    sel.appendChild(opt);
  }

  if (state.histRoundA < 0) state.histRoundA = 0;
  if (state.histRoundA > rounds.length) state.histRoundA = rounds.length;
  sel.value = String(state.histRoundA);

  if (state.histRoundA === 0) {
    $('hist-a-body').innerHTML = `
      <div class="hist-result-banner">
        <span>基礎結果（初始數字 ${state.room?.initialValue ?? '--'}）</span>
        <strong style="font-size:1.5rem; color:#567360">${state.room?.baselineResult?.display ?? '--'}</strong>
      </div>
      <p class="muted">初始數字依序套用 ${state.room?.ruleCount || 4} 條隱藏規則的結果。</p>
    `;
    return;
  }

  const round = rounds.find(r => r.roundNumber === state.histRoundA) || rounds[rounds.length - 1];
  const isSpectator = state.room.role === 'spectator';

  const bodyEl = $('hist-a-body');
  bodyEl.innerHTML = `
    <div class="hist-result-banner">
      <span>第 ${round.roundNumber} 輪結果</span>
      <strong style="font-size:1.5rem; color:#567360">${round.result.display}</strong>
    </div>
  `;

  round.submissions.forEach((s, idx) => {
    const row = document.createElement('div');
    row.className = 'hist-sub-row';
    const left = document.createElement('span');
    left.innerHTML = `<span class="order-num">${idx + 1}</span><strong>${escapeHtml(s.playerName)}</strong>`;

    const ruleId = !isSpectator ? (s.singleGuess || null) : null;
    const ruleLabel = isSpectator
      ? (s.singleStatus === 'none' ? '不猜' : '已猜測')
      : (ruleId ? getRuleById(ruleId)?.label : '不猜');
    const isExcluded = ruleId && state.excludedRules.has(ruleId);

    const pill = document.createElement('span');
    pill.className = `choice-pill ${ruleId ? 'chosen clickable' : ''} ${isExcluded ? 'excluded' : ''}`;
    pill.textContent = ruleLabel;
    if (ruleId) {
      pill.title = isExcluded ? '點擊取消排除' : '點擊排除';
      pill.onclick = () => toggleExcludeRule(ruleId);
    }

    row.append(left, pill);
    bodyEl.appendChild(row);
  });
}

function renderHistoryB() {
  const rounds = state.room?.rounds || [];
  const myHist = state.room?.me?.myFullHistory || [];
  const sel = $('select-round-b');
  sel.innerHTML = '';

  if (rounds.length === 0) {
    sel.innerHTML = '<option>第 1 輪結算後顯示</option>';
    $('hist-b-body').innerHTML = '<p class="muted">第 1 輪結算後顯示大家猜過的完整答案。</p>';
    return;
  }

  for (const r of rounds) {
    const count = r.anonymousFullCombos?.length || 0;
    const opt = document.createElement('option');
    opt.value = String(r.roundNumber);
    opt.textContent = `第 ${r.roundNumber} 輪（${count} 組）`;
    sel.appendChild(opt);
  }

  if (state.histRoundB < 1) state.histRoundB = 1;
  if (state.histRoundB > rounds.length) state.histRoundB = rounds.length;
  sel.value = String(state.histRoundB);

  const round = rounds.find(r => r.roundNumber === state.histRoundB) || rounds[rounds.length - 1];
  const combos = round.anonymousFullCombos || [];

  const combosHtml = combos.length === 0
    ? '<p class="muted small">這輪沒有人送出完整答案。</p>'
    : combos
        .map((combo, idx) => {
          const pills = combo
            .map((id, slotIdx) => `<span class="choice-pill chosen">${slotIdx + 1}. ${getRuleById(id)?.label || id}</span>`)
            .join('');
          return `<div class="combo-row"><span class="order-num">#${idx + 1}</span>${pills}</div>`;
        })
        .join('');

  const myEntry = myHist.find(h => h.roundNumber === round.roundNumber);
  let myHtml = '';
  if (myEntry) {
    const mySlots = myEntry.fullAnswer
      .map((id, idx) => `<span class="choice-pill ${id ? 'chosen' : ''}">${idx + 1}. ${id ? getRuleById(id)?.label : '空'}</span>`)
      .join('');
    myHtml = `
      <div class="combo-group-title">我這輪送出的答案（<span class="${myEntry.fullCorrect ? 'status-hit' : 'status-miss'}">${myEntry.fullCorrect ? '答對 +15' : '答錯 0'}</span>）</div>
      <div class="combo-row">${mySlots}</div>
    `;
  }

  $('hist-b-body').innerHTML = `
    <div class="hist-result-banner">
      <span>第 ${round.roundNumber} 輪完整答案</span>
      <span class="badge">${combos.length} 組</span>
    </div>
    ${combosHtml}
    ${myHtml}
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
      <td>${r.crackedRound ? `第 ${r.crackedRound} 輪` : '未猜對'}</td>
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
let lastTimerText = '';
setInterval(() => {
  if (state.room?.status === 'playing' && state.room.roundEndsAt) {
    const now = Date.now() + state.serverOffsetMs;
    const remSec = Math.max(0, Math.ceil((state.room.roundEndsAt - now) / 1000));
    const nextText = `${remSec}s`;
    if (nextText !== lastTimerText) {
      lastTimerText = nextText;
      $('hud-timer').textContent = nextText;
    }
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
    maxInitial: Number($('input-max-initial').value),
    ruleCount: Number($('select-rule-count').value)
  });
  showToast('已更新房間設定');
};

$('btn-add-ai').onclick = () => send({ type: 'add_ai', difficulty: $('select-ai-diff').value });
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

// Navigation between Main Screen and Sub-Pages
$('btn-nav-single').onclick = () => showSubview('single');
$('btn-nav-exclude').onclick = () => showSubview('exclude');
$('btn-nav-full').onclick = () => showSubview('full');
$('btn-nav-hist-a').onclick = () => showSubview('hist-a');
$('btn-nav-hist-b').onclick = () => showSubview('hist-b');
document.querySelectorAll('.btn-back-main').forEach(b => {
  b.onclick = () => showSubview('main');
});

// Exclusion Sub-Page
$('exclude-op-tabs').addEventListener('click', e => {
  const btn = e.target.closest('.op-tab');
  if (!btn) return;
  state.excludeOpTab = btn.dataset.op;
  $('exclude-op-tabs').querySelectorAll('.op-tab').forEach(b => b.classList.toggle('active', b === btn));
  renderExcludePicker();
});

$('exclude-search').addEventListener('input', e => {
  state.excludeSearch = e.target.value;
  renderExcludePicker();
});

$('btn-clear-exclude').onclick = () => {
  state.excludedRules.clear();
  showToast('已全部取消排除');
  if (state.room?.status === 'playing') {
    renderGameView(state.room);
  }
};

// Single-Rule Sub-Page
$('single-op-tabs').addEventListener('click', e => {
  const btn = e.target.closest('.op-tab');
  if (!btn) return;
  state.singleOpTab = btn.dataset.op;
  $('single-op-tabs').querySelectorAll('.op-tab').forEach(b => b.classList.toggle('active', b === btn));
  renderSinglePicker();
});

$('single-search').addEventListener('input', e => {
  state.singleSearch = e.target.value;
  renderSinglePicker();
});

$('btn-no-guess').onclick = () => {
  send({ type: 'submit_single', ruleId: null });
  showToast('已選擇：不猜');
  showSubview('main');
};

// Full-Answer Sub-Page
$('full-op-tabs').addEventListener('click', e => {
  const btn = e.target.closest('.op-tab');
  if (!btn) return;
  state.fullOpTab = btn.dataset.op;
  $('full-op-tabs').querySelectorAll('.op-tab').forEach(b => b.classList.toggle('active', b === btn));
  renderFullEditor();
});

$('full-search').addEventListener('input', e => {
  state.fullSearch = e.target.value;
  renderFullEditor();
});

$('btn-clear-full').onclick = () => {
  const ruleCount = state.room?.ruleCount || 4;
  state.fullDraftLocal = new Array(ruleCount).fill(null);
  state.activeSlotIdx = 0;
  renderFullEditor();
};

$('btn-submit-full').onclick = () => {
  send({ type: 'submit_full', slots: state.fullDraftLocal });
  showToast('已送出完整答案');
  showSubview('main');
};

// History Sub-Pages
$('btn-prev-round-a').onclick = () => {
  state.histRoundA = Math.max(0, state.histRoundA - 1);
  renderHistoryA();
};
$('btn-next-round-a').onclick = () => {
  state.histRoundA = Math.min(state.room?.rounds.length || 0, state.histRoundA + 1);
  renderHistoryA();
};
$('select-round-a').onchange = e => {
  state.histRoundA = Number(e.target.value);
  renderHistoryA();
};
$('search-round-a').onchange = e => {
  const n = Number(e.target.value);
  if (!Number.isNaN(n) && n >= 0) {
    state.histRoundA = n;
    renderHistoryA();
  }
};

$('btn-prev-round-b').onclick = () => {
  state.histRoundB = Math.max(1, state.histRoundB - 1);
  renderHistoryB();
};
$('btn-next-round-b').onclick = () => {
  state.histRoundB = Math.min(state.room?.rounds.length || 1, state.histRoundB + 1);
  renderHistoryB();
};
$('select-round-b').onchange = e => {
  state.histRoundB = Number(e.target.value);
  renderHistoryB();
};

// Touch swipe support on History Page A
let touchStartX = 0;
$('subview-hist-a').addEventListener('touchstart', e => { touchStartX = e.changedTouches[0].screenX; });
$('subview-hist-a').addEventListener('touchend', e => {
  const dx = e.changedTouches[0].screenX - touchStartX;
  if (dx > 50) $('btn-prev-round-a').click();
  else if (dx < -50) $('btn-next-round-a').click();
});

// Rules Modal
$('btn-show-rules').onclick = () => $('rules-modal').classList.remove('hidden');
$('btn-close-rules').onclick = () => $('rules-modal').classList.add('hidden');
$('rules-modal').addEventListener('click', e => {
  if (e.target === $('rules-modal')) $('rules-modal').classList.add('hidden');
});

// PWA Service Worker & Download to Desktop
let deferredInstallPrompt = null;
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone) {
  $('btn-install-app').classList.add('hidden');
}

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredInstallPrompt = e;
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  $('btn-install-app').classList.add('hidden');
  showToast('已成功安裝《猜規則》到桌面！');
});

$('btn-install-app').onclick = async () => {
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    const { outcome } = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    if (outcome === 'accepted') {
      showToast('正在安裝到桌面...');
    }
    return;
  }
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (isIos) {
    showToast('請點擊瀏覽器下方「分享」圖示 → 選擇「加入主畫面」即可安裝到桌面');
  } else {
    showToast('請點擊瀏覽器網址列右側「安裝」圖示（或選單 ⋮ → 安裝《猜規則》）');
  }
};

// Boot
initFirebaseClient();
connectWs();
refreshRooms();
