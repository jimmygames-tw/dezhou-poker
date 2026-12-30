'use strict';
/* 電腦對電腦自動對局模擬：驗證電腦會蓋牌、不會某一方全勝
 * 用法：node sim.js [手數]（預設 150）
 */
const { Game } = require('./game');

const TARGET_HANDS = Number(process.argv[2] || 150);
const game = new Game({ mode: 'normal', minPlayers: 2, sb: 10, bb: 20 });
const bots = [];
for (let i = 0; i < 6; i++) bots.push(game.addPlayer('電腦' + (i + 1), true));
console.log('個性分配：', bots.map(b => `${b.name}=${b.personality}`).join(' '));

let t = Date.now();
let iterations = 0;
const MAX_ITER = 3000000;
while (game.stats.handsPlayed <= TARGET_HANDS && iterations < MAX_ITER) {
  t += 100; // 虛擬時鐘每次推 100ms
  game.tick(t);
  iterations++;
  // 一般模式籌碼歸零會自動補碼，不會卡住；保險：若長時間 waiting 且人數夠卻不開局，報錯
  if (iterations % 500000 === 0 && game.phase === 'waiting') {
    console.log('…仍在等待，phase=', game.phase, 'hands=', game.stats.handsPlayed);
  }
}
const s = game.stats;
const foldRate = s.botDecisions ? s.botFolds / s.botDecisions : 0;
console.log('--- 模擬結果 ---');
console.log('完成手數：', s.handsPlayed - 1 >= TARGET_HANDS ? TARGET_HANDS : s.handsPlayed, '（目標', TARGET_HANDS + '）');
console.log('電腦決策總數：', s.botDecisions);
console.log('電腦棄牌率：', (foldRate * 100).toFixed(1) + '%');
const wins = game.players.map(p => ({ name: p.name, personality: p.personality, wins: p.totalWins, chips: p.chips }));
console.table(wins);
const totalWinEvents = wins.reduce((a, w) => a + w.wins, 0);
const maxWin = Math.max(...wins.map(w => w.wins));
console.log('總獲勝次數（可分池）：', totalWinEvents, '，單一最高：', maxWin);

let ok = true;
function check(label, cond) { console.log((cond ? '✅' : '❌') + ' ' + label); if (!cond) ok = false; }
check('完成至少 100 手', s.handsPlayed >= 100);
check('棄牌率介於 15%–45%（不是 0、不是一路跟到底）', foldRate >= 0.15 && foldRate <= 0.45);
check('沒有任何一方全勝（最高獲勝佔比 < 60%）', totalWinEvents > 0 && maxWin / totalWinEvents < 0.6);
console.log(ok ? 'SIM PASS' : 'SIM FAIL');
process.exit(ok ? 0 : 1);
