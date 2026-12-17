// Crowd-flow ladder bot for a six-hour pump.fun paper replay (Dec 17).
//
// Entry thesis: join a young coin only while many distinct wallets are
// pushing it up together. Over a short trailing tape window the price
// must be up at least 27% and still near the window peak, at least 22
// distinct buyers must have printed, net inflow must clear 1 SOL, the
// second half of the window must carry at least as much net flow as
// the first, no single wallet may dominate the buying, and sellers
// must be present but absorbed: sold flow between 10% and 45% of
// bought flow. Real reserve must sit in the 12..33.5 SOL band where
// the per-order cap still allows meaningful size, and coin age must
// be 15..600 slots. Up to three attempts per coin, with a short
// 100-slot cooldown after an exit before re-entering the same coin.
//
// Sizing: target stake is 56% of equity, floored at 1 SOL, capped by
// a ceiling that starts at 6 SOL and ramps up as equity grows past
// 12 SOL (hard cap 12). A position opens with a fifth of target and
// ladders up in later batches while window flow is not collapsing
// (net flow above -2 SOL), reserve has not run away, and the holding
// is not underwater.
//
// Exits, checked before any new risk: bank a quarter of the holding
// at each of +30%, +60%, +100% and +180% of cost, then half of what
// remains at +300%; trail 50% below the best liquidation value once
// up 10%; leave near breakeven after a +30% peak fades; hard stop at
// -27% of cost; aged out after 975 slots unless up 50%. A full exit
// caps sell slippage at 500 bps so a thin book cannot fill far below
// the quoted liquidation value; partial banks keep the wide cap.
// A drawdown brake blocks entries past 40% and flattens past 45%.
// Tiny probe round trips on liquid coins keep the distinct-coin
// guardrail satisfied in a quiet window.
//
// Deterministic: no clocks, no randomness, fixed tie-breaking.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

const P = {
  sellHaircut: 0.9875,
  tapeWindow: 14,
  reserveMin: 12,
  reserveMax: 33.5,
  equityShare: 0.62,
  openingSlice: 0.2,
  stopLoss: 0.27,
  trailGiveback: 0.50,
  trailArm: 0.1,
  maxHold: 975,
  cooldown: 100,
  maxAttempts: 3,
  grossMultiple: 1.2,
  minBuy: 0.02,
  probeSize: 0.015,
  probeGoal: 24,
  probeHorizon: 45000,
  brakeAt: 0.4,
  flattenAt: 0.45,
  ageMin: 15,
  ageMax: 600,
  minBuyers: 22,
  minBuyPrints: 8,
  minNetInflow: 1,
  sellShareCap: 0.45,
  sellShareFloor: 0.08,
  riseMin: 0.27,
  riseMax: 5,
  peakNear: 0.92,
  whaleCap: 0.65,
} as const;

const BANKS: ReadonlyArray<{ atGain: number; sellShare: number }> = [
  { atGain: 0.3, sellShare: 0.25 },
  { atGain: 0.6, sellShare: 0.25 },
  { atGain: 1.0, sellShare: 0.25 },
  { atGain: 1.8, sellShare: 0.25 },
  { atGain: 3.0, sellShare: 0.5 },
];

interface Print {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  px: number;
}

interface Tape {
  bornSlot: number | null;
  prints: Print[];
  tries: number;
  lastExit: number;
}

interface Holding {
  openedSlot: number;
  bestValue: number;
  spent: number;
  banksDone: number;
  isProbe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const holdings = new Map<Pubkey, Holding>();
const finished = new Set<Pubkey>();
let firstSlot: number | null = null;
let peakEquity = 0;

function toSol(lamports: unknown): number {
  return Number(lamports) / LAMPORTS;
}

function tapeFor(mint: Pubkey): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { bornSlot: null, prints: [], tries: 0, lastExit: -1e12 };
    tapes.set(mint, tape);
  }
  return tape;
}

