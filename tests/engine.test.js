import test from 'node:test';
import assert from 'node:assert/strict';
import { RULES, drawHiddenRules } from '../shared/rules.js';
import { makeRational, formatRational, divRational, addRational } from '../shared/rational.js';
import { evaluateRound, rankPlayers } from '../shared/engine.js';
import { RoomManager } from '../server/roomManager.js';
import { decideAiMove } from '../server/ai.js';

test('103-rule library has exact counts and constraints', () => {
  assert.equal(RULES.length, 103);
  assert.equal(RULES.filter(r => r.op === 'add').length, 17);
  assert.equal(RULES.filter(r => r.op === 'sub').length, 17);
  assert.equal(RULES.filter(r => r.op === 'mul').length, 35);
  assert.equal(RULES.filter(r => r.op === 'div').length, 34);
  assert.ok(RULES.some(r => r.id === 'mul_0'));
  assert.ok(RULES.some(r => r.id === 'div_1'));
  assert.ok(!RULES.some(r => r.id === 'div_0'));
  assert.ok(!RULES.some(r => r.id === 'add_0'));
  assert.ok(!RULES.some(r => r.id === 'sub_0'));
});

test('drawHiddenRules defaults to 4 rules and supports 1..5 distinct rules with max 2 per op type', () => {
  assert.equal(drawHiddenRules().length, 4);
  for (let count = 1; count <= 5; count++) {
    for (let i = 0; i < 20; i++) {
      const drawn = drawHiddenRules(count);
      assert.equal(drawn.length, count);
      const ids = new Set(drawn.map(r => r.id));
      assert.equal(ids.size, count);
      const counts = { add: 0, sub: 0, mul: 0, div: 0 };
      for (const r of drawn) counts[r.op]++;
      for (const c of Object.values(counts)) {
        assert.ok(c <= 2, `Op count exceeded 2: ${c}`);
      }
    }
  }
});

test('Exact rational arithmetic reduces fractions and formats integers without decimals', () => {
  const a = makeRational(10n, 1n);
  const b = divRational(a, makeRational(3n, 1n)); // 10/3
  assert.equal(formatRational(b), '10/3');
  const c = addRational(b, makeRational(2n, 3n)); // 12/3 = 4
  assert.equal(formatRational(c), '4');
});

test('Spec 4.3 example: (0 + 2 + 4 + 5) * 3 * 6 = 198', () => {
  const hidden = ['add_1', 'add_2', 'add_3', 'add_4', 'add_5'].map(id => ({ id }));
  const order = ['p1', 'p2', 'p3', 'p4'];
  const subs = {
    p1: { singleGuess: 'add_3', fullAnswer: null, fullSubmittedThisRound: false },
    p2: { singleGuess: 'mul_3', fullAnswer: null, fullSubmittedThisRound: false },
    p3: { singleGuess: 'add_1', fullAnswer: null, fullSubmittedThisRound: false },
    p4: { singleGuess: 'mul_6', fullAnswer: null, fullSubmittedThisRound: false }
  };

  const res = evaluateRound(0, hidden, order, subs);
  assert.equal(res.result.display, '198');
  assert.equal(res.playerResults.p1.singleStatus, 'hit');
  assert.equal(res.playerResults.p1.singlePoints, 1);
  assert.equal(res.playerResults.p2.singleStatus, 'miss');
  assert.equal(res.playerResults.p2.singlePoints, 0);
  assert.equal(res.playerResults.p3.singleStatus, 'hit');
  assert.equal(res.playerResults.p4.singleStatus, 'miss');
});

test('Spec 4.4 multiple players hitting same rule pause it once and each get +1', () => {
  const hidden = ['add_3', 'add_1', 'add_2', 'add_4', 'add_5'].map(id => ({ id }));
  const order = ['p1', 'p2', 'p3'];
  const subs = {
    p1: { singleGuess: 'add_3', fullAnswer: null, fullSubmittedThisRound: false },
    p2: { singleGuess: 'add_3', fullAnswer: null, fullSubmittedThisRound: false },
    p3: { singleGuess: 'mul_5', fullAnswer: null, fullSubmittedThisRound: false }
  };
  const res = evaluateRound(0, hidden, order, subs);
  // (0 + 1 + 2 + 4 + 5) * 5 = 12 * 5 = 60
  assert.equal(res.result.display, '60');
  assert.equal(res.playerResults.p1.singlePoints, 1);
  assert.equal(res.playerResults.p2.singlePoints, 1);
  assert.equal(res.playerResults.p3.singlePoints, 0);
});

