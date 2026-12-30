'use strict';
/* 德州撲克前端：輪詢伺服器狀態、只負責顯示與動畫（伺服器權威） */
const $ = id => document.getElementById(id);
const SUIT_SYMBOL = { s: '♠', h: '♥', d: '♦', c: '♣' };
const RANK_LABEL = r => ({ 11: 'J', 12: 'Q', 13: 'K', 14: 'A' }[r] || String(r));

let session = null; // {roomCode, playerId, token, isHost}
try { session = JSON.parse(localStorage.getItem('poker-session') || 'null'); } catch { session = null; }
let state = null;
let pollTimer = null;
let lastHand = 0, lastStreet = null, lastPhase = null, lastLogLen = 0;
let audioCtx = null;
let muted = localStorage.getItem('poker-muted') === '1';
let warnedSecond = -1;

/* ---------- 音效（WebAudio 合成） ---------- */
function ensureAudio() {
  if (!audioCtx) { try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { /* 無音效環境 */ } }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
}
function tone(freq, dur, type = 'sine', vol = 0.15, when = 0, slideTo = null) {
  if (muted || !audioCtx) return;
  const t0 = audioCtx.currentTime + when;
  const o = audioCtx.createOscillator(), g = audioCtx.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t0);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
  g.gain.setValueAtTime(vol, t0);
  g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
  o.connect(g).connect(audioCtx.destination);
  o.start(t0); o.stop(t0 + dur + 0.02);
}
function noiseBurst(dur = 0.08, vol = 0.12, when = 0) {
  if (muted || !audioCtx) return;
  const t0 = audioCtx.currentTime + when;
  const len = Math.floor(audioCtx.sampleRate * dur);
  const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = audioCtx.createBufferSource(); src.buffer = buf;
  const g = audioCtx.createGain(); g.gain.value = vol;
  const f = audioCtx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 1200;
  src.connect(f).connect(g).connect(audioCtx.destination);
  src.start(t0);
}
const sfx = {
  deal() { noiseBurst(0.06, 0.10); },
  chips() { tone(2400, 0.05, 'square', 0.06); tone(1900, 0.05, 'square', 0.06, 0.05); tone(2600, 0.06, 'square', 0.05, 0.1); },
  knock() { tone(140, 0.12, 'sine', 0.3); tone(90, 0.1, 'sine', 0.2, 0.02); },
  fold() { tone(500, 0.18, 'sine', 0.10, 0, 180); },
  win() { [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.16, 'triangle', 0.14, i * 0.09)); },
  swish() { noiseBurst(0.16, 0.14); },
  warn() { tone(880, 0.12, 'square', 0.12); tone(880, 0.12, 'square', 0.12, 0.18); },
  click() { tone(700, 0.05, 'sine', 0.08); },
  allin() { // All-in 特殊音效：上揚掃頻＋重擊和弦
    tone(180, 0.5, 'sawtooth', 0.12, 0, 720);
    [392, 523, 659].forEach(f => tone(f, 0.4, 'triangle', 0.13, 0.35));
    tone(70, 0.5, 'sine', 0.3, 0.35);
    noiseBurst(0.25, 0.10);
  },
};
/* ---------- 英文語音播報（SpeechSynthesis） ---------- */
function say(text) {
  if (muted) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US'; u.rate = 1.05; u.pitch = text.includes('All in') ? 0.85 : 1;
    u.volume = 1;
    const v = speechSynthesis.getVoices().find(v => v.lang && v.lang.startsWith('en'));
    if (v) u.voice = v;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch { /* 無語音環境 */ }
}
function flashAllIn(player) {
  const felt = $('felt');
  let b = $('allinBanner');
  if (!b) { b = document.createElement('div'); b.id = 'allinBanner'; felt.appendChild(b); }
  b.textContent = '🔥 ALL IN 🔥';
  b.classList.remove('show'); void b.offsetWidth; b.classList.add('show');
  if (player) {
    const seat = document.querySelector(`.seat[data-pid="${player.id}"]`);
    if (seat) { seat.classList.remove('allinPulse'); void seat.offsetWidth; seat.classList.add('allinPulse'); }
  }
}
document.addEventListener('pointerdown', ensureAudio, { once: false });

