import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { initFirebaseAdmin, getFirebaseClientConfig, verifyIdToken, getPlayerStats } from './firebase.js';
import { RoomManager } from './roomManager.js';
import { RULES } from '../shared/rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const SHARED_DIR = path.join(ROOT_DIR, 'shared');

const PORT = Number(process.env.PORT || 8080);

initFirebaseAdmin();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

// Track connected WebSocket clients: ws -> { clientId, uid, name, roomId }
const clients = new Map();

const roomManager = new RoomManager({
  onBroadcast: (room, specificPlayerId = null) => {
    for (const [ws, meta] of clients.entries()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (meta.roomId !== room.id) continue;
      if (specificPlayerId && meta.clientId !== specificPlayerId) continue;

      const state = roomManager.sanitizeRoomForClient(room, meta.clientId);
      ws.send(JSON.stringify({ type: 'room_state', room: state }));
    }
  }
});

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function serveStaticFile(res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/health') {
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/config') {
    return sendJson(res, 200, {
      firebase: getFirebaseClientConfig(),
      rulesCount: RULES.length
    });
  }

  if (pathname === '/api/rooms') {
    return sendJson(res, 200, { rooms: roomManager.listPublicRooms() });
  }

  if (pathname === '/api/stats') {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    const user = await verifyIdToken(token);
    if (!user) {
      return sendJson(res, 401, { error: '需要登入 Google 帳號才能查看雲端長期統計' });
    }
    const stats = await getPlayerStats(user.uid);
    return sendJson(res, 200, { uid: user.uid, name: user.name, stats });
  }

  // Serve shared ES modules to browser safely
  if (pathname.startsWith('/shared/')) {
    const rel = path.normalize(pathname.slice('/shared/'.length));
    if (rel.startsWith('..')) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    return serveStaticFile(res, path.join(SHARED_DIR, rel));
  }

  // Serve public static assets
  const target = pathname === '/' ? 'index.html' : pathname.slice(1);
  const safePath = path.normalize(target);
  if (safePath.startsWith('..')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (fs.existsSync(fullPath) && !fs.statSync(fullPath).isDirectory()) {
    return serveStaticFile(res, fullPath);
  }

  return serveStaticFile(res, path.join(PUBLIC_DIR, 'index.html'));
});

const wss = new WebSocketServer({ server });

