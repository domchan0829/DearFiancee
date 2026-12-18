#!/usr/bin/env node
/* ============================================================================
   MARGIN BREAKER v3 — Authoritative Online PvP WebSocket + HTTP Server
   - Serves static game files from parent dir (/home/antigravity/game/)
   - Upgrades /ws to WebSocket on the SAME port (process.env.PORT || 8765)
   - Exposes /api/health and /api/leaderboard (CORS enabled)
   - Authoritative 320ms Market Engine (130-day warmup, mixed red/green pullback
     physics, 5 School Pattern events, 6 Mutators, 16 News, 10 Skills + Counterplay)
   - 3 Modes: Friend vs Friend (6-char room code), Random Matching, Ranked BO3
   - 7-Tier HK Ranking Mark System + Modified Elo + Performance Mark Bonus
     + 1-Game Demotion Shield + Disconnect Forfeit Penalty (-25..-35)
   - 20-Second Disconnect Reconnect Grace Period with full state restore
   - Pure colloquial HK Cantonese (Zero 書面語)
   ============================================================================ */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const GAME_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'data');
const RANKINGS_FILE = path.join(DATA_DIR, 'rankings.json');

const PORT = parseInt(process.env.PORT || '8765', 10) || 8765;
const START_CASH = 1000000;
const BASE_LIQ_FLOOR = 150000;
const PRESSURE_LIQ_FLOOR = 300000;
const WARMUP_DAYS = 130;
const TICK_MS = 320;
const RECONNECT_GRACE_SEC = 20;
const INTERMISSION_SEC = 5;
const DEFAULT_DURATION = 90;
const START_MARKS = 980; // 🥬 青銅韭菜 I — 贏一場排位即有機會晉級白銀散戶！

/* ============================================================================
   1. 7-TIER HK RANKING MARK SYSTEM
   ============================================================================ */
const RANK_TIERS = [
  { id: 'bronze',  idx: 0, min: 0,    max: 999,      icon: '🥬', name: '青銅韭菜',     color: '#a3e635', hasSub: true },
  { id: 'silver',  idx: 1, min: 1000, max: 1399,     icon: '🥉', name: '白銀散戶',     color: '#cbd5e1', hasSub: true },
  { id: 'gold',    idx: 2, min: 1400, max: 1799,     icon: '🥈', name: '黃金炒家',     color: '#fbbf24', hasSub: true },
  { id: 'platinum',idx: 3, min: 1800, max: 2199,     icon: '💎', name: '鉑金大戶',     color: '#22d3ee', hasSub: true },
  { id: 'diamond', idx: 4, min: 2200, max: 2599,     icon: '🔥', name: '鑽石基金經理', color: '#f97316', hasSub: true },
  { id: 'master',  idx: 5, min: 2600, max: 2999,     icon: '👑', name: '大師莊家',     color: '#c084fc', hasSub: false },
  { id: 'legend',  idx: 6, min: 3000, max: Infinity, icon: '🏆', name: '傳奇中環股神', color: '#facc15', hasSub: false }
];

function getRankTier(rawMarks) {
  const marks = Math.max(0, Math.round(Number(rawMarks) || 0));
  let tier = RANK_TIERS[0];
  for (const t of RANK_TIERS) {
    if (marks >= t.min && marks <= t.max) {
      tier = t;
      break;
    }
  }
  let sub = '';
  let nextThreshold = tier.max === Infinity ? null : tier.max + 1;
  let progressPct = 100;
  if (tier.hasSub) {
    const span = (tier.max - tier.min + 1);
    const offset = marks - tier.min;
    const third = span / 3;
    if (offset < third) sub = 'III';
    else if (offset < third * 2) sub = 'II';
    else sub = 'I';
    progressPct = Math.max(0, Math.min(100, Math.round((offset / span) * 100)));
  } else if (tier.max !== Infinity) {
    const span = (tier.max - tier.min + 1);
    progressPct = Math.max(0, Math.min(100, Math.round(((marks - tier.min) / span) * 100)));
  }
  return {
    id: tier.id,
    idx: tier.idx,
    icon: tier.icon,
    name: tier.name,
    sub,
    label: sub ? `${tier.icon} ${tier.name} ${sub}` : `${tier.icon} ${tier.name}`,
    color: tier.color,
    min: tier.min,
    max: tier.max === Infinity ? null : tier.max,
    nextThreshold,
    progressPct,
    marks
  };
}

/* ============================================================================
   2. RANKINGS PERSISTENCE (Atomic JSON Write)
   ============================================================================ */
let rankingsStore = { updatedAt: Date.now(), players: {} };

function ensureDataDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (err) {
    console.warn('[server] Failed to create data dir:', err.message);
  }
}

function loadRankings() {
  ensureDataDir();
  try {
    if (fs.existsSync(RANKINGS_FILE)) {
      const raw = fs.readFileSync(RANKINGS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.players && typeof parsed.players === 'object') {
        rankingsStore = parsed;
      }
    }
  } catch (err) {
    console.warn('[server] Could not read rankings.json, starting fresh:', err.message);
    rankingsStore = { updatedAt: Date.now(), players: {} };
  }
}

