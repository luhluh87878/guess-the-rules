import {
  makeRational,
  addRational,
  subRational,
  mulRational,
  divRational,
  eqRational,
  deserializeRational
} from '../shared/rational.js';
import { RULES, RULE_MAP, applyRule } from '../shared/rules.js';

/**
 * Invert a wrong guess rule on a rational value (when possible).
 * Returns null if not uniquely invertible (e.g. mul_0).
 */
function invertRule(r, ruleId) {
  const rule = RULE_MAP.get(ruleId);
  if (!rule) return null;
  const val = makeRational(BigInt(rule.value), 1n);
  switch (rule.op) {
    case 'add':
      return subRational(r, val);
    case 'sub':
      return addRational(r, val);
    case 'mul':
      if (rule.value === 0) return null;
      return divRational(r, val);
    case 'div':
      return mulRational(r, val);
    default:
      return null;
  }
}

/**
 * Extract what is publicly known from aiView (strictly isolated).
 */
function analyzePublicKnowledge(aiView) {
  const confirmedHits = new Set();
  const confirmedMisses = new Set();
  const opHitCounts = { add: 0, sub: 0, mul: 0, div: 0 };

  const roundConstraints = [];

  if (aiView.baselineResult) {
    const baseRat = deserializeRational(aiView.baselineResult);
    roundConstraints.push({
      roundNumber: 0,
      pausedThisRound: new Set(),
      wrongThisRound: [],
      rawResult: baseRat,
      targetHiddenOutput: baseRat
    });
  }

  for (const round of aiView.rounds) {
    const pausedThisRound = new Set();
    const wrongThisRound = [];

    for (const sub of round.submissions) {
      if (!sub.singleGuess) continue;
      if (sub.singleStatus === 'hit') {
        if (!confirmedHits.has(sub.singleGuess)) {
          confirmedHits.add(sub.singleGuess);
          const rule = RULE_MAP.get(sub.singleGuess);
          if (rule) opHitCounts[rule.op]++;
        }
        pausedThisRound.add(sub.singleGuess);
      } else if (sub.singleStatus === 'miss') {
        confirmedMisses.add(sub.singleGuess);
        wrongThisRound.push(sub.singleGuess);
      }
    }

    // Back out wrong guesses in reverse order to recover target output of unpaused hidden rules
    let targetHiddenOutput = deserializeRational(round.result);
    let invertible = true;
    for (let i = wrongThisRound.length - 1; i >= 0; i--) {
      const inv = invertRule(targetHiddenOutput, wrongThisRound[i]);
      if (inv === null) {
        invertible = false;
        break;
      }
      targetHiddenOutput = inv;
    }

    roundConstraints.push({
      roundNumber: round.roundNumber,
      pausedThisRound,
      wrongThisRound,
      rawResult: deserializeRational(round.result),
      targetHiddenOutput: invertible ? targetHiddenOutput : null
    });
  }

  const failedFullAnswers = new Set(
    (aiView.myFullHistory || [])
      .filter(h => !h.fullCorrect && Array.isArray(h.fullAnswer))
      .map(h => h.fullAnswer.join(','))
  );

  return {
    initialRational: makeRational(BigInt(aiView.initialValue), 1n),
    confirmedHits,
    confirmedMisses,
    opHitCounts,
    roundConstraints,
    failedFullAnswers
  };
}

function getCandidateRules(knowledge, respectOpLimit) {
  return RULES.filter(rule => {
    if (knowledge.confirmedHits.has(rule.id)) return false;
    if (knowledge.confirmedMisses.has(rule.id)) return false;
    if (respectOpLimit && knowledge.opHitCounts[rule.op] >= 2) return false;
    return true;
  });
}

function checkSequenceAgainstConstraints(seqIds, knowledge) {
  for (const rc of knowledge.roundConstraints) {
    if (rc.targetHiddenOutput === null) continue;
    let curr = knowledge.initialRational;
    for (const id of seqIds) {
      if (!rc.pausedThisRound.has(id)) {
        curr = applyRule(curr, id);
      }
    }
    if (!eqRational(curr, rc.targetHiddenOutput)) {
      return false;
    }
  }
  return true;
}

function permutations(arr) {
  if (arr.length <= 1) return [arr];
  const res = [];
  for (let i = 0; i < arr.length; i++) {
    const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
    for (const p of permutations(rest)) {
      res.push([arr[i], ...p]);
    }
  }
  return res;
}

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Compute prime-factor / denominator hints from round constraints.
 */
function scoreCandidateByMathClues(rule, knowledge) {
  let score = 0;
  for (const rc of knowledge.roundConstraints) {
    const target = rc.targetHiddenOutput;
    if (!target) continue;
    // If denominator > 1 and rule is div, check if |value| divides denominator
    if (target.d > 1n && rule.op === 'div') {
      const absV = BigInt(Math.abs(rule.value));
      if (absV > 1n && target.d % absV === 0n) {
        score += 5;
      }
    }
    // If target is 0 and not caused by initial 0, mul_0 is a strong candidate
    if (target.n === 0n && rule.id === 'mul_0') {
      score += 4;
    }
  }
  // Slightly prefer smaller/common numbers or div/mul for information gain
  if (Math.abs(rule.value) <= 10) score += 0.5;
  return score;
}