function sendWs(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

wss.on('connection', ws => {
  const clientId = crypto.randomUUID();
  clients.set(ws, {
    clientId,
    uid: null,
    name: '訪客',
    roomId: null
  });

  sendWs(ws, { type: 'connected', clientId, serverNow: Date.now() });

  ws.on('message', async raw => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return sendWs(ws, { type: 'error', message: '無效的訊息格式' });
    }

    const meta = clients.get(ws);
    if (!meta) return;

    try {
      switch (msg.type) {
        case 'hello': {
          if (msg.clientId && typeof msg.clientId === 'string' && msg.clientId.length <= 64) {
            meta.clientId = msg.clientId;
          }
          if (msg.name && typeof msg.name === 'string') {
            meta.name = msg.name.trim().slice(0, 24) || meta.name;
          }
          if (msg.idToken) {
            const user = await verifyIdToken(msg.idToken);
            if (user) {
              meta.uid = user.uid;
              if (!msg.name) meta.name = user.name;
            }
          }
          sendWs(ws, {
            type: 'identity',
            clientId: meta.clientId,
            uid: meta.uid,
            name: meta.name,
            serverNow: Date.now()
          });

          // Auto-rejoin if client was in a room
          if (msg.roomId) {
            const room = roomManager.getRoom(msg.roomId);
            if (room && room.players.has(meta.clientId) && !room.players.get(meta.clientId).forfeited) {
              meta.roomId = room.id;
              roomManager.joinRoom(room.id, { id: meta.clientId, uid: meta.uid, name: meta.name });
            }
          }
          break;
        }

        case 'create_room': {
          if (meta.roomId) {
            roomManager.handleDisconnect(meta.roomId, meta.clientId);
          }
          const room = roomManager.createRoom({
            mode: msg.mode === 'solo' ? 'solo' : msg.mode === 'public' ? 'public' : 'private',
            hostPlayer: { id: meta.clientId, uid: meta.uid, name: meta.name },
            minInitial: msg.minInitial ?? -20,
            maxInitial: msg.maxInitial ?? 20,
            ruleCount: msg.ruleCount
          });
          meta.roomId = room.id;
          sendWs(ws, { type: 'room_state', room: roomManager.sanitizeRoomForClient(room, meta.clientId) });
          break;
        }

        case 'join_public': {
          if (meta.roomId) {
            roomManager.handleDisconnect(meta.roomId, meta.clientId);
          }
          const room = roomManager.findOrCreatePublicRoom({
            id: meta.clientId,
            uid: meta.uid,
            name: meta.name
          });
          meta.roomId = room.id;
          sendWs(ws, { type: 'room_state', room: roomManager.sanitizeRoomForClient(room, meta.clientId) });
          break;
        }

        case 'join_code': {
          const room = roomManager.getRoomByCode(msg.code);
          if (!room) throw new Error('找不到該房間代碼');
          if (meta.roomId && meta.roomId !== room.id) {
            roomManager.handleDisconnect(meta.roomId, meta.clientId);
          }
          roomManager.joinRoom(room.id, { id: meta.clientId, uid: meta.uid, name: meta.name });
          meta.roomId = room.id;
          sendWs(ws, { type: 'room_state', room: roomManager.sanitizeRoomForClient(room, meta.clientId) });
          break;
        }

        case 'join_spectator': {
          const room = msg.roomId
            ? roomManager.getRoom(msg.roomId)
            : roomManager.getRoomByCode(msg.code);
          if (!room) throw new Error('找不到房間');
          if (meta.roomId && meta.roomId !== room.id) {
            roomManager.handleDisconnect(meta.roomId, meta.clientId);
          }
          roomManager.joinAsSpectator(room.id, { id: meta.clientId, name: meta.name });
          meta.roomId = room.id;
          sendWs(ws, { type: 'room_state', room: roomManager.sanitizeRoomForClient(room, meta.clientId) });
          break;
        }

        case 'set_ready': {
          if (!meta.roomId) return;
          roomManager.setReady(meta.roomId, meta.clientId, msg.ready);
          break;
        }

        case 'update_settings': {
          if (!meta.roomId) return;
          roomManager.updateSettings(meta.roomId, meta.clientId, {
            minInitial: msg.minInitial,
            maxInitial: msg.maxInitial,
            ruleCount: msg.ruleCount
          });
          break;
        }

        case 'add_ai': {
          if (!meta.roomId) return;
          roomManager.addAiPlayer(meta.roomId, meta.clientId, msg.difficulty);
          break;
        }

        case 'kick_player': {
          if (!meta.roomId) return;
          roomManager.kickPlayer(meta.roomId, meta.clientId, msg.targetId);
          break;
        }

        case 'start_game': {
          if (!meta.roomId) return;
          roomManager.startGame(meta.roomId, meta.clientId);
          break;
        }

        case 'submit_single': {
          if (!meta.roomId) return;
          roomManager.submitSingleGuess(meta.roomId, meta.clientId, msg.ruleId ?? null);
          break;
        }

        case 'submit_full': {
          if (!meta.roomId) return;
          roomManager.submitFullAnswer(meta.roomId, meta.clientId, msg.slots);
          break;
        }

        case 'forfeit': {
          if (!meta.roomId) return;
          roomManager.forfeitPlayer(meta.roomId, meta.clientId);
          meta.roomId = null;
          sendWs(ws, { type: 'left_room' });
          break;
        }

        case 'leave_waiting': {
          if (!meta.roomId) return;
          roomManager.handleDisconnect(meta.roomId, meta.clientId);
          meta.roomId = null;
          sendWs(ws, { type: 'left_room' });
          break;
        }

        case 'ping': {
          sendWs(ws, { type: 'pong', serverNow: Date.now() });
          break;
        }
      }
    } catch (err) {
      sendWs(ws, { type: 'error', message: err.message || '操作失敗' });
    }
  });

  ws.on('close', () => {
    const meta = clients.get(ws);
    if (meta && meta.roomId) {
      roomManager.handleDisconnect(meta.roomId, meta.clientId);
    }
    clients.delete(ws);
  });
});

server.listen(PORT, () => {
  console.log(`《猜規則》伺服器啟動於 http://localhost:${PORT}`);
});