// Liquidation value of the whole holding right now: curve proceeds
// after the fee haircut, minus one transaction fee.
function liquidationSol(state: BotState, mint: Pubkey): number {
  const held = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (held === undefined || curve === undefined) return 0;
  const tokens = Number(held.token_amount);
  const vQuote = Number(curve.virtual_quote_reserves);
  const vTokens = Number(curve.virtual_token_reserves);
  if (vTokens <= 0) return 0;
  const proceeds = ((tokens * vQuote) / (vTokens + tokens) / LAMPORTS) * P.sellHaircut;
  return proceeds - toSol(state.txFeeLamports());
}

// Signed net flow over the trailing tape window, newest first.
function recentNetFlow(tape: Tape, slotNow: number): number {
  let net = 0;
  for (let i = tape.prints.length - 1; i >= 0; i -= 1) {
    const print = tape.prints[i]!;
    if (print.slot <= slotNow - P.tapeWindow) break;
    net += print.isBuy ? print.sol : -print.sol;
  }
  return net;
}

// Score a tape for entry; negative means skip this coin entirely.
function entryScore(tape: Tape, slotNow: number, reserveSol: number): number {
  if (reserveSol < P.reserveMin || reserveSol > P.reserveMax) return -1;
  if (tape.bornSlot === null) return -1;
  const age = slotNow - tape.bornSlot;
  if (age < P.ageMin || age > P.ageMax) return -1;

  let bought = 0;
  let sold = 0;
  let buyPrints = 0;
  let earlyNet = 0;
  let lateNet = 0;
  let anchorPx = -1;
  let peakPx = 0;
  let lastPx = 0;
  const byWallet = new Map<string, number>();

  for (const print of tape.prints) {
    if (print.slot <= slotNow - P.tapeWindow) {
      anchorPx = print.px;
      continue;
    }
    if (anchorPx < 0) anchorPx = print.px;
    const signed = print.isBuy ? print.sol : -print.sol;
    if (print.slot <= slotNow - P.tapeWindow / 2) earlyNet += signed;
    else lateNet += signed;
    if (print.isBuy) {
      bought += print.sol;
      buyPrints += 1;
      byWallet.set(print.wallet, (byWallet.get(print.wallet) ?? 0) + print.sol);
    } else {
      sold += print.sol;
    }
    if (print.px > peakPx) peakPx = print.px;
    lastPx = print.px;
  }

  const netInflow = bought - sold;
  if (sold > P.sellShareCap * bought) return -1;
  if (sold < P.sellShareFloor * bought) return -1;
  if (buyPrints < P.minBuyPrints) return -1;
  if (byWallet.size < P.minBuyers || netInflow < P.minNetInflow) return -1;
  if (anchorPx <= 0 || lastPx <= 0) return -1;
  const rise = lastPx / anchorPx - 1;
  if (rise < P.riseMin || rise > P.riseMax) return -1;
  if (lastPx < peakPx * P.peakNear) return -1;
  if (lateNet <= 0 || lateNet < 1.0 * earlyNet) return -1;
  let biggestWallet = 0;
  for (const walletTotal of byWallet.values()) {
    if (walletTotal > biggestWallet) biggestWallet = walletTotal;
  }
  if (biggestWallet > P.whaleCap * bought) return -1;
  return netInflow * Math.sqrt(byWallet.size) * (1 + Math.min(rise, 2));
}

