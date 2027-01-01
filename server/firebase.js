import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'firebase-applet-config.json');
const LOCAL_STATS_PATH = path.join(ROOT_DIR, 'server', 'local-stats.json');

let firebaseConfig = null;
let db = null;
let auth = null;
let firestoreAvailable = false;

export function getFirebaseClientConfig() {
  if (!firebaseConfig && fs.existsSync(CONFIG_PATH)) {
    firebaseConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  return firebaseConfig;
}

export function initFirebaseAdmin() {
  const cfg = getFirebaseClientConfig();
  if (!cfg) {
    console.warn('[Firebase] firebase-applet-config.json not found; using local stats fallback.');
    return;
  }

  try {
    if (admin.apps.length === 0) {
      admin.initializeApp({
        projectId: cfg.projectId
      });
    }
    auth = admin.auth();
    const databaseId = cfg.firestoreDatabaseId || '(default)';
    db = getFirestore(admin.app(), databaseId);
    firestoreAvailable = true;
    console.log(`[Firebase] Initialized for project=${cfg.projectId}, db=${databaseId}`);
  } catch (err) {
    console.warn('[Firebase] Admin init warning:', err.message);
    firestoreAvailable = false;
  }
}

export async function verifyIdToken(idToken) {
  if (!idToken || !auth) return null;
  try {
    const decoded = await auth.verifyIdToken(idToken);
    return {
      uid: decoded.uid,
      name: decoded.name || decoded.email?.split('@')[0] || '玩家',
      email: decoded.email || null
    };
  } catch {
    return null;
  }
}

function readLocalStatsFile() {
  try {
    if (fs.existsSync(LOCAL_STATS_PATH)) {
      return JSON.parse(fs.readFileSync(LOCAL_STATS_PATH, 'utf8'));
    }
  } catch {
    // ignore
  }
  return {};
}

function writeLocalStatsFile(data) {
  try {
    fs.writeFileSync(LOCAL_STATS_PATH, JSON.stringify(data, null, 2));
  } catch {
    // ignore
  }
}

function formatStatsDoc(doc) {
  const gamesPlayed = doc.gamesPlayed || 0;
  const gamesWon = doc.gamesWon || 0;
  const crackedGames = doc.crackedGames || 0;
  const totalCrackRounds = doc.totalCrackRounds || 0;
  const hitRateSum = doc.hitRateSum || 0;
  const hitRateGames = doc.hitRateGames || 0;

  return {
    gamesPlayed,
    gamesWon,
    crackedGames,
    avgCrackRounds: crackedGames > 0 ? Number((totalCrackRounds / crackedGames).toFixed(2)) : null,
    winRate: gamesPlayed > 0 ? Number(((gamesWon / gamesPlayed) * 100).toFixed(1)) : null,
    avgHitRate: hitRateGames > 0 ? Number(((hitRateSum / hitRateGames) * 100).toFixed(1)) : null
  };
}

export async function getPlayerStats(uid) {
  if (!uid) return formatStatsDoc({});

  if (firestoreAvailable && db) {
    try {
      const snap = await db.collection('player_stats').doc(uid).get();
      if (snap.exists) {
        return formatStatsDoc(snap.data());
      }
      return formatStatsDoc({});
    } catch (err) {
      console.warn('[Firebase] Firestore read failed, falling back to local:', err.message);
    }
  }

  const all = readLocalStatsFile();
  return formatStatsDoc(all[uid] || {});
}

/**
 * Record formal game stats for a real human player (Section 12).
 * Only called for formal games (public or private with >=2 humans, not AI/solo, not forfeited, not vanished).
 */
export async function recordPlayerGameStats(uid, gameSummary) {
  if (!uid) return;

  const { won, crackedRound, hitsInActiveRounds, guessesInActiveRounds } = gameSummary;
  const hasGuesses = guessesInActiveRounds > 0;
  const gameHitRatio = hasGuesses ? hitsInActiveRounds / guessesInActiveRounds : 0;

  if (firestoreAvailable && db) {
    try {
      const ref = db.collection('player_stats').doc(uid);
      await db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        const prev = snap.exists ? snap.data() : {};
        const next = {
          gamesPlayed: (prev.gamesPlayed || 0) + 1,
          gamesWon: (prev.gamesWon || 0) + (won ? 1 : 0),
          crackedGames: (prev.crackedGames || 0) + (crackedRound ? 1 : 0),
          totalCrackRounds: (prev.totalCrackRounds || 0) + (crackedRound || 0),
          hitRateSum: (prev.hitRateSum || 0) + (hasGuesses ? gameHitRatio : 0),
          hitRateGames: (prev.hitRateGames || 0) + (hasGuesses ? 1 : 0),
          updatedAt: new Date().toISOString()
        };
        tx.set(ref, next, { merge: true });
      });
      return;
    } catch (err) {
      console.warn('[Firebase] Firestore write failed, falling back to local:', err.message);
    }
  }

  const all = readLocalStatsFile();
  const prev = all[uid] || {};
  all[uid] = {
    gamesPlayed: (prev.gamesPlayed || 0) + 1,
    gamesWon: (prev.gamesWon || 0) + (won ? 1 : 0),
    crackedGames: (prev.crackedGames || 0) + (crackedRound ? 1 : 0),
    totalCrackRounds: (prev.totalCrackRounds || 0) + (crackedRound || 0),
    hitRateSum: (prev.hitRateSum || 0) + (hasGuesses ? gameHitRatio : 0),
    hitRateGames: (prev.hitRateGames || 0) + (hasGuesses ? 1 : 0),
    updatedAt: new Date().toISOString()
  };
  writeLocalStatsFile(all);
}
