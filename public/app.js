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
/* ---------- 角色與專屬聲線 ---------- */
/* 語音方案：VM 內 TTS 端點被網路封鎖、無法預錄 mp3，改用瀏覽器 SpeechSynthesis，
 * 依角色性別挑聲線並給每隻不同的 pitch／rate，達成聲線差異（見交付報告）。 */
const CHARACTERS = [
  { key: 'knight', name: '銀髮騎士', gender: 'F', voice: { pitch: 0.9, rate: 0.95 } },
  { key: 'prince', name: '金髮王子', gender: 'M', voice: { pitch: 0.78, rate: 1.0 } },
  { key: 'pink', name: '粉髮雙馬尾', gender: 'F', voice: { pitch: 1.55, rate: 1.12 } },
  { key: 'ninja', name: '黑髮忍者', gender: 'F', voice: { pitch: 0.72, rate: 0.92 } },
  { key: 'hunter', name: '棕髮獵人', gender: 'M', voice: { pitch: 1.02, rate: 1.06 } },
  { key: 'mage', name: '藍髮法師', gender: 'F', voice: { pitch: 1.12, rate: 0.9 } },
];
const CHAR_BY_KEY = Object.fromEntries(CHARACTERS.map(c => [c.key, c]));
let myChar = localStorage.getItem('poker-char');
if (!CHAR_BY_KEY[myChar]) { myChar = CHARACTERS[Math.floor(Math.random() * CHARACTERS.length)].key; localStorage.setItem('poker-char', myChar); }
function charOf(p) { return CHAR_BY_KEY[p && p.avatar] || CHARACTERS[0]; }

