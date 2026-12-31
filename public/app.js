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

/* ---------- 籌碼飛行動畫（WAAPI；不支援的環境自動停用，版面幾何不受影響） ---------- */
const HAS_WAAPI = typeof Element !== 'undefined' && typeof Element.prototype.animate === 'function';
function animateEl(el, keyframes, opts) {
  if (!HAS_WAAPI || !el) return null;
  try { return el.animate(keyframes, opts); } catch { return null; }
}
let ghostCount = 0;
/* 籌碼沿弧線從 from 飛到 to（% 座標）：中途抬高、落定帶一點下沉回彈；分波靠 delay 錯開 */
function flyChips(from, to, amount, delay = 0, dur = 560) {
  if (!HAS_WAAPI || ghostCount > 24) return; // 同時飛行數設上限，保手機效能
  const felt = $('felt');
  const fw = felt.clientWidth, fh = felt.clientHeight;
  if (!fw || !fh) return;
  const el = document.createElement('div');
  el.className = 'flychips';
  el.innerHTML = chipStackHtml(amount);
  el.style.left = from.x + '%'; el.style.top = from.y + '%';
  felt.appendChild(el);
  ghostCount++;
  const dx = (to.x - from.x) / 100 * fw, dy = (to.y - from.y) / 100 * fh;
  const lift = Math.min(48, Math.max(16, Math.hypot(dx, dy) * 0.18));
  const anim = animateEl(el, [
    { transform: 'translate(-50%,-50%) scale(.85)', opacity: .95 },
    { transform: `translate(calc(-50% + ${dx * 0.5}px), calc(-50% + ${dy * 0.5 - lift}px)) scale(1)`, opacity: 1, offset: .55 },
    { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy + 3}px)) scale(.96)`, opacity: 1, offset: .88 },
    { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(1)`, opacity: .92 },
  ], { duration: dur, delay, easing: 'cubic-bezier(.25,.7,.3,1)', fill: 'forwards' });
  const done = () => { el.remove(); ghostCount--; };
  if (anim && anim.finished) anim.finished.then(done, done);
  else setTimeout(done, delay + dur + 80);
}
const POT_POS = bloodMode => ({ x: 50, y: bloodMode ? 50 : 49 }); // 底池列大約位置（%），籌碼進出池的起訖點

/* 派彩排空：底池那一堆就是派彩來源——三波飛出的同時中間的堆同步縮小，飛完消失並標記該手已派彩，
 * 之後 render 不再畫靜態底池堆／數字（修舊版「靜態全堆＋飛行籌碼並存、飛完 transform 重置又跳回一整堆」的重複感） */
let potPaidHand = -1;          // 已派彩的手號：該手在中間不再顯示底池
let potDrainTimers = [];
function drainPotToWinner(handNo) {
  const pv = $('potVisual');
  potDrainTimers.forEach(clearTimeout); potDrainTimers = [];
  pv.style.transition = 'transform .18s ease, opacity .18s ease';
  pv.style.transform = 'scale(.68)';
  potDrainTimers.push(setTimeout(() => { pv.style.transform = 'scale(.45)'; }, 180));
  potDrainTimers.push(setTimeout(() => { pv.style.transform = 'scale(.22)'; pv.style.opacity = '.5'; }, 360));
  potDrainTimers.push(setTimeout(() => {
    potPaidHand = handNo;
    pv.style.transform = ''; pv.style.opacity = ''; pv.style.transition = '';
    if (state) render();
  }, 560));
}