function saveRankingsAtomic() {
  ensureDataDir();
  rankingsStore.updatedAt = Date.now();
  const tmpFile = `${RANKINGS_FILE}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(rankingsStore, null, 2), 'utf8');
    fs.renameSync(tmpFile, RANKINGS_FILE);
  } catch (err) {
    console.error('[server] Atomic save rankings failed:', err.message);
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (_) {}
  }
}

function sanitizeName(raw) {
  const s = String(raw || '').replace(/[\r\n\t<>]/g, '').trim().slice(0, 16);
  return s || '中環股友';
}

function sanitizePlayerId(raw) {
  const s = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return s.length >= 6 ? s : `p_${crypto.randomBytes(8).toString('hex')}`;
}

function getOrCreateProfile(playerId, name) {
  const pid = sanitizePlayerId(playerId);
  let p = rankingsStore.players[pid];
  if (!p) {
    p = {
      playerId: pid,
      name: sanitizeName(name),
      marks: START_MARKS,
      maxMarks: START_MARKS,
      wins: 0,
      losses: 0,
      draws: 0,
      casualWins: 0,
      casualLosses: 0,
      streak: 0,
      bestStreak: 0,
      demotionShield: 0,
      forfeits: 0,
      updatedAt: Date.now()
    };
    rankingsStore.players[pid] = p;
    saveRankingsAtomic();
  } else if (name && sanitizeName(name) !== p.name) {
    p.name = sanitizeName(name);
    p.updatedAt = Date.now();
    saveRankingsAtomic();
  }
  return p;
}

function serializeProfile(p) {
  const tier = getRankTier(p.marks);
  const total = (p.wins || 0) + (p.losses || 0) + (p.draws || 0);
  const winRate = total > 0 ? Math.round((p.wins / total) * 100) : 0;
  return {
    playerId: p.playerId,
    name: p.name,
    marks: p.marks,
    maxMarks: p.maxMarks || p.marks,
    wins: p.wins || 0,
    losses: p.losses || 0,
    draws: p.draws || 0,
    casualWins: p.casualWins || 0,
    casualLosses: p.casualLosses || 0,
    winRate,
    streak: p.streak || 0,
    bestStreak: p.bestStreak || 0,
    demotionShield: p.demotionShield || 0,
    tier
  };
}

function getLeaderboardTop(limit = 50) {
  const arr = Object.values(rankingsStore.players)
    .map(p => serializeProfile(p))
    .sort((a, b) => {
      if (b.marks !== a.marks) return b.marks - a.marks;
      if (b.wins !== a.wins) return b.wins - a.wins;
      return a.losses - b.losses;
    })
    .slice(0, limit)
    .map((entry, i) => ({
      rank: i + 1,
      playerId: entry.playerId,
      name: entry.name,
      marks: entry.marks,
      tier: entry.tier,
      wins: entry.wins,
      losses: entry.losses,
      draws: entry.draws,
      winRate: entry.winRate,
      streak: entry.streak,
      maxMarks: entry.maxMarks
    }));
  return {
    ok: true,
    updatedAt: rankingsStore.updatedAt,
    totalPlayers: Object.keys(rankingsStore.players).length,
    top: arr
  };
}

function computeRankedDelta(selfProf, oppProf, opts) {
  const { outcome, isBo3, isSweep, liquidated, disciplineScore, forfeited } = opts;
  // outcome: 1 = win, 0.5 = draw, 0 = loss
  const oldMarks = selfProf.marks;
  const oldTier = getRankTier(oldMarks);

  if (forfeited) {
    const penalty = oldMarks >= 2600 ? -35 : (oldMarks >= 1800 ? -30 : -25);
    const newMarks = Math.max(0, oldMarks + penalty);
    selfProf.marks = newMarks;
    selfProf.losses = (selfProf.losses || 0) + 1;
    selfProf.streak = 0;
    selfProf.forfeits = (selfProf.forfeits || 0) + 1;
    selfProf.demotionShield = 0; // Forfeit bypasses shield
    selfProf.updatedAt = Date.now();
    const newTier = getRankTier(newMarks);
    return {
      oldMarks,
      newMarks,
      rankDelta: newMarks - oldMarks,
      rankBonus: [{ label: '斷線棄權懲罰', delta: penalty }],
      shieldUsed: false,
      promoted: false,
      newTier
    };
  }

  const gamesPlayed = (selfProf.wins || 0) + (selfProf.losses || 0) + (selfProf.draws || 0);
  const K = (gamesPlayed < 15 || oldMarks < 1400) ? 32 : (oldMarks < 2200 ? 24 : 16);
  const expected = 1 / (1 + Math.pow(10, (oppProf.marks - oldMarks) / 400));
  let baseDelta = Math.round(K * (outcome - expected));
  // Ensure win always grants at least +12 and loss costs at least -8 (before bonuses)
  if (outcome === 1 && baseDelta < 12) baseDelta = 12;
  if (outcome === 0 && baseDelta > -8) baseDelta = -8;

  const rankBonus = [];
  let bonusSum = 0;

  if (outcome === 1) {
    selfProf.wins = (selfProf.wins || 0) + 1;
    selfProf.streak = (selfProf.streak || 0) + 1;
    if (selfProf.streak > (selfProf.bestStreak || 0)) selfProf.bestStreak = selfProf.streak;

    if (isBo3 && isSweep) {
      bonusSum += 4;
      rankBonus.push({ label: '2–0 橫掃獎勵', delta: 4 });
    }
    if (!liquidated) {
      bonusSum += 2;
      rankBonus.push({ label: '零爆倉表現', delta: 2 });
    }
    if (disciplineScore >= 75) {
      bonusSum += 2;
      rankBonus.push({ label: '紀律分達標 (≥75)', delta: 2 });
    }
    if (selfProf.streak >= 3 && oldMarks < 2200) {
      bonusSum += 5;
      rankBonus.push({ label: `排位 ${selfProf.streak} 連勝`, delta: 5 });
    }
  } else if (outcome === 0) {
    selfProf.losses = (selfProf.losses || 0) + 1;
    selfProf.streak = 0;
    // Still reward disciplined zero-liquidation play on loss
    if (!liquidated) {
      bonusSum += 2;
      rankBonus.push({ label: '零爆倉保本分', delta: 2 });
    }
    if (disciplineScore >= 75) {
      bonusSum += 2;
      rankBonus.push({ label: '紀律分達標 (≥75)', delta: 2 });
    }
  } else {
    selfProf.draws = (selfProf.draws || 0) + 1;
    if (!liquidated) {
      bonusSum += 2;
      rankBonus.push({ label: '零爆倉表現', delta: 2 });
    }
  }

  let rawNew = Math.max(0, oldMarks + baseDelta + bonusSum);
  let shieldUsed = false;

  // 1-Game Demotion Shield check
  if (outcome === 0 && rawNew < oldTier.min && (selfProf.demotionShield || 0) > 0) {
    rawNew = oldTier.min;
    selfProf.demotionShield = 0;
    shieldUsed = true;
    rankBonus.push({ label: '🛡️ 降級保護盾生效', delta: 0 });
  }

  const newTier = getRankTier(rawNew);
  const promoted = newTier.idx > oldTier.idx;
  if (promoted) {
    selfProf.demotionShield = 1; // Grant 1-Game Demotion Shield on tier promotion
  }

  selfProf.marks = rawNew;
  if (rawNew > (selfProf.maxMarks || 0)) selfProf.maxMarks = rawNew;
  selfProf.updatedAt = Date.now();

  return {
    oldMarks,
    newMarks: rawNew,
    rankDelta: rawNew - oldMarks,
    rankBonus,
    shieldUsed,
    promoted,
    newTier
  };
}

/* ============================================================================
   3. GAME DATA CONSTANTS (Synced with src/skills.js — Pure HK Cantonese)
   ============================================================================ */
const SKILLS = {
  jinx:     { id: 'jinx',     icon: '🪔', name: '財演點燈',          cost: 35, cd: 18, dur: 4.0, funny: true,  quote: '「各位觀眾，我強烈睇好對家個倉——燈神祝福啟動！」' },
  freeze:   { id: 'freeze',   icon: '📡', name: '券商死機 404',      cost: 40, cd: 22, dur: 3.0, funny: true,  quote: '「Error 404！你間券商冧檔喇，快啲拍路由器啦！」' },
  insider:  { id: 'insider',  icon: '💬', name: '微信女內幕群',      cost: 30, cd: 20, dur: 4.0, funny: true,  quote: '「美女老師入群派貼士！收晒料兼塞爆你個芒！」' },
  fog:      { id: 'fog',      icon: '🌫️', name: '迷霧盤口',          cost: 35, cd: 18, dur: 3.0, funny: false, quote: '「落大霧！遮住你張圖 3 秒，睇你仲點追揸沽！」' },
  wick:     { id: 'wick',     icon: '📍', name: '莊家插針',          cost: 45, cd: 22, dur: 1.5, funny: true,  quote: '「莊家畫線時間！送你一支 3.2% 絕命毒針！」' },
  print:    { id: 'print',    icon: '🖨️', name: '鮑威爾印銀紙',      cost: 50, cd: 26, dur: 3.5, funny: true,  quote: '「印鈔機 BRRRR 開盡！無限放水推上火星！」' },
  rewind:   { id: 'rewind',   icon: '⏪', name: '哎呀撳錯掣：時光倒流', cost: 40, cd: 26, dur: 0, funny: true,  quote: '「頭先唔算呀！我手滑撳錯掣，時光倒流 4 秒！」' },
  yolo:     { id: 'yolo',     icon: '🚀', name: '韭菜共振 YOLO',     cost: 45, cd: 26, dur: 6.0, funny: true,  quote: '「全體韭菜集氣 YOLO！波幅雙倍免佣衝上月球！」' },
  pressure: { id: 'pressure', icon: '🚨', name: '追繳壓迫',          cost: 45, cd: 24, dur: 8.0, funny: false, quote: '「喂老細，Call 孖展喇！唔補倉即刻送你上天台！」' },
  kaioken:  { id: 'kaioken',  icon: '💥', name: '十倍界王・背水一戰', cost: 60, cd: 32, dur: 6.0, funny: true,  quote: '「十倍界王拳・背水一戰！6 秒無敵 All-In 唔驚天台！」' }
};

const VALID_SKILL_IDS = new Set(Object.keys(SKILLS));
const DEFAULT_SKILLS = ['jinx', 'freeze', 'insider'];

const MUTATORS = [
  { id: 'penny',   icon: '🎪', name: '妖股老千盤',   tag: '波幅 ×1.6 · 隨時插針', desc: '波幅飆升 ×1.6，莊家隨時無預警插針掃止蝕！', effects: { volMult: 1.6, wickChance: 0.028 } },
  { id: 'qe',      icon: '🖨️', name: '央行大放水',   tag: '偏升市 · SP 快 40%',   desc: '熱錢湧入大市偏向升，兼且全場 SP 儲氣快 40%！', effects: { bullBias: 0.0012, spMult: 1.4 } },
  { id: 'swan',    icon: '🦢', name: '黑天鵝動物園', tag: '突發新聞 ×2',          desc: '黑天鵝滿天飛，全場突發新聞密度直接雙倍！', effects: { newsMult: 2 } },
  { id: 'diamond', icon: '💎', name: '鑽石手聖戰',   tag: '尾市 30 秒 CLIMAX ×2', desc: '最後 30 秒進入 CLIMAX ×2，盈虧統統雙倍放大！', effects: { climaxDouble: true } },
  { id: 'zerofee', icon: '🪙', name: '免佣黃金屋',   tag: '全場 0% 手續費',       desc: '全場買賣 0% 手續費，瘋狂炒單一蚊佣都唔使交！', effects: { feeMult: 0 } },
  { id: 'flip',    icon: '☯️', name: '陰陽反轉日',   tag: '半場世紀大反轉',       desc: '去到半場觸發「世紀大反轉」，大市趨勢 180 度掉頭！', effects: { midFlip: true } }
];

const MID_EVENTS = [
  { id: 'ceo_dance',    icon: '🕺', name: 'CEO 直播跳舞，股價失控！', text: '突發！CEO 直播跳科目三，股價瘋狂上落失控！', kind: 'whipsaw', dir: 0, mag: 0.030 },
  { id: 'bank_flip',    icon: '📉', name: '大行突然轉軚唱淡！',       text: '突發！中環大行朝早唱好、下晝反口唱淡，目標價腰斬！', kind: 'impulse', dir: -1, mag: 0.032 },
  { id: 'squeeze_army', icon: '🚀', name: '散戶大軍湧入挾淡倉！',     text: '突發！連登散戶大軍集氣掃貨，空軍慘遭暴力挾倉！', kind: 'impulse', dir: 1, mag: 0.033 },
  { id: 'broker_crash', icon: '📡', name: '全港券商集體窒機！',       text: '突發！交易所流量過載全港窒機，盤口即刻大洗牌！', kind: 'broker', dir: 0, mag: 0.024 },
  { id: 'fat_finger',   icon: '👆', name: '交易員肥手指撳錯價！',     text: '突發！大行交易員手滑多撳個零，巨型毒針掃勻全場！', kind: 'wick', dir: 0, mag: 0.030 },
  { id: 'mystery_whale',icon: '🐋', name: '神秘富豪入股狂掃！',       text: '突發！神秘富豪大手掃貨兼派利是，雙方即刻 +15 SP！', kind: 'whale_sp', dir: 1, mag: 0.028 }
];

const BATTLE_NEWS = [
  { text: '星辰半導體業績爆升 160%，大行齊齊喊升到上火星！', dir: 1, mag: 0.032, tag: '核爆利好' },
  { text: '海外供應鏈突遭突擊審查，大戶搶閘走鬼避險！', dir: -1, mag: 0.033, tag: '重大利淡' },
  { text: '中東主權基金拎成億掃貨，盤口排滿巨鯨買盤！', dir: 1, mag: 0.028, tag: '大鱷掃貨' },
  { text: '著名沽空機構出書踢爆假數，散戶嚇到爭住掟貨！', dir: -1, mag: 0.031, tag: '沽空狙擊' },
  { text: '星辰宣佈研發出 AI 終極晶片，茶記阿姐都衝去開戶買！', dir: 1, mag: 0.034, tag: '全城瘋搶' },
  { text: '主席畀人影到喺中環急賣豪宅套現，市場懷疑出大鑊！', dir: -1, mag: 0.030, tag: '老細散水' },
  { text: '央行突襲減息放水半厘，熱錢湧晒入市狂抽！', dir: 1, mag: 0.029, tag: '放水狂潮' },
  { text: '主力新廠停電兼爆水管，交貨期押後半年，股價腳軟！', dir: -1, mag: 0.028, tag: '黑天鵝到' },
  { text: '科技巨頭簽落十年超級大單，訂單排到 2036 年！', dir: 1, mag: 0.033, tag: '超級大單' },
  { text: '監管機構突發查牌兼加徵重稅，資金秒速跳船走佬！', dir: -1, mag: 0.032, tag: '政策劈頭' },
  { text: '神秘股神入股兼直播喊單，買盤直接掃穿十格阻力！', dir: 1, mag: 0.027, tag: '股神撐場' },
  { text: 'CFO 臨開業績前夕突然辭職，街外傳聞盤數炒燶晒！', dir: -1, mag: 0.034, tag: '高層跳船' },
  { text: '微信女內幕群集體散貨爆煲，接火棒散戶喊到拆天！', dir: -1, mag: 0.029, tag: '殺豬盤爆' },
  { text: '鮑威爾記者會暗示繼續印銀紙，牛軍即刻吹雞衝鋒！', dir: 1, mag: 0.030, tag: '無限放水' },
  { text: '電視財經大燈拍心口睇淡，散戶即刻反手掃爆沽盤！', dir: 1, mag: 0.026, tag: '燈神發功' },
  { text: '傳聞大股東押股斬倉，莊家順勢落井下石狂質！', dir: -1, mag: 0.031, tag: '押股斬倉' }
];

const PATTERN_EVENTS = [
  { id: 'vcp',         school: 'VCP 動能派',     name: 'VCP 波動收縮突破',     icon: '🎯', lessonId: 3, durationCandles: 4, idealDir: 1 },
  { id: 'ema_pullback',school: 'EMA 趨勢跟隨派', name: 'EMA 均線回踩順勢',     icon: '📈', lessonId: 4, durationCandles: 4, idealDir: 1 },
  { id: 'pinbar_trap', school: 'Price Action',   name: '假突破長影線反殺',     icon: '🕯️', lessonId: 5, durationCandles: 3, idealDir: -1 },
  { id: 'bb_squeeze',  school: '保歷加通道派',   name: '保歷加通道擠壓爆邊',   icon: '🎈', lessonId: 6, durationCandles: 4, idealDir: 0 },
  { id: 'rsi_div',     school: 'RSI 背離派',     name: 'RSI 頂/底背離反轉',    icon: '⚡', lessonId: 7, durationCandles: 4, idealDir: 0 }
];

/* ============================================================================
   4. INDICATOR HELPERS (EMA / RSI / BB for Trade Log & Discipline)
   ============================================================================ */
function calcEMA(closes, period) {
  if (!closes.length) return 0;
  const k = 2 / (period + 1);
  let ema = closes[0];
  for (let i = 1; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return ema;
}

function calcRSI(closes, period = 10) {
  if (closes.length < period + 1) return 50;
  let gains = 0;
  let losses = 0;
  const start = closes.length - period;
  for (let i = start; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d;
    else losses += -d;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return +(100 - 100 / (1 + rs)).toFixed(1);
}

function calcBBPos(closes, period = 12, mult = 2) {
  if (closes.length < period) return 0;
  const slice = closes.slice(-period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
  const std = Math.sqrt(variance) || 0.001;
  const cur = slice[slice.length - 1];
  return +Math.max(-1.5, Math.min(1.5, (cur - mean) / (mult * std))).toFixed(2);
}

/* ============================================================================
   5. AUTHORITATIVE MATCH ENGINE
   ============================================================================ */
const activeMatches = new Map(); // matchId -> OnlineMatch
const playerMatchMap = new Map(); // playerId -> matchId

class OnlineMatch {
  constructor({ id, mode, roomCode, ranked, seriesMode, duration, players }) {
    this.id = id;
    this.mode = mode; // 'friend' | 'random' | 'ranked'
    this.roomCode = roomCode || null;
    this.ranked = !!ranked;
    this.seriesMode = seriesMode === 'bo1' ? 'bo1' : 'bo3';
    this.maxWins = this.seriesMode === 'bo3' ? 2 : 1;
    this.duration = Math.max(30, Math.min(180, Number(duration) || DEFAULT_DURATION));

    this.round = 1;
    this.wins = [0, 0];
    this.roundsHistory = [];
    this.finished = false;
    this.intermission = false;
    this.intermissionTimer = null;
    this.nextRoundReady = [false, false];

    // players: [{ playerId, name, skills, ws, connected, graceTimer, graceRemaining }]
    this.slots = players.map(p => ({
      playerId: p.playerId,
      name: p.name,
      skills: this._sanitizeSkills(p.skills),
      ws: p.ws,
      connected: true,
      graceTimer: null,
      graceRemaining: 0,
      trader: null,
      tradeLog: [],
      equityCurve: [],
      tradeSeq: 0,
      seriesLiquidated: false,
      seriesTrades: 0,
      seriesWins: 0,
      seriesLosses: 0,
      seriesMaxProfit: 0,
      seriesMaxPct: 0,
      seriesPeakMult: 10,
      seriesMaxStreak: 0,
      seriesBestLev: 10,
      seriesSkillsUsed: 0,
      alignedTrades: 0,
      levSum: 0
    }));

    this.running = false;
    this.pausedForDisconnect = false;
    this.tickTimer = null;

    // Market state (reset per round)
    this.candles = [];
    this.curCandle = null;
    this.price = 100;
    this.dayCounter = WARMUP_DAYS + 1;
    this.elapsed = 0;
    this.tickCount = 0;
    this.candleTicks = 0;
    this.escalationMult = 1.0;
    this.multTier = 1;
    this.tierProgress = 0;
    this.mutator = null;
    this.regimes = [];
    this.news = [];
    this.impulses = [];
    this.shocks = [];
    this.midEventDone = false;
    this.climaxAnnounced = false;
    this.flipDone = false;
    this.yoloMarket = 0;
    this.lastRandomWickAt = -10;
    this.candleBias = 0;
    this.volCluster = 1.0;
    this.patternSchedule = [];
    this.patternLog = [];
    this.activePattern = null;

    activeMatches.set(this.id, this);
    for (const s of this.slots) {
      playerMatchMap.set(s.playerId, this.id);
    }
  }

  _sanitizeSkills(skills) {
    const out = [];
    if (Array.isArray(skills)) {
      for (const id of skills) {
        if (VALID_SKILL_IDS.has(id) && !out.includes(id)) out.push(id);
        if (out.length === 3) break;
      }
    }
    for (const id of DEFAULT_SKILLS) {
      if (out.length >= 3) break;
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  slotIndexByPlayerId(playerId) {
    return this.slots.findIndex(s => s.playerId === playerId);
  }

  sendTo(idx, obj) {
    const s = this.slots[idx];
    if (!s || !s.ws || s.ws.readyState !== 1) return;
    try {
      s.ws.send(JSON.stringify(obj));
    } catch (_) {}
  }

  broadcastEvent(makeEventForSlot) {
    for (let i = 0; i < 2; i++) {
      const ev = typeof makeEventForSlot === 'function' ? makeEventForSlot(i) : makeEventForSlot;
      if (ev) this.sendTo(i, { type: 'event', event: ev });
    }
  }

  /* -------------------- REALISTIC WARMUP & REGIMES -------------------- */
  _generateWarmupCandles() {
    const out = [];
    let p = 100;
    const regimes = ['UP', 'DOWN', 'RANGE', 'SQUEEZE', 'PULLBACK', 'CHOP'];
    let curReg = 'UP';
    let regLeft = 10;

    for (let day = 1; day <= WARMUP_DAYS; day++) {
      if (regLeft <= 0) {
        if (p > 122) curReg = Math.random() < 0.7 ? 'DOWN' : 'PULLBACK';
        else if (p < 78) curReg = Math.random() < 0.7 ? 'UP' : 'RANGE';
        else curReg = regimes[Math.floor(Math.random() * regimes.length)];
        regLeft = 6 + Math.floor(Math.random() * 9);
      }
      regLeft--;

      const o = p;
      let drift = 0;
      let vol = 0.012;
      if (curReg === 'UP') { drift = 0.0032; vol = 0.013; }
      else if (curReg === 'DOWN') { drift = -0.0032; vol = 0.013; }
      else if (curReg === 'PULLBACK') { drift = -0.0045; vol = 0.014; }
      else if (curReg === 'SQUEEZE') { drift = 0.0004; vol = 0.0055; }
      else if (curReg === 'CHOP') { drift = (Math.random() - 0.5) * 0.006; vol = 0.015; }
      else { drift = Math.sin(day * 0.55) * 0.0022; vol = 0.010; }

      // Ensure realistic counter-trend candles ~35% of the time
      const counter = Math.random() < 0.35 ? -1 : 1;
      const effDrift = drift * (counter < 0 ? -0.65 : 1);
      const delta = effDrift + (Math.random() - 0.5) * vol * 2.2;
      p = +Math.max(50, Math.min(175, o * (1 + delta))).toFixed(2);
      const wickUp = 0.002 + Math.random() * vol * 0.75;
      const wickDn = 0.002 + Math.random() * vol * 0.75;
      const h = +(Math.max(o, p) * (1 + wickUp)).toFixed(2);
      const l = +Math.max(20, Math.min(o, p) * (1 - wickDn)).toFixed(2);
      const v = Math.round(28 + Math.abs(delta) * 4200 + Math.random() * 38);
      out.push({ o, h, l, c: p, v, day });
    }
    return out;
  }

  _buildRegimes() {
    const blocks = [];
    let t = 0;
    let lastStrong = 0; // 1 up, -1 down, 0 neutral
    while (t < this.duration) {
      const len = 10 + Math.floor(Math.random() * 9); // 10–18s short realistic blocks
      let type;
      if (lastStrong !== 0) {
        // Never two strong directional regimes back-to-back without pullback/range/chop
        const neutralPool = ['RANGE', 'CHOP_SHAKEOUT', lastStrong > 0 ? 'PULLBACK_DN' : 'PULLBACK_UP', 'SQUEEZE'];
        type = neutralPool[Math.floor(Math.random() * neutralPool.length)];
        lastStrong = 0;
      } else {
        const pool = ['TREND_UP', 'TREND_DOWN', 'BREAKOUT_UP', 'BREAKOUT_DOWN', 'RANGE', 'CHOP_SHAKEOUT'];
        type = pool[Math.floor(Math.random() * pool.length)];
        if (type === 'TREND_UP' || type === 'BREAKOUT_UP') lastStrong = 1;
        else if (type === 'TREND_DOWN' || type === 'BREAKOUT_DOWN') lastStrong = -1;
      }
      blocks.push({ start: t, end: t + len, type, dir: type.includes('UP') ? 1 : (type.includes('DOWN') || type.includes('DN') ? -1 : 0) });
      t += len;
    }
    return blocks;
  }

  _schedulePatterns() {
    const shuffled = [...PATTERN_EVENTS].sort(() => Math.random() - 0.5);
    const count = this.duration >= 70 ? 2 : 1;
    const times = count === 2
      ? [Math.round(this.duration * 0.24), Math.round(this.duration * 0.62)]
      : [Math.round(this.duration * 0.35)];
    return times.map((triggerSec, i) => {
      const base = shuffled[i % shuffled.length];
      const idealDir = base.idealDir !== 0 ? base.idealDir : (Math.random() < 0.5 ? 1 : -1);
      return {
        ...base,
        triggerSec,
        idealDir,
        triggered: false
      };
    });
  }

  /* -------------------- TRADER & PNL MATH -------------------- */
  _makeTrader(slotIdx) {
    return {
      slotIdx,
      cash: START_CASH,
      sp: 30,
      lev: 10,
      pos: null,
      cds: {},
      activeTimers: {},
      pressure: 0,
      fog: 0,
      yolo: 0,
      kaioken: 0,
      freeze: null, // { time, taps, need }
      jinx: null,   // { time, lockedDir, flipped }
      rescueShield: 0,
      rescuesLeft: 1,
      streak: 0,
      maxStreak: 0,
      peakMult: 10,
      bestBaseLev: 10,
      trades: 0,
      wins: 0,
      losses: 0,
      maxProfit: 0,
      maxPct: 0,
      skillsUsed: 0,
      liquidated: false,
      history: []
    };
  }

  computeEscalation(prog) {
    const p = Math.max(0, Math.min(1, prog));
    let esc, tier, nextProg;
    if (p < 0.22) {
      esc = 1.0 + (p / 0.22) * 0.3;
      tier = 1;
      nextProg = (p / 0.22) * 100;
    } else if (p < 0.48) {
      const u = (p - 0.22) / 0.26;
      esc = 1.3 + u * 0.7;
      tier = 2;
      nextProg = u * 100;
    } else if (p < 0.72) {
      const u = (p - 0.48) / 0.24;
      esc = 2.0 + u * 1.0;
      tier = 3;
      nextProg = u * 100;
    } else if (p < 0.88) {
      const u = (p - 0.72) / 0.16;
      esc = 3.0 + u * 1.4;
      tier = 4;
      nextProg = u * 100;
    } else {
      const u = (p - 0.88) / 0.12;
      esc = 4.4 + u * 1.6;
      tier = 5;
      nextProg = 100;
    }
    return { esc: +esc.toFixed(2), tier, nextProg: Math.round(nextProg) };
  }

  streakBaseMult(st) {
    if (st >= 6) return 1.85;
    if (st >= 4) return 1.55;
    if (st >= 3) return 1.35;
    if (st >= 2) return 1.2;
    if (st >= 1) return 1.1;
    return 1.0;
  }

  rideBonus(tr) {
    if (!tr || !tr.pos || tr.pos.entry <= 0) return 0;
    const rawPct = ((this.price - tr.pos.entry) / tr.pos.entry) * tr.pos.dir * 100;
    if (rawPct >= 2.2) return 0.85;
    if (rawPct >= 1.3) return 0.45;
    if (rawPct >= 0.6) return 0.2;
    return 0;
  }

  momentumMult(tr) {
    if (!tr) return 1.0;
    const stMult = this.streakBaseMult(tr.streak || 0);
    const ride = this.rideBonus(tr);
    const yoloBoost = tr.yolo > 0 ? 1.4 : 1.0;
    const kaiokenBoost = tr.kaioken > 0 ? 1.5 : 1.0;
    return +((stMult + ride) * yoloBoost * kaiokenBoost).toFixed(2);
  }

  effectiveMult(tr) {
    const baseLev = (tr && tr.pos) ? tr.pos.baseLev : (tr ? tr.lev : 10);
    const mult = baseLev * this.escalationMult * this.momentumMult(tr);
    return Number.isFinite(mult) ? Math.max(1, mult) : baseLev;
  }

  lossMult(tr) {
    if (!tr || !tr.pos) return tr ? tr.lev : 10;
    const escLoss = 1 + (this.escalationMult - 1) * 0.45;
    const raw = tr.pos.baseLev * escLoss;
    return Math.min(65, Math.max(1, raw));
  }

  isClimaxActive() {
    return !!(this.mutator && this.mutator.effects && this.mutator.effects.climaxDouble && (this.duration - this.elapsed) <= 30);
  }

  liqFloor(tr) {
    if (tr && tr.pressure > 0) return PRESSURE_LIQ_FLOOR;
    return BASE_LIQ_FLOOR;
  }

  floatPnL(tr) {
    if (!tr || !tr.pos || tr.pos.entry <= 0) return 0;
    const pct = (this.price - tr.pos.entry) / tr.pos.entry;
    const isProfit = (pct * tr.pos.dir) >= 0;
    const activeMult = isProfit ? this.effectiveMult(tr) : this.lossMult(tr);
    let pnl = tr.pos.margin * activeMult * pct * tr.pos.dir;
    if (this.isClimaxActive()) pnl *= 2;
    return Number.isFinite(pnl) ? pnl : 0;
  }

  equity(tr) {
    if (!tr) return START_CASH;
    return tr.cash + (tr.pos ? tr.pos.margin + this.floatPnL(tr) : 0);
  }

  roi(tr) {
    return +(((this.equity(tr) - START_CASH) / START_CASH) * 100).toFixed(2);
  }

  _tradeFee(tr, margin, notional) {
    if (!tr || tr.yolo > 0 || tr.kaioken > 0) return 0;
    if (this.mutator && this.mutator.effects && this.mutator.effects.feeMult === 0) return 0;
    return Math.min(margin * 0.012, notional * 0.00028);
  }

  currentPhase() {
    const rem = Math.max(0, this.duration - this.elapsed);
    if (rem <= Math.min(22, this.duration * 0.24) || this.multTier >= 5) return 3;
    if (this.elapsed >= this.duration * 0.32) return 2;
    return 1;
  }

  _serializeTrader(tr) {
    return {
      cash: Math.round(tr.cash),
      sp: +tr.sp.toFixed(1),
      lev: tr.lev,
      pos: tr.pos ? {
        dir: tr.pos.dir,
        entry: +tr.pos.entry.toFixed(2),
        margin: Math.round(tr.pos.margin),
        baseLev: tr.pos.baseLev,
        openAt: tr.pos.openAt,
        entryDay: tr.pos.entryDay
      } : null,
      cds: Object.fromEntries(Object.entries(tr.cds).map(([k, v]) => [k, +Math.max(0, v).toFixed(1)])),
      activeTimers: Object.fromEntries(Object.entries(tr.activeTimers).map(([k, v]) => [k, +Math.max(0, v).toFixed(1)])),
      fog: +Math.max(0, tr.fog).toFixed(2),
      pressure: +Math.max(0, tr.pressure).toFixed(2),
      yolo: +Math.max(0, tr.yolo).toFixed(2),
      kaioken: +Math.max(0, tr.kaioken).toFixed(2),
      freeze: tr.freeze ? { time: +Math.max(0, tr.freeze.time).toFixed(2), taps: tr.freeze.taps, need: tr.freeze.need } : null,
      jinx: tr.jinx ? { time: +Math.max(0, tr.jinx.time).toFixed(2), lockedDir: tr.jinx.lockedDir, flipped: !!tr.jinx.flipped } : null,
      rescueShield: +Math.max(0, tr.rescueShield).toFixed(2),
      rescuesLeft: tr.rescuesLeft,
      streak: tr.streak,
      maxStreak: tr.maxStreak,
      peakMult: +tr.peakMult.toFixed(1),
      bestBaseLev: tr.bestBaseLev,
      trades: tr.trades,
      wins: tr.wins,
      losses: tr.losses,
      maxProfit: Math.round(tr.maxProfit),
      maxPct: +tr.maxPct.toFixed(1),
      skillsUsed: tr.skillsUsed,
      liquidated: !!tr.liquidated,
      equity: Math.round(this.equity(tr)),
      roi: this.roi(tr)
    };
  }

  /* -------------------- START ROUND -------------------- */
  startRound() {
    clearInterval(this.tickTimer);
    clearTimeout(this.intermissionTimer);
    this.intermission = false;
    this.nextRoundReady = [false, false];

    this.candles = this._generateWarmupCandles();
    const lastC = this.candles[this.candles.length - 1];
    this.price = lastC.c;
    this.dayCounter = WARMUP_DAYS + 1;
    this.curCandle = { o: this.price, h: this.price, l: this.price, c: this.price, v: 18, day: this.dayCounter };

    this.mutator = MUTATORS[Math.floor(Math.random() * MUTATORS.length)];
    this.regimes = this._buildRegimes();
    this.patternSchedule = this._schedulePatterns();
    this.patternLog = [];
    this.activePattern = null;

    const newsPool = [...BATTLE_NEWS].sort(() => Math.random() - 0.5);
    const newsMult = (this.mutator.effects && this.mutator.effects.newsMult) || 1;
    let nTimes = this.duration <= 100 ? [14, 34, 54, 73] : [20, 46, 74, 102, 130, 156];
    if (newsMult >= 2) {
      nTimes = this.duration <= 100
        ? [10, 20, 30, 40, 52, 62, 72, 81]
        : [14, 28, 42, 56, 70, 84, 98, 112, 126, 140, 154, 168];
    }
    this.news = nTimes.filter(t => t < this.duration - 4).map((time, i) => ({ time, ...newsPool[i % newsPool.length], done: false }));

    this.elapsed = 0;
    this.tickCount = 0;
    this.candleTicks = 0;
    this.escalationMult = 1.0;
    this.multTier = 1;
    this.tierProgress = 0;
    this.impulses = [];
    this.shocks = [];
    this.midEventDone = false;
    this.climaxAnnounced = false;
    this.flipDone = false;
    this.yoloMarket = 0;
    this.lastRandomWickAt = -10;
    this.candleBias = (Math.random() - 0.5) * 0.0022;
    this.volCluster = 1.0;

    for (let i = 0; i < 2; i++) {
      this.slots[i].trader = this._makeTrader(i);
      this.slots[i].tradeLog = [];
      this.slots[i].equityCurve = [{ day: this.dayCounter, playerEq: START_CASH, oppEq: START_CASH, playerRoi: 0, oppRoi: 0 }];
    }

    this.running = true;

    for (let i = 0; i < 2; i++) {
      this.sendTo(i, this._buildMatchPayload(i, 'match_start'));
    }

    if (!this.pausedForDisconnect) {
      this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    }
  }

  _buildMatchPayload(idx, msgType) {
    const selfSlot = this.slots[idx];
    const oppSlot = this.slots[1 - idx];
    const oppProf = getOrCreateProfile(oppSlot.playerId, oppSlot.name);
    const oppTier = getRankTier(oppProf.marks);

    return {
      type: msgType,
      matchId: this.id,
      cfg: {
        mode: 'online',
        matchMode: this.mode,
        roomCode: this.roomCode,
        ranked: this.ranked,
        seriesMode: this.seriesMode,
        duration: this.duration,
        round: this.round,
        playerWins: this.wins[idx],
        oppWins: this.wins[1 - idx],
        maxWins: this.maxWins,
        selfName: selfSlot.name,
        oppName: oppSlot.name,
        oppEmoji: oppTier.icon || '⚡',
        oppRank: oppTier,
        candles: this.candles,
        curCandle: this.curCandle,
        mutator: this.mutator,
        skills: selfSlot.skills,
        dayCounter: this.dayCounter,
        startCash: START_CASH,
        elapsed: this.elapsed,
        price: this.price,
        multTier: this.multTier,
        escalationMult: this.escalationMult,
        self: selfSlot.trader ? this._serializeTrader(selfSlot.trader) : null,
        opp: oppSlot.trader ? this._serializeTrader(oppSlot.trader) : null,
        patternLog: this.patternLog
      }
    };
  }

  /* -------------------- MAIN AUTHORITATIVE TICK (320ms) -------------------- */
  tick() {
    if (!this.running || this.finished || this.pausedForDisconnect) return;

    const dt = TICK_MS / 1000;
    this.elapsed = +(this.elapsed + dt).toFixed(2);
    this.tickCount++;
    this.candleTicks++;

    const mutFx = (this.mutator && this.mutator.effects) ? this.mutator.effects : {};

    // 1. Escalation multiplier
    const prog = Math.min(1, this.elapsed / this.duration);
    const prevTier = this.multTier;
    const escInfo = this.computeEscalation(prog);
    this.escalationMult = escInfo.esc;
    this.multTier = escInfo.tier;
    this.tierProgress = escInfo.nextProg;

    if (this.multTier > prevTier) {
      this.broadcastEvent({
        type: 'multUp',
        tier: this.multTier,
        escalationMult: this.escalationMult
      });
    }

    // Climax x2 announcement
    if (mutFx.climaxDouble && !this.climaxAnnounced && (this.duration - this.elapsed) <= 30) {
      this.climaxAnnounced = true;
      this.broadcastEvent({
        type: 'climax',
        message: '💎 鑽石手聖戰最後 30 秒！全場盈虧雙倍 CLIMAX ×2！'
      });
    }

    // Halfway flip mutator
    if (mutFx.midFlip && !this.flipDone && prog >= 0.48) {
      this.flipDone = true;
      const prevTrend = this.candles.length >= 6
        ? (this.price >= this.candles[this.candles.length - 6].c ? 1 : -1)
        : 1;
      const flipDir = -prevTrend;
      for (const r of this.regimes) {
        if (r.end > this.elapsed) {
          if (r.type.includes('UP')) r.type = 'TREND_DOWN';
          else if (r.type.includes('DOWN') || r.type.includes('DN')) r.type = 'TREND_UP';
          r.dir = -r.dir;
        }
      }
      this.impulses.push({ dir: flipDir, mag: 0.034, age: 0, maxAge: 4.2 });
      this.broadcastEvent({
        type: 'midFlip',
        dir: flipDir,
        message: '☯️ 陰陽反轉日觸發「世紀大反轉」！大市 180 度掉頭！'
      });
    }

    // Mid-match sudden event at 50%
    if (!this.midEventDone && prog >= 0.50) {
      this.midEventDone = true;
      this._fireMidEvent();
    }

    // School Pattern Events (1-2 per round)
    for (const ps of this.patternSchedule) {
      if (!ps.triggered && this.elapsed >= ps.triggerSec) {
        ps.triggered = true;
        const pObj = {
          id: ps.id,
          school: ps.school,
          name: ps.name,
          icon: ps.icon,
          startDay: this.dayCounter,
          endDay: this.dayCounter + ps.durationCandles,
          pivotPrice: +this.price.toFixed(2),
          idealDir: ps.idealDir,
          lessonId: ps.lessonId
        };
        this.patternLog.push(pObj);
        this.activePattern = { ...pObj, age: 0, totalSec: ps.durationCandles * 3.5 };
        this.broadcastEvent({ type: 'pattern', pattern: pObj });
      }
    }

    // 2. Price Physics (Realistic mixed red/green candles + pullbacks + pattern shaping)
    const reg = this.regimes.find(r => this.elapsed >= r.start && this.elapsed < r.end) || this.regimes[this.regimes.length - 1];
    let drift = 0;
    let vol = 0.0046;

    if (reg) {
      if (reg.type === 'TREND_UP') { drift = 0.0019; vol = 0.0048; }
      else if (reg.type === 'TREND_DOWN') { drift = -0.0019; vol = 0.0049; }
      else if (reg.type === 'BREAKOUT_UP') { drift = 0.0024; vol = 0.0056; }
      else if (reg.type === 'BREAKOUT_DOWN') { drift = -0.0024; vol = 0.0056; }
      else if (reg.type === 'PULLBACK_UP') { drift = 0.0013; vol = 0.0045; }
      else if (reg.type === 'PULLBACK_DN') { drift = -0.0013; vol = 0.0045; }
      else if (reg.type === 'SQUEEZE') { drift = 0.0002; vol = 0.0024; }
      else if (reg.type === 'CHOP_SHAKEOUT') { drift = Math.sin(this.elapsed * 1.4) * 0.0020; vol = 0.0058; }
      else { drift = Math.sin(this.elapsed * 0.75) * 0.0011; vol = 0.0040; } // RANGE
    }

    if (mutFx.bullBias) drift += mutFx.bullBias;
    if (mutFx.volMult) vol *= mutFx.volMult;
    if (this.yoloMarket > 0) {
      vol *= 1.85;
      this.yoloMarket = Math.max(0, this.yoloMarket - dt);
    }

    // Active School Pattern shaping
    if (this.activePattern) {
      this.activePattern.age += dt;
      const pProg = this.activePattern.age / this.activePattern.totalSec;
      if (this.activePattern.id === 'vcp' || this.activePattern.id === 'bb_squeeze') {
        if (pProg < 0.55) { vol *= 0.45; drift *= 0.2; }
        else { drift += this.activePattern.idealDir * 0.0034; vol *= 1.25; }
      } else if (this.activePattern.id === 'ema_pullback') {
        if (pProg < 0.4) drift += -this.activePattern.idealDir * 0.0022;
        else drift += this.activePattern.idealDir * 0.0032;
      } else if (this.activePattern.id === 'pinbar_trap') {
        if (pProg < 0.3) drift += -this.activePattern.idealDir * 0.0042;
        else drift += this.activePattern.idealDir * 0.0038;
      } else if (this.activePattern.id === 'rsi_div') {
        if (pProg < 0.35) drift += -this.activePattern.idealDir * 0.0015;
        else drift += this.activePattern.idealDir * 0.0032;
      }
      if (this.activePattern.age >= this.activePattern.totalSec) {
        this.activePattern = null;
      }
    }

    // Breaking News triggers
    for (const nw of this.news) {
      if (!nw.done && this.elapsed >= nw.time) {
        nw.done = true;
        this.impulses.push({ dir: nw.dir, mag: nw.mag, age: 0, maxAge: 4.5 });
        this.broadcastEvent({
          type: 'news',
          tag: nw.tag,
          text: nw.text,
          dir: nw.dir
        });
      }
    }

    // Random mutator scam wick
    if (mutFx.wickChance && this.elapsed - this.lastRandomWickAt >= 12 && Math.random() < mutFx.wickChance) {
      this.lastRandomWickAt = this.elapsed;
      const d = Math.random() < 0.5 ? 1 : -1;
      this.shocks.push({ kind: 'wick', dir: d, amp: 0.028, age: 0, peakDur: 0.35, holdDur: 0.75, snapDur: 1.4 });
      this.broadcastEvent({ type: 'wick', dir: d, size: 0.028, side: 'market' });
    }

    // Jinx effect on either player
    for (let i = 0; i < 2; i++) {
      const tr = this.slots[i].trader;
      if (tr.jinx && tr.jinx.time > 0) {
        tr.jinx.time = Math.max(0, tr.jinx.time - dt);
        if (!tr.jinx.flipped) {
          const antiDir = -(tr.jinx.lockedDir || 1);
          drift += antiDir * 0.0028;
        }
        if (tr.jinx.time <= 0) {
          tr.jinx = null;
          this.broadcastEvent(slotIdx => ({
            type: 'skillEnd',
            side: slotIdx === i ? 'opp' : 'player',
            id: 'jinx'
          }));
        }
      }
    }

    // Impulses
    let impulseDelta = 0;
    for (let k = this.impulses.length - 1; k >= 0; k--) {
      const imp = this.impulses[k];
      imp.age += dt;
      const decay = Math.max(0, 1 - imp.age / imp.maxAge);
      impulseDelta += imp.dir * (imp.mag / (imp.maxAge / dt)) * (0.4 + 1.2 * decay);
      if (imp.age >= imp.maxAge) this.impulses.splice(k, 1);
    }

    // Shocks (Wicks)
    let shockDelta = 0;
    for (let k = this.shocks.length - 1; k >= 0; k--) {
      const sh = this.shocks[k];
      sh.age += dt;
      if (sh.age <= sh.peakDur) {
        shockDelta += sh.dir * (sh.amp / Math.max(1, sh.peakDur / dt));
      } else if (sh.age > sh.holdDur && sh.age <= sh.snapDur) {
        shockDelta -= sh.dir * (sh.amp * 0.88 / Math.max(1, (sh.snapDur - sh.holdDur) / dt));
      }
      if (sh.age >= sh.snapDur) this.shocks.splice(k, 1);
    }

    // Mean reversion + volatility clustering + per-candle pullback bias
    const meanRev = (100 - this.price) * 0.00018;
    const randG = ((Math.random() + Math.random() + Math.random()) / 1.5 - 1); // approx bell
    this.volCluster = Math.max(0.75, Math.min(1.55, this.volCluster * 0.92 + (0.8 + Math.abs(randG) * 0.7) * 0.08));

    const noise = randG * vol * this.volCluster * 1.45;
    const totalPct = drift + this.candleBias + meanRev + impulseDelta + shockDelta + noise;
    this.price = +Math.max(25, Math.min(260, this.price * (1 + totalPct))).toFixed(2);

    // Update current candle
    this.curCandle.c = this.price;
    if (this.price > this.curCandle.h) this.curCandle.h = this.price;
    if (this.price < this.curCandle.l) this.curCandle.l = this.price;
    this.curCandle.v += Math.round(4 + Math.abs(totalPct) * 1800);

    // Close candle every 11 ticks (~3.52s)
    let closedCandle = null;
    if (this.candleTicks >= 11) {
      closedCandle = { ...this.curCandle };
      this.candles.push(closedCandle);
      if (this.candles.length > 360) this.candles.shift();

      // Record equity curve point for both players
      const eq0 = Math.round(this.equity(this.slots[0].trader));
      const eq1 = Math.round(this.equity(this.slots[1].trader));
      const r0 = this.roi(this.slots[0].trader);
      const r1 = this.roi(this.slots[1].trader);
      this.slots[0].equityCurve.push({ day: closedCandle.day, playerEq: eq0, oppEq: eq1, playerRoi: r0, oppRoi: r1 });
      this.slots[1].equityCurve.push({ day: closedCandle.day, playerEq: eq1, oppEq: eq0, playerRoi: r1, oppRoi: r0 });

      this.dayCounter++;
      this.candleTicks = 0;
      this.curCandle = { o: this.price, h: this.price, l: this.price, c: this.price, v: 14, day: this.dayCounter };

      // Refresh per-candle bias (~35% counter-trend pullback probability!)
      const trendSign = drift >= 0 ? 1 : -1;
      const isPullbackCandle = Math.random() < 0.36;
      this.candleBias = isPullbackCandle
        ? -trendSign * (0.0014 + Math.random() * 0.0018)
        : trendSign * (0.0005 + Math.random() * 0.0011);
    }

    // 3. Update both traders' SP, cooldowns, timers, rewind history, and liquidations
    const spRate = (mutFx.spMult || 1) * 4.5 * dt;
    let roundWinnerSlot = null;
    let roundEndReason = null;

    for (let i = 0; i < 2; i++) {
      const tr = this.slots[i].trader;
      tr.sp = Math.min(100, tr.sp + spRate);

      for (const k of Object.keys(tr.cds)) {
        tr.cds[k] = Math.max(0, tr.cds[k] - dt);
        if (tr.cds[k] <= 0) delete tr.cds[k];
      }
      for (const k of Object.keys(tr.activeTimers)) {
        tr.activeTimers[k] = Math.max(0, tr.activeTimers[k] - dt);
        if (tr.activeTimers[k] <= 0) delete tr.activeTimers[k];
      }

      if (tr.fog > 0) {
        tr.fog = Math.max(0, tr.fog - dt);
        if (tr.fog <= 0) {
          this.broadcastEvent(slotIdx => ({
            type: 'skillEnd',
            side: slotIdx === i ? 'opp' : 'player',
            id: 'fog'
          }));
        }
      }
      if (tr.pressure > 0) tr.pressure = Math.max(0, tr.pressure - dt);
      if (tr.yolo > 0) tr.yolo = Math.max(0, tr.yolo - dt);
      if (tr.kaioken > 0) tr.kaioken = Math.max(0, tr.kaioken - dt);
      if (tr.rescueShield > 0) tr.rescueShield = Math.max(0, tr.rescueShield - dt);

      if (tr.freeze && tr.freeze.time > 0) {
        tr.freeze.time = Math.max(0, tr.freeze.time - dt);
        if (tr.freeze.time <= 0) {
          tr.freeze = null;
          this.broadcastEvent(slotIdx => ({
            type: 'skillEnd',
            side: slotIdx === i ? 'opp' : 'player',
            id: 'freeze'
          }));
        }
      }

      // Peak mult tracking
      const eff = this.effectiveMult(tr);
      if (eff > tr.peakMult) tr.peakMult = eff;

      // Rewind snapshot history (keep last ~5 seconds)
      tr.history.push({
        t: this.elapsed,
        cash: tr.cash,
        pos: tr.pos ? { ...tr.pos } : null,
        streak: tr.streak
      });
      while (tr.history.length > 18) tr.history.shift();

      // Check liquidation
      if (tr.pos && tr.kaioken <= 0 && tr.rescueShield <= 0) {
        const eq = this.equity(tr);
        const floor = this.liqFloor(tr);
        if (eq <= floor) {
          const survived = this._handleLiquidation(i);
          if (!survived && roundWinnerSlot === null) {
            roundWinnerSlot = 1 - i;
            roundEndReason = '💥 爆倉清零！提早分出勝負！';
          }
        }
      }
    }

    // 4. Send tick to both players
    const phase = this.currentPhase();
    for (let i = 0; i < 2; i++) {
      this.sendTo(i, {
        type: 'tick',
        tick: {
          elapsed: this.elapsed,
          duration: this.duration,
          price: this.price,
          curCandle: this.curCandle,
          closedCandle,
          phase,
          multTier: this.multTier,
          escalationMult: this.escalationMult,
          tierProgress: this.tierProgress,
          self: this._serializeTrader(this.slots[i].trader),
          opp: this._serializeTrader(this.slots[1 - i].trader),
          patternActive: this.activePattern ? {
            id: this.activePattern.id,
            school: this.activePattern.school,
            name: this.activePattern.name,
            icon: this.activePattern.icon,
            idealDir: this.activePattern.idealDir
          } : null
        }
      });
    }

    // 5. Check round end (KO or Time Up)
    if (roundWinnerSlot !== null) {
      this._finishRound(roundWinnerSlot, roundEndReason);
    } else if (this.elapsed >= this.duration) {
      // Force settle open positions at market close for clean PnL
      for (let i = 0; i < 2; i++) {
        if (this.slots[i].trader.pos) {
          this._closePosition(i, true, false);
        }
      }
      const r0 = this.roi(this.slots[0].trader);
      const r1 = this.roi(this.slots[1].trader);
      let wSlot = -1; // draw
      if (r0 > r1 + 0.05) wSlot = 0;
      else if (r1 > r0 + 0.05) wSlot = 1;
      this._finishRound(wSlot, '⏱️ 夠鐘收市 · 計返總回報率分勝負！');
    }
  }

  _fireMidEvent() {
    const ev = MID_EVENTS[Math.floor(Math.random() * MID_EVENTS.length)];
    if (ev.kind === 'impulse') {
      this.impulses.push({ dir: ev.dir, mag: ev.mag, age: 0, maxAge: 4.5 });
    } else if (ev.kind === 'whipsaw') {
      const d = Math.random() < 0.5 ? 1 : -1;
      this.impulses.push({ dir: d, mag: 0.026, age: 0, maxAge: 2.2 });
      this.shocks.push({ kind: 'wick', dir: -d, amp: 0.024, age: 0, peakDur: 0.4, holdDur: 0.9, snapDur: 1.5 });
    } else if (ev.kind === 'wick') {
      const d = Math.random() < 0.5 ? 1 : -1;
      this.shocks.push({ kind: 'wick', dir: d, amp: 0.030, age: 0, peakDur: 0.35, holdDur: 0.85, snapDur: 1.5 });
    } else if (ev.kind === 'broker') {
      const d = Math.random() < 0.5 ? 1 : -1;
      this.impulses.push({ dir: d, mag: 0.022, age: 0, maxAge: 3.0 });
    } else if (ev.kind === 'whale_sp') {
      this.impulses.push({ dir: 1, mag: 0.028, age: 0, maxAge: 4.0 });
      this.slots[0].trader.sp = Math.min(100, this.slots[0].trader.sp + 15);
      this.slots[1].trader.sp = Math.min(100, this.slots[1].trader.sp + 15);
    }
    this.broadcastEvent({
      type: 'midEvent',
      id: ev.id,
      icon: ev.icon,
      name: ev.name,
      text: ev.text,
      dir: ev.dir
    });
  }

  _handleLiquidation(slotIdx) {
    const slot = this.slots[slotIdx];
    const tr = slot.trader;
    const lostPos = tr.pos;

    if (lostPos) {
      this._recordTrade(slotIdx, lostPos, -lostPos.margin, -100, true);
    }

    tr.pos = null;
    tr.streak = 0;
    tr.liquidated = true;
    slot.seriesLiquidated = true;

    if (tr.rescuesLeft > 0) {
      tr.rescuesLeft = 0;
      tr.rescueShield = 3.5;
      tr.cash = Math.max(tr.cash, Math.round(START_CASH * 0.45));
      this.broadcastEvent(i => ({
        type: 'rescue',
        side: i === slotIdx ? 'player' : 'opp',
        message: i === slotIdx
          ? '🛡️ 老豆緊急泵水！保底復活，3.5 秒無敵護盾，唔好再爆呀！'
          : `🛡️ 對手 ${slot.name} 觸發老豆泵水復活！仲未收皮！`
      }));
      return true;
    }

    tr.cash = Math.max(0, Math.min(tr.cash, BASE_LIQ_FLOOR - 10000));
    this.broadcastEvent(i => ({
      type: 'liq',
      side: i === slotIdx ? 'player' : 'opp',
      message: i === slotIdx
        ? '💥 爆倉收皮！天台風好大呀！'
        : `💥 對手 ${slot.name} 爆倉收皮！直接 KO！`
    }));
    return false;
  }

  _recordTrade(slotIdx, pos, pnl, pct, isLiq) {
    const slot = this.slots[slotIdx];
    const tr = slot.trader;
    tr.trades++;
    slot.seriesTrades++;
    slot.levSum += pos.baseLev;

    if (pnl > 0) {
      tr.wins++;
      slot.seriesWins++;
      if (pnl > tr.maxProfit) tr.maxProfit = pnl;
      if (pnl > slot.seriesMaxProfit) slot.seriesMaxProfit = pnl;
      if (pct > tr.maxPct) tr.maxPct = pct;
      if (pct > slot.seriesMaxPct) slot.seriesMaxPct = pct;
    } else {
      tr.losses++;
      slot.seriesLosses++;
    }

    if (pos.emaDirAtEntry !== 0 && pos.emaDirAtEntry === pos.dir) {
      slot.alignedTrades++;
    }

    slot.tradeSeq++;
    slot.tradeLog.push({
      id: slot.tradeSeq,
      dir: pos.dir,
      entryDay: pos.entryDay,
      exitDay: this.dayCounter,
      entryPrice: +pos.entry.toFixed(2),
      exitPrice: +this.price.toFixed(2),
      lev: pos.baseLev,
      pnl: Math.round(pnl),
      pct: +pct.toFixed(1),
      emaDirAtEntry: pos.emaDirAtEntry,
      rsiAtEntry: pos.rsiAtEntry,
      bbPosAtEntry: pos.bbPosAtEntry,
      patternId: pos.patternId || null,
      heldSec: +Math.max(0.3, this.elapsed - pos.openAt).toFixed(1),
      isLiq: !!isLiq
    });
  }

  /* -------------------- PLAYER ACTIONS (Server Validated) -------------------- */
  handleAction(playerId, action) {
    if (!this.running || this.finished || this.pausedForDisconnect) return;
    if (!action || typeof action !== 'object') return;
    const idx = this.slotIndexByPlayerId(playerId);
    if (idx < 0) return;
    const tr = this.slots[idx].trader;

    const type = String(action.type || '');

    if (type === 'mash') {
      if (tr.freeze && tr.freeze.time > 0) {
        tr.freeze.taps = (tr.freeze.taps || 0) + 1;
        if (tr.freeze.taps >= tr.freeze.need) {
          tr.freeze = null;
          this.broadcastEvent(i => ({
            type: 'skillEnd',
            side: i === idx ? 'opp' : 'player',
            id: 'freeze',
            unfrozenByMash: true
          }));
        }
      }
      return;
    }

    if (type === 'lev') {
      const lev = parseInt(action.lev, 10);
      if ([10, 25, 50, 100].includes(lev)) {
        tr.lev = lev;
        if (lev > tr.bestBaseLev) tr.bestBaseLev = lev;
        if (lev > this.slots[idx].seriesBestLev) this.slots[idx].seriesBestLev = lev;
      }
      return;
    }

    if (type === 'skill') {
      this._castSkill(idx, String(action.skillId || ''));
      return;
    }

    // Order actions blocked while frozen
    if (tr.freeze && tr.freeze.time > 0) {
      this.sendTo(idx, {
        type: 'event',
        event: { type: 'orderResult', ok: false, message: '📡 券商死機 404！快啲狂拍路由器解鎖！' }
      });
      return;
    }

    if (type === 'long') {
      if (tr.pos && tr.pos.dir === -1) this._closePosition(idx, false, false);
      if (!tr.pos) this._openPosition(idx, 1);
    } else if (type === 'short') {
      if (tr.pos && tr.pos.dir === 1) this._closePosition(idx, false, false);
      if (!tr.pos) this._openPosition(idx, -1);
    } else if (type === 'close') {
      if (tr.pos) this._closePosition(idx, false, false);
    } else if (type === 'reverse') {
      if (tr.pos) {
        const nextDir = -tr.pos.dir;
        this._closePosition(idx, false, false);
        this._openPosition(idx, nextDir);
      }
    }
  }

  _openPosition(idx, dir) {
    const tr = this.slots[idx].trader;
    if (tr.pos || tr.cash <= 5000) return;

    const margin = Math.round(tr.cash * 0.92);
    const notional = margin * tr.lev;
    const fee = this._tradeFee(tr, margin, notional);
    const actualMargin = Math.max(1000, margin - fee);
    tr.cash = Math.max(0, tr.cash - margin);

    const closes = this.candles.slice(-24).map(c => c.c).concat(this.price);
    const ema5 = calcEMA(closes, 5);
    const ema18 = calcEMA(closes, 18);
    const emaDirAtEntry = Math.abs(ema5 - ema18) < 0.05 ? 0 : (ema5 > ema18 ? 1 : -1);
    const rsiAtEntry = calcRSI(closes, 10);
    const bbPosAtEntry = calcBBPos(closes, 12, 2);

    tr.pos = {
      dir,
      entry: this.price,
      margin: actualMargin,
      baseLev: tr.lev,
      openAt: this.elapsed,
      entryDay: this.dayCounter,
      emaDirAtEntry,
      rsiAtEntry,
      bbPosAtEntry,
      patternId: this.activePattern ? this.activePattern.id : null
    };

    if (tr.lev > tr.bestBaseLev) tr.bestBaseLev = tr.lev;
    if (tr.lev > this.slots[idx].seriesBestLev) this.slots[idx].seriesBestLev = tr.lev;

    // Jinx counterplay: reversing direction breaks the jinx!
    if (tr.jinx && tr.jinx.time > 0 && dir !== tr.jinx.lockedDir) {
      tr.jinx.flipped = true;
      tr.jinx.time = 0;
      this.sendTo(idx, {
        type: 'event',
        event: { type: 'comment', text: '🔄 靚仔反手！成功破解對家「財演點燈」！' }
      });
    }

    this.sendTo(idx, {
      type: 'event',
      event: {
        type: 'orderResult',
        ok: true,
        action: dir > 0 ? 'long' : 'short',
        price: this.price,
        lev: tr.lev
      }
    });
  }

  _closePosition(idx, silent = false) {
    const tr = this.slots[idx].trader;
    if (!tr.pos) return;
    const pos = tr.pos;
    const pnl = this.floatPnL(tr);
    const pct = (pnl / Math.max(1, pos.margin)) * 100;
    tr.cash = Math.max(0, tr.cash + pos.margin + pnl);
    tr.pos = null;

    if (pnl > 0) {
      tr.streak++;
      if (tr.streak > tr.maxStreak) tr.maxStreak = tr.streak;
      if (tr.streak > this.slots[idx].seriesMaxStreak) this.slots[idx].seriesMaxStreak = tr.streak;
      tr.sp = Math.min(100, tr.sp + (pct >= 18 ? 14 : 8));
    } else {
      tr.streak = 0;
      tr.sp = Math.min(100, tr.sp + 4);
    }

    this._recordTrade(idx, pos, pnl, pct, false);

    if (!silent) {
      this.sendTo(idx, {
        type: 'event',
        event: {
          type: 'orderResult',
          ok: true,
          action: 'close',
          pnl: Math.round(pnl),
          pct: +pct.toFixed(1),
          streak: tr.streak
        }
      });
    }
  }

  _castSkill(idx, skillId) {
    const slot = this.slots[idx];
    const oppSlot = this.slots[1 - idx];
    const tr = slot.trader;
    const opp = oppSlot.trader;
    const sk = SKILLS[skillId];

    if (!sk || !slot.skills.includes(skillId)) return;
    if (tr.sp < sk.cost) return;
    if ((tr.cds[skillId] || 0) > 0) return;

    tr.sp = Math.max(0, tr.sp - sk.cost);
    tr.cds[skillId] = sk.cd;
    if (sk.dur > 0) tr.activeTimers[skillId] = sk.dur;
    tr.skillsUsed++;
    slot.seriesSkillsUsed++;

    // Apply authoritative skill effect
    if (skillId === 'jinx') {
      const lockedDir = opp.pos ? opp.pos.dir : 1;
      opp.jinx = { time: sk.dur, lockedDir, flipped: false };
    } else if (skillId === 'freeze') {
      opp.freeze = { time: sk.dur, taps: 0, need: 4 };
    } else if (skillId === 'insider') {
      const nextNews = this.news.find(n => !n.done);
      const intelText = nextNews
        ? `💬 VIP 內幕料：約 ${Math.max(1, Math.round(nextNews.time - this.elapsed))} 秒後【${nextNews.tag}】${nextNews.dir > 0 ? '▲ 利好急升' : '▼ 利淡急插'}！`
        : '💬 VIP 內幕料：尾市仲有最後一浪大波幅，睇緊位食糊！';
      this.sendTo(idx, {
        type: 'event',
        event: { type: 'comment', text: intelText, isIntel: true }
      });
      this.sendTo(1 - idx, {
        type: 'event',
        event: { type: 'spamAd', ms: 4200 }
      });
    } else if (skillId === 'fog') {
      opp.fog = 3.0; // Exact 3.0s fog
    } else if (skillId === 'wick') {
      const d = opp.pos ? -opp.pos.dir : (Math.random() < 0.5 ? -1 : 1);
      this.shocks.push({ kind: 'wick', dir: d, amp: 0.032, age: 0, peakDur: 0.35, holdDur: 0.85, snapDur: 1.5 });
      this.broadcastEvent({ type: 'wick', dir: d, size: 0.032, side: 'skill' });
    } else if (skillId === 'print') {
      this.impulses.push({ dir: 1, mag: 0.038, age: 0, maxAge: 3.5 });
    } else if (skillId === 'rewind') {
      const targetT = this.elapsed - 4.0;
      let snap = tr.history[0];
      for (const h of tr.history) {
        if (h.t <= targetT) snap = h;
      }
      if (snap) {
        tr.cash = snap.cash;
        tr.pos = snap.pos ? { ...snap.pos } : null;
        tr.streak = snap.streak;
      }
    } else if (skillId === 'yolo') {
      tr.yolo = sk.dur;
      this.yoloMarket = Math.max(this.yoloMarket, sk.dur);
    } else if (skillId === 'pressure') {
      opp.pressure = sk.dur;
    } else if (skillId === 'kaioken') {
      tr.kaioken = sk.dur;
    }

    // Broadcast skill cast & hit events
    this.broadcastEvent(i => ({
      type: 'skill',
      side: i === idx ? 'player' : 'opp',
      id: sk.id,
      icon: sk.icon,
      name: sk.name,
      quote: sk.quote,
      casterName: slot.name
    }));
  }

  /* -------------------- DISCONNECT / RECONNECT (20s GRACE) -------------------- */
  handleDisconnect(playerId) {
    if (this.finished) return;
    const idx = this.slotIndexByPlayerId(playerId);
    if (idx < 0) return;
    const slot = this.slots[idx];
    slot.connected = false;
    slot.ws = null;

    // If BOTH players disconnected, clean up after grace
    this.pausedForDisconnect = true;
    clearInterval(this.tickTimer);

    slot.graceRemaining = RECONNECT_GRACE_SEC;
    this.sendTo(1 - idx, {
      type: 'event',
      event: {
        type: 'reconnect',
        side: 'opp',
        graceSec: RECONNECT_GRACE_SEC,
        remainingSec: slot.graceRemaining,
        message: `對手斷線，等待重連 ${slot.graceRemaining}s...`
      }
    });

    clearInterval(slot.graceTimer);
    slot.graceTimer = setInterval(() => {
      if (this.finished || slot.connected) {
        clearInterval(slot.graceTimer);
        return;
      }
      slot.graceRemaining--;
      if (slot.graceRemaining > 0) {
        this.sendTo(1 - idx, {
          type: 'event',
          event: {
            type: 'reconnect',
            side: 'opp',
            graceSec: RECONNECT_GRACE_SEC,
            remainingSec: slot.graceRemaining,
            message: `對手斷線，等待重連 ${slot.graceRemaining}s...`
          }
        });
      } else {
        clearInterval(slot.graceTimer);
        this.forfeitMatch(idx, '對手斷線超時（20秒）自動判負！');
      }
    }, 1000);
  }

  handleReconnect(playerId, ws) {
    if (this.finished) return false;
    const idx = this.slotIndexByPlayerId(playerId);
    if (idx < 0) return false;
    const slot = this.slots[idx];

    clearInterval(slot.graceTimer);
    slot.graceTimer = null;
    slot.graceRemaining = 0;
    slot.connected = true;
    slot.ws = ws;

    // Restore full state to reconnected player
    this.sendTo(idx, this._buildMatchPayload(idx, 'match_restore'));

    // Notify opponent
    this.sendTo(1 - idx, {
      type: 'event',
      event: {
        type: 'reconnected',
        side: 'opp',
        message: '對手已重新連線！激戰繼續！'
      }
    });

    // Resume if both players connected
    if (this.slots[0].connected && this.slots[1].connected) {
      this.pausedForDisconnect = false;
      if (this.running && !this.intermission) {
        clearInterval(this.tickTimer);
        this.tickTimer = setInterval(() => this.tick(), TICK_MS);
      }
    }
    return true;
  }

  handleVoluntaryExit(playerId) {
    if (this.finished) return;
    const idx = this.slotIndexByPlayerId(playerId);
    if (idx < 0) return;
    this.forfeitMatch(idx, '對手主動認輸離場！');
  }

  forfeitMatch(forfeiterIdx, reason) {
    if (this.finished) return;
    const winnerIdx = 1 - forfeiterIdx;
    this.wins[winnerIdx] = this.maxWins;
    this._finishSeries(winnerIdx, reason, forfeiterIdx);
  }

  /* -------------------- ROUND & SERIES FINISH -------------------- */
  _finishRound(winnerIdx, reason) {
    this.running = false;
    clearInterval(this.tickTimer);

    if (winnerIdx === 0) this.wins[0]++;
    else if (winnerIdx === 1) this.wins[1]++;

    const r0 = this.roi(this.slots[0].trader);
    const r1 = this.roi(this.slots[1].trader);
    this.roundsHistory.push({ round: this.round, winnerIdx, r0, r1, reason });

    const seriesOver =
      this.wins[0] >= this.maxWins ||
      this.wins[1] >= this.maxWins ||
      this.round >= (this.seriesMode === 'bo3' ? 3 : 1);

    if (seriesOver) {
      let sWinner = -1;
      if (this.wins[0] > this.wins[1]) sWinner = 0;
      else if (this.wins[1] > this.wins[0]) sWinner = 1;
      else if (r0 > r1 + 0.05) sWinner = 0;
      else if (r1 > r0 + 0.05) sWinner = 1;
      this._finishSeries(sWinner, reason, -1);
      return;
    }

    // BO3 Intermission -> Next Round
    this.intermission = true;
    const finishedRound = this.round;
    this.round++;

    for (let i = 0; i < 2; i++) {
      const wLabel = winnerIdx === -1 ? 'draw' : (winnerIdx === i ? 'player' : 'opp');
      this.sendTo(i, {
        type: 'event',
        event: {
          type: 'roundEnd',
          round: finishedRound,
          nextRound: this.round,
          winner: wLabel,
          reason,
          playerWins: this.wins[i],
          oppWins: this.wins[1 - i],
          selfRoi: i === 0 ? r0 : r1,
          oppRoi: i === 0 ? r1 : r0,
          nextRoundInSec: INTERMISSION_SEC
        }
      });
    }

    this.intermissionTimer = setTimeout(() => {
      if (!this.finished && this.intermission) {
        this.startRound();
      }
    }, INTERMISSION_SEC * 1000);
  }

  handleNextRoundReady(playerId) {
    if (!this.intermission || this.finished) return;
    const idx = this.slotIndexByPlayerId(playerId);
    if (idx < 0) return;
    this.nextRoundReady[idx] = true;
    if (this.nextRoundReady[0] && this.nextRoundReady[1]) {
      clearTimeout(this.intermissionTimer);
      this.startRound();
    }
  }

  _calcDiscipline(slot) {
    let score = 68;
    if (!slot.seriesLiquidated) score += 14;
    else score -= 28;
    const winRate = slot.seriesTrades > 0 ? slot.seriesWins / slot.seriesTrades : 0.5;
    if (winRate >= 0.5) score += 8;
    const alignRatio = slot.seriesTrades > 0 ? slot.alignedTrades / slot.seriesTrades : 0.5;
    score += Math.round(alignRatio * 10);
    const avgLev = slot.seriesTrades > 0 ? slot.levSum / slot.seriesTrades : 10;
    if (avgLev <= 35 && slot.seriesTrades <= 22) score += 5;
    return Math.max(0, Math.min(100, score));
  }

  _finishSeries(winnerIdx, reason, forfeiterIdx = -1) {
    if (this.finished) return;
    this.finished = true;
    this.running = false;
    this.intermission = false;
    clearInterval(this.tickTimer);
    clearTimeout(this.intermissionTimer);
    for (const s of this.slots) {
      clearInterval(s.graceTimer);
    }

    const isBo3 = this.seriesMode === 'bo3';
    const isSweep = isBo3 && ((this.wins[0] === 2 && this.wins[1] === 0) || (this.wins[1] === 2 && this.wins[0] === 0));
    const isReverseSweep = isBo3 && this.roundsHistory.length === 3 &&
      this.roundsHistory[0].winnerIdx !== -1 &&
      this.roundsHistory[0].winnerIdx !== winnerIdx &&
      winnerIdx !== -1;

    const prof0 = getOrCreateProfile(this.slots[0].playerId, this.slots[0].name);
    const prof1 = getOrCreateProfile(this.slots[1].playerId, this.slots[1].name);
    const profs = [prof0, prof1];
    const discScores = [this._calcDiscipline(this.slots[0]), this._calcDiscipline(this.slots[1])];

    const rankResults = [null, null];
    if (this.ranked) {
      // Snapshot pre-match marks so both Elo calculations use pre-match ratings
      const snap0 = { ...prof0 };
      const snap1 = { ...prof1 };
      const snaps = [snap0, snap1];
      for (let i = 0; i < 2; i++) {
        const outcome = winnerIdx === -1 ? 0.5 : (winnerIdx === i ? 1 : 0);
        rankResults[i] = computeRankedDelta(profs[i], snaps[1 - i], {
          outcome,
          isBo3,
          isSweep: isSweep && winnerIdx === i,
          liquidated: this.slots[i].seriesLiquidated,
          disciplineScore: discScores[i],
          forfeited: forfeiterIdx === i
        });
      }
      saveRankingsAtomic();
    } else {
      for (let i = 0; i < 2; i++) {
        if (winnerIdx === i) profs[i].casualWins = (profs[i].casualWins || 0) + 1;
        else if (winnerIdx === 1 - i) profs[i].casualLosses = (profs[i].casualLosses || 0) + 1;
      }
      saveRankingsAtomic();
    }

    const fullCandles = this.curCandle ? [...this.candles, { ...this.curCandle }] : [...this.candles];

    for (let i = 0; i < 2; i++) {
      const selfSlot = this.slots[i];
      const oppSlot = this.slots[1 - i];
      const selfTr = selfSlot.trader || this._makeTrader(i);
      const oppTr = oppSlot.trader || this._makeTrader(1 - i);
      const oppTier = getRankTier(profs[1 - i].marks);
      const rr = rankResults[i];
      const winnerLabel = winnerIdx === -1 ? 'draw' : (winnerIdx === i ? 'player' : 'opp');

      const summary = {
        winner: winnerLabel,
        reason,
        seriesScore: `${this.wins[i]}:${this.wins[1 - i]}`,
        isBo3,
        isSweep: isSweep && winnerIdx === i,
        isReverseSweep: isReverseSweep && winnerIdx === i,
        ranked: this.ranked,
        matchMode: this.mode,
        roomCode: this.roomCode,
        rankDelta: rr ? rr.rankDelta : null,
        rankBonus: rr ? rr.rankBonus : [],
        shieldUsed: rr ? rr.shieldUsed : false,
        promoted: rr ? rr.promoted : false,
        oldMarks: rr ? rr.oldMarks : profs[i].marks,
        newMarks: rr ? rr.newMarks : profs[i].marks,
        newTier: rr ? rr.newTier : getRankTier(profs[i].marks),
        selfStats: {
          roi: this.roi(selfTr),
          equity: Math.round(this.equity(selfTr)),
          trades: selfSlot.seriesTrades,
          wins: selfSlot.seriesWins,
          losses: selfSlot.seriesLosses,
          maxProfit: Math.round(selfSlot.seriesMaxProfit),
          maxPct: +selfSlot.seriesMaxPct.toFixed(1),
          peakMult: +Math.max(selfTr.peakMult, selfSlot.seriesPeakMult).toFixed(1),
          maxStreak: selfSlot.seriesMaxStreak,
          bestBaseLev: selfSlot.seriesBestLev,
          skillsUsed: selfSlot.seriesSkillsUsed,
          liquidated: selfSlot.seriesLiquidated,
          disciplineScore: discScores[i]
        },
        oppStats: {
          roi: this.roi(oppTr),
          equity: Math.round(this.equity(oppTr)),
          trades: oppSlot.seriesTrades,
          wins: oppSlot.seriesWins,
          losses: oppSlot.seriesLosses,
          maxProfit: Math.round(oppSlot.seriesMaxProfit),
          maxPct: +oppSlot.seriesMaxPct.toFixed(1),
          peakMult: +Math.max(oppTr.peakMult, oppSlot.seriesPeakMult).toFixed(1),
          maxStreak: oppSlot.seriesMaxStreak,
          bestBaseLev: oppSlot.seriesBestLev,
          skillsUsed: oppSlot.seriesSkillsUsed,
          liquidated: oppSlot.seriesLiquidated,
          disciplineScore: discScores[1 - i]
        },
        oppName: oppSlot.name,
        oppEmoji: oppTier.icon || '⚡',
        tradeLog: selfSlot.tradeLog,
        equityCurve: selfSlot.equityCurve,
        patternLog: this.patternLog,
        candles: fullCandles,
        matchStartDay: WARMUP_DAYS + 1
      };

      this.sendTo(i, {
        type: 'match_finish',
        summary,
        profile: serializeProfile(profs[i])
      });
    }

    // Release match references (keep friend room open for rematch!)
    for (const s of this.slots) {
      if (playerMatchMap.get(s.playerId) === this.id) {
        playerMatchMap.delete(s.playerId);
      }
    }
    activeMatches.delete(this.id);

    // If friend room exists, reset its ready states for rematch
    if (this.roomCode && friendRooms.has(this.roomCode)) {
      const room = friendRooms.get(this.roomCode);
      room.activeMatchId = null;
      for (const m of room.members) {
        m.ready = false;
      }
      broadcastRoomState(room);
    }
  }
}

/* ============================================================================
   6. FRIEND ROOMS & MATCHMAKING QUEUES
   ============================================================================ */
const clients = new Map();     // ws -> { playerId, name, skills, roomCode, queueType }
const friendRooms = new Map(); // roomCode -> { code, hostId, seriesMode, duration, members: [{playerId, name, skills, ready, ws}], activeMatchId }
const randomQueue = [];        // [{ playerId, name, skills, ws, joinedAt }]
const rankedQueue = [];        // [{ playerId, name, skills, marks, ws, joinedAt }]

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let tries = 0; tries < 50; tries++) {
    let code = 'HK';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
    if (!friendRooms.has(code)) return code;
  }
  return `HK${Math.floor(1000 + Math.random() * 9000)}`;
}

function removeFromQueues(playerId) {
  for (let i = randomQueue.length - 1; i >= 0; i--) {
    if (randomQueue[i].playerId === playerId) randomQueue.splice(i, 1);
  }
  for (let i = rankedQueue.length - 1; i >= 0; i--) {
    if (rankedQueue[i].playerId === playerId) rankedQueue.splice(i, 1);
  }
}

function leaveFriendRoom(client) {
  if (!client || !client.roomCode) return;
  const code = client.roomCode;
  const room = friendRooms.get(code);
  client.roomCode = null;
  if (!room) return;
  room.members = room.members.filter(m => m.playerId !== client.playerId);
  if (room.members.length === 0) {
    friendRooms.delete(code);
  } else {
    if (room.hostId === client.playerId) {
      room.hostId = room.members[0].playerId;
    }
    broadcastRoomState(room);
  }
}

function broadcastRoomState(room) {
  const payload = {
    type: 'room_state',
    room: {
      code: room.code,
      hostId: room.hostId,
      seriesMode: room.seriesMode,
      duration: room.duration,
      inMatch: !!room.activeMatchId,
      members: room.members.map(m => {
        const prof = getOrCreateProfile(m.playerId, m.name);
        return {
          playerId: m.playerId,
          name: m.name,
          ready: !!m.ready,
          isHost: m.playerId === room.hostId,
          tier: getRankTier(prof.marks)
        };
      })
    }
  };
  for (const m of room.members) {
    if (m.ws && m.ws.readyState === 1) {
      try { m.ws.send(JSON.stringify(payload)); } catch (_) {}
    }
  }
}

function tryStartRoomMatch(room) {
  if (room.activeMatchId) return;
  if (room.members.length !== 2) return;
  if (!room.members.every(m => m.ready && m.ws && m.ws.readyState === 1)) return;

  const matchId = `m_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  room.activeMatchId = matchId;
  const match = new OnlineMatch({
    id: matchId,
    mode: 'friend',
    roomCode: room.code,
    ranked: false,
    seriesMode: room.seriesMode,
    duration: room.duration,
    players: room.members.map(m => ({
      playerId: m.playerId,
      name: m.name,
      skills: m.skills,
      ws: m.ws
    }))
  });
  match.startRound();
}

