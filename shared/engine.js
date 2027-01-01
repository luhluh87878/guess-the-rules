import { makeRational, serializeRational } from './rational.js';
import { applyRule, getRuleById } from './rules.js';

/**
 * Evaluate a single round of Guess the Rules.
 *
 * @param {number} initialInt - Initial integer value
 * @param {Array<{id: string}>} hiddenRules - 5 hidden rules in order
 * @param {Array<string>} playerOrder - Ordered list of active participant IDs for this round
 * @param {Object<string, { singleGuess: string|null, fullAnswer: Array<string|null>|null, fullSubmittedThisRound: boolean }>} submissions
 * @returns {Object} Round evaluation result
 */
export function evaluateRound(initialInt, hiddenRules, playerOrder, submissions) {
  const hiddenIds = hiddenRules.map(r => (typeof r === 'string' ? r : r.id));
  const hiddenSet = new Set(hiddenIds);

  const pausedIndices = new Set();
  const wrongRuleIds = [];
  const playerResults = {};

  let anyFullCorrect = false;

  for (const playerId of playerOrder) {
    const sub = submissions[playerId] || {
      singleGuess: null,
      fullAnswer: null,
      fullSubmittedThisRound: false
    };

    const singleGuess = sub.singleGuess || null;
    let singleStatus = 'none'; // 'hit' | 'miss' | 'none'
    let singlePoints = 0;

    if (singleGuess !== null) {
      if (hiddenSet.has(singleGuess)) {
        singleStatus = 'hit';
        singlePoints = 1;
        // Pause matching hidden rule (if multiple players hit same rule, it only pauses once)
        const idx = hiddenIds.indexOf(singleGuess);
        if (idx !== -1) {
          pausedIndices.add(idx);
        }
      } else {
        singleStatus = 'miss';
        singlePoints = 0;
        wrongRuleIds.push(singleGuess);
      }
    }

    // Evaluate full answer: must have all ruleCount non-null rules matching hiddenIds in exact order
    const ruleCount = hiddenIds.length;
    const fullAnswer = Array.isArray(sub.fullAnswer) ? sub.fullAnswer : null;
    const isComplete =
      fullAnswer !== null &&
      fullAnswer.length === ruleCount &&
      fullAnswer.every(id => typeof id === 'string' && getRuleById(id) !== null);

    let fullCorrect = false;
    if (isComplete) {
      fullCorrect = fullAnswer.every((id, idx) => id === hiddenIds[idx]);
    }

    const fullPoints = fullCorrect ? 15 : 0;
    if (fullCorrect) {
      anyFullCorrect = true;
    }

    playerResults[playerId] = {
      singleGuess,
      singleStatus,
      singlePoints,
      fullAnswer: fullAnswer ? [...fullAnswer] : new Array(ruleCount).fill(null),
      fullSubmittedThisRound: Boolean(sub.fullSubmittedThisRound),
      fullCorrect,
      fullPoints,
      totalRoundPoints: singlePoints + fullPoints
    };
  }

  // Execute arithmetic:
  // 1. Start from initialInt every round
  let current = makeRational(BigInt(initialInt), 1n);

  // 2. Execute unpaused hidden rules in their hidden order
  for (let i = 0; i < hiddenIds.length; i++) {
    if (!pausedIndices.has(i)) {
      current = applyRule(current, hiddenIds[i]);
    }
  }

  // 3. Execute wrong guesses in player participation order
  for (const wrongId of wrongRuleIds) {
    current = applyRule(current, wrongId);
  }

  return {
    result: serializeRational(current),
    pausedIndices: Array.from(pausedIndices),
    wrongRuleIds,
    playerResults,
    anyFullCorrect
  };
}

/**
 * Rank players at game end according to Section 7.2:
 * 1. Higher total score
 * 2. Earlier full-crack round (null = never cracked, loses to any cracked)
 * 3. More total single-rule hits
 * 4. Fewer full-answer submission rounds
 * 5. Exact tie -> same rank
 */
export function rankPlayers(players) {
  const sorted = [...players].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;

    const aCracked = a.crackedRound !== null && a.crackedRound !== undefined;
    const bCracked = b.crackedRound !== null && b.crackedRound !== undefined;
    if (aCracked !== bCracked) return aCracked ? -1 : 1;
    if (aCracked && bCracked && a.crackedRound !== b.crackedRound) {
      return a.crackedRound - b.crackedRound;
    }

    if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount;
    if (a.fullSubmitCount !== b.fullSubmitCount) {
      return a.fullSubmitCount - b.fullSubmitCount;
    }
    return 0;
  });

  let currentRank = 1;
  return sorted.map((p, idx) => {
    if (idx > 0) {
      const prev = sorted[idx - 1];
      const isTied =
        prev.score === p.score &&
        prev.crackedRound === p.crackedRound &&
        prev.hitCount === p.hitCount &&
        prev.fullSubmitCount === p.fullSubmitCount;
      if (!isTied) {
        currentRank = idx + 1;
      }
    }
    return { ...p, rank: currentRank };
  });
}
