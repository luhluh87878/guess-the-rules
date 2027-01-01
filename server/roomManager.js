import crypto from 'node:crypto';
import { drawHiddenRules, RULE_MAP, applyRuleSequence } from '../shared/rules.js';
import { makeRational, serializeRational } from '../shared/rational.js';
import { evaluateRound, rankPlayers } from '../shared/engine.js';
import { decideAiMove } from './ai.js';
import { recordPlayerGameStats } from './firebase.js';

export const DEFAULT_ROUND_MS = 120_000;
export const NO_HUMAN_VANISH_MS = 5 * 60_000;
export const DEFAULT_RULE_COUNT = 4;

function randomNonZeroIntInclusive(min, max) {
  if (min === 0 && max === 0) {
    throw new Error('初始數值範圍不可僅為 0');
  }
  if (min <= 0 && max >= 0) {
    const count = max - min; // excludes 0
    const idx = Math.floor(Math.random() * count);
    const val = min + idx;
    return val >= 0 ? val + 1 : val;
  }
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export class RoomManager {
  constructor({ roundDurationMs = DEFAULT_ROUND_MS, vanishMs = NO_HUMAN_VANISH_MS, onBroadcast = null } = {}) {
    this.rooms = new Map(); // roomId -> room
    this.codeIndex = new Map(); // roomCode -> roomId
    this.roundDurationMs = roundDurationMs;
    this.vanishMs = vanishMs;
    this.onBroadcast = onBroadcast || (() => {});
  }

  createRoom({ mode = 'private', hostPlayer, minInitial = -20, maxInitial = 20, ruleCount = DEFAULT_RULE_COUNT }) {
    const roomId = crypto.randomUUID();
    const code = mode === 'solo' ? null : this._uniqueRoomCode();

    const rawMin = minInitial ?? -20;
    const rawMax = maxInitial ?? 20;
    const clampedMin = mode === 'public' ? -20 : Math.max(-10000, Math.min(10000, Math.trunc(Number(rawMin))));
    const clampedMax = mode === 'public' ? 20 : Math.max(clampedMin, Math.min(10000, Math.trunc(Number(rawMax))));
    const clampedRuleCount = mode === 'public'
      ? DEFAULT_RULE_COUNT
      : Math.max(1, Math.min(5, Math.trunc(Number(ruleCount ?? DEFAULT_RULE_COUNT) || DEFAULT_RULE_COUNT)));

    const room = {
      id: roomId,
      code,
      mode, // 'public' | 'private' | 'solo'
      status: 'waiting', // 'waiting' | 'playing' | 'ended'
      hostId: hostPlayer.id,
      minInitial: clampedMin,
      maxInitial: clampedMax,
      ruleCount: clampedRuleCount,
      initialValue: null,
      hiddenRules: null,
      players: new Map(), // playerId -> playerObj
      spectators: new Map(), // spectatorId -> { id, name, online }
      playerOrder: [], // fixed at game start
      roundNumber: 0,
      roundEndsAt: null,
      roundTimer: null,
      vanishTimer: null,
      vanishDeadline: null,
      currentSubmissions: new Map(), // playerId -> { singleGuess, fullAnswer, fullSubmittedThisRound }
      rounds: [], // resolved public round summaries
      rankings: null,
      createdAt: Date.now()
    };

    this._addParticipant(room, { ...hostPlayer, isAi: false, ready: true });
    this.rooms.set(roomId, room);
    if (code) this.codeIndex.set(code, roomId);
    return room;
  }

  _uniqueRoomCode() {
    let code = generateRoomCode();
    while (this.codeIndex.has(code)) {
      code = generateRoomCode();
    }
    return code;
  }

  _addParticipant(room, { id, uid = null, name, isAi = false, aiDifficulty = null, ready = false }) {
    room.players.set(id, {
      id,
      uid,
      name: name.slice(0, 24) || '玩家',
      isAi,
      aiDifficulty,
      ready: isAi ? true : ready,
      online: true,
      forfeited: false,
      score: 0,
      hitCount: 0,
      fullSubmitCount: 0,
      crackedRound: null,
      fullDraft: new Array(room.ruleCount).fill(null),
      myFullHistory: [], // { roundNumber, fullAnswer, fullCorrect }
      mySingleHistory: [], // { roundNumber, singleGuess, singleStatus }
      activeRoundsGuesses: 0,
      activeRoundsHits: 0
    });
  }

  findOrCreatePublicRoom(player) {
    for (const room of this.rooms.values()) {
      if (room.mode === 'public' && room.status === 'waiting' && room.players.size < 6) {
        this.joinRoom(room.id, player);
        return room;
      }
    }
    return this.createRoom({ mode: 'public', hostPlayer: player });
  }

  getRoomByCode(code) {
    const id = this.codeIndex.get(String(code).trim().toUpperCase());
    return id ? this.rooms.get(id) || null : null;
  }

  getRoom(roomId) {
    return this.rooms.get(roomId) || null;
  }

  listPublicRooms() {
    const list = [];
    for (const room of this.rooms.values()) {
      if (room.mode === 'public' || (room.mode === 'private' && room.status === 'playing')) {
        list.push({
          id: room.id,
          code: room.mode === 'public' ? room.code : null,
          mode: room.mode,
          status: room.status,
          playerCount: room.players.size,
          spectatorCount: room.spectators.size,
          roundNumber: room.roundNumber
        });
      }
    }
    return list;
  }

  joinRoom(roomId, player) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error('找不到房間');

    // Reconnect existing player
    if (room.players.has(player.id)) {
      const existing = room.players.get(player.id);
      if (existing.forfeited) {
        throw new Error('您已主動退出此遊戲，無法重新加入');
      }
      existing.online = true;
      if (player.uid) existing.uid = player.uid;
      this._cancelVanishTimer(room);
      this.onBroadcast(room);
      return { role: 'player', room };
    }

    if (room.status !== 'waiting') {
      throw new Error('遊戲已開始，新玩家無法加入（可選擇觀戰）');
    }
    if (room.players.size >= 6) {
      throw new Error('房間人數已滿（最多 6 人）');
    }

    this._addParticipant(room, { ...player, isAi: false, ready: false });
    this._cancelVanishTimer(room);
    this.onBroadcast(room);
    return { role: 'player', room };
  }

  joinAsSpectator(roomId, spectator) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error('找不到房間');
    if (room.players.has(spectator.id) && !room.players.get(spectator.id).forfeited) {
      throw new Error('您已經是此房間的參賽玩家');
    }
    room.spectators.set(spectator.id, {
      id: spectator.id,
      name: (spectator.name || '觀戰者').slice(0, 24),
      online: true
    });
    this.onBroadcast(room);
    return { role: 'spectator', room };
  }

  setReady(roomId, playerId, ready) {
    const room = this.rooms.get(roomId);
    if (!room || room.status !== 'waiting') return;
    const p = room.players.get(playerId);
    if (!p || p.isAi) return;
    p.ready = Boolean(ready);
    this.onBroadcast(room);
  }

  updateSettings(roomId, hostId, { minInitial, maxInitial, ruleCount }) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error('找不到房間');
    if (room.hostId !== hostId) throw new Error('只有房主可以調整設定');
    if (room.status !== 'waiting') throw new Error('遊戲開始後無法調整設定');
    if (room.mode === 'public') throw new Error('公開配對無法修改設定');

    const minV = Math.max(-10000, Math.min(10000, Math.trunc(Number(minInitial))));
    const maxV = Math.max(-10000, Math.min(10000, Math.trunc(Number(maxInitial))));
    if (Number.isNaN(minV) || Number.isNaN(maxV) || minV > maxV) {
      throw new Error('初始數值下限必須小於或等於上限');
    }
    if (minV === 0 && maxV === 0) {
      throw new Error('初始數值不可為 0，請調整範圍');
    }
    if (ruleCount !== undefined) {
      const rc = Math.trunc(Number(ruleCount));
      if (Number.isNaN(rc) || rc < 1 || rc > 5) {
        throw new Error('規則數量必須介於 1 至 5 條');
      }
      room.ruleCount = rc;
      for (const p of room.players.values()) {
        p.fullDraft = new Array(rc).fill(null);
      }
    }
    room.minInitial = minV;
    room.maxInitial = maxV;
    this.onBroadcast(room);
  }

  addAiPlayer(roomId, hostId, difficulty = 'medium') {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error('找不到房間');
    if (room.hostId !== hostId) throw new Error('只有房主可以加入 AI');
    if (room.status !== 'waiting') throw new Error('遊戲開始後無法加入 AI');
    if (room.players.size >= 6) throw new Error('房間人數已滿');

    const diffMap = { easy: '簡單', medium: '中等', hard: '困難', expert: '專家' };
    if (!diffMap[difficulty]) throw new Error('無效的 AI 難度');

    const aiCount = Array.from(room.players.values()).filter(p => p.isAi).length + 1;
    const aiId = `ai_${crypto.randomUUID().slice(0, 8)}`;
    this._addParticipant(room, {
      id: aiId,
      name: `AI ${aiCount} (${diffMap[difficulty]})`,
      isAi: true,
      aiDifficulty: difficulty,
      ready: true
    });
    this.onBroadcast(room);
  }

  kickPlayer(roomId, hostId, targetId) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error('找不到房間');
    if (room.hostId !== hostId) throw new Error('只有房主可以踢除玩家');
    if (room.status !== 'waiting') throw new Error('遊戲開始後無法踢除玩家');
    if (targetId === hostId) throw new Error('無法踢除自己');
    room.players.delete(targetId);
    this.onBroadcast(room);
  }

  startGame(roomId, hostId) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error('找不到房間');
    if (room.hostId !== hostId) throw new Error('只有房主可以開始遊戲');
    if (room.status !== 'waiting') throw new Error('遊戲已經開始');

    if (room.mode !== 'solo' && room.players.size < 2) {
      throw new Error('多人模式至少需要 2 位玩家（可加入 AI）');
    }

    for (const p of room.players.values()) {
      if (!p.isAi && p.id !== room.hostId && !p.ready) {
        throw new Error(`玩家 ${p.name} 尚未準備`);
      }
    }

    room.status = 'playing';
    room.initialValue = randomNonZeroIntInclusive(room.minInitial, room.maxInitial);
    room.hiddenRules = drawHiddenRules(room.ruleCount);
    room.baselineResult = serializeRational(
      applyRuleSequence(
        makeRational(BigInt(room.initialValue), 1n),
        room.hiddenRules.map(r => r.id)
      )
    );
    room.playerOrder = shuffleArray(Array.from(room.players.keys()));
    room.roundNumber = 0;

    this._startNextRound(room);
  }

  _startNextRound(room) {
    room.roundNumber += 1;
    room.currentSubmissions.clear();

    for (const pid of room.playerOrder) {
      const p = room.players.get(pid);
      if (!p || p.forfeited) continue;
      room.currentSubmissions.set(pid, {
        singleGuess: null,
        fullAnswer: null,
        fullSubmittedThisRound: false
      });
    }

    // Trigger AI decisions asynchronously using strictly isolated AI view
    for (const pid of room.playerOrder) {
      const p = room.players.get(pid);
      if (p && p.isAi && !p.forfeited) {
        const aiView = this._buildAiView(room, p);
        const move = decideAiMove(p.aiDifficulty, aiView);
        const sub = room.currentSubmissions.get(pid);
        if (sub) {
          sub.singleGuess = move.singleGuess;
          if (Array.isArray(move.fullAnswer) && move.fullAnswer.length === room.ruleCount) {
            sub.fullAnswer = move.fullAnswer;
            sub.fullSubmittedThisRound = true;
            p.fullDraft = [...move.fullAnswer];
          }
        }
      }
    }

    room.roundEndsAt = Date.now() + this.roundDurationMs;
    if (room.roundTimer) clearTimeout(room.roundTimer);
    room.roundTimer = setTimeout(() => {
      this.resolveCurrentRound(room.id);
    }, this.roundDurationMs);

    this.onBroadcast(room);
  }

  submitSingleGuess(roomId, playerId, ruleId) {
    const room = this.rooms.get(roomId);
    if (!room || room.status !== 'playing') throw new Error('目前不在遊戲進行中');
    const p = room.players.get(playerId);
    if (!p || p.forfeited || p.isAi) throw new Error('無權限提交');

    if (ruleId !== null && !RULE_MAP.has(ruleId)) {
      throw new Error('無效的運算規則');
    }

    const sub = room.currentSubmissions.get(playerId);
    if (!sub) throw new Error('本輪無法提交');
    sub.singleGuess = ruleId;
    this.onBroadcast(room, playerId); // notify player of their own submission
  }

  submitFullAnswer(roomId, playerId, slots) {
    const room = this.rooms.get(roomId);
    if (!room || room.status !== 'playing') throw new Error('目前不在遊戲進行中');
    const p = room.players.get(playerId);
    if (!p || p.forfeited || p.isAi) throw new Error('無權限提交');

    if (!Array.isArray(slots) || slots.length !== room.ruleCount) {
      throw new Error(`完整答案必須為 ${room.ruleCount} 個欄位`);
    }
    const normalized = slots.map(id => (id && RULE_MAP.has(id) ? id : null));
    p.fullDraft = [...normalized];

    const sub = room.currentSubmissions.get(playerId);
    if (!sub) throw new Error('本輪無法提交');
    sub.fullAnswer = [...normalized];
    sub.fullSubmittedThisRound = true;
    this.onBroadcast(room, playerId);
  }

  resolveCurrentRound(roomId) {
    const room = this.rooms.get(roomId);
    if (!room || room.status !== 'playing') return;
    if (room.roundTimer) {
      clearTimeout(room.roundTimer);
      room.roundTimer = null;
    }

    const activeOrder = room.playerOrder.filter(pid => {
      const p = room.players.get(pid);
      return p && !p.forfeited;
    });

    const submissionsObj = {};
    for (const pid of activeOrder) {
      const p = room.players.get(pid);
      const sub = room.currentSubmissions.get(pid);
      // Offline players during round default to no single guess and no full answer
      if (!p.online && !p.isAi) {
        submissionsObj[pid] = {
          singleGuess: null,
          fullAnswer: null,
          fullSubmittedThisRound: false
        };
      } else {
        submissionsObj[pid] = sub || {
          singleGuess: null,
          fullAnswer: null,
          fullSubmittedThisRound: false
        };
      }
    }

    const evalRes = evaluateRound(room.initialValue, room.hiddenRules, activeOrder, submissionsObj);

    const publicRoundSubs = [];
    const anonymousFullCombos = [];
    for (const pid of activeOrder) {
      const p = room.players.get(pid);
      const pr = evalRes.playerResults[pid];

      p.score += pr.totalRoundPoints;
      if (pr.singleStatus === 'hit') p.hitCount += 1;
      if (pr.fullSubmittedThisRound) p.fullSubmitCount += 1;
      if (pr.fullCorrect && p.crackedRound === null) {
        p.crackedRound = room.roundNumber;
      }

      if (p.online || p.isAi) {
        if (pr.singleGuess !== null) {
          p.activeRoundsGuesses += 1;
          if (pr.singleStatus === 'hit') p.activeRoundsHits += 1;
        }
        p.mySingleHistory.push({
          roundNumber: room.roundNumber,
          singleGuess: pr.singleGuess,
          singleStatus: pr.singleStatus
        });
        if (pr.fullSubmittedThisRound) {
          p.myFullHistory.push({
            roundNumber: room.roundNumber,
            fullAnswer: pr.fullAnswer,
            fullCorrect: pr.fullCorrect
          });
          // Only include complete all-slot submissions, anonymously (no playerId/name)
          if (Array.isArray(pr.fullAnswer) && pr.fullAnswer.length === room.ruleCount && pr.fullAnswer.every(Boolean)) {
            anonymousFullCombos.push([...pr.fullAnswer]);
          }
        }
      }

      publicRoundSubs.push({
        playerId: pid,
        playerName: p.name,
        singleGuess: pr.singleGuess,
        singleStatus: pr.singleStatus,
        fullCorrect: pr.fullCorrect
      });
    }

    room.rounds.push({
      roundNumber: room.roundNumber,
      result: evalRes.result,
      playerOrder: activeOrder,
      submissions: publicRoundSubs,
      anonymousFullCombos: shuffleArray(anonymousFullCombos)
    });

    if (evalRes.anyFullCorrect) {
      this._endGame(room);
    } else {
      this._startNextRound(room);
    }
  }

  async _endGame(room) {
    room.status = 'ended';
    room.roundEndsAt = null;
    if (room.roundTimer) {
      clearTimeout(room.roundTimer);
      room.roundTimer = null;
    }

    const allPlayers = Array.from(room.players.values());
    room.rankings = rankPlayers(
      allPlayers.map(p => ({
        id: p.id,
        name: p.name,
        isAi: p.isAi,
        forfeited: p.forfeited,
        score: p.score,
        crackedRound: p.crackedRound,
        hitCount: p.hitCount,
        fullSubmitCount: p.fullSubmitCount
      }))
    );

    this.onBroadcast(room);

    // Record long-term stats ONLY for formal games (non-solo, no AI, non-forfeited humans)
    const hasAi = allPlayers.some(p => p.isAi);
    const isFormal = (room.mode === 'public' || room.mode === 'private') && !hasAi;

    if (isFormal) {
      for (const ranked of room.rankings) {
        const p = room.players.get(ranked.id);
        if (!p || p.isAi || p.forfeited || !p.uid) continue;
        await recordPlayerGameStats(p.uid, {
          won: ranked.rank === 1,
          crackedRound: p.crackedRound,
          hitsInActiveRounds: p.activeRoundsHits,
          guessesInActiveRounds: p.activeRoundsGuesses
        });
      }
    }
  }

  handleDisconnect(roomId, clientId) {
    const room = this.rooms.get(roomId);
    if (!room) return;

    if (room.spectators.has(clientId)) {
      room.spectators.delete(clientId);
      this.onBroadcast(room);
      return;
    }

    const p = room.players.get(clientId);
    if (!p) return;

    if (room.status === 'waiting') {
      room.players.delete(clientId);
      if (room.hostId === clientId) {
        this._transferHost(room);
      }
      this._checkNoHumanTimer(room);
      this.onBroadcast(room);
      return;
    }

    p.online = false;
    if (room.hostId === clientId) {
      this._transferHost(room);
    }
    this._checkNoHumanTimer(room);
    this.onBroadcast(room);
  }

  forfeitPlayer(roomId, playerId) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const p = room.players.get(playerId);
    if (!p) return;

    if (room.status === 'waiting') {
      room.players.delete(playerId);
    } else {
      p.forfeited = true;
      p.online = false;
    }

    if (room.hostId === playerId) {
      this._transferHost(room);
    }
    this._checkNoHumanTimer(room);
    this.onBroadcast(room);
  }

  _transferHost(room) {
    const onlineHumans = Array.from(room.players.values()).filter(
      p => !p.isAi && p.online && !p.forfeited
    );
    if (onlineHumans.length > 0) {
      const next = onlineHumans[Math.floor(Math.random() * onlineHumans.length)];
      room.hostId = next.id;
    }
  }

  _checkNoHumanTimer(room) {
    const onlineHumans = Array.from(room.players.values()).filter(
      p => !p.isAi && p.online && !p.forfeited
    );
    if (onlineHumans.length === 0) {
      if (!room.vanishTimer) {
        room.vanishDeadline = Date.now() + this.vanishMs;
        room.vanishTimer = setTimeout(() => {
          this._destroyRoom(room.id);
        }, this.vanishMs);
      }
    } else {
      this._cancelVanishTimer(room);
    }
  }

  _cancelVanishTimer(room) {
    if (room.vanishTimer) {
      clearTimeout(room.vanishTimer);
      room.vanishTimer = null;
      room.vanishDeadline = null;
    }
  }

  _destroyRoom(roomId) {
    const room = this.rooms.get(roomId);
    if (!room) return;
    if (room.roundTimer) clearTimeout(room.roundTimer);
    if (room.vanishTimer) clearTimeout(room.vanishTimer);
    if (room.code) this.codeIndex.delete(room.code);
    this.rooms.delete(roomId);
  }

  /**
   * Build strictly isolated view for AI (Section 11.2).
   */
  _buildAiView(room, aiPlayer) {
    return {
      ruleCount: room.ruleCount,
      initialValue: room.initialValue,
      baselineResult: room.baselineResult,
      rounds: room.rounds.map(r => ({
        roundNumber: r.roundNumber,
        result: r.result,
        playerOrder: r.playerOrder,
        submissions: r.submissions.map(s => ({
          playerId: s.playerId,
          singleGuess: s.singleGuess,
          singleStatus: s.singleStatus
        }))
      })),
      myFullHistory: aiPlayer.myFullHistory
    };
  }

  /**
   * Strictly sanitize room state for a specific human player or spectator (Section 8 & 14.2).
   */
  sanitizeRoomForClient(room, viewerId) {
    const isPlayer = room.players.has(viewerId) && !room.players.get(viewerId).forfeited;
    const isSpectator = !isPlayer && room.spectators.has(viewerId);
    const me = isPlayer ? room.players.get(viewerId) : null;
    const isEnded = room.status === 'ended';

    const playersList = Array.from(room.players.values()).map(p => ({
      id: p.id,
      name: p.name,
      isAi: p.isAi,
      aiDifficulty: p.aiDifficulty,
      ready: p.ready,
      online: p.online,
      forfeited: p.forfeited
    }));

    const sanitizedRounds = room.rounds.map(r => ({
      roundNumber: r.roundNumber,
      result: r.result,
      playerOrder: r.playerOrder,
      anonymousFullCombos: isSpectator ? [] : (r.anonymousFullCombos || []),
      submissions: r.submissions.map(s => {
        if (isSpectator) {
          // Section 8.2: Spectators see post-evaluation status, NOT the guessed rule content or full-answer status
          return {
            playerId: s.playerId,
            playerName: s.playerName,
            singleGuess: null,
            singleStatus: s.singleStatus
          };
        }
        // Human participant sees post-evaluation singleGuess (without hit/miss verdict) and fullCorrect
        return {
          playerId: s.playerId,
          playerName: s.playerName,
          singleGuess: s.singleGuess,
          fullCorrect: s.fullCorrect
        };
      })
    }));

    const myCurrentSub = me ? room.currentSubmissions.get(viewerId) : null;

    return {
      id: room.id,
      code: room.code,
      mode: room.mode,
      status: room.status,
      role: isPlayer ? 'player' : isSpectator ? 'spectator' : 'none',
      hostId: room.hostId,
      minInitial: room.minInitial,
      maxInitial: room.maxInitial,
      ruleCount: room.ruleCount,
      initialValue: room.status === 'waiting' ? null : room.initialValue,
      baselineResult: room.status === 'waiting' ? null : room.baselineResult,
      players: playersList,
      spectatorCount: room.spectators.size,
      playerOrder: room.playerOrder,
      roundNumber: room.roundNumber,
      roundEndsAt: room.roundEndsAt,
      serverNow: Date.now(),
      rounds: sanitizedRounds,
      // Personal private data (only for participating human)
      me: me
        ? {
            id: me.id,
            name: me.name,
            singleGuess: myCurrentSub ? myCurrentSub.singleGuess : null,
            fullDraft: me.fullDraft,
            fullSubmittedThisRound: myCurrentSub ? myCurrentSub.fullSubmittedThisRound : false,
            myFullHistory: me.myFullHistory,
            mySingleHistory: me.mySingleHistory
          }
        : null,
      // Only revealed after game ends (Section 8.3)
      hiddenRules: isEnded ? room.hiddenRules.map(r => r.id) : null,
      rankings: isEnded ? room.rankings : null
    };
  }
}