test('Spec 5.3 incomplete full answer is always wrong', () => {
  const hidden = ['add_1', 'add_2', 'add_3', 'add_4', 'add_5'].map(id => ({ id }));
  const res = evaluateRound(0, hidden, ['p1'], {
    p1: { singleGuess: null, fullAnswer: ['add_1', 'add_2', 'add_3', 'add_4', null], fullSubmittedThisRound: true }
  });
  assert.equal(res.playerResults.p1.fullCorrect, false);
  assert.equal(res.playerResults.p1.fullPoints, 0);
  assert.equal(res.anyFullCorrect, false);
});

test('Spec 7.2 ranking tie-breakers work accurately', () => {
  const ranked = rankPlayers([
    { id: 'a', score: 16, crackedRound: 3, hitCount: 1, fullSubmitCount: 2 },
    { id: 'b', score: 16, crackedRound: 2, hitCount: 1, fullSubmitCount: 5 },
    { id: 'c', score: 16, crackedRound: 3, hitCount: 1, fullSubmitCount: 2 }
  ]);
  assert.equal(ranked[0].id, 'b');
  assert.equal(ranked[0].rank, 1);
  assert.equal(ranked[1].rank, 2);
  assert.equal(ranked[2].rank, 2);
});

test('RoomManager enforces strict server-side information isolation', () => {
  const rm = new RoomManager({ roundDurationMs: 5000 });
  const room = rm.createRoom({ mode: 'private', hostPlayer: { id: 'h1', name: 'Host' } });
  rm.joinRoom(room.id, { id: 'p2', name: 'P2' });
  rm.setReady(room.id, 'p2', true);
  rm.startGame(room.id, 'h1');
  rm.joinAsSpectator(room.id, { id: 'spec1', name: 'Spec' });

  rm.submitSingleGuess(room.id, 'h1', 'add_1');
  rm.submitSingleGuess(room.id, 'p2', 'mul_2');

  const h1View = rm.sanitizeRoomForClient(room, 'h1');
  const p2View = rm.sanitizeRoomForClient(room, 'p2');
  const specView = rm.sanitizeRoomForClient(room, 'spec1');

  // Never leak hiddenRules or score during playing
  assert.equal(h1View.hiddenRules, null);
  assert.equal(p2View.hiddenRules, null);
  assert.equal(specView.hiddenRules, null);
  assert.equal(h1View.players[0].score, undefined);
  assert.ok(h1View.baselineResult && typeof h1View.baselineResult.display === 'string');

  // h1 sees own current guess, p2 does not
  assert.equal(h1View.me.singleGuess, 'add_1');
  assert.equal(p2View.me.singleGuess, 'mul_2');
  assert.equal(specView.me, null);

  // Resolve round and check spectator isolation
  rm.resolveCurrentRound(room.id);
  const specAfter = rm.sanitizeRoomForClient(room, 'spec1');
  const p2After = rm.sanitizeRoomForClient(room, 'p2');

  // Spectator sees status, NOT the guessed rule ID
  assert.equal(specAfter.rounds[0].submissions[0].singleGuess, null);
  assert.ok(['hit', 'miss', 'none'].includes(specAfter.rounds[0].submissions[0].singleStatus));
  // Participant sees resolved singleGuess
  assert.ok(p2After.rounds[0].submissions.some(s => s.singleGuess === 'add_1'));

  rm._destroyRoom(room.id);
});

test('AI deduction engine returns valid singleGuess across all 4 difficulties', () => {
  const aiView = {
    initialValue: 10,
    rounds: [
      {
        roundNumber: 1,
        result: { n: '15', d: '7', display: '15/7' },
        playerOrder: ['p1'],
        submissions: [{ playerId: 'p1', singleGuess: 'add_1', singleStatus: 'miss' }]
      }
    ],
    myFullHistory: []
  };

  for (const diff of ['easy', 'medium', 'hard', 'expert']) {
    const move = decideAiMove(diff, aiView);
    assert.ok(typeof move.singleGuess === 'string' && move.singleGuess.length > 0);
  }
});

test('Initial value is never 0 and [0, 0] range is rejected', () => {
  const rm = new RoomManager();
  for (let i = 0; i < 30; i++) {
    const r = rm.createRoom({ mode: 'solo', hostPlayer: { id: 'h1', name: 'Host' }, minInitial: -1, maxInitial: 1 });
    rm.startGame(r.id, 'h1');
    assert.notEqual(r.initialValue, 0);
    rm._destroyRoom(r.id);
  }
  const r2 = rm.createRoom({ mode: 'solo', hostPlayer: { id: 'h1', name: 'Host' } });
  assert.throws(() => rm.updateSettings(r2.id, 'h1', { minInitial: 0, maxInitial: 0 }));
  rm._destroyRoom(r2.id);
});