/* ---------- 渲染 ---------- */
function cardEl(c, small, delayMs, cls) {
  const d = document.createElement('div');
  d.className = 'pcard' + (small ? ' small' : '') + (cls ? ' ' + cls : '');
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
/* 座位錨點的夾限與避讓改由下方「版面分區幾何」統一處理（resolveAnchor） */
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
/* 籌碼堆實際尺寸（依金額分級，與 chipStackHtml 相同邏輯）：小額注很小、全下才大。
 * 舊版一律用最大尺寸 116×54 避讓，在小桌布上根本找不到位置；改依金額算真實盒。 */
function betHalf(amount, label) {
  const tiers = [20, 100, 300, 800, 2000, 5000];
  let lvl = tiers.findIndex(t => amount <= t);
  if (lvl < 0) lvl = tiers.length;
  const cols = Math.min(4, 1 + Math.floor(lvl / 2));
  const chipH = 7 + (1 + lvl) * 5; // 最高柱 2+lvl 顆，每顆淨高約 5px
  const w = Math.max(cols * 28, textW(label || String(amount), 12) + 4); // 標籤＝行動＋金額全寬（大盲 20），在籌碼下方一列
  return { w: w / 2 + 2, h: (chipH + 4 + 15) / 2 + 2 }; // 標籤列：margin-top 4 + 行高 15（與 .betstack .amt 的 CSS 一致）
}
/* 通用籌碼堆／莊家鈕落點搜尋：首選「座位朝桌心前方、退出自己主盒後」的位置；
 * 撞到障礙時依離首選點的距離由近到遠試：沿射線前進、左右橫移、斜向，
 * 傳回第一個完全不撞障礙的點；全落空才用沿射線推離的備援（允許越過桌心，不再用 0.92 上限把堆推回障礙裡）。
 * obstacles 皆為原始盒，碰撞用盒對盒（間距 4）。ownMain 會自動加入障礙（堆不得壓回自己的角色＋牌）。 */
function placeBetBox(ax, ay, ux, uy, half, ownMain, obstacles, fw, fh) {
  const obs = ownMain ? obstacles.concat([ownMain]) : obstacles.slice();
  const clearAt = (px, py) => {
    const box = { l: px - half.w, r: px + half.w, t: py - half.h, b: py + half.h };
    if (box.l < 2 || box.t < 2 || box.r > fw - 2 || box.b > fh - 2) return false;
    return !obs.some(ob => rectHit(box, ob, 4));
  };
  const exitFor = (dx, dy) => { // 射線離開「以 half 膨脹的 ownMain」的距離＝堆盒剛好離開自己主盒的中心距離
    if (!ownMain) return 0;
    const t = rayExit(ax, ay, dx, dy, ownMain.l - half.w, ownMain.t - half.h, ownMain.r + half.w, ownMain.b + half.h);
    return t == null ? 0 : t;
  };
  const d0 = exitFor(ux, uy) + 8;
  const P0 = { x: ax + ux * d0, y: ay + uy * d0 };
  const cands = [{ x: P0.x, y: P0.y, d: 0 }];
  const add = (x, y) => cands.push({ x, y, d: Math.hypot(x - P0.x, y - P0.y) });
  for (let k = 1; k <= 8; k++) add(ax + ux * (d0 + k * 18), ay + uy * (d0 + k * 18));
  const nx = -uy, ny = ux; // 射線的垂直方向（左右橫移）
  for (const dd of [d0, d0 + 36]) for (const ss of [1, -1]) for (const off of [half.w + 42, half.w + 92]) {
    add(ax + ux * dd + nx * off * ss, ay + uy * dd + ny * off * ss);
  }
  for (const ang of [0.6, -0.6, 1.15, -1.15]) {
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const dx2 = ux * ca - uy * sa, dy2 = ux * sa + uy * ca;
    const dd = exitFor(dx2, dy2) + 8;
    add(ax + dx2 * dd, ay + dy2 * dd);
    add(ax + dx2 * (dd + 34), ay + dy2 * (dd + 34));
  }
  cands.sort((a, b) => a.d - b.d);
  for (const c of cands) {
    const qx = Math.max(half.w + 2, Math.min(fw - half.w - 2, c.x));
    const qy = Math.max(half.h + 2, Math.min(fh - half.h - 2, c.y));
    if (clearAt(qx, qy)) return { x: qx, y: qy };
  }
  /* 候選全落空（9 人手機桌常見）→ 全桌網格掃描找離首選點最近的真正淨空點；
   * 舊版直接掉進射線備援、被桌緣夾回障礙裡（2026-12-31 實測：下注堆壓到鄰座資訊列） */
  {
    let best = null, bestD = Infinity;
    for (let gy = half.h + 2; gy <= fh - half.h - 2; gy += 12) {
      for (let gx = half.w + 2; gx <= fw - half.w - 2; gx += 12) {
        if (!clearAt(gx, gy)) continue;
        const dd = Math.hypot(gx - P0.x, gy - P0.y);
        if (dd < bestD) { bestD = dd; best = { x: gx, y: gy }; }
      }
    }
    if (best) return best;
  }
  // 備援：沿射線逐一推離障礙（舊行為，但拿掉 len*0.92 上限——那個上限會把已被推出底池列的堆又拉回列裡）
  let d = d0;
  for (let iter = 0; iter < 4; iter++) {
    const bx = ax + ux * d, by = ay + uy * d;
    let pushed = false;
    for (const ob of obs) {
      const oL = ob.l - half.w, oR = ob.r + half.w, oT = ob.t - half.h, oB = ob.b + half.h;
      if (bx > oL && bx < oR && by > oT && by < oB) {
        const tOut = rayExit(ax, ay, ux, uy, oL, oT, oR, oB);
        if (tOut != null && tOut + 2 > d) { d = tOut + 2; pushed = true; }
      }
    }
    if (!pushed) break;
  }
  return {
    x: Math.max(half.w + 2, Math.min(fw - half.w - 2, ax + ux * d)),
    y: Math.max(half.h + 2, Math.min(fh - half.h - 2, ay + uy * d)),
  };
}
function bloodBetPos(pos, mode, obstacles, amount, label) {
  const fw = $('felt').clientWidth, fh = $('felt').clientHeight;
  if (!fw || !fh) return { x: pos.x + (50 - pos.x) * 0.38, y: pos.y + (46 - pos.y) * 0.38, hw: 58, hh: 27 };
  const sz = bloodSizes()[mode];
  const ax = pos.x / 100 * fw, ay = pos.y / 100 * fh;
  const cx = fw * 0.5, cy = fh * 0.46;
  let ux = cx - ax, uy = cy - ay;
  const len = Math.hypot(ux, uy) || 1; ux /= len; uy /= len;
  const half = betHalf(amount || 0, label);
  const mainBox = { l: ax - sz.mainW / 2, r: ax + sz.mainW / 2, t: ay - sz.h / 2, b: ay - sz.h / 2 + sz.mainH };
  const pt = placeBetBox(ax, ay, ux, uy, half, mainBox, obstacles || [], fw, fh);
  return { x: pt.x / fw * 100, y: pt.y / fh * 100, hw: half.w, hh: half.h };
}

/* ---------- 版面分區幾何：桌級資訊保留區＋座位關鍵元素避讓 ----------
 * 桌級資訊有固定保留區：街次橫幅（桌布最上方膠囊條）、公共牌、底池列（公共牌正下方一列）。
 * 座位錨點定案前先避讓：血條／名字／倒數膠囊不得進入保留區，也不得與已定案座位的關鍵元素互撞；
 * 下注堆、秀牌堆、頭頂飄字同樣把保留區列為障礙。所有座標為 px、原點在桌布左上。 */
const ZONE_GAP = 6;   // 關鍵元素與保留區／彼此之間的安全間距
const PILL_H = 23;    // 尺寸表 h 含的膠囊餘裕；膠囊已改浮動徽章不佔高度，seatHeff 一律扣除
function textW(str, fontPx) { // 文字墨水寬估算（CJK 約 1em、拉丁約 0.58em），量測與避讓共用
  let w = 0;
  for (const ch of String(str)) w += (ch.codePointAt(0) > 0x2000 ? fontPx : fontPx * 0.58);
  return Math.ceil(w);
}
function rectHit(a, b, gap) {
  return !!a && !!b && a.l < b.r + gap && a.r > b.l - gap && a.t < b.b + gap && a.b > b.t - gap;
}
function stackWidth(amount) { // 與 chipStackHtml 相同分級的寬度估算（籌碼堆／底池列共用）
  if (!amount) return 0;
  const tiers = [20, 100, 300, 800, 2000, 5000];
  let lvl = tiers.findIndex(t => amount <= t);
  if (lvl < 0) lvl = tiers.length;
  const cols = Math.min(4, 1 + Math.floor(lvl / 2));
  return cols * 28 + 4;
}
/* 血條座位尺寸補充：hpW=血條列寬、cardsW=兩張小牌寬（side 模式 charcol 定位用） */
const BLOOD_EXTRA = {
  desktop: { side: { hpW: 102, cardsW: 67 }, above: { hpW: 112, cardsW: 67 } },
  mobile: { side: { hpW: 92, cardsW: 59 }, above: { hpW: 100, cardsW: 59 } },
};
function bloodExtra() { return window.innerWidth <= 480 ? BLOOD_EXTRA.mobile : BLOOD_EXTRA.desktop; }
/* 一般模式座位尺寸（無角色／血條；nameOff=名字距組頂的距離） */
const NORMAL_SIZES = {
  desktop: { w: 118, h: 172, mainW: 118, mainH: 172, nameOff: 48 },
  mobile: { w: 102, h: 164, mainW: 102, mainH: 164, nameOff: 48 },
};
function normalSizes() { return window.innerWidth <= 480 ? NORMAL_SIZES.mobile : NORMAL_SIZES.desktop; }
function seatHeff(sz, opts) { return opts.blood ? sz.h - PILL_H : sz.h; } // 倒數膠囊已改為座位右上角的浮動徽章（不佔直向高度），血條座位高度一律用不含膠囊的值
function infoWidthFor(p, dispName) { // 資訊列三行（名字／🪙 餘額／badges）的最大墨水寬＋餘裕，供 info 盒定寬
  return Math.max(textW(dispName, 12), textW('🪙 ' + p.chips, 12), textW(p.lastAction || '', 11), textW('🔥全下', 11)) + 12;
}
/* 座位各元素盒：group=整組、main=角色＋牌、hp=血條、name=名字墨水盒、pill=倒數膠囊、info=資訊列整列（名字＋餘額＋badges）、charCx=角色欄中心 x */
function seatBoxes(ax, ay, sz, opts) {
  const Heff = seatHeff(sz, opts);
  const g = { l: ax - sz.w / 2, r: ax + sz.w / 2, t: ay - Heff / 2, b: ay + Heff / 2 };
  const main = { l: ax - sz.mainW / 2, r: ax + sz.mainW / 2, t: g.t, b: g.t + sz.mainH };
  let hp = null, charCx = ax;
  if (opts.blood) {
    const ex = bloodExtra()[opts.mode];
    if (opts.mode === 'side') {
      const total = ex.hpW + 6 + ex.cardsW;
      const charL = main.l + (sz.mainW - total) / 2;
      hp = { l: charL + 17, r: charL + ex.hpW - 24, t: g.t, b: g.t + 13 };
      charCx = charL + ex.hpW / 2;
    } else {
      hp = { l: ax - ex.hpW / 2 + 17, r: ax + ex.hpW / 2 - 24, t: g.t, b: g.t + 13 };
    }
  }
  const nameW = Math.min(sz.w, textW(opts.name, 12) + 6);
  const nameT = opts.blood ? g.t + sz.mainH + 2 : g.t + sz.nameOff;
  const name = { l: ax - nameW / 2, r: ax + nameW / 2, t: nameT, b: nameT + 15 };
  const pill = (opts.blood && opts.hasPill) ? { l: g.l + 2, r: g.l + 68, t: g.t + 18, b: g.t + 40 } : null; // 膠囊改掛座位左肩（浮動徽章）：在血條下方、牌的左方，不吊在名字下撐長座位、也不壓自己的血條／手牌
  /* 資訊列整列（名字＋餘額＋行動標籤 badges）：下注堆避讓要整列保護——只保護名字行時，
   * 下注堆會壓到名字下方的餘額／「大盲 20」標籤行（2026-12-31 實測漏點）。
   * 寬度用三行文字的實際墨水寬（opts.infoW），不用整組寬——9 人手機桌空間緊，整組寬會把可放堆的空地吃光。 */
  const infoW = Math.min(sz.w, Math.max(nameW, opts.infoW || 0));
  const info = opts.blood ? { l: ax - infoW / 2, r: ax + infoW / 2, t: name.t, b: g.b } : null;
  return { group: g, main, hp, name, pill, info, charCx };
}
/* 錨點定案：先夾進畫面（整組不切邊），再逐一推離障礙（保留區＋已定案座位的關鍵元素） */
function resolveAnchor(ax, ay, sz, opts, obstacles, fw, fh) {
  const Heff = seatHeff(sz, opts);
  const clampA = () => {
    ax = Math.max(sz.w / 2 + 4, Math.min(fw - sz.w / 2 - 4, ax));
    ay = Math.max(Heff / 2 + 4, Math.min(fh - Heff / 2 - 4, ay));
  };
  clampA();
  let boxes = seatBoxes(ax, ay, sz, opts);
  for (let iter = 0; iter < 24; iter++) {
    let hit = null, hitOb = null;
    for (const kb of [boxes.hp, boxes.name, boxes.pill]) {
      if (!kb) continue;
      for (const ob of obstacles) if (rectHit(kb, ob, ZONE_GAP)) { hit = kb; hitOb = ob; break; }
      if (hit) break;
    }
    if (!hit) break;
    const ox = Math.min(hit.r, hitOb.r) - Math.max(hit.l, hitOb.l);
    const oy = Math.min(hit.b, hitOb.b) - Math.max(hit.t, hitOb.t);
    const ocx = (hitOb.l + hitOb.r) / 2, ocy = (hitOb.t + hitOb.b) / 2;
    // 推出方向不靠單一規則猜（錨點／關鍵盒中心都會在某些幾何下判反，例如名字在錨點下方、
    // 障礙卻在錨點與名字之間）：沿穿透較小的軸，兩個方向都試，取撞擊數較少的一邊。
    // 只差在間距內（未實際重疊）時推距很小，更要靠評分選對方向，否則會越推越近、整列座位連環漂移。
    const axisX = ox < oy;
    const dist = (axisX ? ox : oy) + ZONE_GAP;
    const dirPref = axisX
      ? (ax !== ocx ? (ax > ocx ? 1 : -1) : ((hit.l + hit.r) / 2 >= ocx ? 1 : -1))
      : (ay !== ocy ? (ay > ocy ? 1 : -1) : ((hit.t + hit.b) / 2 >= ocy ? 1 : -1));
    const clampPt = (px, py) => ({
      x: Math.max(sz.w / 2 + 4, Math.min(fw - sz.w / 2 - 4, px)),
      y: Math.max(Heff / 2 + 4, Math.min(fh - Heff / 2 - 4, py)),
    });
    const scoreAt = (px, py) => {
      const b2 = seatBoxes(px, py, sz, opts);
      let sc = 0;
      for (const kb of [b2.hp, b2.name, b2.pill]) if (kb && obstacles.some(ob => rectHit(kb, ob, ZONE_GAP))) sc++;
      return sc;
    };
    const cA = clampPt(ax + (axisX ? dirPref * dist : 0), ay + (axisX ? 0 : dirPref * dist));
    const cB = clampPt(ax - (axisX ? dirPref * dist : 0), ay - (axisX ? 0 : dirPref * dist));
    const pick = scoreAt(cB.x, cB.y) < scoreAt(cA.x, cA.y) ? cB : cA;
    ax = pick.x; ay = pick.y;
    boxes = seatBoxes(ax, ay, sz, opts);
  }
  return { ax, ay, boxes };
}
const STREET_NAMES = { preflop: '翻牌前', flop: '翻牌圈', turn: '轉牌圈', river: '河牌圈', showdown: '攤牌' };
function phaseTextFor(s) {
  return s.phase === 'showWindow' ? '秀牌決定時間…' :
    s.phase === 'handEnd' ? (s.lastResult ? s.lastResult.text : '') :
    s.phase === 'playing' ? `第 ${s.handNumber} 手 ・ ${STREET_NAMES[s.street] || ''}` : '';
}
/* 桌級資訊保留區（與 style.css 的 #phaseMsg／#center／#potRow 版面一致） */
let zoneRects = { banner: null, board: null, pot: null };
let shownRect = null; // 秀牌堆目前的盒（飄字避讓用）
function computeZones(s, fw, fh) {
  const cx = fw / 2;
  const centerY = fh * (s.mode === 'blood' ? 0.475 : 0.46); // 血條座位較高，中央堆疊略下移（CSS #felt.blood #center top:47.5%）替上座位讓出名字空間
  const txt = phaseTextFor(s);
  const bw = txt ? Math.min(fw - 16, textW(txt, 14) + 30) : 0;
  const banner = txt ? { l: cx - bw / 2, r: cx + bw / 2, t: 8, b: 36 } : null;
  const cardW = window.innerWidth <= 480 ? 38 : 44;
  const boardW = s.board.length ? s.board.length * cardW + (s.board.length - 1) * 5 : 0;
  const potOn = s.pot > 0;
  const stackH = 62 + (potOn ? 6 + 38 : 0); // 公共牌 62 + 間隔 6 + 底池列 38
  const stackT = centerY - stackH / 2;
  const board = boardW ? { l: cx - boardW / 2, r: cx + boardW / 2, t: stackT, b: stackT + 62 } : null;
  let pot = null;
  if (potOn) {
    let pw = stackWidth(s.pot) + 8 + textW(`底池 ${s.pot}`, 18) + 28;
    if (s.pots && s.pots.length > 1) pw += 8 + textW(s.pots.map(p => `${p.label} ${p.amount}`).join(' ・ '), 13);
    pot = { l: cx - pw / 2, r: cx + pw / 2, t: stackT + 68, b: stackT + 68 + 38 };
  }
  return { banner, board, pot };
}
/* 一般模式下注堆位置：與血條模式共用 placeBetBox 搜尋（避保留區＋座位組，依金額算真實盒） */
function normalBetPos(pos, ownBox, obstacles, fw, fh, amount, label) {
  const ax = pos.x / 100 * fw, ay = pos.y / 100 * fh;
  const cx = fw * 0.5, cy = fh * 0.46;
  let ux = cx - ax, uy = cy - ay;
  const len = Math.hypot(ux, uy) || 1; ux /= len; uy /= len;
  const half = betHalf(amount || 0, label);
  const pt = placeBetBox(ax, ay, ux, uy, half, ownBox || null, obstacles || [], fw, fh);
  return { x: pt.x / fw * 100, y: pt.y / fh * 100, hw: half.w, hh: half.h };
}
/* 秀牌堆專屬展示位置：從贏家座位朝 8 個方向找不撞保留區／任何座位組與關鍵元素的位置（優先朝桌心） */
const SHOWN_HALF = { desktop: { w: 52, h: 34 }, mobile: { w: 48, h: 32 } };
function shownHalf() { return window.innerWidth <= 480 ? SHOWN_HALF.mobile : SHOWN_HALF.desktop; }
function placeShown(winAx, winAy, winMain, obstacles, fw, fh) {
  const half = shownHalf();
  const cx = fw * 0.5, cy = fh * 0.46;
  let dx = cx - winAx, dy = cy - winAy;
  const dl = Math.hypot(dx, dy) || 1; dx /= dl; dy /= dl;
  const dirs = [
    [dx, dy], [-dx, -dy], [-1, 0], [1, 0],
    [dx - dy * 0.7, dy + dx * 0.7], [dx + dy * 0.7, dy - dx * 0.7],
    [-dx - dy * 0.7, -dy + dx * 0.7], [-dx + dy * 0.7, -dy - dx * 0.7],
  ];
  const expMain = { l: winMain.l - half.w, r: winMain.r + half.w, t: winMain.t - half.h, b: winMain.b + half.h };
  for (const [ux, uy] of dirs) {
    const len = Math.hypot(ux, uy) || 1;
    const nx = ux / len, ny = uy / len;
    const tExit = rayExit(winAx, winAy, nx, ny, expMain.l, expMain.t, expMain.r, expMain.b);
    if (tExit == null) continue;
    let px = winAx + nx * (tExit + 6), py = winAy + ny * (tExit + 6);
    px = Math.max(half.w + 2, Math.min(fw - half.w - 2, px));
    py = Math.max(half.h + 2, Math.min(fh - half.h - 2, py));
    const box = { l: px - half.w, r: px + half.w, t: py - half.h, b: py + half.h };
    if (obstacles.some(ob => rectHit(box, ob, 2))) continue;
    return { x: px / fw * 100, y: py / fh * 100, rect: box };
  }
  return null;
}
/* 最近一次渲染的幾何（量測／除錯用）：zones＋每座 group/main/hp/name/pill＋各籌碼堆盒 */
const lastGeom = { fw: 0, fh: 0, zones: null, seats: {}, stacks: {}, shown: null, fx: [], dealer: null };
window.__pokerGeom = () => lastGeom;

/* ---------- 反應與飄字（由狀態差異與紀錄驅動，全桌同步看到） ---------- */
const prevHp = {};      // pid -> 上次血量（算扣血／回血飄字與反應分級）
const prevShield = {};  // pid -> 上次護盾（算護盾被扣／盾碎反應）
const reactions = {};   // pid -> {cls, until} 短暫反應姿勢
const lastPos = {};     // pid -> 目前顯示座標（飄字定位用）
const headPos = {};     // pid -> 角色頭頂座標 {x,y}（%）（反應飄字起點，不壓到牌）
const RX_CLASSES = ['rx-bet', 'rx-raise', 'rx-call', 'rx-win', 'rx-hurt', 'rx-blood'];

/* ---------- 渲染節點快取（有變化才更新，避免 poll 全量重建導致動畫重播閃爍） ---------- */
const seatNodes = new Map();   // pid -> 座位節點與子元素 refs
const stackNodes = new Map();  // 'bet:<pid>' | 'shown' -> {node, sig}
let boardNodes = [];           // [{key, node}] 與 #board 子節點一一對應
let potSig = null;             // 底池籌碼堆上次金額
let logSig = null;             // 紀錄面板上次簽名
let showSig = null;            // 秀牌提示上次簽名
let showPicking = false;       // 秀一張選牌中（本地即時狀態，伺服器 pendingShow.picking 為準）
async function sendShowChoice(body) {
  if (!session) return;
  try { await api(`/api/rooms/${session.roomCode}/show`, { playerId: session.playerId, token: session.token, ...body }); poll(); } catch { /* 逾時等，下一輪 poll 同步 */ }
}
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
          <div class="hpwrap"><span class="hpheart">❤️</span><div class="hpbar"><div class="hpfill"></div><div class="shieldfill"></div></div><span class="hpnum"></span></div>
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
    hpFill: seat.querySelector('.hpbar > .hpfill'),
    shieldFill: seat.querySelector('.hpbar > .shieldfill'),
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
  showPicking = false;
  potPaidHand = -1;
  potDrainTimers.forEach(clearTimeout); potDrainTimers = [];
}
/* 飄字：atHead 時從角色頭頂往上飄（不壓到牌）；掃掠盒（起點到上升終點）若撞到保留區或秀牌堆，
 * 水平位移找空位，保證整段路徑不壓住橫幅／公共牌／底池／秀出的牌 */
