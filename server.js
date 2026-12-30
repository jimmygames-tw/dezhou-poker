'use strict';
/* 德州撲克獨立版伺服器：Node 內建模組、零 npm 依賴
 * 啟動：node server.js（PORT 環境變數，預設 8080）
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Game, PERSONALITIES } = require('./game');

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(__dirname, 'public');
const rooms = new Map(); // code -> {game, hostId, tokens:Map<playerId,token>, createdAt, emptySince}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newRoomCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  } while (rooms.has(code));
  return code;
}
function newToken() { return crypto.randomBytes(16).toString('hex'); }

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

/* 角色（純外觀，不影響牌局規則）：由 server.js 保管並合併進狀態，game.js 不動 */
const CHAR_KEYS = ['knight', 'prince', 'pink', 'ninja', 'hunter', 'mage'];
function validChar(c) { return CHAR_KEYS.includes(c) ? c : null; }
function defaultChar(playerId) {
  let h = 0;
  for (const ch of String(playerId)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CHAR_KEYS[h % CHAR_KEYS.length];
}
function pickBotChar(room) {
  const used = new Set(room.avatars.values());
  const free = CHAR_KEYS.filter(c => !used.has(c));
  const pool = free.length ? free : CHAR_KEYS;
  return pool[crypto.randomInt(0, pool.length)];
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
function authPlayer(room, body) {
  const p = room.game.player(body.playerId);
  if (!p) return null;
  if (room.tokens.get(body.playerId) !== body.token) return null;
  return p;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);

  // ---------- API ----------
  if (parts[0] === 'api') {
    try {
      // POST /api/rooms 開房
      if (req.method === 'POST' && parts.length === 2 && parts[1] === 'rooms') {
        const body = await readBody(req);
        if (body.deep) return sendJson(res, 400, { error: '深籌桌即將推出（深籌桌券），目前無法開啟' });
        const game = new Game({ mode: body.mode, minPlayers: body.minPlayers, sb: 10, bb: 20 });
        const code = newRoomCode();
        const host = game.addPlayer(body.name || '房主', false);
        const room = { game, hostId: host.id, tokens: new Map([[host.id, newToken()]]), avatars: new Map(), emotes: new Map(), createdAt: Date.now(), emptySince: 0 };
        room.avatars.set(host.id, validChar(body.avatar) || defaultChar(host.id));
        rooms.set(code, room);
        game.addLog(`🏠 ${host.name} 開了房間 ${code}（${game.mode === 'blood' ? '血條模式' : '一般模式'}，${game.minPlayers} 人到齊開局）`);
        return sendJson(res, 200, { roomCode: code, playerId: host.id, token: room.tokens.get(host.id), isHost: true });
      }
      const code = parts[2];
      const room = code ? rooms.get(code) : null;
      if (parts[1] !== 'rooms' || !room) return sendJson(res, 404, { error: '房間不存在' });
      const action = parts[3];

      if (req.method === 'GET' && action === 'state') {
        const pid = url.searchParams.get('playerId');
        const token = url.searchParams.get('token');
        if (!room.game.player(pid) || room.tokens.get(pid) !== token) return sendJson(res, 403, { error: '身分驗證失敗' });
        const view = room.game.viewFor(pid);
        view.roomCode = code;
        view.isHost = pid === room.hostId;
        view.youId = pid;
        // 合併外觀資料（角色＋即時表情），不經 game.js
        for (const pl of view.players) {
          pl.avatar = room.avatars.get(pl.id) || defaultChar(pl.id);
          const em = room.emotes.get(pl.id);
          if (em && Date.now() - em.at < 4500) pl.emote = em.emoji;
        }
        return sendJson(res, 200, view);
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        // POST /api/rooms/:code/join 加入（免 token）
        if (action === 'join') {
          if (room.game.players.length >= 9) return sendJson(res, 400, { error: '這桌已滿（9 人）' });
          const p = room.game.addPlayer(body.name || '玩家', false);
          if (!p) return sendJson(res, 400, { error: '加入失敗' });
          room.tokens.set(p.id, newToken());
          room.avatars.set(p.id, validChar(body.avatar) || defaultChar(p.id));
          room.game.addLog(`👋 ${p.name} 加入牌桌`);
          room.game.maybeStart();
          return sendJson(res, 200, { roomCode: code, playerId: p.id, token: room.tokens.get(p.id), isHost: false });
        }
        const me = authPlayer(room, body);
        if (!me) return sendJson(res, 403, { error: '身分驗證失敗' });
        if (action === 'action') {
          const r = room.game.act(me.id, body.type, body.raiseTo);
          return sendJson(res, r.error ? 400 : 200, r);
        }
        if (action === 'show') {
          const r = room.game.showDecision(me.id, body.choice, body.mode2);
          return sendJson(res, r.error ? 400 : 200, r);
        }
        if (action === 'bot') {
          if (me.id !== room.hostId) return sendJson(res, 403, { error: '只有房主能管理電腦玩家' });
          if (body.op === 'add') {
            if (room.game.players.length >= 9) return sendJson(res, 400, { error: '這桌已滿（9 人）' });
            const names = ['阿傑', '小美', '大樹', '安娜', '老K', '皮皮', '文文', '阿國'];
            const used = new Set(room.game.players.map(p => p.name));
            const nm = names.find(n => !used.has('電腦・' + n)) || '電腦' + (room.game.players.length + 1);
            const bot = room.game.addPlayer('電腦・' + nm.replace('電腦・', ''), true);
            room.avatars.set(bot.id, pickBotChar(room));
            room.game.addLog(`🤖 房主加入電腦玩家 ${bot.name}（${PERSONALITIES[bot.personality].label}型）`);
            room.game.maybeStart();
            return sendJson(res, 200, { ok: true, botId: bot.id });
          }
          if (body.op === 'remove') {
            const bot = room.game.players.find(p => p.isBot);
            if (!bot) return sendJson(res, 400, { error: '目前沒有電腦玩家' });
            room.game.removePlayer(bot.id);
            room.tokens.delete(bot.id);
            room.avatars.delete(bot.id); room.emotes.delete(bot.id);
            room.game.addLog(`🤖 房主移除電腦玩家 ${bot.name}`);
            return sendJson(res, 200, { ok: true });
          }
          return sendJson(res, 400, { error: '未知操作' });
        }
        if (action === 'restart') {
          if (me.id !== room.hostId) return sendJson(res, 403, { error: '只有房主能重開' });
          const r = room.game.restart();
          return sendJson(res, r.error ? 400 : 200, r);
        }
        if (action === 'emote') {
          const emoji = String(body.emoji || '').slice(0, 16);
          if (!emoji) return sendJson(res, 400, { error: '表情不可為空' });
          room.emotes.set(me.id, { emoji, at: Date.now() });
          return sendJson(res, 200, { ok: true });
        }
        if (action === 'leave') {
          room.game.removePlayer(me.id);
          room.tokens.delete(me.id);
          room.avatars.delete(me.id); room.emotes.delete(me.id);
          if (me.id === room.hostId) {
            const next = room.game.players.find(p => !p.isBot);
            room.hostId = next ? next.id : null;
          }
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 404, { error: '未知 API' });
      }
      return sendJson(res, 405, { error: 'method not allowed' });
    } catch (e) {
      return sendJson(res, 500, { error: '伺服器錯誤：' + e.message });
    }
  }

  // ---------- 靜態檔案 ----------
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.normalize(path.join(PUBLIC_DIR, filePath));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// 主迴圈：推進所有房間（伺服器計時、電腦行動、超時處理）
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    room.game.tick(now);
    const humans = room.game.players.filter(p => !p.isBot);
    if (humans.length === 0) {
      if (!room.emptySince) room.emptySince = now;
      if (now - room.emptySince > 60000) rooms.delete(code);
    } else room.emptySince = 0;
  }
}, 200);

server.listen(PORT, () => {
  console.log(`德州撲克獨立版已啟動：http://localhost:${PORT}`);
});