function processMatchmakingQueues() {
  // Clean dead sockets
  for (let i = randomQueue.length - 1; i >= 0; i--) {
    if (!randomQueue[i].ws || randomQueue[i].ws.readyState !== 1) randomQueue.splice(i, 1);
  }
  for (let i = rankedQueue.length - 1; i >= 0; i--) {
    if (!rankedQueue[i].ws || rankedQueue[i].ws.readyState !== 1) rankedQueue.splice(i, 1);
  }

  // Random Queue (fast pairing, unranked BO1 90s)
  while (randomQueue.length >= 2) {
    const p1 = randomQueue.shift();
    const p2 = randomQueue.shift();
    if (p1.playerId === p2.playerId) {
      randomQueue.unshift(p2);
      break;
    }
    const c1 = clients.get(p1.ws);
    const c2 = clients.get(p2.ws);
    if (c1) c1.queueType = null;
    if (c2) c2.queueType = null;

    const match = new OnlineMatch({
      id: `rnd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      mode: 'random',
      roomCode: null,
      ranked: false,
      seriesMode: 'bo1',
      duration: p1.duration || DEFAULT_DURATION,
      players: [p1, p2]
    });
    match.startRound();
  }

  // Ranked Queue (BO3 90s/round, widening Elo band over wait time)
  const now = Date.now();
  for (let i = 0; i < rankedQueue.length; i++) {
    const a = rankedQueue[i];
    const waitSecA = (now - a.joinedAt) / 1000;
    const maxDiff = 350 + Math.floor(waitSecA / 3) * 250;
    let bestJ = -1;
    let bestDiff = Infinity;
    for (let j = i + 1; j < rankedQueue.length; j++) {
      const b = rankedQueue[j];
      if (a.playerId === b.playerId) continue;
      const diff = Math.abs((a.marks || START_MARKS) - (b.marks || START_MARKS));
      if (diff <= maxDiff && diff < bestDiff) {
        bestDiff = diff;
        bestJ = j;
      }
    }
    if (bestJ > i) {
      const b = rankedQueue.splice(bestJ, 1)[0];
      rankedQueue.splice(i, 1);
      i--;
      const c1 = clients.get(a.ws);
      const c2 = clients.get(b.ws);
      if (c1) c1.queueType = null;
      if (c2) c2.queueType = null;

      const match = new OnlineMatch({
        id: `rnk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        mode: 'ranked',
        roomCode: null,
        ranked: true,
        seriesMode: 'bo3',
        duration: a.duration || DEFAULT_DURATION,
        players: [a, b]
      });
      match.startRound();
    }
  }
}