/* ---------- API ---------- */
async function api(path, body) {
  const opt = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || '請求失敗');
  return j;
}
function saveSession() { localStorage.setItem('poker-session', JSON.stringify(session)); }

/* ---------- 大廳 ---------- */
$('nick').value = localStorage.getItem('poker-nick') || '';
const urlRoom = new URLSearchParams(location.search).get('room');
if (urlRoom) $('joinCode').value = urlRoom.toUpperCase();

function myName() {
  const n = $('nick').value.trim() || '玩家' + Math.floor(Math.random() * 900 + 100);
  localStorage.setItem('poker-nick', n);
  return n;
}
$('btnCreate').onclick = async () => {
  ensureAudio(); sfx.click();
  try {
    const mode = document.querySelector('input[name=mode]:checked').value;
    const j = await api('/api/rooms', { name: myName(), mode, minPlayers: Number($('minPlayers').value) });
    session = j; saveSession(); enterTable();
  } catch (e) { $('lobbyMsg').textContent = e.message; }
};
$('btnJoin').onclick = async () => {
  ensureAudio(); sfx.click();
  const code = $('joinCode').value.trim().toUpperCase();
  if (code.length !== 6) { $('lobbyMsg').textContent = '請輸入 6 碼房間代碼'; return; }
  try {
    const j = await api(`/api/rooms/${code}/join`, { name: myName() });
    session = j; saveSession(); enterTable();
  } catch (e) { $('lobbyMsg').textContent = e.message; }
};

/* ---------- 牌桌 ---------- */
function inviteUrl() { return location.origin + location.pathname + '?room=' + session.roomCode; }
function enterTable() {
  $('lobby').classList.add('hidden');
  $('table').classList.remove('hidden');
  $('roomCodeLabel').textContent = session.roomCode;
  $('roomCodeText').textContent = session.roomCode;
  $('inviteUrl').value = inviteUrl();
  // QR：使用第三方 QR 圖片服務產生（見 README 說明），載入失敗自動隱藏
  const qr = $('qrImg');
  qr.onerror = () => { qr.style.display = 'none'; };
  qr.src = 'https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=' + encodeURIComponent(inviteUrl());
  if (navigator.share) $('btnShare').classList.remove('hidden');
  $('btnMute').textContent = muted ? '🔇' : '🔊';
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(poll, 600);
  poll();
}
async function poll() {
  if (!session) return;
  try {
    const s = await api(`/api/rooms/${session.roomCode}/state?playerId=${session.playerId}&token=${session.token}`);
    state = s;
    render();
  } catch (e) {
    // 房間不存在（伺服器重啟）→ 回大廳
    if (/房間不存在|身分驗證/.test(e.message)) { clearInterval(pollTimer); leaveToLobby('房間已結束，請重新開房'); }
  }
}
function leaveToLobby(msg) {
  session = null; localStorage.removeItem('poker-session');
  $('table').classList.add('hidden');
  $('lobby').classList.remove('hidden');
  if (msg) $('lobbyMsg').textContent = msg;
}
$('btnLeave').onclick = async () => {
  if (!session) return;
  try { await api(`/api/rooms/${session.roomCode}/leave`, { playerId: session.playerId, token: session.token }); } catch { /* 忽略 */ }
  clearInterval(pollTimer);
  leaveToLobby('');
};
$('btnInvite').onclick = () => { $('invitePanel').classList.toggle('hidden'); sfx.click(); };
$('btnLog').onclick = () => { $('logPanel').classList.toggle('hidden'); };
$('btnMute').onclick = () => {
  muted = !muted;
  localStorage.setItem('poker-muted', muted ? '1' : '0');
  $('btnMute').textContent = muted ? '🔇' : '🔊';
  if (!muted) { ensureAudio(); sfx.click(); }
};
$('btnCopy').onclick = async () => {
  const url = inviteUrl();
  const msg = $('copyMsg');
  try { await navigator.clipboard.writeText(url); msg.textContent = '✓ 已複製邀請網址'; return; }
  catch { /* 退回第二招 */ }
  const ta = document.createElement('textarea');
  ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  document.body.removeChild(ta);
  if (ok) { msg.textContent = '✓ 已複製邀請網址'; return; }
  const input = $('inviteUrl');
  input.value = url; input.focus(); input.select();
  msg.textContent = '自動複製失敗，已全選上方完整網址，請長按複製';
};
$('btnShare').onclick = async () => {
  try { await navigator.share({ title: '德州撲克邀請', text: '來打一桌德州撲克，點開直接進桌：', url: inviteUrl() }); } catch { /* 使用者取消 */ }
};
$('btnAddBot').onclick = async () => { try { await api(`/api/rooms/${session.roomCode}/bot`, { playerId: session.playerId, token: session.token, op: 'add' }); poll(); } catch (e) { alert(e.message); } };
$('btnRemoveBot').onclick = async () => { try { await api(`/api/rooms/${session.roomCode}/bot`, { playerId: session.playerId, token: session.token, op: 'remove' }); poll(); } catch (e) { alert(e.message); } };
$('btnRestart').onclick = async () => { try { await api(`/api/rooms/${session.roomCode}/restart`, { playerId: session.playerId, token: session.token }); poll(); } catch (e) { alert(e.message); } };