function pickWeightedTopK(scored, k, temperature = 1.0) {
  const sorted = [...scored].sort((a, b) => b.score - a.score);
  const pool = sorted.slice(0, Math.min(k, sorted.length));
  const maxScore = pool[0].score;
  const weights = pool.map(item => Math.exp((item.score - maxScore) / Math.max(0.1, temperature)));
  const total = weights.reduce((acc, w) => acc + w, 0);
  let r = Math.random() * total;
  for (let i = 0; i < pool.length; i++) {
    r -= weights[i];
    if (r <= 0) return pool[i].rule.id;
  }
  return pool[pool.length - 1].rule.id;
}

export function decideAiMove(difficulty, aiView) {
  const ruleCount = Math.max(1, Math.min(5, aiView.ruleCount || 4));
  const knowledge = analyzePublicKnowledge(aiView);
  const hitsArr = Array.from(knowledge.confirmedHits);

  // 1. Single-rule guess (AI MUST always submit a rule)
  let singleGuess = null;
  const respectOpLimit = difficulty !== 'easy';
  let candidates = getCandidateRules(knowledge, respectOpLimit);

  if (candidates.length === 0) {
    // All rules are known or all others eliminated; pick a confirmed hit to pause it or any rule
    candidates = hitsArr.length > 0 ? hitsArr.map(id => RULE_MAP.get(id)) : RULES;
  }

  if (difficulty === 'easy') {
    // Easy: Pure random among unconfirmed rules (shallow, no math clues, no op-limit elimination)
    singleGuess = pickRandom(candidates).id;
  } else if (difficulty === 'medium') {
    // Medium: Op-limit elimination + basic math clues with wide top-8 stochastic sampling
    const scored = candidates.map(r => ({
      rule: r,
      score: scoreCandidateByMathClues(r, knowledge) + Math.random() * 1.5
    }));
    singleGuess = pickWeightedTopK(scored, 8, 2.5);
  } else if (difficulty === 'hard') {
    // Hard: Math clues + op diversity + top-4 stochastic sampling so multiple Hard AIs diverge
    const scored = candidates.map(r => {
      let s = scoreCandidateByMathClues(r, knowledge);
      if (knowledge.opHitCounts[r.op] === 0) s += 0.8;
      s += Math.random() * 0.8;
      return { rule: r, score: s };
    });
    singleGuess = pickWeightedTopK(scored, 4, 1.4);
  } else {
    // Expert: Full information-gain heuristics + top-3 weighted sampling to avoid identical AI collisions
    const hasZeroTarget = knowledge.roundConstraints.some(rc => rc.targetHiddenOutput?.n === 0n);
    const scored = candidates.map(r => {
      let s = scoreCandidateByMathClues(r, knowledge);
      if (r.op === 'mul' || r.op === 'div') s += 1.4;
      if (knowledge.opHitCounts[r.op] === 0) s += 0.9;
      if (r.id === 'mul_0' && hasZeroTarget) s += 6;
      s += Math.random() * 0.6;
      return { rule: r, score: s };
    });
    singleGuess = pickWeightedTopK(scored, 3, 0.85);
  }

  // 2. Full-answer deduction
  let fullAnswer = null;

  if (hitsArr.length === ruleCount) {
    const allPerms = permutations(hitsArr);
    if (difficulty === 'easy') {
      const valid = allPerms.filter(p => !knowledge.failedFullAnswers.has(p.join(',')));
      if (valid.length > 0) {
        fullAnswer = pickRandom(valid);
      }
    } else if (difficulty === 'medium') {
      // Medium checks only the latest round constraint (shallower than Hard/Expert)
      const latestOnly = knowledge.roundConstraints.slice(-1);
      const shallowKnowledge = { ...knowledge, roundConstraints: latestOnly };
      const consistent = allPerms.filter(
        p =>
          !knowledge.failedFullAnswers.has(p.join(',')) &&
          checkSequenceAgainstConstraints(p, shallowKnowledge)
      );
      if (consistent.length > 0) {
        fullAnswer = pickRandom(consistent);
      }
    } else {
      const consistent = allPerms.filter(
        p =>
          !knowledge.failedFullAnswers.has(p.join(',')) &&
          checkSequenceAgainstConstraints(p, knowledge)
      );
      if (consistent.length > 0) {
        fullAnswer = pickRandom(consistent);
      }
    }
  } else if (hitsArr.length === ruleCount - 1 && (difficulty === 'hard' || difficulty === 'expert')) {
    // Deduce the last remaining rule by testing candidate rules against all round constraints
    const validCandidates = getCandidateRules(knowledge, true);
    const matchingSequences = [];

    for (const cand of validCandidates) {
      const fullSet = [...hitsArr, cand.id];
      const perms = permutations(fullSet);
      for (const p of perms) {
        if (knowledge.failedFullAnswers.has(p.join(','))) continue;
        if (checkSequenceAgainstConstraints(p, knowledge)) {
          matchingSequences.push(p);
          if (matchingSequences.length > 4) break;
        }
      }
      if (matchingSequences.length > 4) break;
    }

    if (matchingSequences.length === 1 || (difficulty === 'expert' && matchingSequences.length > 0 && matchingSequences.length <= 2)) {
      fullAnswer = pickRandom(matchingSequences);
    }
  }

  return {
    singleGuess,
    fullAnswer
  };
}