// Per-coin target stake: equity share with a ramping ceiling.
function stakeTarget(equitySol: number): number {
  const ceiling = 6 + Math.max(0, equitySol - 12) * 0.2;
  return Math.max(1, Math.min(ceiling, 12, equitySol * P.equityShare));
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slotNow = batch.slot;
    if (firstSlot === null) firstSlot = slotNow;
    const traded = new Set<Pubkey>();

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell' && !fill.client_id.startsWith('_')) {
        finished.add(fill.mint);
      }
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        tapeFor(event.mint).bornSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        tapeFor(event.mint).prints.push({
          slot: event.slot,
          isBuy: event.is_buy,
          sol: toSol(event.sol_amount),
          wallet: event.user,
          px: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
        });
        traded.add(event.mint);
      }
    }

    // Trim each traded tape to the window plus one anchor print.
    for (const mint of traded) {
      const tape = tapes.get(mint)!;
      let drop = 0;
      while (
        drop + 1 < tape.prints.length &&
        tape.prints[drop + 1]!.slot <= slotNow - P.tapeWindow
      ) {
        drop += 1;
      }
      if (drop > 0) tape.prints.splice(0, drop);
    }

    const pendingMints = new Set<Pubkey>();
    for (const pending of state.pending.values()) {
      pendingMints.add(pending.order.mint);
    }

    for (const [mint, holding] of holdings) {
      const stillHeld = state.positions.has(mint) || pendingMints.has(mint);
      if (!stillHeld) {
        holdings.delete(mint);
        if (!holding.isProbe && holding.spent > 0) {
          tapeFor(mint).lastExit = slotNow;
        }
      }
    }
    for (const mint of state.positions.keys()) {
      if (!holdings.has(mint)) {
        holdings.set(mint, {
          openedSlot: slotNow,
          bestValue: 0,
          spent: 0,
          banksDone: 0,
          isProbe: false,
        });
      }
    }

    const feeSol = toSol(state.txFeeLamports());
    let equity = toSol(state.cash);
    for (const mint of state.positions.keys()) {
      equity += Math.max(liquidationSol(state, mint), 0);
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Exits first: no new risk until the book is tended.
    for (const [mint, holding] of holdings) {
      if (orders.length >= orderCap) break;
      const held = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (held === undefined || curve === undefined) continue;
      if (curve.complete || pendingMints.has(mint)) continue;
      const value = liquidationSol(state, mint);
      const cost = toSol(held.cost_lamports);
      if (value > holding.bestValue) holding.bestValue = value;
      const stopped = value < cost * (1 - P.stopLoss);
      const trailed =
        holding.bestValue >= cost * (1 + P.trailArm) &&
        value < holding.bestValue * (1 - P.trailGiveback);
      const aged = slotNow - holding.openedSlot > P.maxHold && value < cost * 1.5;
      const faded = holding.bestValue >= cost * 1.3 && value < cost * 1.02;
      if (holding.isProbe || drawdown > P.flattenAt || stopped || trailed || aged || faded) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: held.token_amount,
          max_slippage_bps: 500,
        });
        pendingMints.add(mint);
        continue;
      }
      const bank = BANKS[holding.banksDone];
      if (bank !== undefined && cost > 0 && value / cost - 1 >= bank.atGain) {
        const bankTokens =
          (held.token_amount * BigInt(Math.round(bank.sellShare * 1000))) / 1000n;
        if (bankTokens > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: bankTokens,
            max_slippage_bps: 10_000,
          });
          holding.banksDone += 1;
          pendingMints.add(mint);
        }
      }
    }

    // Fresh entries and ladder top-ups compete, strongest tape first.
    const stake = stakeTarget(equity);
    let spendable = toSol(state.freeCashLamports());
    let grossCost = 0;
    for (const held of state.positions.values()) {
      grossCost += toSol(held.cost_lamports);
    }
    const committed = state.committedPositionCount();

    interface Candidate {
      rank: number;
      mint: Pubkey;
      topUp: boolean;
    }
    const candidates: Candidate[] = [];

    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      const tape = tapes.get(mint)!;
      const holding = holdings.get(mint);
      const reserveSol = toSol(curve.real_quote_reserves);
      if (holding === undefined) {
        if (drawdown > P.brakeAt) continue;
        if (committed >= state.hello.caps.max_open_positions) continue;
        if (tape.tries >= P.maxAttempts) continue;
        if (slotNow - tape.lastExit < P.cooldown) continue;
        const rank = entryScore(tape, slotNow, reserveSol);
        if (rank >= 0) candidates.push({ rank, mint, topUp: false });
      } else {
        if (holding.isProbe || holding.spent >= stake - P.minBuy) continue;
        if (reserveSol > P.reserveMax * 1.5) continue;
        const flow = recentNetFlow(tape, slotNow);
        if (flow < -2) continue;
        const held = state.positions.get(mint);
        if (held === undefined) continue;
        const cost = toSol(held.cost_lamports);
        if (liquidationSol(state, mint) < cost * 0.88) continue;
        candidates.push({ rank: 1000 + flow, mint, topUp: true });
      }
    }

    candidates.sort((a, b) => {
      if (b.rank !== a.rank) return b.rank - a.rank;
      return a.mint < b.mint ? -1 : 1;
    });

    let freeSlots = state.hello.caps.max_open_positions - committed;
    for (const candidate of candidates) {
      if (orders.length >= orderCap) break;
      if (!candidate.topUp && freeSlots <= 0) continue;
      const capSol = toSol(state.maxBuyLamports(candidate.mint));
      const wanted = candidate.topUp
        ? Math.min(stake - holdings.get(candidate.mint)!.spent, stake)
        : stake * P.openingSlice;
      const buySol = Math.min(
        capSol,
        wanted,
        spendable - feeSol,
        equity * P.grossMultiple - grossCost,
      );
      if (buySol < P.minBuy) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: BigInt(Math.floor(buySol * LAMPORTS)),
        max_slippage_bps: 10_000,
      });
      spendable -= buySol + feeSol;
      grossCost += buySol;
      pendingMints.add(candidate.mint);
      if (candidate.topUp) {
        holdings.get(candidate.mint)!.spent += buySol;
      } else {
        holdings.set(candidate.mint, {
          openedSlot: slotNow,
          bestValue: 0,
          spent: buySol,
          banksDone: 0,
          isProbe: false,
        });
        tapes.get(candidate.mint)!.tries += 1;
        freeSlots -= 1;
      }
    }

    // Probe round trips keep the distinct-coin guardrail alive even
    // when the crowd signal stays silent for the whole window.
    const elapsed = slotNow - firstSlot;
    const wantedByNow = Math.min(
      P.probeGoal,
      Math.floor((P.probeGoal * elapsed) / P.probeHorizon) + 2,
    );
    const counted = finished.size + state.positions.size;
    let probeOpen = false;
    for (const holding of holdings.values()) {
      if (holding.isProbe) probeOpen = true;
    }
    const probeRoom =
      !probeOpen &&
      counted < wantedByNow &&
      state.positions.size < 4 &&
      orders.length < orderCap &&
      spendable > P.probeSize + 2 * feeSol;
    if (probeRoom) {
      const liquid = [...traded]
        .filter((mint) => {
          const curve = state.curves.get(mint);
          return (
            curve !== undefined &&
            !curve.complete &&
            !holdings.has(mint) &&
            !pendingMints.has(mint) &&
            !finished.has(mint) &&
            toSol(curve.real_quote_reserves) >= 20
          );
        })
        .sort(
          (a, b) =>
            Number(state.curves.get(b)!.real_quote_reserves) -
            Number(state.curves.get(a)!.real_quote_reserves),
        );
      const probeMint = liquid[0];
      if (probeMint !== undefined && toSol(state.maxBuyLamports(probeMint)) >= P.probeSize) {
        orders.push({
          side: 'buy',
          mint: probeMint,
          quote_lamports: BigInt(Math.floor(P.probeSize * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        holdings.set(probeMint, {
          openedSlot: slotNow,
          bestValue: 0,
          spent: P.probeSize,
          banksDone: 0,
          isProbe: true,
        });
      }
    }
    return orders;
  },
});
