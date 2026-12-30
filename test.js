'use strict';
/* 端到端自我測試：啟動伺服器 → 開房 → 加電腦 → 打完一手 → 驗證公平雜湊 → 驗證超時棄牌
 * 用法：node test.js（約需 40–60 秒，含 30 秒超時測試）
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

const PORT = 18099;
const BASE = `http://localhost:${PORT}`;
let failures = 0;
function check(label, cond, extra = '') {
  console.log((cond ? '✅' : '❌') + ' ' + label + (extra ? '（' + extra + '）' : ''));
  if (!cond) failures++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function api(path, body) {
  const opt = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
  const r = await fetch(BASE + path, opt);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
}
async function state(sess) {
  const r = await api(`/api/rooms/${sess.roomCode}/state?playerId=${sess.playerId}&token=${sess.token}`);
  return r.body;
}

async function main() {
  const server = spawn('node', ['server.js'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'pipe' });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    // 等伺服器起來
    let up = false;
    for (let i = 0; i < 30 && !up; i++) { try { const r = await fetch(BASE + '/'); up = r.status === 200; } catch { await sleep(300); } }
    check('伺服器啟動並提供首頁', up);

    // 深籌桌應被拒絕
    const deep = await api('/api/rooms', { name: 'X', mode: 'normal', minPlayers: 2, deep: true });
    check('深籌桌（200BB）被伺服器拒絕', deep.status === 400, deep.body.error || '');

    // 開房 + 加電腦
    const created = await api('/api/rooms', { name: '測試房主', mode: 'normal', minPlayers: 2 });
    check('開房成功取得 6 碼代碼', created.status === 200 && /^[A-Z0-9]{6}$/.test(created.body.roomCode), created.body.roomCode);
    const host = created.body;
    const addBot = await api(`/api/rooms/${host.roomCode}/bot`, { playerId: host.playerId, token: host.token, op: 'add' });
    check('房主手動加入電腦', addBot.status === 200);

    // 等開局，捕捉 deckHash 與遮罩驗證
    let deckHash = null, maskOk = false, st = null;
    for (let i = 0; i < 40; i++) {
      st = await state(host);
      if (st.phase === 'playing') {
        deckHash = st.deckHash;
        const other = st.players.find(p => p.id !== host.playerId);
        if (other && other.cards.length && other.cards.every(c => c === null)) maskOk = true;
        break;
      }
      await sleep(300);
    }
    check('兩人到齊自動發牌', !!deckHash);
    check('發牌前已公布牌序雜湊', !!deckHash && /^[0-9a-f]{64}$/.test(deckHash));
    check('攤牌前他人底牌被遮罩（API 只回 null）', maskOk);

    // 房主自動打完一手（能讓就讓、要跟就跟），捕捉公開牌序驗證雜湊
    let verified = null;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      st = await state(host);
      if (st.revealedDeck && st.deckHash) {
        const h = crypto.createHash('sha256').update(st.revealedDeck).digest('hex');
        verified = { match: h === st.deckHash, hash: st.deckHash };
        break;
      }
      if (st.phase === 'playing' && st.turnId === host.playerId) {
        const me = st.players.find(p => p.id === host.playerId);
        const toCall = st.currentBet - me.streetBet;
        await api(`/api/rooms/${host.roomCode}/action`, { playerId: host.playerId, token: host.token, type: toCall === 0 ? 'check' : 'call' });
      }
      await sleep(200);
    }
    check('完整一手打完並公開牌序', !!verified);
    if (verified) check('牌序 SHA-256 重算與發牌前雜湊一致', verified.match, verified.hash.slice(0, 16) + '…');

    // ---- 超時棄牌測試 ----
    const c2 = await api('/api/rooms', { name: '超時房主', mode: 'normal', minPlayers: 2 });
    const host2 = c2.body;
    await api(`/api/rooms/${host2.roomCode}/bot`, { playerId: host2.playerId, token: host2.token, op: 'add' });
    let myTurn = false;
    for (let i = 0; i < 40 && !myTurn; i++) {
      const s2 = await state(host2);
      if (s2.phase === 'playing' && s2.turnId === host2.playerId) myTurn = true;
      else await sleep(300);
    }
    check('超時測試：輪到房主行動', myTurn);
    let timeoutOk = false;
    const dl2 = Date.now() + 45000;
    while (Date.now() < dl2 && myTurn) {
      const s2 = await state(host2);
      const me = s2.players.find(p => p.id === host2.playerId);
      const logText = (s2.log || []).map(l => l.text).join(' ');
      if (/超時自動棄牌|超時未行動，自動讓牌/.test(logText) && (me.folded || me.lastAction.includes('超時'))) { timeoutOk = true; break; }
      await sleep(1000);
    }
    check('30 秒超時由伺服器自動處理（棄牌或自動讓牌）', timeoutOk);

    console.log(failures === 0 ? 'TEST PASS' : `TEST FAIL（${failures} 項）`);
  } finally {
    server.kill();
  }
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });
