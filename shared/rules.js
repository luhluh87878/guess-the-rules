import { addRational, subRational, mulRational, divRational, makeRational } from './rational.js';

/**
 * 103 Fixed Arithmetic Rules:
 * - Addition: +1 to +17 (17)
 * - Subtraction: -1 to -17 (17)
 * - Multiplication: *-17 to *17 including 0 (35)
 * - Division: /-17 to /-1 and /1 to /17 (34)
 */
export const RULES = [];
export const RULE_MAP = new Map();

function addRule(op, value, symbol, label) {
  const id = `${op}_${value}`;
  const rule = {
    id,
    op,
    value,
    symbol,
    label,
    // Search aliases for user convenience (e.g. *3, /5, -4, +1)
    searchTokens: [
      label.toLowerCase(),
      `${symbol}${value}`,
      op === 'mul' ? `*${value}` : op === 'div' ? `/${value}` : op === 'sub' ? `-${value}` : `+${value}`
    ].join(' ')
  };
  RULES.push(rule);
  RULE_MAP.set(id, rule);
}

// 1. Addition: +1 to +17 (17)
for (let v = 1; v <= 17; v++) {
  addRule('add', v, '+', `+${v}`);
}

// 2. Subtraction: -1 to -17 (17)
for (let v = 1; v <= 17; v++) {
  addRule('sub', v, '−', `−${v}`);
}

// 3. Multiplication: ×-17 to ×17 including 0 (35)
for (let v = -17; v <= 17; v++) {
  addRule('mul', v, '×', `×${v}`);
}

// 4. Division: ÷-17 to ÷-1 and ÷1 to ÷17 (34)
for (let v = -17; v <= 17; v++) {
  if (v === 0) continue;
  addRule('div', v, '÷', `÷${v}`);
}

export function getRuleById(id) {
  return RULE_MAP.get(id) || null;
}

export function applyRule(rational, ruleOrId) {
  const rule = typeof ruleOrId === 'string' ? RULE_MAP.get(ruleOrId) : ruleOrId;
  if (!rule) {
    throw new Error(`Unknown rule: ${ruleOrId}`);
  }
  const val = makeRational(BigInt(rule.value), 1n);
  switch (rule.op) {
    case 'add':
      return addRational(rational, val);
    case 'sub':
      return subRational(rational, val);
    case 'mul':
      return mulRational(rational, val);
    case 'div':
      return divRational(rational, val);
    default:
      throw new Error(`Unknown op: ${rule.op}`);
  }
}

export function applyRuleSequence(initialRational, ruleIds) {
  let curr = initialRational;
  for (const id of ruleIds) {
    curr = applyRule(curr, id);
  }
  return curr;
}

/**
 * Draw N distinct rules (1..5, default 4) for a game:
 * - No duplicate rule ID
 * - At most 2 rules of the same op type (add, sub, mul, div)
 * - Randomize final hidden order
 */
export function drawHiddenRules(ruleCount = 4, rng = Math.random) {
  const count = Math.max(1, Math.min(5, Math.trunc(Number(ruleCount) || 4)));
  const pool = [...RULES];
  // Fisher-Yates shuffle
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  const chosen = [];
  const opCounts = { add: 0, sub: 0, mul: 0, div: 0 };

  for (const rule of pool) {
    if (opCounts[rule.op] < 2) {
      chosen.push(rule);
      opCounts[rule.op]++;
      if (chosen.length === count) break;
    }
  }

  // Shuffle chosen rules to guarantee random hidden order
  for (let i = chosen.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [chosen[i], chosen[j]] = [chosen[j], chosen[i]];
  }

  return chosen;
}