test('Multiple AIs of the same difficulty exhibit stochastic diversity', () => {
  const aiView = {
    initialValue: 10,
    baselineResult: { n: '15', d: '7', display: '15/7' },
    rounds: [],
    myFullHistory: []
  };

  for (const diff of ['easy', 'medium', 'hard', 'expert']) {
    const guesses = new Set();
    for (let i = 0; i < 20; i++) {
      guesses.add(decideAiMove(diff, aiView).singleGuess);
    }
    assert.ok(guesses.size >= 2, `Expected stochastic diversity for ${diff}, got ${guesses.size}`);
  }
});

test('RoomManager defaults to 4 rules and supports 1..5 rules in private/solo rooms', () => {
  const rm = new RoomManager();
  const r = rm.createRoom({ mode: 'solo', hostPlayer: { id: 'h1', name: 'Host' } });
  assert.equal(r.ruleCount, 4);
  rm.updateSettings(r.id, 'h1', { minInitial: -10, maxInitial: 10, ruleCount: 2 });
  assert.equal(r.ruleCount, 2);
  rm.startGame(r.id, 'h1');
  assert.equal(r.hiddenRules.length, 2);
  assert.throws(() => rm.submitFullAnswer(r.id, 'h1', ['add_1', 'add_2', 'add_3']));
  rm.submitFullAnswer(r.id, 'h1', ['add_1', 'add_2']);
  rm._destroyRoom(r.id);
});

test('Expert and Hard AI can deduce and submit fullAnswer from hits and constraints', () => {
  // Hidden: +2 -> *3 -> -1 -> /5, initial 10 => (((10+2)*3)-1)/5 = 35/5 = 7
  const aiView = {
    ruleCount: 4,
    initialValue: 10,
    baselineResult: { n: '7', d: '1', display: '7' },
    rounds: [
      {
        roundNumber: 1,
        // +2 paused => ((10*3)-1)/5 = 29/5
        result: { n: '29', d: '5', display: '29/5' },
        playerOrder: ['p1'],
        submissions: [{ playerId: 'p1', singleGuess: 'add_2', singleStatus: 'hit' }]
      },
      {
        roundNumber: 2,
        // *3 paused => ((10+2)-1)/5 = 11/5
        result: { n: '11', d: '5', display: '11/5' },
        playerOrder: ['p1'],
        submissions: [{ playerId: 'p1', singleGuess: 'mul_3', singleStatus: 'hit' }]
      },
      {
        roundNumber: 3,
        // -1 paused => ((10+2)*3)/5 = 36/5
        result: { n: '36', d: '5', display: '36/5' },
        playerOrder: ['p1'],
        submissions: [{ playerId: 'p1', singleGuess: 'sub_1', singleStatus: 'hit' }]
      }
    ],
    myFullHistory: []
  };

  const hardMove = decideAiMove('hard', aiView);
  const expertMove = decideAiMove('expert', aiView);
  assert.deepEqual(hardMove.fullAnswer, ['add_2', 'mul_3', 'sub_1', 'div_5']);
  assert.deepEqual(expertMove.fullAnswer, ['add_2', 'mul_3', 'sub_1', 'div_5']);
});

test('anonymousFullCombos includes only complete submissions and hides submitter identity', () => {
  const rm = new RoomManager({ roundDurationMs: 60000 });
  const r = rm.createRoom({ mode: 'private', hostPlayer: { id: 'h1', name: 'Host' } });
  rm.joinRoom(r.id, { id: 'p2', name: 'P2' });
  rm.setReady(r.id, 'p2', true);
  rm.startGame(r.id, 'h1');

  // h1 submits complete 4 rules, p2 submits incomplete 3 rules + null
  rm.submitFullAnswer(r.id, 'h1', ['add_1', 'add_2', 'mul_2', 'div_3']);
  rm.submitFullAnswer(r.id, 'p2', ['sub_1', 'sub_2', 'mul_3', null]);
  rm.resolveCurrentRound(r.id);

  const p2View = rm.sanitizeRoomForClient(r, 'p2');
  assert.equal(p2View.rounds[0].anonymousFullCombos.length, 1);
  assert.deepEqual(p2View.rounds[0].anonymousFullCombos[0], ['add_1', 'add_2', 'mul_2', 'div_3']);
  rm._destroyRoom(r.id);
});