setInterval(processMatchmakingQueues, 1000);

/* ============================================================================
   7. HTTP STATIC FILE SERVER + API + WEBSOCKET SERVER (SINGLE PORT)
   ============================================================================ */
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.ico':  'image/x-icon',
  '.zip':  'application/zip'
};

const START_TIME = Date.now();

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(urlObj.pathname);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  const resolveGameHtml = (requestedName) => {
    const names = requestedName ? [requestedName] : ['margin_breaker.html', 'index.html'];
    const roots = Array.from(new Set([GAME_ROOT, __dirname, process.cwd()]));
    for (const dir of roots) {
      for (const name of names) {
        const candidate = path.resolve(dir, name);
        if (candidate.startsWith(dir) && fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()) {
          return candidate;
        }
      }
    }
    return null;
  };

  if (pathname === '/api/health') {
    sendJSON(res, 200, {
      ok: true,
      version: '3.0.0',
      hasGameHtml: !!resolveGameHtml(),
      uptimeSec: Math.round((Date.now() - START_TIME) / 1000),
      onlineCount: clients.size,
      activeMatches: activeMatches.size,
      friendRooms: friendRooms.size,
      randomQueue: randomQueue.length,
      rankedQueue: rankedQueue.length
    });
    return;
  }

  if (pathname === '/api/leaderboard') {
    sendJSON(res, 200, getLeaderboardTop(50));
    return;
  }

  // Static files served from GAME_ROOT or __dirname (supports both nested /server and flat repo layouts)
  const relPath = pathname === '/' ? '/margin_breaker.html' : pathname;
  const baseName = path.basename(relPath);
  const blockedNames = new Set(['server.mjs', 'package.json', 'package-lock.json', 'rankings.json', 'Dockerfile']);
  if (
    relPath.startsWith('/server') ||
    relPath.includes('..') ||
    relPath.startsWith('/.') ||
    blockedNames.has(baseName)
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let absPath = null;
  if (pathname === '/') {
    absPath = resolveGameHtml();
  } else {
    const roots = Array.from(new Set([GAME_ROOT, __dirname, process.cwd()]));
    for (const dir of roots) {
      const candidate = path.resolve(dir, '.' + relPath);
      if (candidate.startsWith(dir) && fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()) {
        absPath = candidate;
        break;
      }
    }
  }

  if (!absPath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found — Make sure margin_breaker.html (or index.html) is uploaded to the repository.');
    return;
  }

  const ext = path.extname(absPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
  });
  fs.createReadStream(absPath).pipe(res);
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (urlObj.pathname === '/ws' || urlObj.pathname === '/') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