function spawnFx(pid, cls, text, dx, atHead, posOverride) {
  const pos = (atHead && (posOverride || headPos[pid])) || lastPos[pid];
  if (!pos) return;
  const felt = $('felt');
  const fw = felt.clientWidth, fh = felt.clientHeight;
  let px = fw ? pos.x / 100 * fw : 0, py = fh ? pos.y / 100 * fh : 0;
  let swept = null;
  if (atHead && fw && fh) {
    swept = { l: px - 35, r: px + 35, t: py - 61, b: py + 21 }; // floatUp：中心由 +6 上升到 -46，盒高 ±15
    if (cls === 'blooddrop') swept = { l: px - 40, r: px + 40, t: py - 14, b: py + 40 }; // 血滴從臉部往下飛濺（--dx ±28、滴約 22px、下墜 26px），掃掠盒與文字飄字不同
    const obs = [zoneRects.banner, zoneRects.board, zoneRects.pot, shownRect].filter(Boolean);
    if (obs.some(ob => rectHit(swept, ob, 2))) {
      for (const off of [-56, 56, -104, 104, -150, 150]) {
        const cand = { l: swept.l + off, r: swept.r + off, t: swept.t, b: swept.b };
        if (cand.l < 2 || cand.r > fw - 2) continue;
        if (!obs.some(ob => rectHit(cand, ob, 2))) { px += off; swept = cand; break; }
      }
    }
    lastGeom.fx.push({ box: swept, at: Date.now(), cls, pid }); // 帶時間／類別／座位，量測才分得清是哪一手的哪種飄字
    if (lastGeom.fx.length > 24) lastGeom.fx.shift();
  }
  const el = document.createElement('span');
  el.className = 'fx ' + cls;
  el.textContent = text;
  el.style.left = (fw ? px / fw * 100 : pos.x) + '%';
  el.style.top = (fh ? py / fh * 100 : pos.y) + '%';
  if (dx !== undefined) el.style.setProperty('--dx', dx + 'px');
  el.dataset.exp = Date.now() + 4400; // 配合秀牌結果停留 4 秒，飄字／特效節點活到停留結束前後
  felt.appendChild(el);
}
function bloodSplat(pid) {
  // 血滴從「臉部」噴（座位組頂 +58px），不從頭頂上方起飛——受害者在上座位時才不會撞到頂部橫幅
  const fh = $('felt').clientHeight;
  const hp2 = headPos[pid];
  const face = hp2 && fh ? { x: hp2.x, y: hp2.y + (22 + 58) / fh * 100 } : null;
  for (let i = 0; i < 5; i++) spawnFx(pid, 'blooddrop', '🩸', Math.round(Math.random() * 56 - 28), true, face);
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
  const fw = felt.clientWidth, fh = felt.clientHeight;
  // 桌級資訊保留區先算好，座位定案時逐一避讓
  zoneRects = computeZones(s, fw, fh);
  shownRect = null;
  lastGeom.fw = fw; lastGeom.fh = fh; lastGeom.zones = zoneRects; lastGeom.seats = {}; lastGeom.stacks = {}; lastGeom.shown = null;
  const zoneObs = [zoneRects.banner, zoneRects.board, zoneRects.pot].filter(Boolean);
  const seenPids = new Set();
  const desiredStacks = new Map();
  const bloodGeom = new Map(); // 血條模式：pid -> {pos, mode}，供下注堆避開全桌角色＋牌
  const seatGeom = new Map();  // pid -> {ax, ay, boxes}（秀牌堆／下注堆／飄字定位共用）
  const placedKeys = [];       // 已定案座位的關鍵元素盒，後定案的座位要避開
  // 座位幾何預算（含多輪互相讓位）：第一輪依顯示順序逐一避讓；後續輪每座對「其他所有座位」的
  // 關鍵盒重新避讓、只保留撞擊數變少的結果——9 人桌左右兩列上下座位互相擠壓時，靠後續輪才讓得出空間
  const finalAnchor = new Map();
  if (fw && fh) {
    const items = ordered.map(({ p, displayIdx }) => {
      const raw = seatPos(displayIdx, s.players.length, blood);
      const mode = blood ? bloodSeatMode(raw) : null;
      const dispName = p.name + (p.id === s.youId ? '（你）' : '');
      const sz = blood ? bloodSizes()[mode] : normalSizes();
      const opts = blood
        ? { blood: true, mode, name: dispName, hasPill: !!(p.isTurn && s.phase === 'playing'), infoW: infoWidthFor(p, dispName) }
        : { blood: false, name: dispName, hasPill: false };
      return { p, raw, sz, opts, res: null };
    });
    // 撞擊評分：撞保留區（橫幅／公共牌／底池）權重 ×3——空間不夠時寧可座位間輕讓，也不要壓到桌級資訊
    const hitScore = (boxes, keyObs) => {
      let sc = 0;
      for (const b of [boxes.hp, boxes.name, boxes.pill]) {
        if (!b) continue;
        if (zoneObs.some(ob => rectHit(b, ob, ZONE_GAP))) sc += 3;
        else if (keyObs.some(ob => rectHit(b, ob, ZONE_GAP))) sc += 1;
      }
      return sc;
    };
    const placed = [];
    for (const it of items) {
      it.res = resolveAnchor(it.raw.x / 100 * fw, it.raw.y / 100 * fh, it.sz, it.opts, zoneObs.concat(placed), fw, fh);
      for (const kb of [it.res.boxes.hp, it.res.boxes.name, it.res.boxes.pill]) if (kb) placed.push(kb);
    }
    for (let round = 0; round < 3; round++) {
      let improved = false;
      for (const it of items) {
        const others = [];
        for (const o of items) if (o !== it) for (const kb of [o.res.boxes.hp, o.res.boxes.name, o.res.boxes.pill]) if (kb) others.push(kb);
        const cur = hitScore(it.res.boxes, others);
        if (cur === 0) continue;
        const res2 = resolveAnchor(it.res.ax, it.res.ay, it.sz, it.opts, zoneObs.concat(others), fw, fh);
        if (hitScore(res2.boxes, others) < cur) { it.res = res2; improved = true; }
      }
      if (!improved) break;
    }
    for (const it of items) finalAnchor.set(it.p.id, it.res);
  }
  for (const { p, displayIdx } of ordered) {
    seenPids.add(p.id);
    let pos = seatPos(displayIdx, s.players.length, blood);
    let seatMode = null;
    if (blood) seatMode = bloodSeatMode(pos);
    if (fw && fh) {
      // 錨點定案：夾進畫面＋避開保留區與已定案座位的血條／名字／倒數膠囊
      let sz, opts;
      const dispName = p.name + (p.id === s.youId ? '（你）' : '');
      if (blood) {
        sz = bloodSizes()[seatMode];
        opts = { blood: true, mode: seatMode, name: dispName, hasPill: !!(p.isTurn && s.phase === 'playing'), infoW: infoWidthFor(p, dispName) };
      } else {
        sz = normalSizes();
        opts = { blood: false, name: dispName, hasPill: false };
      }
      const res = finalAnchor.get(p.id) || resolveAnchor(pos.x / 100 * fw, pos.y / 100 * fh, sz, opts, zoneObs.concat(placedKeys), fw, fh);
      pos = { x: res.ax / fw * 100, y: res.ay / fh * 100 };
      seatGeom.set(p.id, { ax: res.ax, ay: res.ay, boxes: res.boxes });
      for (const kb of [res.boxes.hp, res.boxes.name, res.boxes.pill]) if (kb) placedKeys.push(kb);
      lastGeom.seats[p.id] = res.boxes;
      if (blood) headPos[p.id] = { x: res.boxes.charCx / fw * 100, y: (res.boxes.group.t - 22) / fh * 100 };
    }
    if (blood) bloodGeom.set(p.id, { pos, mode: seatMode });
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
    // 血條（血條模式）：護盾整合進血條本體——紅色血量段後面接一段淺藍護盾段（不再用旁邊的小膠囊），
    // 數字顯示「血量+護盾」（如 100+12）；刻度＝max(100, 血+盾)，被扣血時護盾段先縮、縮完才縮血量段（與伺服器先扣盾一致）
    if (blood) {
      const hp = Math.max(0, p.hp), sh = Math.max(0, p.shield || 0);
      const scale = Math.max(100, hp + sh);
      const hw = (hp / scale * 100) + '%';
      if (R.hpFill.style.width !== hw) R.hpFill.style.width = hw;
      const sw = (sh / scale * 100) + '%';
      if (R.shieldFill.style.width !== sw) R.shieldFill.style.width = sw;
      const hn = sh > 0 ? hp + '+' + sh : String(hp);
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
    // 莊家改為桌上的實體莊家鈕（#dealerBtn，見 stacks 套用後），不再寫進名字／badges
    if (p.eliminated) badges += '💀出局';
    else if (p.allIn && p.inHand) badges += '🔥全下';
    else if (p.folded && p.inHand) badges += '棄牌';
    else if (p.lastAction && p.inHand && !(p.streetBet > 0 && s.phase === 'playing')) badges += p.lastAction;
    // 本街下注堆顯示中時，行動＋金額標籤由下注堆自己承載（籌碼下方那一列），badges 不重複、金額只出現一次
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
    // 反應狀態套到角色身上（toggle 同步，不重啟進行中的動畫）
    const cw = R.charwrap;
    if (cw && blood) {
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
        // 攤牌亮底牌逐家依序翻：依伺服器給的 showdownReveal 順序，每家間隔約 450ms（自己的牌早就看得到、不翻）
        const revealIdx = s.street === 'showdown' && Array.isArray(s.showdownReveal) && p.id !== s.youId
          ? s.showdownReveal.indexOf(p.id) : -1;
        p.cards.forEach((c, ci) => {
          if (revealIdx >= 0 && c) {
            R.cards.appendChild(cardEl(c, true, revealIdx * 450 + ci * 130, 'flip'));
          } else {
            const dealDelay = newHand ? (displayIdx * 2 + ci) * 200 : 0;
            R.cards.appendChild(cardEl(c, true, dealDelay));
          }
        });
      }
      R.cardsSig = cardsSig;
      R.cardsHand = s.handNumber;
    }
    // 秀一張選牌中：贏家自己的底牌在座位上亮起可點（點哪張秀哪張，與提示列的大牌按鈕二擇一即可）
    if (p.id === s.youId) {
      const picking = s.phase === 'showWindow' && s.pendingShow && !s.pendingShow.resolved
        && s.pendingShow.winnerId === p.id && (showPicking || s.pendingShow.picking);
      R.cards.querySelectorAll('.pcard').forEach((el, i) => {
        if (picking) {
          el.classList.add('pickable');
          el.onclick = () => { ensureAudio(); sfx.swish(); sendShowChoice({ choice: 'show1', cardIndex: i }); };
        } else if (el.classList.contains('pickable')) {
          el.classList.remove('pickable');
          el.onclick = null;
        }
      });
    }
    // 下注籌碼堆：停在座位前方；血條模式位置延後到 stack 套用時依全桌座位幾何計算（避開所有人的角色＋牌），
    // 一般模式維持朝桌心內縮
    if (p.inHand && p.streetBet > 0 && s.phase === 'playing') {
      const amt = p.streetBet;
      // 標籤＝本街行動＋金額（大盲 20／跟注 50／加注 200…，取自 lastAction）：固定排在籌碼下方一列，
      // 金額只在標籤裡出現一次，不再另印一顆裸數字；lastAction 不含本街注額時退回純數字。
      const la = p.lastAction || '';
      const label = la.includes(String(amt)) ? la : String(amt);
      desiredStacks.set('bet:' + p.id, {
        sig: 'bet|' + amt + '|' + label, x: pos.x, y: pos.y, amt, label, betPid: blood ? p.id : null, normalBetPid: blood ? null : p.id,
        build(node) { node.innerHTML = chipStackHtml(amt) + `<div class="amt">${label}</div>`; },
      });
    }
  }
  // 已離開玩家的座位節點清掉
  for (const [pid, R] of seatNodes) {
    if (!seenPids.has(pid)) { R.root.remove(); seatNodes.delete(pid); delete prevHp[pid]; delete prevShield[pid]; delete lastPos[pid]; delete headPos[pid]; }
  }
  // 秀牌攤牌：專屬展示位置（從贏家座位朝 8 方向找空位，不撞保留區／任何座位組與關鍵元素）
  if (s.shownCards) {
    const win = s.players.find(p => p.id === s.shownCards.playerId);
    if (win) {
      const shown = s.shownCards;
      let sx = null, sy = null;
      const wg = seatGeom.get(win.id);
      if (wg && fw && fh) {
        const obs = zoneObs.slice();
        for (const g2 of seatGeom.values()) {
          obs.push(g2.boxes.main);
          if (g2.boxes.hp) obs.push(g2.boxes.hp);
          if (g2.boxes.name) obs.push(g2.boxes.name);
          if (g2.boxes.info) obs.push(g2.boxes.info);
        }
        // 全桌頭頂飄字路徑（扣血數字／冷笑／補血都從頭頂升起）也列入障礙：秀牌堆不擋飄字、飄字也不壓秀牌
        for (const p2 of s.players) {
          const hp3 = headPos[p2.id];
          if (hp3) {
            const hx = hp3.x / 100 * fw, hy = hp3.y / 100 * fh;
            obs.push({ l: hx - 35, r: hx + 35, t: hy - 61, b: hy + 21 });
          }
        }
        const placed = placeShown(wg.ax, wg.ay, wg.boxes.main, obs, fw, fh);
        if (placed) { sx = placed.x; sy = placed.y; shownRect = placed.rect; }
      }
      if (sx === null) { // 找不到空位時的備援：贏家朝桌心內縮（舊行為）
        const pos = lastPos[win.id];
        sx = pos.x + (50 - pos.x) * 0.55; sy = pos.y + (46 - pos.y) * 0.55;
        if (fw && fh) {
          const hf2 = shownHalf();
          shownRect = { l: sx / 100 * fw - hf2.w, r: sx / 100 * fw + hf2.w, t: sy / 100 * fh - hf2.h, b: sy / 100 * fh + hf2.h };
        }
      }
      lastGeom.shown = shownRect;
      desiredStacks.set('shown', {
        sig: 'shown|' + s.handNumber + '|' + shown.playerId + '|' + shown.cards.map(c => c.r + c.s).join(','),
        x: sx, y: sy,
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
  // 血量變化飄字（扣血紅字／回血綠字）＋受傷反應：從角色頭頂起飄，不壓到牌
  // 反應強度依「單發扣血量」分級（2026-12-31 定案，取代舊怒氣層數分級）：
  //   重（扣 ≥11，或被打到出局）：噴血＋倒地（bloodSplat）
  //   中（扣 6–10）：受傷姿勢 1.4 秒＋💢 飄字
  //   輕（扣 1–5）：短促受傷姿勢 0.7 秒
  if (blood) {
    for (const p of s.players) {
      const prev = prevHp[p.id];
      const prevS = prevShield[p.id];
      const curS = p.shield || 0;
      const shieldLost = prevS !== undefined && curS < prevS;
      if (prev !== undefined && prev !== p.hp) {
        const d = p.hp - prev;
        if (d < 0) {
          spawnFx(p.id, 'dmg', String(d), undefined, true);
          if (shieldLost) spawnFx(p.id, 'shieldbreak', '🛡️💥', -18, true); // 護盾擋下了一部分
          const dmgAmt = -d;
          if (dmgAmt >= 11 || p.hp <= 0) bloodSplat(p.id);
          else if (dmgAmt >= 6) { setReaction(p.id, 'rx-hurt', 1400); spawnFx(p.id, 'smoke', '💢', 16, true); }
          else setReaction(p.id, 'rx-hurt', 700);
        } else {
          spawnFx(p.id, 'heal', '+' + d, undefined, true);
        }
      } else if (shieldLost) {
        // 傷害全被護盾擋下（HP 沒動）：盾碎反應，不噴血、只短促受傷
        spawnFx(p.id, 'shieldbreak', '🛡️💥', undefined, true);
        setReaction(p.id, 'rx-hurt', 700);
      }
      prevHp[p.id] = p.hp;
      prevShield[p.id] = curS;
    }
  }

  // 下注堆障礙：全桌「角色＋牌」包圍盒＋各座關鍵元素（血條／名字／倒數膠囊）＋桌級資訊保留區（橫幅／公共牌／底池列）
  let bloodObstacles = null;
  let normalObs = null;
  if (fw && fh) {
    bloodObstacles = zoneObs.slice();
    normalObs = zoneObs.slice();
    for (const g2 of seatGeom.values()) {
      bloodObstacles.push(g2.boxes.main);
      for (const kb of [g2.boxes.hp, g2.boxes.name, g2.boxes.pill, g2.boxes.info]) if (kb) bloodObstacles.push(kb);
      normalObs.push(g2.boxes.group);
    }
    if (shownRect) { bloodObstacles.push(shownRect); normalObs.push(shownRect); }
  }
  // 莊家鈕：桌上的實體圓鈕，落在莊家座位朝桌心前方的桌面上（不再寫在名字／badges 裡）。
  // 在下注堆定案「之前」先占位：鈕小、家只有一個，讓它先挑莊家正前方的自然位，下注堆再繞開它；
  // 避讓含保留區＋全桌座位組／主盒／血條／名字／倒數膠囊。莊家每手輪換，鈕跟著新莊家的座位走。
  {
    const db = $('dealerBtn');
    const dealer = s.players.find(p => p.isDealer);
    const dg = dealer ? seatGeom.get(dealer.id) : null;
    lastGeom.dealer = null;
    if (dealer && dg && fw && fh) {
      let ux = fw * 0.5 - dg.ax, uy = fh * 0.46 - dg.ay;
      const dl = Math.hypot(ux, uy) || 1; ux /= dl; uy /= dl;
      const obs = zoneObs.slice();
      for (const g2 of seatGeom.values()) {
        obs.push(g2.boxes.group, g2.boxes.main);
        for (const kb of [g2.boxes.hp, g2.boxes.name, g2.boxes.pill]) if (kb) obs.push(kb);
      }
      if (shownRect) obs.push(shownRect);
      const pt = placeBetBox(dg.ax, dg.ay, ux, uy, { w: 14, h: 14 }, dg.boxes.group, obs, fw, fh);
      db.classList.remove('hidden');
      const sx = (pt.x / fw * 100) + '%', sy = (pt.y / fh * 100) + '%';
      if (db.style.left !== sx) db.style.left = sx;
      if (db.style.top !== sy) db.style.top = sy;
      lastGeom.dealer = { l: pt.x - 14, r: pt.x + 14, t: pt.y - 14, b: pt.y + 14 };
      if (bloodObstacles) bloodObstacles.push(lastGeom.dealer); // 下注堆定案時繞開莊家鈕
      if (normalObs) normalObs.push(lastGeom.dealer);
    } else {
      db.classList.add('hidden');
    }
  }
  // 籌碼堆／秀牌堆節點重用：簽名沒變就不重建內容（裡面的牌不重播進場動畫）
  // 下注堆消失＝籌碼進底池（換街收池／結算）：不要直接蒸發，先沿弧線飛進底池再移除
  for (const [key, S] of stackNodes) {
    if (!desiredStacks.has(key)) {
      if (S.isBet && S.amt > 0 && S.x != null && (s.phase === 'playing' || s.phase === 'handEnd' || s.phase === 'showWindow')) {
        flyChips({ x: S.x, y: S.y }, POT_POS(blood), S.amt, 0, s.phase === 'playing' ? 560 : 380);
      }
      S.node.remove(); stackNodes.delete(key);
    }
  }
  const placedBetBoxes = []; // 本輪已定案的下注堆盒（下注堆彼此、莊家鈕都要避開）
  for (const [key, d] of desiredStacks) {
    let S = stackNodes.get(key);
    const seatX = d.x, seatY = d.y; // 下注堆進場起點＝玩家座位（定案位置在下面才覆寫 d.x/d.y）
    if (!S) {
      const node = document.createElement('div');
      node.className = 'betstack';
      felt.appendChild(node);
      S = { node, sig: null, amt: null, x: null, y: null, isBet: false, born: false };
      stackNodes.set(key, S);
    }
    if (d.betPid) { // 血條模式下注堆：依全桌幾何即時算位置（避開所有座位的角色＋牌、關鍵元素與保留區）
      const g = bloodGeom.get(d.betPid);
      if (g) {
        const bp = bloodBetPos(g.pos, g.mode, bloodObstacles ? bloodObstacles.concat(placedBetBoxes) : null, d.amt, d.label);
        d.x = bp.x; d.y = bp.y; d.hw = bp.hw; d.hh = bp.hh;
      }
    } else if (d.normalBetPid && normalObs) { // 一般模式下注堆：同樣避開保留區與座位組
      const sg = seatGeom.get(d.normalBetPid);
      const bp = normalBetPos({ x: d.x, y: d.y }, sg ? sg.boxes.group : null, normalObs.concat(placedBetBoxes), fw, fh, d.amt, d.label);
      d.x = bp.x; d.y = bp.y; d.hw = bp.hw; d.hh = bp.hh;
    }
    const sx = d.x + '%', sy = d.y + '%';
    if (S.node.style.left !== sx) S.node.style.left = sx;
    if (S.node.style.top !== sy) S.node.style.top = sy;
    if (S.sig !== d.sig) { d.build(S.node); S.sig = d.sig; }
    // 籌碼移動動畫：新下注堆從玩家前方沿弧線滑進定位（不再瞬移跳現）；金額變大時落定彈跳一次
    if (key.startsWith('bet:') && fw && fh) {
      if (!S.born) {
        const dx = (seatX - d.x) / 100 * fw, dy = (seatY - d.y) / 100 * fh;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
          const lift = Math.min(40, Math.max(12, Math.hypot(dx, dy) * 0.16));
          animateEl(S.node, [
            { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(.72)`, opacity: .55 },
            { transform: `translate(calc(-50% + ${dx * 0.45}px), calc(-50% + ${dy * 0.45 - lift}px)) scale(.94)`, opacity: 1, offset: .55 },
            { transform: 'translate(-50%, calc(-50% + 3px)) scale(1)', opacity: 1, offset: .86 },
            { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
          ], { duration: 500, easing: 'cubic-bezier(.22,.8,.32,1)' });
        }
      } else if (S.amt != null && d.amt > S.amt) {
        animateEl(S.node, [
          { transform: 'translate(-50%, -50%)' },
          { transform: 'translate(-50%, calc(-50% - 7px)) scale(1.06)', offset: .38 },
          { transform: 'translate(-50%, calc(-50% + 1px)) scale(1)', offset: .74 },
          { transform: 'translate(-50%, -50%)' },
        ], { duration: 380, easing: 'ease-out' });
      }
    }
    S.born = true;
    S.isBet = key.startsWith('bet:');
    if (d.amt != null) S.amt = d.amt;
    S.x = d.x; S.y = d.y;
    if (fw && fh) { // 記錄籌碼堆盒供重疊量測（依金額分級的真實盒；秀牌堆用專屬尺寸）
      const half = key === 'shown' ? shownHalf() : (d.hw ? { w: d.hw, h: d.hh } : betHalf(d.amt || 0, d.label));
      const box = { l: d.x / 100 * fw - half.w, r: d.x / 100 * fw + half.w, t: d.y / 100 * fh - half.h, b: d.y / 100 * fh + half.h };
      lastGeom.stacks[key] = box;
      if (key.startsWith('bet:')) placedBetBoxes.push(box); // 後定案的下注堆／莊家鈕要避開先定案的堆
    }
  }

  // 中央：公共牌在上、底池列固定在其正下方（無底池時整列隱藏，版面不跳動到座位區）
  // 已派彩的那一手（potPaidHand）：底池已搬給贏家，中間不再畫靜態底池堆／金額數字，避免與飛行籌碼重複、或飛完又跳回來
  const potPaid = potPaidHand === s.handNumber;
  const dispPot = potPaid ? 0 : s.pot;
  if (potSig !== dispPot) { potSig = dispPot; $('potVisual').innerHTML = dispPot > 0 ? chipStackHtml(dispPot) : ''; }
  $('potLabel').textContent = dispPot > 0 ? `底池 ${dispPot}` : '';
  $('potsLabel').textContent = !potPaid && s.pots && s.pots.length > 1 ? s.pots.map(p => `${p.label} ${p.amount}`).join(' ・ ') : '';
  $('potRow').style.display = dispPot > 0 ? 'flex' : 'none';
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
  $('phaseMsg').textContent = phaseTextFor(s);

  // 底池派彩：中間那一堆就是來源——分三波沿弧線流向贏家的同時，中央堆同步縮小、飛完消失（drainPotToWinner），
  // 不再用 transform 把整堆糊影拖過去再重置跳回來（舊行為會跟飛行籌碼並存成兩份、且 1.45 秒後又跳回一整堆）
  if ((s.phase === 'handEnd' || s.phase === 'showWindow') && lastPhase === 'playing' && s.lastResult && s.lastResult.winnerId) {
    const wIdx = s.players.findIndex(p => p.id === s.lastResult.winnerId);
    if (wIdx >= 0) {
      const di = (wIdx - myIdx + s.players.length) % s.players.length;
      const pos = lastPos[s.lastResult.winnerId] || seatPos(di, s.players.length, blood);
      const waveAmt = Math.max(20, Math.floor((s.lastResult.pot || 60) / 3));
      for (let wv = 0; wv < 3; wv++) flyChips(POT_POS(blood), pos, waveAmt, wv * 170, 720);
      drainPotToWinner(s.handNumber);
      if (blood) coinRain(s.lastResult.winnerId);
    }
    if (s.lastResult.winnerId === s.youId) sfx.win();
  }

  // 秀牌提示（行內、非彈窗）
  const sp = $('showPrompt');
  const myWindow = s.phase === 'showWindow' && s.pendingShow && !s.pendingShow.resolved && s.pendingShow.winnerId === s.youId;
  if (!myWindow) showPicking = false;
  const pickingNow = !!(myWindow && (showPicking || s.pendingShow.picking));
  if (s.phase === 'showWindow' && s.pendingShow) {
    sp.classList.remove('hidden');
    const mine = s.pendingShow.winnerId === s.youId;
    const secs = Math.ceil(s.pendingShow.msLeft / 1000);
    const meP = mine ? s.players.find(p => p.id === s.youId) : null;
    const healAmt = meP ? Math.max(0, Math.min(12, 100 - meP.hp)) : 12;
    const shieldGain = meP ? Math.max(0, Math.min(12 - healAmt, 30 - (meP.shield || 0))) : 0;
    const noneLabel = !meP ? '不秀'
      : (healAmt <= 0 && shieldGain <= 0) ? '不秀（血・盾已滿）'
      : (healAmt > 0 && shieldGain > 0) ? `不秀（回血 +${healAmt}・轉盾 +${shieldGain}）`
      : healAmt > 0 ? `不秀（回血 +${healAmt}）`
      : `不秀（轉護盾 +${shieldGain}）`;
    const sig = ['sw', s.pendingShow.winnerId, s.pendingShow.resolved ? 1 : 0, s.pendingShow.kind || '', secs, mine ? 1 : 0, healAmt, shieldGain, pickingNow ? 1 : 0].join('|');
    if (sig === showSig) { /* 內容沒變，不重建（按鈕不被 poll 打斷） */ }
    else if (mine && !s.pendingShow.resolved) {
      const kind = s.pendingShow.kind;
      const kindText = kind === 'strong' ? '實力秀：最後棄牌者 -6 血' : kind === 'normal' ? '普通秀：最後棄牌者 -3 血' : '炸唬秀：最後棄牌者 -14 血';
      if (pickingNow) {
        // 秀一張選牌：贏家自己的兩張牌變成可點的大按鈕，點哪張秀哪張；計時照舊，逾時由伺服器自動不秀
        sp.innerHTML = `<div>秀一張：點你要秀的那一張牌（${kindText}；剩 ${secs} 秒，逾時自動不秀）</div>
          <div class="row pickrow"></div>
          <div class="row">
            <button data-show="show2">改秀兩張</button>
            <button data-show="none">${noneLabel}</button>
          </div>`;
        const row = sp.querySelector('.pickrow');
        (meP ? meP.cards : []).forEach((c, i) => {
          if (!c) return;
          const b = document.createElement('button');
          b.type = 'button'; b.className = 'pickcard';
          b.appendChild(cardEl(c, false));
          b.onclick = () => { ensureAudio(); sfx.swish(); sendShowChoice({ choice: 'show1', cardIndex: i }); };
          row.appendChild(b);
        });
        sp.querySelectorAll('button[data-show]').forEach(b => b.onclick = () => {
          ensureAudio(); sfx.swish();
          if (b.dataset.show === 'none') { showPicking = false; sendShowChoice({ choice: 'none' }); }
          else sendShowChoice({ choice: 'show2' });
        });
      } else {
        sp.innerHTML = `<div>你贏了這一手，要秀牌嗎？（${kindText}；秀一張減半）剩 ${secs} 秒</div>
          <div class="row">
            <button data-show="show2" class="primary">秀兩張</button>
            <button data-show="show1">秀一張</button>
            <button data-show="none">${noneLabel}</button>
          </div>`;
        sp.querySelectorAll('button').forEach(b => b.onclick = () => {
          ensureAudio(); sfx.swish();
          const v = b.dataset.show;
          if (v === 'show1') {
            // 先進選牌狀態（本地立刻切換不等 poll，伺服器同步進 picking），再讓贏家點牌
            showPicking = true; showSig = null;
            sendShowChoice({ choice: 'show1' });
            render();
          } else {
            sendShowChoice({ choice: v === 'none' ? 'none' : 'show2' });
          }
        });
      }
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
  }
  if (s.street !== lastStreet && s.phase === 'playing') { if (lastStreet) sfx.deal(); lastStreet = s.street; }
  if (s.log.length > lastLogLen) {
    const entries = s.log.slice(lastLogLen).map(l => l.text);
    for (const text of entries) {
      const actor = s.players.find(p => text.startsWith(p.name));
      const ck = actor ? charOf(actor).key : undefined;
      const bluff = text.match(/^😡 (.+) 被 (.+) 炸唬秀牌，-(\d+) 血/);
      if (bluff) {
        sfx.swish();
        if (live) {
          // 受害者反應改由血量變化路徑依單發扣血量分級觸發（見 prevHp 差異處）；這裡只給唬人者冷笑
          const bluffer = s.players.find(p => p.name === bluff[2]);
          if (bluffer) spawnFx(bluffer.id, 'smirk', '😏', undefined, true);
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
        if (live && actor && /秀出|普通秀牌/.test(text)) spawnFx(actor.id, 'smirk', '😏', undefined, true);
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