/* ---------- 渲染 ---------- */
function cardEl(c, small, delayMs) {
  const d = document.createElement('div');
  d.className = 'pcard' + (small ? ' small' : '');
  if (!c) { d.classList.add('back'); d.textContent = '🂠'; }
  else {
    if (c.s === 'h' || c.s === 'd') d.classList.add('red');
    d.innerHTML = `<span>${RANK_LABEL(c.r)}${SUIT_SYMBOL[c.s]}</span>`;
  }
  if (delayMs) d.style.animationDelay = delayMs + 'ms';
  return d;
}
function chipStackHtml(amount) {
  // 分級籌碼柱：金額越大柱越高、柱數越多
  if (!amount) return '';
  const tiers = [20, 100, 300, 800, 2000, 5000];
  let lvl = tiers.findIndex(t => amount <= t);
  if (lvl < 0) lvl = tiers.length;
  const cols = Math.min(4, 1 + Math.floor(lvl / 2));
  const height = 2 + lvl;
  let html = '';
  for (let col = 0; col < cols; col++) {
    html += '<span class="chipcol">';
    const h = height - (col % 2);
    for (let i = 0; i < h; i++) html += `<span class="chip c${(i + col) % 5}" style="display:block"></span>`;
    html += '</span>';
  }
  return html;
}
function seatPos(idx, total) {
  // 橢圓座位：自己固定在下方，其餘順時針
  const angle = Math.PI / 2 + (idx / Math.max(total, 2)) * Math.PI * 2;
  return { x: 50 + 42 * Math.cos(angle), y: 50 + 40 * Math.sin(angle) };
}
function render() {
  const s = state;
  if (!s) return;
  $('modeLabel').textContent = s.mode === 'blood' ? '・血條模式' : '・一般模式';
  const me = s.players.find(p => p.id === s.youId);
  // 等候 / 房主列
  const playing = s.phase === 'playing' || s.phase === 'showWindow' || s.phase === 'handEnd';
  if (!playing) {
    $('waitBar').classList.remove('hidden');
    if (s.phase === 'matchOver') $('waitBar').textContent = s.lastResult ? s.lastResult.text : '整場結束';
    else $('waitBar').textContent = `等候室：目前 ${s.seatedCount} 人，達到 ${s.minPlayers} 人自動發牌（你的籌碼 ${me ? me.chips : ''}）`;
  } else $('waitBar').classList.add('hidden');
  $('hostBar').classList.toggle('hidden', !s.isHost);
  $('btnRestart').classList.toggle('hidden', !(s.isHost && s.mode === 'blood' && s.phase === 'matchOver'));

  // 座位（旋轉讓自己在下方）
  const seatsEl = $('seats');
  seatsEl.innerHTML = '';
  document.querySelectorAll('.betstack').forEach(el => el.remove());
  const myIdx = Math.max(0, s.players.findIndex(p => p.id === s.youId));
  const ordered = s.players.map((p, i) => ({ p, displayIdx: (i - myIdx + s.players.length) % s.players.length }));
  const felt = $('felt');
  for (const { p, displayIdx } of ordered) {
    const pos = seatPos(displayIdx, s.players.length);
    const seat = document.createElement('div');
    seat.className = 'seat' + (p.isTurn && s.phase === 'playing' ? ' turn' : '') + (p.folded && p.inHand ? ' folded' : '') + (p.eliminated ? ' eliminated' : '');
    seat.style.left = pos.x + '%'; seat.style.top = pos.y + '%';
    seat.dataset.pid = p.id;
    let badges = '';
    if (p.isDealer) badges += '🔘莊 ';
    if (p.eliminated) badges += '💀出局';
    else if (p.allIn && p.inHand) badges += '🔥全下';
    else if (p.folded && p.inHand) badges += '棄牌';
    else if (p.lastAction && p.inHand) badges += p.lastAction;
    const isTurn = p.isTurn && s.phase === 'playing';
    const total = p.isBot ? 10000 : 30000;
    const pct = isTurn ? Math.max(0, Math.min(100, s.turnMsLeft / total * 100)) : 100;
    const low = isTurn && !p.isBot && s.turnMsLeft <= 10000;
    seat.innerHTML = `
      <div class="avatar">${p.isBot ? '🤖' : '🧑'}${p.isTurn && s.phase === 'playing' ? '' : ''}</div>
      <div class="nm">${escapeHtml(p.name)}${p.id === s.youId ? '（你）' : ''}</div>
      <div class="chips">🪙 ${p.chips}</div>
      ${s.mode === 'blood' ? `<div class="hpbar"><div style="width:${p.hp}%"></div></div><div class="hptext">❤ ${p.hp}</div>` : ''}
      <div class="cards"></div>
      <div class="badges">${escapeHtml(badges)}</div>
      ${isTurn ? `<div class="timerbar${low ? ' low' : ''}"><div style="width:${pct}%"></div></div><div class="dim">${p.isBot ? '思考中' : '剩餘思考時間 ' + Math.ceil(s.turnMsLeft / 1000) + ' 秒'}</div>` : ''}
    `;
    const cardsEl = seat.querySelector('.cards');
    if (p.inHand) {
      p.cards.forEach((c, ci) => {
        const dealDelay = (s.handNumber !== lastHand) ? (displayIdx * 2 + ci) * 200 : 0;
        cardsEl.appendChild(cardEl(c, true, dealDelay));
      });
    }
    seatsEl.appendChild(seat);
    // 下注籌碼堆：停在座位前方（朝桌心方向內縮）
    if (p.inHand && p.streetBet > 0 && s.phase === 'playing') {
      const bx = pos.x + (50 - pos.x) * 0.38, by = pos.y + (46 - pos.y) * 0.38;
      const bs = document.createElement('div');
      bs.className = 'betstack';
      bs.style.left = bx + '%'; bs.style.top = by + '%';
      bs.innerHTML = chipStackHtml(p.streetBet) + `<div class="amt">${p.streetBet}</div>`;
      felt.appendChild(bs);
    }
  }
  // 秀牌攤在桌面（贏家該側）
  if (s.shownCards) {
    const win = s.players.find(p => p.id === s.shownCards.playerId);
    if (win) {
      const wi = (s.players.indexOf(win) - myIdx + s.players.length) % s.players.length;
      const pos = seatPos(wi, s.players.length);
      const el = document.createElement('div');
      el.className = 'betstack';
      el.style.left = (pos.x + (50 - pos.x) * 0.55) + '%';
      el.style.top = (pos.y + (46 - pos.y) * 0.55) + '%';
      const wrap = document.createElement('div');
      wrap.style.display = 'flex'; wrap.style.gap = '4px';
      s.shownCards.cards.forEach(c => wrap.appendChild(cardEl(c, true)));
      el.appendChild(wrap);
      const lab = document.createElement('div');
      lab.className = 'amt'; lab.textContent = win.name + ' 秀牌';
      el.appendChild(lab);
      felt.appendChild(el);
    }
  }

  // 中央：底池與公共牌
  $('potVisual').innerHTML = s.pot > 0 ? chipStackHtml(s.pot) : '';
  $('potLabel').textContent = s.pot > 0 ? `底池 ${s.pot}` : '';
  $('potsLabel').textContent = s.pots && s.pots.length > 1 ? s.pots.map(p => `${p.label} ${p.amount}`).join(' ・ ') : '';
  const boardEl = $('board');
  boardEl.innerHTML = '';
  s.board.forEach((c, i) => boardEl.appendChild(cardEl(c, false, i * 220)));
  const streetName = { preflop: '翻牌前', flop: '翻牌圈', turn: '轉牌圈', river: '河牌圈', showdown: '攤牌' }[s.street] || '';
  $('phaseMsg').textContent =
    s.phase === 'showWindow' ? '秀牌決定時間…' :
    s.phase === 'handEnd' ? (s.lastResult ? s.lastResult.text : '') :
    s.phase === 'playing' ? `第 ${s.handNumber} 手 ・ ${streetName}` : '';

  // 底池飛向贏家動畫
  if ((s.phase === 'handEnd' || s.phase === 'showWindow') && lastPhase === 'playing' && s.lastResult && s.lastResult.winnerId) {
    const pv = $('potVisual');
    const wIdx = s.players.findIndex(p => p.id === s.lastResult.winnerId);
    if (wIdx >= 0) {
      const di = (wIdx - myIdx + s.players.length) % s.players.length;
      const pos = seatPos(di, s.players.length);
      pv.style.transform = `translate(${(pos.x - 50) * 2.2}px, ${(pos.y - 46) * 2.2}px) scale(.4)`;
      pv.style.opacity = '0.3';
      setTimeout(() => { pv.style.transform = ''; pv.style.opacity = ''; }, 1450);
    }
    if (s.lastResult.winnerId === s.youId) sfx.win();
  }

  // 秀牌提示（行內、非彈窗）
  const sp = $('showPrompt');
  if (s.phase === 'showWindow' && s.pendingShow) {
    sp.classList.remove('hidden');
    const mine = s.pendingShow.winnerId === s.youId;
    const secs = Math.ceil(s.pendingShow.msLeft / 1000);
    if (mine && !s.pendingShow.resolved) {
      const kind = s.pendingShow.kind;
      const kindText = kind === 'strong' ? '實力秀：對手各 -5 血' : kind === 'normal' ? '普通秀：選扣對手血或補自己血' : '炸唬秀：扣血更重（看離譜度與怒氣）';
      sp.innerHTML = `<div>你贏了這一手，要秀牌嗎？（${kindText}）剩 ${secs} 秒</div>
        <div class="row">
          <button data-show="show2" class="primary">秀兩張</button>
          <button data-show="show1">秀一張</button>
          <button data-show="none">不秀</button>
          ${kind === 'normal' ? '<button data-show="show2heal" class="primary">秀兩張・補血</button>' : ''}
        </div>`;
      sp.querySelectorAll('button').forEach(b => b.onclick = async () => {
        ensureAudio(); sfx.swish();
        const v = b.dataset.show;
        const choice = v === 'none' ? 'none' : v.startsWith('show1') ? 'show1' : 'show2';
        const mode2 = v === 'show2heal' ? 'heal' : 'drain';
        try { await api(`/api/rooms/${session.roomCode}/show`, { playerId: session.playerId, token: session.token, choice, mode2 }); poll(); } catch { /* 逾時等 */ }
      });
    } else {
      sp.innerHTML = `<div>等贏家決定要不要秀牌…（剩 ${secs} 秒）</div>`;
    }
  } else sp.classList.add('hidden');

  renderActions(s, me);
  renderLog(s);

  // 音效觸發（狀態變化）
  if (s.handNumber !== lastHand && s.phase === 'playing') { sfx.deal(); lastHand = s.handNumber; }
  if (s.street !== lastStreet && s.phase === 'playing') { if (lastStreet) sfx.deal(); lastStreet = s.street; }
  if (s.log.length > lastLogLen) {
    const entries = s.log.slice(lastLogLen).map(l => l.text);
    for (const text of entries) {
      if (/全下/.test(text)) {
        sfx.allin(); say('All in!');
        const pl = s.players.find(p => text.startsWith(p.name));
        flashAllIn(pl);
      } else if (/加注/.test(text)) { sfx.chips(); say('Raise'); }
      else if (/下注/.test(text)) { sfx.chips(); say('Bet'); }
      else if (/跟注/.test(text)) { sfx.chips(); say('Call'); }
      else if (/棄牌/.test(text)) { sfx.fold(); say('Fold'); }
      else if (/讓牌/.test(text)) { sfx.knock(); }
      else if (/小盲|大盲/.test(text)) { sfx.chips(); }
      else if (/秀/.test(text) && s.phase !== 'playing') { sfx.swish(); }
    }
    lastLogLen = s.log.length;
  }
  lastPhase = s.phase;
}

