'use strict';
/*
 * 德州撲克引擎（伺服器權威）
 * - 洗牌：crypto 密碼學亂數 + Fisher-Yates
 * - 每手發牌前公布整副牌序 SHA-256，結束後公布牌序供驗證
 * - 電腦決策只讀自己的底牌 + 公共牌（程式層面不接觸他人底牌與未發牌序）
 */
const crypto = require('node:crypto');

const RANKS = '23456789TJQKA';
const SUITS = 'shdc';

function fullDeck() {
  const d = [];
  for (const s of SUITS) for (let r = 2; r <= 14; r++) d.push({ r, s });
  return d;
}
function cardCode(c) { return RANKS[c.r - 2] + c.s; }
function deckString(deck) { return deck.map(cardCode).join(' '); }
function hashDeckString(str) { return crypto.createHash('sha256').update(str).digest('hex'); }

function cryptoShuffle(deck) {
  const a = deck.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ---------- 7 張牌力評估：回傳可比較分數陣列 [類別, tiebreak...] ---------- */
function evaluate7(cards) {
  const byRank = new Map();
  const bySuit = new Map();
  for (const c of cards) {
    if (!byRank.has(c.r)) byRank.set(c.r, []);
    byRank.get(c.r).push(c);
    if (!bySuit.has(c.s)) bySuit.set(c.s, []);
    bySuit.get(c.s).push(c);
  }
  let flushRanks = null;
  for (const [, cs] of bySuit) if (cs.length >= 5) flushRanks = cs.map(c => c.r).sort((a, b) => b - a);
  function straightHigh(rankList) {
    const set = new Set(rankList);
    if (set.has(14)) set.add(1);
    const sorted = [...set].sort((a, b) => b - a);
    for (let i = 0; i + 4 < sorted.length; i++) {
      if (sorted[i] - sorted[i + 4] === 4) return sorted[i];
    }
    return 0;
  }
  const allRanks = cards.map(c => c.r);
  if (flushRanks) {
    const sh = straightHigh(flushRanks);
    if (sh) return [8, sh];
  }
  const groups = [...byRank.entries()]
    .map(([r, cs]) => ({ r, n: cs.length }))
    .sort((a, b) => b.n - a.n || b.r - a.r);
  if (groups[0].n === 4) {
    const kicker = Math.max(...allRanks.filter(r => r !== groups[0].r));
    return [7, groups[0].r, kicker];
  }
  if (groups[0].n === 3 && groups.length > 1 && groups[1].n >= 2) return [6, groups[0].r, groups[1].r];
  if (flushRanks) return [5, ...flushRanks.slice(0, 5)];
  const sh = straightHigh(allRanks);
  if (sh) return [4, sh];
  if (groups[0].n === 3) {
    const kickers = allRanks.filter(r => r !== groups[0].r).sort((a, b) => b - a);
    return [3, groups[0].r, ...kickers.slice(0, 2)];
  }
  const pairs = groups.filter(g => g.n === 2).map(g => g.r).sort((a, b) => b - a);
  if (pairs.length >= 2) {
    const kicker = Math.max(...allRanks.filter(r => r !== pairs[0] && r !== pairs[1]));
    return [2, pairs[0], pairs[1], kicker];
  }
  if (pairs.length === 1) {
    const kickers = allRanks.filter(r => r !== pairs[0]).sort((a, b) => b - a);
    return [1, pairs[0], ...kickers.slice(0, 3)];
  }
  return [0, ...allRanks.slice().sort((a, b) => b - a).slice(0, 5)];
}
function compareScore(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}
const HAND_NAMES = ['高牌', '一對', '兩對', '三條', '順子', '同花', '葫蘆', '四條', '同花順'];

/* ---------- 電腦用牌力估算（只用自己的牌 + 公共牌） ---------- */
function preflopStrength(hole) {
  // Chen 公式變體，正規化到約 0..1
  const [a, b] = hole.map(c => c.r).sort((x, y) => y - x);
  const base = r => (r === 14 ? 10 : r === 13 ? 8 : r === 12 ? 7 : r === 11 ? 6 : r / 2);
  let score;
  if (a === b) score = Math.max(5, base(a) * 2);
  else {
    score = base(a);
    if (hole[0].s === hole[1].s) score += 2;
    const gap = a - b - 1;
    if (gap === 1) score -= 1;
    else if (gap === 2) score -= 2;
    else if (gap >= 3) score -= 4;
    if (gap <= 1 && a < 12) score += 1; // 順子潛力
  }
  return Math.min(1, Math.max(0.05, score / 20));
}
function postflopStrength(hole, board) {
  const cards = [...hole, ...board];
  const score = evaluate7(cards);
  const cat = score[0];
  let s;
  switch (cat) {
    case 0: s = 0.10 + (score[1] - 2) / 12 * 0.12; break;
    case 1: {
      const pairRank = score[1];
      const boardTop = Math.max(...board.map(c => c.r));
      s = pairRank > boardTop ? 0.52 : pairRank === boardTop ? 0.42 : 0.30;
      s += (score[2] - 2) / 12 * 0.05;
      break;
    }
    case 2: s = 0.62; break;
    case 3: s = 0.72; break;
    case 4: s = 0.80; break;
    case 5: s = 0.84; break;
    case 6: s = 0.92; break;
    default: s = 0.97;
  }
  // 聽牌加成（還沒成牌時）
  if (cat <= 1 && board.length < 5) {
    const suitCount = {};
    for (const c of cards) suitCount[c.s] = (suitCount[c.s] || 0) + 1;
    if (Object.values(suitCount).some(n => n === 4)) s += 0.13; // 同花聽
    const uniq = [...new Set(cards.map(c => c.r))];
    if (uniq.includes(14)) uniq.push(1);
    uniq.sort((x, y) => x - y);
    for (let i = 0; i + 3 < uniq.length; i++) {
      if (uniq[i + 3] - uniq[i] === 3) { s += 0.09; break; } // 兩頭順聽
      if (uniq[i + 3] - uniq[i] === 4) { s += 0.05; break; } // 卡順聽
    }
  }
  return Math.min(0.99, s);
}

const PERSONALITIES = {
  TAG: { label: '緊兇', raiseThresh: 0.60, callSlack: 0.90, bluff: 0.05, mistake: 0.06, aggro: 1.25 },
  LAG: { label: '鬆兇', raiseThresh: 0.50, callSlack: 1.06, bluff: 0.13, mistake: 0.10, aggro: 1.35 },
  TP:  { label: '緊弱', raiseThresh: 0.68, callSlack: 0.88, bluff: 0.02, mistake: 0.08, aggro: 0.70 },
  LP:  { label: '鬆弱', raiseThresh: 0.64, callSlack: 1.16, bluff: 0.03, mistake: 0.12, aggro: 0.80 },
};
const PERSONALITY_KEYS = Object.keys(PERSONALITIES);

/* 電腦決策：只傳入它自己的牌與公共牌資訊，結構上拿不到別人底牌 */
function botDecide(view) {
  // view: {hole, board, toCall, pot, currentBet, myStreetBet, myChips, bb, minRaiseTo, activeOpps, rng}
  const P = PERSONALITIES[view.personality];
  const rng = view.rng || Math.random;
  const raw = view.board.length === 0 ? preflopStrength(view.hole) : postflopStrength(view.hole, view.board);
  let eq = raw * (1 - 0.05 * Math.max(0, view.activeOpps - 1)); // 對手越多打折
  eq += (rng() - 0.5) * 0.08; // 判斷噪音（人味）
  eq = Math.min(0.99, Math.max(0.02, eq));
  const pot = Math.max(view.pot, 1);
  const toCall = view.toCall;
  const maxTo = view.myStreetBet + view.myChips;

  function raiseAction(frac) {
    let target = Math.round(view.currentBet + Math.max(view.bb, pot * frac * P.aggro));
    target = Math.min(target, maxTo);
    if (target <= view.currentBet) return null;
    if (target < view.minRaiseTo && target !== maxTo) target = Math.min(view.minRaiseTo, maxTo);
    if (target <= view.currentBet) return null;
    return { type: 'raise', raiseTo: target, eq };
  }
  // 隨機失誤：偶爾做次佳選擇
  if (rng() < P.mistake) {
    if (toCall > 0 && rng() < 0.6) return { type: 'call', eq };
    if (toCall > 0) return { type: 'fold', eq };
    return { type: 'check', eq };
  }
  if (toCall === 0) {
    if (eq >= P.raiseThresh) { const r = raiseAction(0.6); if (r) return r; }
    if (rng() < P.bluff) { const r = raiseAction(0.5); if (r) return r; }
    return { type: 'check', eq };
  }
  const potOdds = toCall / (pot + toCall);
  if (eq < potOdds * P.callSlack) return { type: 'fold', eq };
  if (eq >= P.raiseThresh + 0.10) { const r = raiseAction(0.7); if (r) return r; }
  if (rng() < P.bluff * 0.7 && eq < 0.3) { const r = raiseAction(0.8); if (r) return r; } // 加注詐唬
  return { type: 'call', eq };
}
/* 電腦秀一張挑牌（照個性／分類）：炸唬秀看起來嚇人的那張（同花假象優先、再比大小）、
 * 實力秀成牌關鍵張（有配到公共牌的那張）、普通秀低調秀小張。純資訊／心理戰，扣血數字不變。 */
function botPickShowCard(cards, board, kind) {
  if (!cards || cards.length < 2) return 0;
  const [a, b] = cards;
  if (kind === 'strong') {
    const aHit = board.some(c => c.r === a.r), bHit = board.some(c => c.r === b.r);
    if (aHit !== bHit) return aHit ? 0 : 1;
    return a.r >= b.r ? 0 : 1;
  }
  if (kind === 'bluff') {
    const suitCount = s => board.filter(c => c.s === s).length;
    const aS = suitCount(a.s), bS = suitCount(b.s);
    if (aS !== bS) return aS > bS ? 0 : 1;
    return a.r >= b.r ? 0 : 1;
  }
  return a.r <= b.r ? 0 : 1; // normal：秀小張
}
function botThinkMs(view) {
  const rng = Math.random;
  const raw = view.board.length === 0 ? preflopStrength(view.hole) : postflopStrength(view.hole, view.board);
  const potOdds = view.toCall > 0 ? view.toCall / (Math.max(view.pot, 1) + view.toCall) : 0;
  const hard = (view.toCall >= view.pot * 0.5 && view.toCall > 0) || Math.abs(raw - potOdds) < 0.09 || raw > 0.55 && view.toCall > view.bb * 4;
  if (hard) return 6000 + rng() * 4000;         // 難題 6–10 秒
  if (raw < 0.25 && view.toCall > 0) return 1000 + rng() * 1000; // 明顯棄牌 1–2 秒
  return 1500 + rng() * 1500;                    // 一般 1.5–3 秒
}

let nextPlayerSeq = 1;

class Game {
  constructor(opts) {
    this.mode = opts.mode === 'blood' ? 'blood' : 'normal';
    this.minPlayers = Math.min(9, Math.max(2, opts.minPlayers || 2));
    this.sb = opts.sb || 10;
    this.bb = opts.bb || 20;
    this.startChips = opts.startChips || this.bb * 50; // 50BB
    this.players = []; // 座位順序
    this.phase = 'waiting'; // waiting | playing | showWindow | handEnd | matchOver
    this.street = null;
    this.board = [];
    this.deck = [];
    this.deckHash = null;
    this.revealedDeck = null;
    this.handNumber = 0;
    this.dealerId = null;
    this.currentBet = 0;
    this.lastRaiseSize = this.bb;
    this.turnId = null;
    this.turnDeadline = 0;
    this.botActAt = 0;
    this.phaseEndsAt = 0;
    this.pendingShow = null;
    this.lastResult = null;
    this.runout = null; // 全員全下慢速開牌：{nextAt} 伺服器節奏逐張開（2026-12-31 定案）
    this.showdownReveal = null; // 攤牌亮牌順序（pid 陣列），供前端逐家翻牌
    this.shownCards = null; // {playerId, cards:[...]} 秀牌攤在桌面
    this.lastFoldId = null; // 本手最後一位棄牌者（血條秀牌只扣他一人，2026-12-31 定案）
    this.log = [];
    this.t = Date.now();
    this.stats = { botDecisions: 0, botFolds: 0, botWins: 0, handsPlayed: 0 };
  }

  addLog(text) {
    this.log.push({ at: this.t, text });
    if (this.log.length > 80) this.log.shift();
  }
  addPlayer(name, isBot) {
    if (this.players.length >= 9) return null;
    const p = {
      id: 'p' + (nextPlayerSeq++),
      name: String(name || '玩家').slice(0, 12),
      isBot: !!isBot,
      personality: isBot ? PERSONALITY_KEYS[crypto.randomInt(0, PERSONALITY_KEYS.length)] : null,
      chips: this.startChips,
      hp: 100,
      shield: 0, // 血條護盾（不秀回血溢出轉入，上限 30，被扣血先扣盾；不衰減、跨手保留）
      cards: [],
      folded: true,
      allIn: false,
      inHand: false,
      streetBet: 0,
      committed: 0,
      acted: false,
      eliminated: false,
      lastAction: '',
      totalWins: 0,
    };
    this.players.push(p);
    return p;
  }
  removePlayer(id) {
    const p = this.players.find(x => x.id === id);
    if (!p) return false;
    if (this.phase === 'playing' && p.inHand && !p.folded) this.applyFold(p, '離桌');
    this.players = this.players.filter(x => x.id !== id);
    if (this.turnId === id) this.advanceAfterAction();
    return true;
  }
  player(id) { return this.players.find(p => p.id === id); }
  canPlay(p) { return !p.eliminated && p.chips > 0; }
  activeInHand() { return this.players.filter(p => p.inHand && !p.folded); }

  maybeStart() {
    if (this.phase !== 'waiting' && this.phase !== 'handEnd') return;
    if (this.phase === 'handEnd' && this.t < this.phaseEndsAt) return;
    const seated = this.players.length;
    const playable = this.players.filter(p => this.canPlay(p));
    if (this.handNumber === 0 && seated < this.minPlayers) return;
    if (playable.length < 2) {
      if (this.mode === 'blood' && this.handNumber > 0 && playable.length === 1) {
        this.phase = 'matchOver';
        this.lastResult = { text: `🏆 ${playable[0].name} 成為最後存活者，贏下整場！` };
        this.addLog(this.lastResult.text);
      }
      return;
    }
    this.startHand();
  }

  startHand() {
    // 一般模式：歸零自動補碼
    if (this.mode === 'normal') for (const p of this.players) if (p.chips <= 0) { p.chips = this.startChips; this.addLog(`${p.name} 籌碼歸零，自動補碼 ${this.startChips}`); }
    const parts = this.players.filter(p => this.canPlay(p));
    this.handNumber++;
    this.stats.handsPlayed++;
    this.deck = cryptoShuffle(fullDeck());
    this.deckHash = hashDeckString(deckString(this.deck));
    this.revealedDeck = null;
    this.board = [];
    this.shownCards = null;
    this.pendingShow = null;
    this.runout = null;
    this.showdownReveal = null;
    this.lastFoldId = null;
    this.lastResult = null;
    let di = 0;
    // 發牌：逐位輪流兩圈（牌序即 deck 順序，無燒牌，方便驗證）
    for (const p of this.players) { p.inHand = false; p.cards = []; p.folded = true; p.allIn = false; p.streetBet = 0; p.committed = 0; p.acted = false; p.lastAction = ''; }
    for (const p of parts) { p.inHand = true; p.folded = false; }
    for (let round = 0; round < 2; round++) for (const p of parts) p.cards.push(this.deck[di++]);
    this.deckPos = di;
    // 莊家輪轉
    const order = this.players.filter(p => p.inHand);
    let dealerIdx = 0;
    if (this.dealerId) {
      const prevPos = this.players.findIndex(p => p.id === this.dealerId);
      for (let k = 1; k <= this.players.length; k++) {
        const cand = this.players[(prevPos + k) % this.players.length];
        const oi = order.indexOf(cand);
        if (oi >= 0) { dealerIdx = oi; break; }
      }
    }
    this.dealerId = order[dealerIdx].id;
    this.street = 'preflop';
    this.phase = 'playing';
    const n = order.length;
    const sbP = order[(dealerIdx + (n === 2 ? 0 : 1)) % n];
    const bbP = order[(dealerIdx + (n === 2 ? 1 : 2)) % n];
    this.postBlind(sbP, this.sb, '小盲');
    this.postBlind(bbP, this.bb, '大盲');
    this.currentBet = this.bb;
    this.lastRaiseSize = this.bb;
    const first = n === 2 ? sbP : order[(dealerIdx + 3) % n];
    this.addLog(`— 第 ${this.handNumber} 手開始（莊家 ${order[dealerIdx].name}，盲注 ${this.sb}/${this.bb}）—`);
    this.setTurn(first);
  }
  postBlind(p, amt, label) {
    const pay = Math.min(amt, p.chips);
    p.chips -= pay; p.streetBet += pay; p.committed += pay;
    if (p.chips === 0) p.allIn = true;
    p.lastAction = label + ' ' + pay;
  }
  setTurn(p) {
    this.turnId = p.id;
    this.turnDeadline = this.t + 30000;
    if (p.isBot) {
      const view = this.botView(p);
      this.botActAt = this.t + botThinkMs(view);
    }
  }
  botView(p) {
    const toCall = this.currentBet - p.streetBet;
    return {
      hole: p.cards.slice(), board: this.board.slice(),
      toCall, pot: this.potTotal(), currentBet: this.currentBet,
      myStreetBet: p.streetBet, myChips: p.chips, bb: this.bb,
      minRaiseTo: this.currentBet + this.lastRaiseSize,
      activeOpps: this.activeInHand().filter(x => x.id !== p.id).length,
      personality: p.personality,
    };
  }
  potTotal() { return this.players.reduce((s, p) => s + p.committed, 0); }
  potsBreakdown() {
    const contribs = this.players.filter(p => p.committed > 0).map(p => ({ p, amt: p.committed }));
    if (!contribs.length) return [];
    const levels = [...new Set(contribs.map(c => c.amt))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const L of levels) {
      let amt = 0;
      for (const c of contribs) amt += Math.max(0, Math.min(c.amt, L) - prev);
      const eligible = contribs.filter(c => c.amt >= L && !c.p.folded).map(c => c.p.id);
      if (amt > 0) pots.push({ amount: amt, eligible });
      prev = L;
    }
    return pots;
  }

  act(playerId, type, raiseTo) {
    if (this.phase !== 'playing') return { error: '現在不能行動' };
    const p = this.player(playerId);
    if (!p || this.turnId !== playerId || !p.inHand || p.folded) return { error: '還沒輪到你' };
    const toCall = this.currentBet - p.streetBet;
    if (type === 'fold') { this.applyFold(p, '棄牌'); }
    else if (type === 'check') {
      if (toCall !== 0) return { error: '有人下注，不能讓牌' };
      p.acted = true; p.lastAction = '讓牌';
      this.addLog(`${p.name} 讓牌`);
    } else if (type === 'call') {
      if (toCall <= 0) return { error: '不需要跟注' };
      const pay = Math.min(toCall, p.chips);
      p.chips -= pay; p.streetBet += pay; p.committed += pay;
      if (p.chips === 0) p.allIn = true;
      p.acted = true; p.lastAction = '跟注 ' + p.streetBet;
      this.addLog(`${p.name} 跟注到 ${p.streetBet}`);
    } else if (type === 'raise' || type === 'allin') {
      let target = type === 'allin' ? p.streetBet + p.chips : Math.floor(Number(raiseTo) || 0);
      if (target <= this.currentBet && !(type === 'allin' && p.streetBet + p.chips <= this.currentBet)) {
        // 全下金額小於目前注額 → 視為跟注全下
        if (type === 'allin') {
          const pay = p.chips;
          p.chips = 0; p.streetBet += pay; p.committed += pay; p.allIn = true;
          p.acted = true; p.lastAction = '全下 ' + p.streetBet;
          this.addLog(`${p.name} 全下 ${p.streetBet}`);
          return this.afterAction();
        }
        return { error: '加注金額不足' };
      }
      target = Math.min(target, p.streetBet + p.chips);
      const minFull = this.currentBet + this.lastRaiseSize;
      const isFullRaise = target >= minFull;
      if (target < minFull && target !== p.streetBet + p.chips) return { error: '低於最小加注 ' + minFull };
      const pay = target - p.streetBet;
      p.chips -= pay; p.streetBet = target; p.committed += pay;
      if (p.chips === 0) p.allIn = true;
      const inc = target - this.currentBet;
      this.currentBet = target;
      if (isFullRaise) {
        this.lastRaiseSize = inc;
        for (const o of this.players) if (o.id !== p.id && o.inHand && !o.folded) o.acted = false;
      }
      const isOpenBet = type === 'raise' && this.street !== 'preflop' && inc === target && p.streetBet === target && target > 0 && !this.players.some(o => o.id !== p.id && o.streetBet > 0);
      p.acted = true; p.lastAction = (type === 'allin' ? '全下 ' : isOpenBet ? '下注 ' : '加注 ') + target;
      this.addLog(`${p.name} ${type === 'allin' ? '全下' : isOpenBet ? '下注' : '加注'}到 ${target}`);
    } else return { error: '未知行動' };
    return this.afterAction();
  }
  applyFold(p, label) {
    p.folded = true; p.acted = true; p.lastAction = label;
    this.lastFoldId = p.id;
    this.addLog(`${p.name} ${label}`);
  }
  afterAction() {
    const active = this.activeInHand();
    if (active.length === 1) { this.endByFold(active[0]); return { ok: true }; }
    const needAct = active.filter(p => !p.allIn && (!p.acted || p.streetBet < this.currentBet));
    if (needAct.length === 0) { this.advanceStreet(); return { ok: true }; }
    // 下一位：從目前行動者之後找
    const order = this.players;
    const curIdx = order.findIndex(p => p.id === this.turnId);
    for (let k = 1; k <= order.length; k++) {
      const cand = order[(curIdx + k) % order.length];
      if (cand.inHand && !cand.folded && !cand.allIn && (!cand.acted || cand.streetBet < this.currentBet)) {
        this.setTurn(cand);
        return { ok: true };
      }
    }
    this.advanceStreet();
    return { ok: true };
  }
  advanceAfterAction() { if (this.phase === 'playing') this.afterAction(); }

  advanceStreet() {
    for (const p of this.players) { p.streetBet = 0; p.acted = false; }
    this.currentBet = 0;
    this.lastRaiseSize = this.bb;
    const active = this.activeInHand();
    if (this.street === 'river') { this.settleShowdown(); return; }
    const canAct = active.filter(p => !p.allIn);
    if (canAct.length === 0) { // 全員全下（無後續下注）：不先發牌，改走伺服器節奏的慢速開牌逐張開
      this.startRunout();
      return;
    }
    if (this.street === 'preflop') { this.street = 'flop'; this.board = this.deck.slice(this.deckPos, this.deckPos + 3); this.deckPos += 3; }
    else if (this.street === 'flop') { this.street = 'turn'; this.board.push(this.deck[this.deckPos++]); }
    else if (this.street === 'turn') { this.street = 'river'; this.board.push(this.deck[this.deckPos++]); }
    this.addLog(`— ${ { flop: '翻牌', turn: '轉牌', river: '河牌' }[this.street] }：${this.board.map(cardCode).join(' ')} —`);
    // 翻後由莊家後第一位可行動者先動
    const order = this.players;
    const dIdx = order.findIndex(p => p.id === this.dealerId);
    for (let k = 1; k <= order.length; k++) {
      const cand = order[(dIdx + k) % order.length];
      if (cand.inHand && !cand.folded && !cand.allIn) { this.setTurn(cand); return; }
    }
  }

  /* 全員全下慢速開牌（2026-12-31 定案）：公共牌逐張開——翻牌三張一張一張（間隔約 550ms）、
   * 轉牌／河牌前停頓約 950ms，首張約 600ms 後開；整段約 3.6 秒走到攤牌，
   * 再由前端依 showdownReveal 順序逐家翻底牌（約 0.45 秒一家）。伺服器計時、全桌同步。 */
  startRunout() {
    this.turnId = null;
    this.runout = { nextAt: this.t + 600 };
    this.addLog('🔥 全員全下，逐張開牌…');
  }
  runoutStep() {
    const active = this.activeInHand();
    if (active.length === 1) { this.runout = null; this.endByFold(active[0]); return; }
    if (active.length === 0 || this.board.length >= 5) { this.runout = null; this.settleShowdown(); return; }
    this.board.push(this.deck[this.deckPos++]);
    const n = this.board.length;
    if (n <= 3) this.street = 'flop';
    else if (n === 4) this.street = 'turn';
    else this.street = 'river';
    if (n === 3 || n === 4 || n === 5) {
      this.addLog(`— ${ { 3: '翻牌', 4: '轉牌', 5: '河牌' }[n] }：${this.board.map(cardCode).join(' ')} —`);
    }
    if (n >= 5) { this.runout = null; this.settleShowdown(); return; }
    const nextN = n + 1;
    this.runout.nextAt = this.t + (nextN >= 4 ? 950 : 550); // 跨街（轉牌／河牌）停頓久一點
  }

  endByFold(winner) {
    const pot = this.potTotal();
    winner.chips += pot;
    winner.totalWins++;
    for (const p of this.players) if (p.isBot) { /* 統計在決策處 */ }
    if (winner.isBot) this.stats.botWins++;
    this.revealedDeck = deckString(this.deck);
    this.turnId = null;
    const foldedOpps = this.players.filter(p => p.inHand && p.id !== winner.id).map(p => p.id);
    this.lastResult = { text: `${winner.name} 贏得底池 ${pot}（其他人棄牌）`, winnerId: winner.id, pot, byFold: true };
    this.addLog(this.lastResult.text);
    this.checkChipEliminations(winner.id);
    if (this.mode === 'blood' && !winner.eliminated) {
      this.pendingShow = {
        winnerId: winner.id,
        foldedOpps,
        lastFoldId: this.lastFoldId,
        classification: this.classifyShow(winner),
        resolved: false,
        picking: false, // 秀一張選牌子狀態：贏家已點「秀一張」、還沒選要秀哪一張
        createdAt: this.t,
      };
      this.phase = 'showWindow';
      this.phaseEndsAt = this.t + 3000; // 秀牌決定窗 3 秒（2026-12-30 用戶定案）
    } else {
      this.phase = 'handEnd';
      this.phaseEndsAt = this.t + 1500;
    }
    this.afterHandEndCheck();
  }

  settleShowdown() {
    this.street = 'showdown';
    this.turnId = null;
    // 攤牌亮牌順序：未棄牌者依座位順序（前端逐家翻牌用）
    this.showdownReveal = this.activeInHand().map(p => p.id);
    const pots = this.potsBreakdown();
    const results = [];
    let firstWinner = null;
    for (const pot of pots) {
      const cands = pot.eligible.map(id => this.player(id)).filter(Boolean);
      if (!cands.length) continue;
      let best = null, winners = [];
      for (const p of cands) {
        const sc = evaluate7([...p.cards, ...this.board]);
        p.showScore = sc;
        const cmp = best ? compareScore(sc, best) : 1;
        if (cmp > 0) { best = sc; winners = [p]; }
        else if (cmp === 0) winners.push(p);
      }
      const share = Math.floor(pot.amount / winners.length);
      let remainder = pot.amount - share * winners.length;
      for (const w of winners) {
        let gain = share + (remainder > 0 ? 1 : 0);
        if (remainder > 0) remainder--;
        w.chips += gain;
        w.totalWins++;
        if (w.isBot) this.stats.botWins++;
        if (!firstWinner) firstWinner = w;
        results.push(`${w.name} 以${HAND_NAMES[best[0]]}贏得 ${gain}`);
      }
    }
    this.revealedDeck = deckString(this.deck);
    this.lastResult = { text: '攤牌：' + results.join('；'), winnerId: firstWinner ? firstWinner.id : null, pot: this.potTotal(), byFold: false };
    this.addLog(this.lastResult.text);
    this.checkChipEliminations(firstWinner ? firstWinner.id : null);
    this.phase = 'handEnd';
    this.phaseEndsAt = this.t + 3000; // 攤牌勝停 3 秒看結果
    this.afterHandEndCheck();
  }

  checkChipEliminations(killerId) {
    if (this.mode !== 'blood') return;
    for (const p of this.players) {
      if (p.inHand && p.chips <= 0 && !p.eliminated) {
        p.eliminated = true;
        this.addLog(`💀 ${p.name} 籌碼歸零出局`);
      }
    }
  }
  afterHandEndCheck() {
    if (this.mode !== 'blood') return;
    const alive = this.players.filter(p => !p.eliminated);
    if (this.players.length >= 2 && alive.length <= 1 && this.handNumber > 0) {
      // 等本手 phase 結束後由 maybeStart 轉 matchOver；先標記
      this.matchPending = true;
    }
  }

  /* ---------- 血條秀牌 ---------- */
  classifyShow(winner) {
    const cards = [...winner.cards, ...this.board];
    const sc = evaluate7(cards);
    // 用牌力估算（對照隨機牌的相對強度近似）：成牌類別 + 估算值
    const eq = this.board.length ? postflopStrength(winner.cards, this.board) : preflopStrength(winner.cards);
    let kind = 'normal';
    if (eq >= 0.62 || sc[0] >= 3) kind = 'strong';
    else if (eq < 0.42) kind = 'bluff';
    // 離譜度：牌越弱、下注佔池比越高、被唬走的人越多 → 越離譜
    const pot = Math.max(this.potTotal(), 1);
    const betRatio = winner.committed / pot;
    const foldedCount = this.players.filter(p => p.inHand && p.id !== winner.id).length;
    let base = 12 + (0.42 - Math.max(eq, 0)) * 22 + betRatio * 5 + Math.max(0, foldedCount - 1) * 2;
    // 炸唬 base 上限 25→14（2026-12-31 定案，經三輪真引擎模擬驗證 balance-sim-output3）：
    // 原公式輸出下限本來就是 14，故上限改 14 後炸唬秀一律 14（秀一張 7），每秀平均扣血 ≈12.6
    base = Math.round(Math.min(14, Math.max(14, base)));
    return { kind, eq: Math.round(eq * 100) / 100, bluffBase: base, handCat: sc[0] };
  }
  /* 血條秀牌 v2（2026-12-31 定案，模擬驗證 balance-sim-output3）：
   * - 秀牌扣血，只扣「最後棄牌者」一人：實力秀 6／普通秀 3／炸唬秀 14（base 上限 14）；秀一張減半
   * - 不秀＝回血 +12（上限 100），牌不公開；補血只能靠不秀，舊「秀牌選補血」路徑已移除
   * - 護盾（2026-12-31 追加定案）：不秀回血溢出轉護盾（上限 30、不衰減、跨手保留）；被扣血先扣盾再扣血
   * - 怒氣機制整個移除：無疊層、無倍率、無總上限 */
  showDecision(playerId, choice, cardIndex) {
    if (this.phase !== 'showWindow' || !this.pendingShow) return { error: '不在秀牌時間' };
    const ps = this.pendingShow;
    if (ps.winnerId !== playerId || ps.resolved) return { error: '只有贏家能決定秀牌' };
    const winner = this.player(playerId);
    /* 秀一張改由贏家自己選秀哪一張（2026-12-31 定案）：沒帶 cardIndex 的 show1 先進入選牌子狀態，
     * 計時照舊不延長；帶 cardIndex 才真正結算。逾時未選由 tick 的逾時路徑照舊走不秀，不自動亂選。 */
    if (choice === 'show1' && cardIndex == null) {
      ps.picking = true;
      return { ok: true, picking: true };
    }
    ps.resolved = true;
    if (choice === 'none') {
      // 不秀：先回血 +12，溢出自動轉護盾（上限 30）；紀錄寫實際補血／轉盾數字，不假裝
      const before = winner.hp;
      winner.hp = Math.min(100, winner.hp + 12);
      const gained = winner.hp - before;
      const overflow = 12 - gained;
      const shieldBefore = winner.shield;
      winner.shield = Math.min(30, winner.shield + overflow);
      const shieldGained = winner.shield - shieldBefore;
      if (gained > 0 && shieldGained > 0) this.addLog(`💚 ${winner.name} 不秀牌，回血 +${gained}（目前 ${winner.hp}），溢出轉護盾 +${shieldGained}（護盾 ${winner.shield}）`);
      else if (gained > 0) this.addLog(`💚 ${winner.name} 不秀牌，回血 +${gained}（目前 ${winner.hp}）${overflow > 0 ? '，護盾已滿（30）' : ''}`);
      else if (shieldGained > 0) this.addLog(`💚 ${winner.name} 不秀牌，血量已滿（100），轉護盾 +${shieldGained}（護盾 ${winner.shield}）`);
      else this.addLog(`💚 ${winner.name} 不秀牌，但血量與護盾皆已滿（100／30），未補到`);
      this.phaseEndsAt = Math.min(this.phaseEndsAt, this.t + 400);
      return { ok: true };
    }
    const half = choice === 'show1';
    const pickIdx = Number(cardIndex) === 1 ? 1 : 0;
    const shown = half ? [winner.cards[pickIdx]] : winner.cards.slice();
    this.shownCards = { playerId: winner.id, cards: shown.map(c => ({ ...c })) };
    this.phaseEndsAt = this.t + 4000; // 秀牌結果（秀出的牌＋攻防雙方反應）整段停留 4 秒再進下一手（2026-12-30 用戶定案；決定窗本身仍 3 秒不變）
    const cls = ps.classification;
    const eff = v => half ? Math.ceil(v / 2) : v;
    // 扣血對象：只有最後棄牌者一人（且須在被唬名單內、未出局）
    const victim = ps.lastFoldId ? this.player(ps.lastFoldId) : null;
    const target = victim && ps.foldedOpps.includes(victim.id) && !victim.eliminated ? victim : null;
    // 護盾吸收註記：紀錄同時寫總扣血與實際打到 HP 的量（反應分級看實扣）
    const shieldNote = r => r && r.absorbed > 0 ? `（護盾擋下 ${r.absorbed}，實扣 ${r.hpDmg}）` : '';
    if (cls.kind === 'strong') {
      if (target) { const r = this.damageHp(target, eff(6), winner, '實力秀'); this.addLog(`🔥 ${winner.name} 秀出${HAND_NAMES[cls.handCat]}（實力秀），${target.name} -${eff(6)} 血${shieldNote(r)}`); }
      else this.addLog(`🔥 ${winner.name} 秀出${HAND_NAMES[cls.handCat]}（實力秀）`);
    } else if (cls.kind === 'normal') {
      if (target) { const r = this.damageHp(target, eff(3), winner, '普通秀'); this.addLog(`✨ ${winner.name} 普通秀牌，${target.name} -${eff(3)} 血${shieldNote(r)}`); }
      else this.addLog(`✨ ${winner.name} 普通秀牌`);
    } else {
      const dmg = Math.round(cls.bluffBase * (half ? 0.5 : 1));
      if (target) { const r = this.damageHp(target, dmg, winner, '炸唬秀'); this.addLog(`😡 ${target.name} 被 ${winner.name} 炸唬秀牌，-${dmg} 血${shieldNote(r)}`); }
      else this.addLog(`${winner.name} 秀出炸唬牌`);
    }
    return { ok: true };
  }
  damageHp(victim, dmg, killer, why) {
    // 先扣護盾、扣完才扣血；回傳 {absorbed, hpDmg} 供紀錄與反應分級（看實扣）
    const absorbed = Math.min(victim.shield || 0, dmg);
    victim.shield -= absorbed;
    const hpDmg = dmg - absorbed;
    victim.hp -= hpDmg;
    if (victim.hp <= 0 && !victim.eliminated) {
      victim.hp = 0;
      victim.shield = 0;
      victim.eliminated = true;
      const bounty = victim.chips;
      victim.chips = 0;
      if (killer && bounty > 0) {
        killer.chips += bounty;
        this.addLog(`💀 ${victim.name} 血量歸零出局（${why}），剩餘籌碼 ${bounty} 歸 ${killer.name}（擊殺賞金）`);
      } else {
        this.addLog(`💀 ${victim.name} 血量歸零出局（${why}）`);
      }
    }
    return { absorbed, hpDmg };
  }

  restart() {
    if (this.mode !== 'blood') return { error: '一般模式不用重開' };
    for (const p of this.players) { p.chips = this.startChips; p.hp = 100; p.shield = 0; p.eliminated = false; p.totalWins = 0; }
    this.handNumber = 0;
    this.phase = 'waiting';
    this.matchPending = false;
    this.addLog('🔄 房主重開整場：血量與籌碼重置');
    return { ok: true };
  }

  /* ---------- 主迴圈 ---------- */
  tick(now) {
    this.t = now;
    if (this.runout) { // 全員全下慢速開牌：伺服器節奏逐張開，無人可行動
      if (now >= this.runout.nextAt) this.runoutStep();
      return;
    }
    if (this.phase === 'playing' && this.turnId) {
      const p = this.player(this.turnId);
      if (!p) { this.afterAction(); return; }
      if (p.isBot) {
        if (now >= this.botActAt) {
          const view = this.botView(p);
          const dec = botDecide(view);
          this.stats.botDecisions++;
          if (dec.type === 'fold') this.stats.botFolds++;
          if (dec.type === 'raise') this.act(p.id, 'raise', dec.raiseTo);
          else this.act(p.id, dec.type);
        }
      } else if (now >= this.turnDeadline) {
        // 超時：可免費讓牌改判讓牌，否則自動棄牌
        const toCall = this.currentBet - p.streetBet;
        if (toCall <= 0) {
          p.acted = true; p.lastAction = '超時自動讓牌';
          this.addLog(`⏱ ${p.name} 超時未行動，自動讓牌`);
          this.afterAction();
        } else {
          this.addLog(`⏱ ${p.name} 超時自動棄牌`);
          this.applyFold(p, '超時自動棄牌');
          this.afterAction();
        }
      }
      return;
    }
    // 電腦贏家在秀牌窗內自行決定，比照真人新規則（2026-12-31 定案，門檻同模擬的自適應 40）：
    // HP < 40 且未滿血 → 不秀回血 +12；血量健康 → 秀牌扣血（多數秀兩張、偶爾秀一張）
    if (this.phase === 'showWindow' && this.pendingShow && !this.pendingShow.resolved && now >= this.pendingShow.createdAt + 700) {
      const w = this.player(this.pendingShow.winnerId);
      if (w && w.isBot) {
        if (w.hp < 40 && w.hp < 100) {
          this.showDecision(w.id, 'none');
        } else if (Math.random() < 0.75) {
          this.showDecision(w.id, 'show2');
        } else {
          // 秀一張：照分類挑牌（炸唬挑嚇人的、實力挑關鍵張、普通挑小張）
          this.showDecision(w.id, 'show1', botPickShowCard(w.cards, this.board, this.pendingShow.classification.kind));
        }
      }
    }
    if ((this.phase === 'showWindow' || this.phase === 'handEnd') && now >= this.phaseEndsAt) {
      if (this.phase === 'showWindow' && this.pendingShow && !this.pendingShow.resolved) {
        // 逾時＝自動不秀：走 showDecision 的不秀路徑，規則一致（回血 +12、紀錄照實）
        const w = this.player(this.pendingShow.winnerId);
        if (w) this.showDecision(w.id, 'none');
        if (this.pendingShow) this.pendingShow.resolved = true;
      }
      this.phase = 'waiting';
      if (this.matchPending) {
        this.matchPending = false;
        const alive = this.players.filter(p => !p.eliminated);
        if (alive.length <= 1 && this.players.length >= 2) {
          this.phase = 'matchOver';
          if (alive.length === 1) {
            this.lastResult = { text: `🏆 ${alive[0].name} 成為最後存活者，贏下整場！` };
            this.addLog(this.lastResult.text);
          }
          return;
        }
      }
      this.maybeStart();
      return;
    }
    if (this.phase === 'waiting') this.maybeStart();
  }

  /* ---------- 對外狀態（遮罩他人底牌） ---------- */
  viewFor(viewerId) {
    /* 底牌遮罩（2026-12-31 修復）：逐人判定，不再用 phase 推斷公開——
     * 舊版把 showWindow／handEnd 也算「攤牌」，決定窗 3 秒內贏家底牌就明牌送給全桌、
     * 一般模式 handEnd 同漏、秀一張時未選的第二張也被翻開。
     * 現行規則：本人看自己的牌；秀牌者只公開他選秀的那幾張（沒選的回 null）；
     * 其餘僅在真攤牌（street==='showdown'）時公開未棄牌者；其他一律 null。 */
    const players = this.players.map(p => {
      const isSelf = p.id === viewerId;
      let cards = [];
      if (p.inHand) {
        if (isSelf) cards = p.cards;
        else if (this.shownCards && this.shownCards.playerId === p.id) {
          cards = p.cards.map(c => this.shownCards.cards.some(sc => sc.r === c.r && sc.s === c.s) ? c : null);
        } else if (this.street === 'showdown' && !p.folded) cards = p.cards;
        else cards = p.cards.map(() => null);
      }
      return {
        id: p.id, name: p.name, isBot: p.isBot,
        // 電腦個性（緊兇／鬆兇等）只供伺服器內部決策，絕不送給客戶端，避免被從狀態資料看出
        chips: p.chips, hp: p.hp, shield: p.shield || 0, inHand: p.inHand, folded: p.folded, allIn: p.allIn,
        streetBet: p.streetBet, committed: p.committed, eliminated: p.eliminated,
        lastAction: p.lastAction, isDealer: p.id === this.dealerId, isTurn: p.id === this.turnId,
        cards,
        cardCount: p.inHand ? p.cards.length : 0,
      };
    });
    const turnP = this.turnId ? this.player(this.turnId) : null;
    return {
      mode: this.mode, phase: this.phase, street: this.street,
      handNumber: this.handNumber, minPlayers: this.minPlayers,
      sb: this.sb, bb: this.bb, startChips: this.startChips,
      board: this.board, pot: this.potTotal(),
      pots: this.potsBreakdown().map((x, i) => ({ amount: x.amount, label: i === 0 ? '主池' : '邊池' + i })),
      players, currentBet: this.currentBet,
      turnId: this.turnId,
      turnMsLeft: turnP ? Math.max(0, (turnP.isBot ? this.botActAt : this.turnDeadline) - this.t) : 0,
      turnIsBot: turnP ? turnP.isBot : false,
      deckHash: this.deckHash,
      // 完整牌序在本手完全結束後才公開供驗證；秀牌決定窗期間不送，否則等於提前洩漏所有底牌
      revealedDeck: (this.phase === 'handEnd' || this.phase === 'waiting' || this.phase === 'matchOver') ? this.revealedDeck : null,
      pendingShow: this.pendingShow && this.phase === 'showWindow' ? {
        winnerId: this.pendingShow.winnerId,
        // 秀的分類（實力／普通／炸唬）只給贏家本人，其他人決定前不得先知道
        kind: viewerId === this.pendingShow.winnerId ? this.pendingShow.classification.kind : null,
        msLeft: Math.max(0, this.phaseEndsAt - this.t),
        resolved: this.pendingShow.resolved,
        picking: !!this.pendingShow.picking,
      } : null,
      shownCards: this.shownCards,
      showdownReveal: this.street === 'showdown' ? this.showdownReveal : null,
      lastResult: this.lastResult,
      log: this.log.slice(-40),
      seatedCount: this.players.length,
      stats: this.stats,
    };
  }
}

module.exports = { Game, evaluate7, compareScore, deckString, hashDeckString, fullDeck, cryptoShuffle, cardCode, HAND_NAMES, PERSONALITIES, preflopStrength, postflopStrength, botDecide, botPickShowCard };