function wsSend(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (_) {}
  }
}

wss.on('connection', (ws) => {
  const client = {
    playerId: null,
    name: '中環股友',
    skills: [...DEFAULT_SKILLS],
    roomCode: null,
    queueType: null,
    isAlive: true
  };
  clients.set(ws, client);

  ws.on('pong', () => { client.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type || '');

    if (type === 'ping') {
      wsSend(ws, { type: 'pong', ts: Date.now(), onlineCount: clients.size });
      return;
    }

    if (type === 'hello') {
      client.playerId = sanitizePlayerId(msg.playerId);
      client.name = sanitizeName(msg.name);
      if (Array.isArray(msg.skills) && msg.skills.length) client.skills = msg.skills;
      const prof = getOrCreateProfile(client.playerId, client.name);

      wsSend(ws, {
        type: 'welcome',
        profile: serializeProfile(prof),
        onlineCount: clients.size,
        activeMatches: activeMatches.size
      });

      // Seamless 20s Reconnect Restore!
      const activeMatchId = playerMatchMap.get(client.playerId);
      if (activeMatchId && activeMatches.has(activeMatchId)) {
        const match = activeMatches.get(activeMatchId);
        match.handleReconnect(client.playerId, ws);
      }
      return;
    }

    // Ensure hello was sent (auto-init if needed)
    if (!client.playerId) {
      client.playerId = sanitizePlayerId(msg.playerId);
      client.name = sanitizeName(msg.name);
      getOrCreateProfile(client.playerId, client.name);
    }

    if (type === 'update_profile') {
      if (msg.name) client.name = sanitizeName(msg.name);
      if (Array.isArray(msg.skills) && msg.skills.length) client.skills = msg.skills;
      const prof = getOrCreateProfile(client.playerId, client.name);
      wsSend(ws, { type: 'profile', profile: serializeProfile(prof) });
      if (client.roomCode && friendRooms.has(client.roomCode)) {
        const room = friendRooms.get(client.roomCode);
        const m = room.members.find(x => x.playerId === client.playerId);
        if (m) {
          m.name = client.name;
          m.skills = client.skills;
          broadcastRoomState(room);
        }
      }
      return;
    }

    if (type === 'get_leaderboard') {
      wsSend(ws, { type: 'leaderboard', ...getLeaderboardTop(50) });
      return;
    }

    /* -------- FRIEND ROOM ACTIONS -------- */
    if (type === 'create_room') {
      removeFromQueues(client.playerId);
      leaveFriendRoom(client);
      if (Array.isArray(msg.skills) && msg.skills.length) client.skills = msg.skills;
      const code = generateRoomCode();
      const seriesMode = msg.seriesMode === 'bo1' ? 'bo1' : 'bo3';
      const duration = Math.max(30, Math.min(180, Number(msg.duration) || DEFAULT_DURATION));
      const room = {
        code,
        hostId: client.playerId,
        seriesMode,
        duration,
        activeMatchId: null,
        members: [{
          playerId: client.playerId,
          name: client.name,
          skills: client.skills,
          ready: false,
          ws
        }]
      };
      friendRooms.set(code, room);
      client.roomCode = code;
      broadcastRoomState(room);
      return;
    }

    if (type === 'join_room') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = friendRooms.get(code);
      if (!room) {
        wsSend(ws, { type: 'error', code: 'ROOM_NOT_FOUND', message: `搵唔到房號「${code || '???'}」，請叫朋友開房先！` });
        return;
      }
      if (room.activeMatchId) {
        wsSend(ws, { type: 'error', code: 'ROOM_BUSY', message: '呢間房已經打緊仗喇，等佢哋打完再入啦！' });
        return;
      }
      const existing = room.members.find(m => m.playerId === client.playerId);
      if (!existing && room.members.length >= 2) {
        wsSend(ws, { type: 'error', code: 'ROOM_FULL', message: '呢間房已經滿人（2/2）！' });
        return;
      }
      removeFromQueues(client.playerId);
      if (client.roomCode && client.roomCode !== code) leaveFriendRoom(client);
      if (Array.isArray(msg.skills) && msg.skills.length) client.skills = msg.skills;

      if (existing) {
        existing.ws = ws;
        existing.name = client.name;
        existing.skills = client.skills;
      } else {
        room.members.push({
          playerId: client.playerId,
          name: client.name,
          skills: client.skills,
          ready: false,
          ws
        });
      }
      client.roomCode = code;
      broadcastRoomState(room);
      return;
    }

    if (type === 'room_settings') {
      const room = client.roomCode ? friendRooms.get(client.roomCode) : null;
      if (!room || room.hostId !== client.playerId || room.activeMatchId) return;
      if (msg.seriesMode === 'bo1' || msg.seriesMode === 'bo3') room.seriesMode = msg.seriesMode;
      if (msg.duration) room.duration = Math.max(30, Math.min(180, Number(msg.duration) || DEFAULT_DURATION));
      broadcastRoomState(room);
      return;
    }

    if (type === 'room_ready') {
      const room = client.roomCode ? friendRooms.get(client.roomCode) : null;
      if (!room || room.activeMatchId) return;
      const m = room.members.find(x => x.playerId === client.playerId);
      if (!m) return;
      if (Array.isArray(msg.skills) && msg.skills.length) {
        client.skills = msg.skills;
        m.skills = msg.skills;
      }
      m.ready = typeof msg.ready === 'boolean' ? msg.ready : !m.ready;
      broadcastRoomState(room);
      tryStartRoomMatch(room);
      return;
    }

    if (type === 'leave_room') {
      leaveFriendRoom(client);
      wsSend(ws, { type: 'room_left' });
      return;
    }

    /* -------- QUEUE ACTIONS -------- */
    if (type === 'queue_random') {
      leaveFriendRoom(client);
      removeFromQueues(client.playerId);
      if (Array.isArray(msg.skills) && msg.skills.length) client.skills = msg.skills;
      const duration = Math.max(30, Math.min(180, Number(msg.duration) || DEFAULT_DURATION));
      client.queueType = 'random';
      randomQueue.push({
        playerId: client.playerId,
        name: client.name,
        skills: client.skills,
        duration,
        ws,
        joinedAt: Date.now()
      });
      wsSend(ws, { type: 'queue_status', queued: true, mode: 'random', queueSize: randomQueue.length });
      processMatchmakingQueues();
      return;
    }

    if (type === 'queue_ranked') {
      leaveFriendRoom(client);
      removeFromQueues(client.playerId);
      if (Array.isArray(msg.skills) && msg.skills.length) client.skills = msg.skills;
      const prof = getOrCreateProfile(client.playerId, client.name);
      const duration = Math.max(30, Math.min(180, Number(msg.duration) || DEFAULT_DURATION));
      client.queueType = 'ranked';
      rankedQueue.push({
        playerId: client.playerId,
        name: client.name,
        skills: client.skills,
        marks: prof.marks,
        duration,
        ws,
        joinedAt: Date.now()
      });
      wsSend(ws, { type: 'queue_status', queued: true, mode: 'ranked', queueSize: rankedQueue.length });
      processMatchmakingQueues();
      return;
    }

    if (type === 'leave_queue') {
      removeFromQueues(client.playerId);
      client.queueType = null;
      wsSend(ws, { type: 'queue_status', queued: false, mode: null });
      return;
    }

    /* -------- IN-MATCH ACTIONS -------- */
    if (type === 'action') {
      const matchId = playerMatchMap.get(client.playerId);
      if (!matchId || !activeMatches.has(matchId)) return;
      const match = activeMatches.get(matchId);
      const act = msg.action || {};
      if (act.type === 'exit') {
        match.handleVoluntaryExit(client.playerId);
      } else if (act.type === 'nextRound') {
        match.handleNextRoundReady(client.playerId);
      } else {
        match.handleAction(client.playerId, act);
      }
      return;
    }

    if (type === 'rematch') {
      const room = client.roomCode ? friendRooms.get(client.roomCode) : null;
      if (room && !room.activeMatchId) {
        const m = room.members.find(x => x.playerId === client.playerId);
        if (m) {
          m.ready = true;
          broadcastRoomState(room);
          tryStartRoomMatch(room);
        }
      }
      return;
    }
  });

  ws.on('close', () => {
    const c = clients.get(ws);
    clients.delete(ws);
    if (!c || !c.playerId) return;

    removeFromQueues(c.playerId);

    const activeMatchId = playerMatchMap.get(c.playerId);
    if (activeMatchId && activeMatches.has(activeMatchId)) {
      activeMatches.get(activeMatchId).handleDisconnect(c.playerId);
    } else {
      leaveFriendRoom(c);
    }
  });
});

// Heartbeat sweep every 25s to keep Render/proxy WS connections alive
setInterval(() => {
  for (const [ws, client] of clients.entries()) {
    if (!client.isAlive) {
      try { ws.terminate(); } catch (_) {}
      continue;
    }
    client.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, 25000);

loadRankings();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Margin Breaker v3 Server running on port ${PORT}`);
  console.log(`   HTTP Static + API: http://localhost:${PORT}/`);
  console.log(`   WebSocket Endpoint: ws://localhost:${PORT}/ws`);
});