function renderActions(s, me) {
  const bar = $('actionBar');
  const myTurn = s.phase === 'playing' && s.turnId === s.youId && me && me.inHand && !me.folded;
  bar.classList.toggle('hidden', !myTurn);
  if (!myTurn) { warnedSecond = -1; return; }
  const toCall = s.currentBet - me.streetBet;
  $('btnCheck').style.display = toCall === 0 ? '' : 'none';
  $('btnCall').style.display = toCall > 0 ? '' : 'none';
  $('btnCall').textContent = toCall > 0 ? `跟注 ${Math.min(toCall, me.chips)}` : '';
  $('btnFold').textContent = toCall === 0 ? '棄牌' : '棄牌';
  const minRaiseTo = s.currentBet + s.bb;
  const maxTo = me.streetBet + me.chips;
  const range = $('raiseRange'), input = $('raiseInput');
  range.min = Math.min(minRaiseTo, maxTo); range.max = maxTo; range.step = 10;
  if (document.activeElement !== input && document.activeElement !== range) {
    range.value = Math.min(minRaiseTo, maxTo); input.value = range.value;
  }
  range.oninput = () => { input.value = range.value; };
  input.onchange = () => { range.value = input.value; };
  $('btnRaise').disabled = maxTo < minRaiseTo;
  $('btnRaise').textContent = '加注到 ' + (input.value || minRaiseTo);
  // 倒數
  const secs = Math.ceil(s.turnMsLeft / 1000);
  $('myTimerFill').style.width = Math.max(0, s.turnMsLeft / 30000 * 100) + '%';
  $('myTimerText').textContent = `思考時間 ${secs} 秒`;
  $('myTimer').classList.toggle('low', s.turnMsLeft <= 10000);
  if (s.turnMsLeft <= 10000 && secs !== warnedSecond && secs > 0) {
    warnedSecond = secs;
    sfx.warn();
    if (navigator.vibrate) navigator.vibrate(80);
  }
  const act = async (type, raiseTo) => {
    ensureAudio();
    try { await api(`/api/rooms/${session.roomCode}/action`, { playerId: session.playerId, token: session.token, type, raiseTo }); poll(); }
    catch (e) { /* 下一輪 poll 會同步 */ }
  };
  $('btnFold').onclick = () => { sfx.fold(); act('fold'); };
  $('btnCheck').onclick = () => { sfx.knock(); act('check'); };
  $('btnCall').onclick = () => { sfx.chips(); act('call'); };
  $('btnRaise').onclick = () => { sfx.chips(); act('raise', Number(input.value)); };
  $('btnAllin').onclick = () => { sfx.chips(); act('allin'); };
}

function renderLog(s) {
  const box = $('verifyBox');
  if (s.deckHash) {
    box.innerHTML = `本手牌序指紋（發牌前公佈）：<b>${s.deckHash.slice(0, 24)}…</b>` +
      (s.revealedDeck ? `<br>本手完整牌序（已公開可驗證）：${s.revealedDeck}` : '<br>本手進行中，結束後公開完整牌序供驗證');
  } else box.textContent = '尚無牌局';
  const list = $('logList');
  list.innerHTML = s.log.slice().reverse().map(l => `<div>${escapeHtml(l.text)}</div>`).join('');
}
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* 若有舊 session（例如點了邀請連結後已加入過），嘗試直接回到牌桌 */
if (session && session.roomCode) {
  fetch(`/api/rooms/${session.roomCode}/state?playerId=${session.playerId}&token=${session.token}`)
    .then(r => { if (r.ok) enterTable(); else { session = null; localStorage.removeItem('poker-session'); } })
    .catch(() => { session = null; });
}