const FEMALE_HINTS = ['zira', 'jenny', 'aria', 'samantha', 'victoria', 'karen', 'moira', 'tessa', 'fiona', 'catherine', 'allison', 'ava', 'susan', 'joana', 'female'];
const MALE_HINTS = ['david', 'christopher', 'guy', 'daniel', 'alex', 'fred', 'george', 'ryan', 'mark', 'richard', 'male'];
let cachedVoices = [];
function refreshVoices() { try { cachedVoices = speechSynthesis.getVoices(); } catch { cachedVoices = []; } }
if ('speechSynthesis' in window) { refreshVoices(); speechSynthesis.onvoiceschanged = refreshVoices; }
function pickVoice(gender) {
  const en = cachedVoices.filter(v => v.lang && v.lang.toLowerCase().startsWith('en'));
  if (!en.length) return null;
  const hints = gender === 'F' ? FEMALE_HINTS : MALE_HINTS;
  return en.find(v => hints.some(h => v.name.toLowerCase().includes(h))) || en[0];
}
/* 英文語音播報：誰行動就用誰的角色聲線唸 */
function say(text, charKey) {
  if (muted) return;
  try {
    const ch = CHAR_BY_KEY[charKey] || CHARACTERS[0];
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US';
    u.rate = ch.voice.rate;
    u.pitch = text.includes('All in') ? Math.max(0.5, ch.voice.pitch - 0.12) : ch.voice.pitch;
    u.volume = 1;
    const v = pickVoice(ch.gender);
    if (v) u.voice = v;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch { /* 無語音環境 */ }
}
/* 大廳選角：點角色選取並試聽它的聲線 */
const PREVIEW_LINES = ['All in!', 'Raise!', 'Call', 'Bet', 'Check', 'Fold'];
let previewIdx = 0;
function renderCharPick() {
  const box = $('charPick');
  box.innerHTML = '';
  for (const c of CHARACTERS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'charopt' + (c.key === myChar ? ' sel' : '');
    b.innerHTML = `<img src="assets/chars/${c.key}.png" alt="${c.name}"><div class="cname">${c.name}</div>`;
    b.onclick = () => {
      ensureAudio();
      myChar = c.key; localStorage.setItem('poker-char', myChar);
      renderCharPick();
      say(PREVIEW_LINES[previewIdx++ % PREVIEW_LINES.length], c.key);
    };
    box.appendChild(b);
  }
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
renderCharPick();
$('nick').value = localStorage.getItem('poker-nick') || '';
const urlRoom = (new URLSearchParams(location.search).get('room') || '').trim().toUpperCase();
if (urlRoom) $('joinCode').value = urlRoom;

/* 邀請連結自動入桌：網址帶 ?room=代碼 就直接加入該房間進牌桌，不用再手動輸入／按加入。
 * 暱稱用已存的（myName 會讀輸入框／localStorage），沒存過就自動產生隨機暱稱帶入。
 * 房間不存在或已結束 → 友善提示並留在大廳，手動輸入代碼加入的功能照常可用。 */
let autoJoining = false;
async function autoJoinRoom(code) {
  if (autoJoining) return;
  autoJoining = true;
  $('lobbyMsg').textContent = `正在加入房間 ${code}…`;
  try {
    const j = await api(`/api/rooms/${code}/join`, { name: myName(), avatar: myChar });
    session = j; saveSession(); enterTable();
  } catch (e) {
    autoJoining = false;
    session = null; localStorage.removeItem('poker-session');
    $('lobbyMsg').textContent = `邀請的房間 ${code} 已結束或不存在，請朋友重新開房邀請你，或在下方手動輸入房間代碼加入。`;
  }
}
if (/^[A-Z0-9]{6}$/.test(urlRoom) && (!session || session.roomCode !== urlRoom)) autoJoinRoom(urlRoom);

function myName() {
  const n = $('nick').value.trim() || '玩家' + Math.floor(Math.random() * 900 + 100);
  localStorage.setItem('poker-nick', n);
  return n;
}
$('btnCreate').onclick = async () => {
  ensureAudio(); sfx.click();
  try {
    const mode = document.querySelector('input[name=mode]:checked').value;
    const j = await api('/api/rooms', { name: myName(), mode, minPlayers: Number($('minPlayers').value), avatar: myChar });
    session = j; saveSession(); enterTable();
  } catch (e) { $('lobbyMsg').textContent = e.message; }
};
$('btnJoin').onclick = async () => {
  ensureAudio(); sfx.click();
  const code = $('joinCode').value.trim().toUpperCase();
  if (code.length !== 6) { $('lobbyMsg').textContent = '請輸入 6 碼房間代碼'; return; }
  try {
    const j = await api(`/api/rooms/${code}/join`, { name: myName(), avatar: myChar });
    session = j; saveSession(); enterTable();
  } catch (e) { $('lobbyMsg').textContent = e.message; }
};

/* ---------- 牌桌 ---------- */
function inviteUrl() { return location.origin + location.pathname + '?room=' + session.roomCode; }
function enterTable() {
  resetRenderCaches();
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
  resetRenderCaches();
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
/* 邀請區塊自動收合：複製成功或分享完成後，短暫顯示回饋訊息就自動縮回去，不一直佔畫面；
 * 「邀請朋友」按鈕的手動展開／收合照常保留。複製失敗需手動長按複製時不收合，免得把網址藏起來。 */
function collapseInviteSoon() {
  setTimeout(() => { $('invitePanel').classList.add('hidden'); }, 1000);
}
$('btnCopy').onclick = async () => {
  const url = inviteUrl();
  const msg = $('copyMsg');
  try { await navigator.clipboard.writeText(url); msg.textContent = '✓ 已複製邀請網址'; collapseInviteSoon(); return; }
  catch { /* 退回第二招 */ }
  const ta = document.createElement('textarea');
  ta.value = url; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  document.body.removeChild(ta);
  if (ok) { msg.textContent = '✓ 已複製邀請網址'; collapseInviteSoon(); return; }
  const input = $('inviteUrl');
  input.value = url; input.focus(); input.select();
  msg.textContent = '自動複製失敗，已全選上方完整網址，請長按複製';
};
$('btnShare').onclick = async () => {
  try {
    await navigator.share({ title: '德州撲克邀請', text: '來打一桌德州撲克，點開直接進桌：', url: inviteUrl() });
    collapseInviteSoon(); // 分享完成才收合；使用者取消分享（catch）則保持展開
  } catch { /* 使用者取消 */ }
};
$('btnAddBot').onclick = async () => { try { await api(`/api/rooms/${session.roomCode}/bot`, { playerId: session.playerId, token: session.token, op: 'add' }); poll(); } catch (e) { alert(e.message); } };
$('btnRemoveBot').onclick = async () => { try { await api(`/api/rooms/${session.roomCode}/bot`, { playerId: session.playerId, token: session.token, op: 'remove' }); poll(); } catch (e) { alert(e.message); } };
$('btnRestart').onclick = async () => { try { await api(`/api/rooms/${session.roomCode}/restart`, { playerId: session.playerId, token: session.token }); poll(); } catch (e) { alert(e.message); } };

/* ---------- 表情（收合成一顆鈕，點開才展開） ---------- */
const EMOTES = ['😀', '😂', '😡', '💢', '😱', '😭', '🤔', '😏', '👍', '👎', '❤️', '🩸', '🔥', '🥶', '💩'];
{
  const pop = $('emotePop');
  for (const e of EMOTES) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = e;
    b.onclick = async () => {
      pop.classList.add('hidden');
      if (!session) return;
      try { await api(`/api/rooms/${session.roomCode}/emote`, { playerId: session.playerId, token: session.token, emoji: e }); poll(); } catch { /* 忽略 */ }
    };
    pop.appendChild(b);
  }
  $('btnEmote').onclick = () => { pop.classList.toggle('hidden'); sfx.click(); };
}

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
function seatPos(idx, total, blood) {
  // 橢圓座位：自己固定在下方，其餘順時針；座標夾限避免座位切出畫面邊緣
  const angle = Math.PI / 2 + (idx / Math.max(total, 2)) * Math.PI * 2;
  const rx = blood ? 40 : 42, ry = blood ? 38 : 40;
  const x = Math.max(13, Math.min(87, 50 + rx * Math.cos(angle)));
  const y = Math.max(11, Math.min(89, 50 + ry * Math.sin(angle)));
  return { x, y };
}

/* ---------- 血條模式座位版面：角色站牌左邊、邊緣座位站牌上方、下注區淨空 ---------- */
/* 尺寸估算表（與 style.css 的 mode 規則對應，略加餘裕）：w/h=整組寬高、mainW/mainH=角色＋牌（.mainrow）寬高 */
const BLOOD_SIZES = {
  desktop: { side: { w: 182, h: 184, mainW: 182, mainH: 112 }, above: { w: 132, h: 236, mainW: 132, mainH: 168 } },
  mobile: { side: { w: 170, h: 180, mainW: 170, mainH: 102 }, above: { w: 116, h: 220, mainW: 116, mainH: 152 } },
};
function bloodSizes() { return window.innerWidth <= 480 ? BLOOD_SIZES.mobile : BLOOD_SIZES.desktop; }
/* 最左／最右座位：角色站左邊會超出畫面 → 改站牌上方（above）；其餘角色站牌左邊（side） */
function bloodSeatMode(pos) { return (pos.x < 26 || pos.x > 74) ? 'above' : 'side'; }
/* 以實際桌布尺寸把座位錨點夾進畫面，整組（角色＋牌＋資訊）不切邊 */
function clampBloodAnchor(pos, mode) {
  const fw = $('felt').clientWidth, fh = $('felt').clientHeight;
  if (!fw || !fh) return pos;
  const sz = bloodSizes()[mode];
  let px = pos.x / 100 * fw, py = pos.y / 100 * fh;
  px = Math.max(sz.w / 2 + 4, Math.min(fw - sz.w / 2 - 4, px));
  py = Math.max(sz.h / 2 + 4, Math.min(fh - sz.h / 2 - 4, py));
  return { x: px / fw * 100, y: py / fh * 100 };
}
/* 射線離開 bbox 的距離（slab 法）：供下注堆定位，保證下注堆不覆蓋角色＋牌 */
function rayExit(ax, ay, ux, uy, l, t, r, b) {
  let tmin = -Infinity, tmax = Infinity;
  if (Math.abs(ux) < 1e-6) { if (ax < l || ax > r) return null; }
  else { const ta = (l - ax) / ux, tb = (r - ax) / ux; tmin = Math.max(tmin, Math.min(ta, tb)); tmax = Math.min(tmax, Math.max(ta, tb)); }
  if (Math.abs(uy) < 1e-6) { if (ay < t || ay > b) return null; }
  else { const ta = (t - ay) / uy, tb = (b - ay) / uy; tmin = Math.max(tmin, Math.min(ta, tb)); tmax = Math.min(tmax, Math.max(ta, tb)); }
  if (tmax < Math.max(tmin, 0)) return null;
  return Math.max(tmax, 0);
}
/* 下注籌碼堆位置（血條模式）：沿座位→桌心射線，放在角色＋牌範圍之外、留 8px 間隔，下注動線淨空；
 * obstacles 為全桌各座位「角色＋牌」包圍盒（px），候選點若落進任一包圍盒（依下注堆半徑膨脹），沿射線推離 */
function bloodBetPos(pos, mode, obstacles) {
  const fw = $('felt').clientWidth, fh = $('felt').clientHeight;
  if (!fw || !fh) return { x: pos.x + (50 - pos.x) * 0.38, y: pos.y + (46 - pos.y) * 0.38 };
  const sz = bloodSizes()[mode];
  const ax = pos.x / 100 * fw, ay = pos.y / 100 * fh;
  const cx = fw * 0.5, cy = fh * 0.46;
  const dx = cx - ax, dy = cy - ay;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const L = ax - sz.mainW / 2, Rr = ax + sz.mainW / 2, T = ay - sz.h / 2, B = T + sz.mainH;
  const tExit = rayExit(ax, ay, ux, uy, L, T, Rr, B);
  const support = Math.abs(ux) * 58 + Math.abs(uy) * 27; // 下注堆最寬約 112×50 的半徑投影＋餘裕
  let d = (tExit == null ? len * 0.42 : tExit + support + 8);
  if (obstacles) {
    for (let iter = 0; iter < 3; iter++) {
      const bx = ax + ux * d, by = ay + uy * d;
      let pushed = false;
      for (const ob of obstacles) {
        const oL = ob.l - 58, oR = ob.r + 58, oT = ob.t - 27, oB = ob.b + 27;
        if (bx > oL && bx < oR && by > oT && by < oB) {
          const tOut = rayExit(ax, ay, ux, uy, oL, oT, oR, oB);
          if (tOut != null && tOut + 2 > d) { d = tOut + 2; pushed = true; }
        }
      }
      if (!pushed) break;
    }
  }
  d = Math.min(d, len * 0.92);
  let bx = ax + ux * d, by = ay + uy * d;
  bx = Math.max(60, Math.min(fw - 60, bx));
  by = Math.max(29, Math.min(fh - 29, by));
  return { x: bx / fw * 100, y: by / fh * 100 };
}

/* ---------- 反應與飄字（由狀態差異與紀錄驅動，全桌同步看到） ---------- */
const prevHp = {};      // pid -> 上次血量（算扣血／補血飄字）
const angerLv = {};     // pid -> 怒氣層數（被炸唬累積，新一手遞減）
const reactions = {};   // pid -> {cls, until} 短暫反應姿勢
const lastPos = {};     // pid -> 目前顯示座標（飄字定位用）
const RX_CLASSES = ['rx-bet', 'rx-raise', 'rx-call', 'rx-win', 'rx-hurt', 'rx-blood'];

/* ---------- 渲染節點快取（有變化才更新，避免 poll 全量重建導致動畫重播閃爍） ---------- */
const seatNodes = new Map();   // pid -> 座位節點與子元素 refs
const stackNodes = new Map();  // 'bet:<pid>' | 'shown' -> {node, sig}
let boardNodes = [];           // [{key, node}] 與 #board 子節點一一對應
let potSig = null;             // 底池籌碼堆上次金額
let logSig = null;             // 紀錄面板上次簽名
let showSig = null;            // 秀牌提示上次簽名
function charwrapOf(pid) {
  const R = seatNodes.get(pid);
  if (R && R.charwrap) return R.charwrap;
  const seat = document.querySelector(`.seat[data-pid="${pid}"]`);
  return seat ? seat.querySelector('.charwrap') : null;
}
function setReaction(pid, cls, dur) {
  reactions[pid] = { cls, until: Date.now() + dur };
  const cw = charwrapOf(pid);
  if (cw) { cw.classList.remove(...RX_CLASSES); void cw.offsetWidth; cw.classList.add(cls); }
}
/* 座位節點只建一次，之後靠 refs 逐欄位更新（見 render） */
function buildSeat(p, blood) {
  const seat = document.createElement('div');
  seat.dataset.pid = p.id;
  if (blood) {
    // 角色＋牌一組（.mainrow）：side 模式角色在左、牌在右並排；above 模式角色在牌上方。
    // 血條放在 .charcol 內，跟著角色走；名字／籌碼／badges 在 mainrow 下方。
    seat.innerHTML = `
      <div class="mainrow">
        <div class="charcol">
          <div class="hpwrap"><span class="hpheart">❤️</span><div class="hpbar"><div></div></div><span class="hpnum"></span></div>
          <div class="charwrap"><img class="charimg" alt=""></div>
        </div>
        <div class="cards"></div>
      </div>
      <div class="nm"></div>
      <div class="chips"></div>
      <div class="badges"></div>
    `;
  } else {
    seat.innerHTML = `
      <div class="avatar"><img alt=""></div>
      <div class="nm"></div>
      <div class="chips"></div>
      <div class="cards"></div>
      <div class="badges"></div>
    `;
  }
  const img = seat.querySelector('img');
  img.src = `assets/chars/${charOf(p).key}.png`;
  img.alt = charOf(p).name;
  return {
    root: seat, blood,
    hpFill: seat.querySelector('.hpbar > div'),
    hpNum: seat.querySelector('.hpnum'),
    nm: seat.querySelector('.nm'),
    chips: seat.querySelector('.chips'),
    badges: seat.querySelector('.badges'),
    cards: seat.querySelector('.cards'),
    charwrap: seat.querySelector('.charwrap') || seat.querySelector('.avatar'),
    img, pillEl: null, emoteEl: null, emote: undefined, cardsSig: null, cardsHand: null,
  };
}
function resetRenderCaches() {
  for (const R of seatNodes.values()) R.root.remove();
  seatNodes.clear();
  for (const S of stackNodes.values()) S.node.remove();
  stackNodes.clear();
  for (const B of boardNodes) B.node.remove();
  boardNodes = [];
  potSig = null; logSig = null; showSig = null;
}
function spawnFx(pid, cls, text, dx) {
  const pos = lastPos[pid];
  if (!pos) return;
  const el = document.createElement('span');
  el.className = 'fx ' + cls;
  el.textContent = text;
  el.style.left = pos.x + '%'; el.style.top = pos.y + '%';
  if (dx !== undefined) el.style.setProperty('--dx', dx + 'px');
  el.dataset.exp = Date.now() + 4400; // 配合秀牌結果停留 4 秒，飄字／特效節點活到停留結束前後
  $('felt').appendChild(el);
}
function bloodSplat(pid) {
  for (let i = 0; i < 5; i++) spawnFx(pid, 'blooddrop', '🩸', Math.round(Math.random() * 56 - 28));
  setReaction(pid, 'rx-blood', 3900); // 撐到秀牌結果停留（4 秒）接近結束
}
function coinRain(pid) {
  for (let i = 0; i < 8; i++) spawnFx(pid, 'coin', '🪙', Math.round(Math.random() * 64 - 32));
  setReaction(pid, 'rx-win', 1300);
}
function render() {
  const s = state;
  if (!s) return;
  $('modeLabel').textContent = s.mode === 'blood' ? '・血條模式' : '・一般模式';
  $('felt').classList.toggle('blood', s.mode === 'blood');
  document.querySelectorAll('.fx').forEach(el => { if (+el.dataset.exp < Date.now()) el.remove(); });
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

  // 座位（旋轉讓自己在下方）：節點依 pid 重用、逐欄位有變才寫入，
  // 手牌以「手號＋牌面」簽名比對，沒變就不重建，dealIn 進場動畫只在新牌出現時播一次
  const seatsEl = $('seats');
  const myIdx = Math.max(0, s.players.findIndex(p => p.id === s.youId));
  const ordered = s.players.map((p, i) => ({ p, displayIdx: (i - myIdx + s.players.length) % s.players.length }));
  const felt = $('felt');
  const blood = s.mode === 'blood';
  const seenPids = new Set();
  const desiredStacks = new Map();
  const bloodGeom = new Map(); // 血條模式：pid -> {pos, mode}，供下注堆避開全桌角色＋牌
  for (const { p, displayIdx } of ordered) {
    seenPids.add(p.id);
    let pos = seatPos(displayIdx, s.players.length, blood);
    let seatMode = null;
    if (blood) {
      seatMode = bloodSeatMode(pos);
      pos = clampBloodAnchor(pos, seatMode); // 整組夾進畫面，不切邊
      bloodGeom.set(p.id, { pos, mode: seatMode });
    }
    lastPos[p.id] = pos;
    let R = seatNodes.get(p.id);
    if (!R || R.blood !== blood) {
      if (R) R.root.remove();
      R = buildSeat(p, blood);
      seatNodes.set(p.id, R);
      seatsEl.appendChild(R.root);
    }
    const seat = R.root;
    const lx = pos.x + '%', ty = pos.y + '%';
    if (seat.style.left !== lx) seat.style.left = lx;
    if (seat.style.top !== ty) seat.style.top = ty;
    let cls = 'seat' + (blood ? ' bloodseat mode-' + seatMode : '') + (p.id === s.youId ? ' me' : '') + (p.isTurn && s.phase === 'playing' ? ' turn' : '') + (p.folded && p.inHand ? ' folded' : '') + (p.eliminated ? ' eliminated' : '');
    if (seat.classList.contains('allinPulse')) cls += ' allinPulse';
    if (seat.className !== cls) seat.className = cls;
    // 血條（血條模式）
    if (blood) {
      const w = Math.max(0, p.hp) + '%';
      if (R.hpFill.style.width !== w) R.hpFill.style.width = w;
      const hn = String(p.hp);
      if (R.hpNum.textContent !== hn) R.hpNum.textContent = hn;
    }
    // 角色圖：src 沒變就不重設，避免圖片重載閃爍
    const src = `assets/chars/${charOf(p).key}.png`;
    if (R.img.getAttribute('src') !== src) { R.img.src = src; R.img.alt = charOf(p).name; }
    // 表情泡泡：有變才建立／移除
    if ((p.emote || null) !== R.emote) {
      R.emote = p.emote || null;
      if (R.emoteEl) { R.emoteEl.remove(); R.emoteEl = null; }
      if (R.emote) {
        const b = document.createElement('div');
        b.className = 'emotebubble';
        b.textContent = R.emote;
        R.charwrap.appendChild(b);
        R.emoteEl = b;
      }
    }
    const nmText = p.name + (p.id === s.youId ? '（你）' : '');
    if (R.nm.textContent !== nmText) R.nm.textContent = nmText;
    const chipsText = '🪙 ' + p.chips;
    if (R.chips.textContent !== chipsText) R.chips.textContent = chipsText;
    let badges = '';
    if (p.isDealer) badges += '🔘莊 ';
    if (p.eliminated) badges += '💀出局';
    else if (p.allIn && p.inHand) badges += '🔥全下';
    else if (p.folded && p.inHand) badges += '棄牌';
    else if (p.lastAction && p.inHand) badges += p.lastAction;
    if (R.badges.textContent !== badges) R.badges.textContent = badges;
    // 倒數膠囊：只改文字／class，不重建節點
    const isTurn = p.isTurn && s.phase === 'playing';
    if (isTurn) {
      const low = !p.isBot && s.turnMsLeft <= 10000;
      const txt = p.isBot ? '🤔 思考中' : '⏱ ' + Math.ceil(s.turnMsLeft / 1000) + ' 秒';
      if (!R.pillEl) { R.pillEl = document.createElement('div'); seat.appendChild(R.pillEl); }
      const pcls = 'timerpill' + (low ? ' low' : '');
      if (R.pillEl.className !== pcls) R.pillEl.className = pcls;
      if (R.pillEl.textContent !== txt) R.pillEl.textContent = txt;
    } else if (R.pillEl) { R.pillEl.remove(); R.pillEl = null; }
    // 反應／怒氣狀態套到角色身上（toggle 同步，不重啟進行中的動畫）
    const cw = R.charwrap;
    if (cw && blood) {
      const lv = angerLv[p.id] || 0;
      cw.classList.toggle('anger1', lv === 1);
      cw.classList.toggle('anger2', lv >= 2);
      const rx = reactions[p.id];
      const now = Date.now();
      for (const c of RX_CLASSES) {
        const want = !!(rx && rx.cls === c && rx.until > now);
        if (cw.classList.contains(c) !== want) cw.classList.toggle(c, want);
      }
    }
    // 手牌：簽名（手號＋每張牌面／牌背）沒變就完全不碰節點
    const cardsSig = p.inHand ? s.handNumber + '|' + p.cards.map(c => c ? c.r + c.s : 'B').join(',') : '';
    if (cardsSig !== R.cardsSig) {
      const newHand = R.cardsHand !== s.handNumber;
      R.cards.innerHTML = '';
      if (p.inHand) {
        p.cards.forEach((c, ci) => {
          const dealDelay = newHand ? (displayIdx * 2 + ci) * 200 : 0;
          R.cards.appendChild(cardEl(c, true, dealDelay));
        });
      }
      R.cardsSig = cardsSig;
      R.cardsHand = s.handNumber;
    }
    // 下注籌碼堆：停在座位前方；血條模式位置延後到 stack 套用時依全桌座位幾何計算（避開所有人的角色＋牌），
    // 一般模式維持朝桌心內縮
    if (p.inHand && p.streetBet > 0 && s.phase === 'playing') {
      const bp = blood ? pos : { x: pos.x + (50 - pos.x) * 0.38, y: pos.y + (46 - pos.y) * 0.38 };
      const amt = p.streetBet;
      desiredStacks.set('bet:' + p.id, {
        sig: 'bet|' + amt, x: bp.x, y: bp.y, betPid: blood ? p.id : null,
        build(node) { node.innerHTML = chipStackHtml(amt) + `<div class="amt">${amt}</div>`; },
      });
    }
  }
  // 已離開玩家的座位節點清掉
  for (const [pid, R] of seatNodes) {
    if (!seenPids.has(pid)) { R.root.remove(); seatNodes.delete(pid); delete prevHp[pid]; delete lastPos[pid]; }
  }
  // 血量變化飄字（扣血紅字／補血綠字）＋受傷反應
  if (blood) {
    for (const p of s.players) {
      const prev = prevHp[p.id];
      if (prev !== undefined && prev !== p.hp) {
        const d = p.hp - prev;
        if (d < 0) {
          spawnFx(p.id, 'dmg', String(d));
          if (d <= -12 || p.hp <= 0) bloodSplat(p.id); else setReaction(p.id, 'rx-hurt', 1400);
        } else {
          spawnFx(p.id, 'heal', '+' + d);
        }
      }
      prevHp[p.id] = p.hp;
    }
  }

  // 秀牌攤在桌面（贏家該側）
  if (s.shownCards) {
    const win = s.players.find(p => p.id === s.shownCards.playerId);
    if (win) {
      const wi = (s.players.indexOf(win) - myIdx + s.players.length) % s.players.length;
      const pos = lastPos[win.id] || seatPos(wi, s.players.length, blood);
      const shown = s.shownCards;
      desiredStacks.set('shown', {
        sig: 'shown|' + s.handNumber + '|' + shown.playerId + '|' + shown.cards.map(c => c.r + c.s).join(','),
        x: pos.x + (50 - pos.x) * 0.55, y: pos.y + (46 - pos.y) * 0.55,
        build(node) {
          node.innerHTML = '';
          const wrap = document.createElement('div');
          wrap.style.display = 'flex'; wrap.style.gap = '4px';
          shown.cards.forEach(c => wrap.appendChild(cardEl(c, true)));
          node.appendChild(wrap);
          const lab = document.createElement('div');
          lab.className = 'amt'; lab.textContent = win.name + ' 秀牌';
          node.appendChild(lab);
        },
      });
    }
  }
  // 血條模式：全桌「角色＋牌」包圍盒（px），下注堆定位時逐一避開
  let bloodObstacles = null;
  if (blood) {
    const fw = felt.clientWidth, fh = felt.clientHeight;
    if (fw && fh) {
      bloodObstacles = [];
      for (const g of bloodGeom.values()) {
        const sz = bloodSizes()[g.mode];
        const gx = g.pos.x / 100 * fw, gy = g.pos.y / 100 * fh;
        bloodObstacles.push({ l: gx - sz.mainW / 2, r: gx + sz.mainW / 2, t: gy - sz.h / 2, b: gy - sz.h / 2 + sz.mainH });
      }
    }
  }
  // 籌碼堆／秀牌堆節點重用：簽名沒變就不重建內容（裡面的牌不重播進場動畫）
  for (const [key, S] of stackNodes) {
    if (!desiredStacks.has(key)) { S.node.remove(); stackNodes.delete(key); }
  }
  for (const [key, d] of desiredStacks) {
    let S = stackNodes.get(key);
    if (!S) {
      const node = document.createElement('div');
      node.className = 'betstack';
      felt.appendChild(node);
      S = { node, sig: null };
      stackNodes.set(key, S);
    }
    if (d.betPid) { // 血條模式下注堆：依全桌幾何即時算位置（避開所有座位的角色＋牌）
      const g = bloodGeom.get(d.betPid);
      if (g) { const bp = bloodBetPos(g.pos, g.mode, bloodObstacles); d.x = bp.x; d.y = bp.y; }
    }
    const sx = d.x + '%', sy = d.y + '%';
    if (S.node.style.left !== sx) S.node.style.left = sx;
    if (S.node.style.top !== sy) S.node.style.top = sy;
    if (S.sig !== d.sig) { d.build(S.node); S.sig = d.sig; }
  }

  // 中央：底池與公共牌
  if (potSig !== s.pot) { potSig = s.pot; $('potVisual').innerHTML = s.pot > 0 ? chipStackHtml(s.pot) : ''; }
  $('potLabel').textContent = s.pot > 0 ? `底池 ${s.pot}` : '';
  $('potsLabel').textContent = s.pots && s.pots.length > 1 ? s.pots.map(p => `${p.label} ${p.amount}`).join(' ・ ') : '';
  // 公共牌逐張比對身份（手號＋位置＋牌面）：未變的節點保留，只有新開的牌才播一次進場動畫
  const boardEl = $('board');
  while (boardNodes.length > s.board.length) boardNodes.pop().node.remove();
  let newBoardCards = 0;
  s.board.forEach((c, i) => {
    const key = s.handNumber + ':' + i + ':' + c.r + c.s;
    const cur = boardNodes[i];
    if (cur && cur.key === key) return;
    const node = cardEl(c, false, newBoardCards++ * 220);
    if (cur) { cur.node.replaceWith(node); boardNodes[i] = { key, node }; }
    else { boardEl.appendChild(node); boardNodes[i] = { key, node }; }
  });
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
      const pos = lastPos[s.lastResult.winnerId] || seatPos(di, s.players.length, blood);
      pv.style.transform = `translate(${(pos.x - 50) * 2.2}px, ${(pos.y - 46) * 2.2}px) scale(.4)`;
      pv.style.opacity = '0.3';
      setTimeout(() => { pv.style.transform = ''; pv.style.opacity = ''; }, 1450);
      if (blood) coinRain(s.lastResult.winnerId);
    }
    if (s.lastResult.winnerId === s.youId) sfx.win();
  }

  // 秀牌提示（行內、非彈窗）
  const sp = $('showPrompt');
  if (s.phase === 'showWindow' && s.pendingShow) {
    sp.classList.remove('hidden');
    const mine = s.pendingShow.winnerId === s.youId;
    const secs = Math.ceil(s.pendingShow.msLeft / 1000);
    const sig = ['sw', s.pendingShow.winnerId, s.pendingShow.resolved ? 1 : 0, s.pendingShow.kind || '', secs, mine ? 1 : 0].join('|');
    if (sig === showSig) { /* 內容沒變，不重建（按鈕不被 poll 打斷） */ }
    else if (mine && !s.pendingShow.resolved) {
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
    showSig = sig;
  } else { sp.classList.add('hidden'); showSig = null; }

  renderActions(s, me);
  renderLog(s);

  // 音效／語音／反應觸發（狀態變化）；live=false 是進桌首次同步，不重播歷史
  const live = lastLogLen > 0;
  if (s.handNumber !== lastHand && s.phase === 'playing') {
    sfx.deal(); lastHand = s.handNumber;
    for (const k of Object.keys(angerLv)) angerLv[k] = Math.max(0, angerLv[k] - 1); // 新一手怒氣遞減
  }
  if (s.street !== lastStreet && s.phase === 'playing') { if (lastStreet) sfx.deal(); lastStreet = s.street; }
  if (s.log.length > lastLogLen) {
    const entries = s.log.slice(lastLogLen).map(l => l.text);
    for (const text of entries) {
      const actor = s.players.find(p => text.startsWith(p.name));
      const ck = actor ? charOf(actor).key : undefined;
      const bluff = text.match(/^😡 (.+) 被 (.+) 炸唬秀牌，-(\d+) 血(?:（怒氣 (\d+) 層）)?/);
      if (bluff) {
        sfx.swish();
        if (live) {
          const victim = s.players.find(p => p.name === bluff[1]);
          const bluffer = s.players.find(p => p.name === bluff[2]);
          if (victim) {
            angerLv[victim.id] = Math.min(3, bluff[4] ? Number(bluff[4]) : (angerLv[victim.id] || 0) + 1);
            if (angerLv[victim.id] >= 2) { spawnFx(victim.id, 'smoke', '💨', -14); spawnFx(victim.id, 'smoke', '💢', 16); }
            if (angerLv[victim.id] >= 3) bloodSplat(victim.id);
          }
          if (bluffer) spawnFx(bluffer.id, 'smirk', '😏');
        }
      }
      else if (/全下/.test(text)) {
        sfx.allin();
        if (live) { say('All in!', ck); if (actor) setReaction(actor.id, 'rx-raise', 1100); }
        flashAllIn(actor);
      } else if (/加注/.test(text)) { sfx.chips(); if (live) { say('Raise', ck); if (actor) setReaction(actor.id, 'rx-raise', 1100); } }
      else if (/下注/.test(text)) { sfx.chips(); if (live) { say('Bet', ck); if (actor) setReaction(actor.id, 'rx-bet', 1000); } }
      else if (/跟注/.test(text)) { sfx.chips(); if (live) { say('Call', ck); if (actor) setReaction(actor.id, 'rx-call', 800); } }
      else if (/棄牌/.test(text)) { sfx.fold(); if (live) say('Fold', ck); }
      else if (/讓牌/.test(text)) { sfx.knock(); if (live) say('Check', ck); }
      else if (/小盲|大盲/.test(text)) { sfx.chips(); }
      else if (/秀/.test(text) && s.phase !== 'playing') {
        sfx.swish();
        if (live && actor && /秀出|普通秀牌/.test(text)) spawnFx(actor.id, 'smirk', '😏');
      }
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
  const sig = [s.deckHash || '', s.revealedDeck || '', s.log.length, s.log.length ? s.log[s.log.length - 1].text : ''].join('|');
  if (sig === logSig) return;
  logSig = sig;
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

/* 若有舊 session（例如點了邀請連結後已加入過），嘗試直接回到牌桌；
 * 但網址帶了別間房的邀請代碼時以邀請為準，略過舊 session 的回復（autoJoinRoom 會接手） */
if (session && session.roomCode && !(urlRoom && urlRoom !== session.roomCode)) {
  fetch(`/api/rooms/${session.roomCode}/state?playerId=${session.playerId}&token=${session.token}`)
    .then(r => { if (r.ok) enterTable(); else { session = null; localStorage.removeItem('poker-session'); } })
    .catch(() => { session = null; });
}
