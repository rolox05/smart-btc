import { randomUUID } from 'node:crypto';
import type {
  ForecastStamp,
  TodaySummary,
  TrackAccuracy,
  TrackCall,
  TrackCallsPage,
  TrackEquityPoint,
  TrackPosition,
  TrackSort,
  TrackReport,
  TrackSpotWallet,
  TrackTradeStats,
  Timeframe,
} from '@smart-btc/shared';
import { TRACK_HORIZONS, markToMarket } from '@smart-btc/shared';
import type { Store } from '../store/store.js';

/**
 * Forecast track record. Three times a day, at random times, the Today reading is taken for each tracked
 * horizon and acted on as a trader would: a long or short futures position, and a spot buy or sell from a
 * virtual wallet. At the horizon each call is closed at the price of that moment and scored, both as a
 * prediction (was the direction right, did the move land in the predicted range) and as a trade (did it
 * still win after paying the slippage on the way in and out).
 */
export const TRACK = {
  /** Slippage paid on every fill, in %: buys fill this much above the mid, sells this much below. */
  slippagePct: 2,
  /** Futures: fixed notional per position, no leverage, so a position can never be liquidated. */
  futuresNotionalUsd: 1_000,
  /** Spot: starting wallet, half in cash and half in BTC at the first call's price. */
  spotStartUsd: 10_000,
  /** Spot: share of the cash spent on a buy, or of the BTC sold on a sell. */
  spotTradeShare: 0.1,
  checksPerDay: 3,
  /** Random check times are at least this far apart. */
  minSlotGapMs: 90 * 60_000,
  /** A check the server missed by more than this (it was off) is skipped, so calls only open at the random times. */
  slotGraceMs: 30 * 60_000,
  /** A close later than this uses the candle at the due time instead of the live price. */
  liveCloseMs: 10 * 60_000,
} as const;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SLOTS_KEY = 'track:slots';
const WALLET_KEY = 'track:spot:start';
const BACKFILL_KEY = 'track:backfill';

export interface TrackDeps {
  store: Store;
  /** The Today reading for a horizon in hours; null when it cannot be built. */
  reading(horizonHours: number): Promise<TodaySummary | null>;
  /** The reading as it would have been at a past moment (ms), from the bars closed by then; for backfills. */
  readingAt?(horizonHours: number, atMs: number): Promise<TodaySummary | null>;
  /** The live price, or null when no feed answers. */
  price(): Promise<number | null>;
  /** The price at a past moment (ms) from stored candles. */
  priceAt(ms: number): Promise<number | null>;
  /** The forecast inputs per bar size the readings use (hourly below a day, daily from a day up). */
  inputs: { timeframe: Timeframe; features: string[] }[];
  log?: (msg: string) => void;
  now?: () => number;
  random?: () => number;
}

interface Slots {
  /** UTC day start (ms). */
  day: number;
  at: number[];
  state: ('pending' | 'done' | 'missed')[];
}

// ───────────────────────── pure pieces (tested) ─────────────────────────

/**
 * Three random times in the UTC day starting at `day`, sorted and at least minSlotGapMs apart. `from` (when the
 * day is first seen after it began, e.g. the server started mid-day) limits the draw to what is left of the day.
 */
export function drawSlots(day: number, random: () => number = Math.random, from = day): number[] {
  const start = Math.max(day, Math.min(from, day + DAY_MS - 1));
  const span = day + DAY_MS - start;
  const gap = Math.min(TRACK.minSlotGapMs, span / (TRACK.checksPerDay + 1));
  for (let attempt = 0; attempt < 200; attempt++) {
    const at = Array.from({ length: TRACK.checksPerDay }, () => start + Math.floor(random() * span)).sort((a, b) => a - b);
    if (at.every((x, i) => i === 0 || x - at[i - 1] >= gap)) return at;
  }
  // Practically unreachable; evenly spread fallback.
  return Array.from({ length: TRACK.checksPerDay }, (_, i) => start + Math.floor(((i + 0.5) / TRACK.checksPerDay) * span));
}

export function stampOf(s: TodaySummary, takenAt: number): ForecastStamp {
  const level = (kind: string) => s.levels.find((l) => l.kind === kind)?.distancePct;
  const scen = (id: string) => s.scenarios.find((x) => x.id === id)?.probability ?? 0;
  return {
    asOf: s.asOf,
    takenAt,
    horizon: s.horizon,
    price: s.price,
    direction: s.direction,
    strength: s.strength,
    pUp: s.pUp,
    basePUp: s.basePUp,
    edge: s.edge,
    confidence: s.confidence,
    agreement: s.agreement,
    skill: s.skill,
    medianPct: s.medianPct,
    q10Pct: level('rangeLow') ?? s.medianPct,
    q90Pct: level('rangeHigh') ?? s.medianPct,
    pRally: scen('bull'),
    pDecline: scen('bear'),
    thresholdPct: s.thresholdPct,
  };
}

/** Fill price for a buy or a sell at the mid, after slippage. */
export const fill = (mid: number, buy: boolean, slippagePct: number) => mid * (1 + ((buy ? 1 : -1) * slippagePct) / 100);

/**
 * The side a call takes: whichever the consensus favours, even when the Today card calls it neutral (within five
 * points of even). The card's label is kept on the call, so near-even calls can be scored apart from real leans.
 */
const sideOf = (f: ForecastStamp): TrackPosition['side'] => (f.pUp > 0.5 ? 'long' : f.pUp < 0.5 ? 'short' : 'none');

const flat = (): TrackPosition => ({ side: 'none', entryFill: null, exitFill: null, notionalUsd: 0, btc: 0, pnlUsd: null, pnlPct: null, win: null });

/** The futures position a reading opens: long on an upward lean, short on a downward one, nothing when neutral. */
export function openFutures(f: ForecastStamp, mid: number, slippagePct: number): TrackPosition {
  const side = sideOf(f);
  if (side === 'none') return flat();
  const entryFill = fill(mid, side === 'long', slippagePct);
  return { ...flat(), side, entryFill, notionalUsd: TRACK.futuresNotionalUsd, btc: TRACK.futuresNotionalUsd / entryFill };
}

/** The spot trade a reading opens from the wallet as it stands: buy with a share of the cash, or sell a share of the BTC. */
export function openSpot(f: ForecastStamp, mid: number, slippagePct: number, wallet: { cashUsd: number; btc: number }): TrackPosition {
  const side = sideOf(f);
  if (side === 'long' && wallet.cashUsd > 1) {
    const entryFill = fill(mid, true, slippagePct);
    const spend = wallet.cashUsd * TRACK.spotTradeShare;
    return { ...flat(), side, entryFill, notionalUsd: spend, btc: spend / entryFill };
  }
  if (side === 'short' && wallet.btc * mid > 1) {
    const entryFill = fill(mid, false, slippagePct);
    const btc = wallet.btc * TRACK.spotTradeShare;
    return { ...flat(), side, entryFill, notionalUsd: btc * entryFill, btc };
  }
  return flat();
}

/** Closes a position at the mid: the opposite fill, with the same slippage. */
export function closePosition(p: TrackPosition, mid: number, slippagePct: number, kind: 'futures' | 'spot'): TrackPosition {
  if (p.side === 'none' || p.entryFill == null) return p;
  const exitFill = fill(mid, p.side === 'short', slippagePct);
  let pnlUsd: number;
  let pnlPct: number;
  if (p.side === 'long') {
    // Futures long or spot buy: the BTC bought is sold back.
    pnlUsd = p.btc * exitFill - p.notionalUsd;
    pnlPct = (exitFill / p.entryFill - 1) * 100;
  } else if (kind === 'futures') {
    pnlUsd = p.notionalUsd * (1 - exitFill / p.entryFill);
    pnlPct = (1 - exitFill / p.entryFill) * 100;
  } else {
    // Spot sell: the cash raised buys the BTC back; the result is the BTC gained or lost, valued at the mid.
    const rebought = p.notionalUsd / exitFill;
    pnlUsd = (rebought - p.btc) * mid;
    pnlPct = (rebought / p.btc - 1) * 100;
  }
  return { ...p, exitFill, pnlUsd, pnlPct, win: pnlUsd > 0 };
}

export function scoreCall(f: ForecastStamp, entryMid: number, exitMid: number): NonNullable<TrackCall['outcome']> {
  const movePct = (exitMid / entryMid - 1) * 100;
  const up = movePct > 0 ? 1 : 0;
  return {
    movePct,
    directionRight: f.pUp === 0.5 ? null : f.pUp > 0.5 ? movePct > 0 : movePct < 0,
    inRange80: movePct >= f.q10Pct && movePct <= f.q90Pct,
    medianErrorPct: movePct - f.medianPct,
    brier: (f.pUp - up) ** 2,
    baseBrier: (f.basePUp - up) ** 2,
  };
}

/**
 * The spot wallet replayed over every open and close in time order. Trades move cash and BTC at their fills;
 * a sell's cash stays in the wallet until it buys the BTC back.
 */
type Wallet = { cashUsd: number; btc: number };
type WalletEvent = { t: number; close: TrackCall | null; apply: (w: Wallet) => void };

/** Every spot open and close as a change to the wallet, in time order. */
function walletEvents(calls: TrackCall[], upTo = Infinity): WalletEvent[] {
  const events: WalletEvent[] = [];
  for (const c of calls) {
    const p = c.spot;
    if (p.side === 'none' || p.entryFill == null) continue;
    if (c.openedAt <= upTo) {
      events.push({
        t: c.openedAt,
        close: null,
        apply: (w) => {
          if (p.side === 'long') {
            w.cashUsd -= p.notionalUsd;
            w.btc += p.btc;
          } else {
            w.btc -= p.btc;
            w.cashUsd += p.notionalUsd;
          }
        },
      });
    }
    if (c.status === 'closed' && c.closedAt != null && c.closedAt <= upTo && p.exitFill != null) {
      const exitFill = p.exitFill;
      events.push({
        t: c.closedAt,
        close: c,
        apply: (w) => {
          if (p.side === 'long') {
            w.btc -= p.btc;
            w.cashUsd += p.btc * exitFill;
          } else {
            w.cashUsd -= p.notionalUsd;
            w.btc += p.notionalUsd / exitFill;
          }
        },
      });
    }
  }
  return events.sort((a, b) => a.t - b.t);
}

/**
 * The spot wallet replayed over every open and close in time order. Trades move cash and BTC at their fills;
 * a sell's cash stays in the wallet until it buys the BTC back.
 */
export function replayWallet(calls: TrackCall[], start: { usd: number; btc: number }, upTo = Infinity): Wallet {
  const w = { cashUsd: start.usd, btc: start.btc };
  for (const e of walletEvents(calls, upTo)) e.apply(w);
  return w;
}

/** Most points the running-results chart gets; longer histories are thinned evenly, keeping the latest. */
export const MAX_EQUITY_POINTS = 300;

/**
 * Running results after each closed call, valued at that close's price, in one pass over the wallet's
 * history (so it stays cheap as calls pile up), thinned to at most MAX_EQUITY_POINTS. With a horizon, only
 * that horizon's closes are counted (the wallet value still covers every horizon, which share it).
 */
export function equityCurve(calls: TrackCall[], start: { usd: number; btc: number }, horizonHours: number | null = null): TrackEquityPoint[] {
  const w = { cashUsd: start.usd, btc: start.btc };
  const events = walletEvents(calls);
  const closes = calls
    .filter((c) => c.status === 'closed' && c.closedAt != null && c.exitMid != null && (horizonHours == null || c.horizonHours === horizonHours))
    .sort((a, b) => a.closedAt! - b.closedAt!);
  const out: TrackEquityPoint[] = [];
  let e = 0;
  let futuresPnl = 0;
  let spotPnl = 0;
  for (const c of closes) {
    while (e < events.length && events[e].t <= c.closedAt!) events[e++].apply(w);
    futuresPnl += c.futures.pnlUsd ?? 0;
    spotPnl += c.spot.pnlUsd ?? 0;
    out.push({
      t: c.closedAt!,
      futuresPnlUsd: futuresPnl,
      spotPnlUsd: spotPnl,
      spotValueUsd: w.cashUsd + w.btc * c.exitMid!,
      holdValueUsd: start.usd + start.btc * c.exitMid!,
    });
  }
  if (out.length <= MAX_EQUITY_POINTS) return out;
  const step = (out.length - 1) / (MAX_EQUITY_POINTS - 1);
  return Array.from({ length: MAX_EQUITY_POINTS }, (_, i) => out[Math.round(i * step)]);
}

export interface TrackQuery {
  kind?: 'futures' | 'spot';
  /** Only calls of this horizon. */
  horizon?: number | null;
  page?: number;
  pageSize?: number;
  sort?: TrackSort;
  dir?: 'asc' | 'desc';
}

/**
 * The value a call is ranked by in a column; null sorts last whichever the direction. Open calls rank by where
 * they stand at the current price (as the list shows them in grey).
 */
export function sortValue(c: TrackCall, sort: TrackSort, kind: 'futures' | 'spot', price: number | null): number | null {
  const p = c[kind];
  switch (sort) {
    case 'opened':
      return c.openedAt;
    case 'horizon':
      return c.horizonHours;
    case 'pUp':
      return c.forecastAtOpen.pUp;
    case 'side':
      return p.side === 'long' ? 1 : p.side === 'short' ? -1 : null;
    case 'change':
      return c.outcome ? c.outcome.movePct : price ? (price / c.entryMid - 1) * 100 : null;
    case 'pnl':
      return p.pnlUsd ?? (price ? markToMarket(p, price, c.slippagePct, kind) : null);
  }
}

export const TRACK_PAGE_SIZE = 25;

export function accuracyOf(calls: TrackCall[], horizonHours: number | null): TrackAccuracy {
  const mine = calls.filter((c) => horizonHours == null || c.horizonHours === horizonHours);
  const closed = mine.filter((c) => c.status === 'closed' && c.outcome);
  const called = closed.filter((c) => c.outcome!.directionRight != null);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const brier = closed.reduce((a, c) => a + c.outcome!.brier, 0);
  const baseBrier = closed.reduce((a, c) => a + c.outcome!.baseBrier, 0);
  return {
    horizonHours,
    closed: closed.length,
    called: called.length,
    open: mine.length - closed.length,
    hitRate: avg(called.map((c) => (c.outcome!.directionRight ? 1 : 0))),
    alwaysUpHitRate: avg(called.map((c) => (c.outcome!.movePct > 0 ? 1 : 0))),
    brierSkill: closed.length && baseBrier > 0 ? 1 - brier / baseBrier : null,
    coverage80: avg(closed.map((c) => (c.outcome!.inRange80 ? 1 : 0))),
    medianMaePct: avg(closed.map((c) => Math.abs(c.outcome!.medianErrorPct))),
    byStrength: (['neutral', 'slight', 'clear'] as const).map((strength) => {
      const xs = called.filter((c) => (c.forecastAtOpen.direction === 'neutral' ? 'neutral' : (c.forecastAtOpen.strength ?? 'slight')) === strength);
      return { strength, called: xs.length, hitRate: avg(xs.map((c) => (c.outcome!.directionRight ? 1 : 0))) };
    }),
  };
}

export function tradeStatsOf(calls: TrackCall[], kind: 'futures' | 'spot', horizonHours: number | null): TrackTradeStats {
  const mine = calls.filter((c) => (horizonHours == null || c.horizonHours === horizonHours) && c[kind].side !== 'none');
  const done = mine.filter((c) => c.status === 'closed' && c[kind].pnlUsd != null);
  const right = done.filter((c) => c.outcome?.directionRight);
  const wins = done.filter((c) => c[kind].win);
  const gains = done.reduce((a, c) => a + Math.max(0, c[kind].pnlUsd!), 0);
  const losses = done.reduce((a, c) => a + Math.max(0, -c[kind].pnlUsd!), 0);
  const pcts = done.map((c) => c[kind].pnlPct!);
  return {
    horizonHours,
    trades: done.length,
    open: mine.length - done.length,
    wins: wins.length,
    winRate: done.length ? wins.length / done.length : null,
    winRateWhenRight: right.length ? right.filter((c) => c[kind].win).length / right.length : null,
    pnlUsd: done.reduce((a, c) => a + c[kind].pnlUsd!, 0),
    avgPnlPct: pcts.length ? pcts.reduce((a, b) => a + b, 0) / pcts.length : null,
    profitFactor: losses > 0 ? gains / losses : null,
    bestPct: pcts.length ? Math.max(...pcts) : null,
    worstPct: pcts.length ? Math.min(...pcts) : null,
  };
}

// ───────────────────────── the service ─────────────────────────

export class ForecastTracker {
  private calls: TrackCall[] | null = null;
  private slots: Slots | null = null;
  private busy = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private now: () => number;
  private random: () => number;

  constructor(private deps: TrackDeps) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
  }

  start(everyMs = 30_000, backfill: readonly number[] = []) {
    const run = () => void this.tick().catch((err: Error) => this.deps.log?.(`check failed: ${err.message}`));
    run();
    this.timer = setInterval(run, everyMs);
    if (backfill.length) void this.backfillOnce(backfill).catch((err: Error) => this.deps.log?.(`backfill failed: ${err.message}`));
  }

  /** Runs the backfill for horizons not backfilled before (remembered in the store). */
  private async backfillOnce(horizons: readonly number[]) {
    let done: number[] = [];
    try {
      done = JSON.parse((await this.deps.store.getSetting(BACKFILL_KEY)) ?? '[]') as number[];
    } catch {
      done = [];
    }
    const todo = horizons.filter((h) => !done.includes(h));
    if (!todo.length) return;
    const t0 = this.now();
    const added = await this.backfill(todo);
    await this.deps.store.setSetting(BACKFILL_KEY, JSON.stringify([...done, ...todo]));
    this.deps.log?.(`backfill added ${added} calls in ${Math.round((this.now() - t0) / 1000)}s`);
  }

  /** Waits for a running check to finish, then runs `fn` with the calls locked. */
  private async locked<R>(fn: () => Promise<R>): Promise<R> {
    while (this.busy) await new Promise((r) => setTimeout(r, 50));
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  /**
   * Adds calls for the given horizons at every past check that lacks them: the same open time and entry
   * price as the calls recorded live, a reading rebuilt from the bars closed by then, and, when the horizon
   * has passed, a close on the candle of that moment. Marked as backfilled. Returns the calls added.
   */
  async backfill(horizons: readonly number[]): Promise<number> {
    const readingAt = this.deps.readingAt;
    if (!readingAt) return 0;
    const calls = await this.load();
    const checks = new Map<number, TrackCall>();
    for (const c of calls) if (!c.backfilled && !checks.has(c.openedAt)) checks.set(c.openedAt, c);
    let added = 0;
    for (const check of [...checks.values()].sort((a, b) => a.openedAt - b.openedAt)) {
      for (const h of horizons) {
        if (calls.some((c) => c.openedAt === check.openedAt && c.horizonHours === h)) continue;
        const at = check.openedAt;
        const summary = await readingAt(h, at).catch(() => null);
        if (!summary) continue;
        const f = stampOf(summary, at);
        const closesAt = at + h * HOUR_MS;
        const due = closesAt <= this.now();
        const exitMid = due ? await this.deps.priceAt(closesAt).catch(() => null) : null;
        const closing = due && exitMid != null ? await readingAt(h, closesAt).catch(() => null) : null;
        await this.locked(async () => {
          const start = await this.walletStart(check.entryMid, at);
          const mid = check.entryMid;
          let call: TrackCall = {
            id: randomUUID(),
            slot: check.slot,
            horizonHours: h,
            openedAt: at,
            closesAt,
            closedAt: null,
            status: 'open',
            slippagePct: TRACK.slippagePct,
            entryMid: mid,
            exitMid: null,
            exitSource: null,
            forecastAtOpen: f,
            forecastAtClose: null,
            outcome: null,
            futures: openFutures(f, mid, TRACK.slippagePct),
            spot: openSpot(f, mid, TRACK.slippagePct, replayWallet(calls, start, at)),
            backfilled: true,
          };
          if (exitMid != null) {
            call = {
              ...call,
              status: 'closed',
              closedAt: closesAt,
              exitMid,
              exitSource: 'candle',
              forecastAtClose: closing ? stampOf(closing, closesAt) : null,
              outcome: scoreCall(f, mid, exitMid),
              futures: closePosition(call.futures, exitMid, TRACK.slippagePct, 'futures'),
              spot: closePosition(call.spot, exitMid, TRACK.slippagePct, 'spot'),
            };
          }
          calls.push(call);
          await this.save(call);
        });
        added++;
      }
    }
    return added;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async load(): Promise<TrackCall[]> {
    if (!this.calls) {
      const rows = await this.deps.store.getTrackCalls();
      this.calls = rows.flatMap((r) => {
        try {
          // Calls recorded before short horizons were added carry their horizon in days.
          const c = JSON.parse(r) as TrackCall & { horizonDays?: number };
          if (c.horizonHours == null && c.horizonDays != null) c.horizonHours = c.horizonDays * 24;
          delete c.horizonDays;
          return [c as TrackCall];
        } catch {
          return [];
        }
      });
    }
    return this.calls;
  }

  private async save(c: TrackCall) {
    await this.deps.store.saveTrackCall(c.id, c.openedAt, c.status, JSON.stringify(c));
  }

  private async todaySlots(now: number): Promise<Slots> {
    const day = Math.floor(now / DAY_MS) * DAY_MS;
    if (!this.slots) {
      try {
        this.slots = JSON.parse((await this.deps.store.getSetting(SLOTS_KEY)) ?? 'null') as Slots | null;
      } catch {
        this.slots = null;
      }
    }
    if (!this.slots || this.slots.day !== day) {
      const at = drawSlots(day, this.random, now);
      this.slots = { day, at, state: at.map(() => 'pending') };
      await this.deps.store.setSetting(SLOTS_KEY, JSON.stringify(this.slots));
    }
    return this.slots;
  }

  private async walletStart(price: number, at: number): Promise<{ at: number; usd: number; btc: number }> {
    try {
      const saved = JSON.parse((await this.deps.store.getSetting(WALLET_KEY)) ?? 'null') as { at: number; usd: number; btc: number } | null;
      if (saved) return saved;
    } catch {
      /* rebuilt below */
    }
    const start = { at, usd: TRACK.spotStartUsd / 2, btc: TRACK.spotStartUsd / 2 / price };
    await this.deps.store.setSetting(WALLET_KEY, JSON.stringify(start));
    return start;
  }

  /** Runs due checks and closes due calls. Safe to call often. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = this.now();
      const slots = await this.todaySlots(now);
      let changed = false;
      for (let i = 0; i < slots.at.length; i++) {
        if (slots.state[i] !== 'pending' || now < slots.at[i]) continue;
        if (now - slots.at[i] > TRACK.slotGraceMs) {
          slots.state[i] = 'missed';
          this.deps.log?.(`check ${i + 1} of the day missed (server was off)`);
        } else {
          await this.openSlot(i, now);
          slots.state[i] = 'done';
        }
        changed = true;
      }
      if (changed) await this.deps.store.setSetting(SLOTS_KEY, JSON.stringify(slots));
      await this.closeDue(now);
    } finally {
      this.busy = false;
    }
  }

  private async openSlot(slot: number, now: number) {
    const mid = await this.deps.price();
    if (mid == null) {
      this.deps.log?.('no price, check skipped');
      return;
    }
    const calls = await this.load();
    const start = await this.walletStart(mid, now);
    for (const h of TRACK_HORIZONS) {
      const summary = await this.deps.reading(h);
      if (!summary) {
        this.deps.log?.(`no reading for ${h} hours, call skipped`);
        continue;
      }
      const f = stampOf(summary, now);
      const wallet = replayWallet(calls, start, now);
      const call: TrackCall = {
        id: randomUUID(),
        slot,
        horizonHours: h,
        openedAt: now,
        closesAt: now + h * HOUR_MS,
        closedAt: null,
        status: 'open',
        slippagePct: TRACK.slippagePct,
        entryMid: mid,
        exitMid: null,
        exitSource: null,
        forecastAtOpen: f,
        forecastAtClose: null,
        outcome: null,
        futures: openFutures(f, mid, TRACK.slippagePct),
        spot: openSpot(f, mid, TRACK.slippagePct, wallet),
      };
      calls.push(call);
      await this.save(call);
    }
    this.deps.log?.(`check ${slot + 1} opened ${TRACK_HORIZONS.length} calls at ${mid.toFixed(0)}`);
  }

  private async closeDue(now: number) {
    const calls = await this.load();
    const due = calls.filter((c) => c.status === 'open' && c.closesAt <= now);
    if (!due.length) return;
    const readings = new Map<number, ForecastStamp | null>();
    for (const c of due) {
      const late = now - c.closesAt > TRACK.liveCloseMs;
      const mid = late ? await this.deps.priceAt(c.closesAt) : await this.deps.price();
      if (mid == null) continue;
      if (!readings.has(c.horizonHours)) {
        const s = await this.deps.reading(c.horizonHours).catch(() => null);
        readings.set(c.horizonHours, s ? stampOf(s, now) : null);
      }
      c.status = 'closed';
      c.closedAt = late ? c.closesAt : now;
      c.exitMid = mid;
      c.exitSource = late ? 'candle' : 'live';
      c.forecastAtClose = readings.get(c.horizonHours) ?? null;
      c.outcome = scoreCall(c.forecastAtOpen, c.entryMid, mid);
      c.futures = closePosition(c.futures, mid, c.slippagePct, 'futures');
      c.spot = closePosition(c.spot, mid, c.slippagePct, 'spot');
      await this.save(c);
    }
  }

  async report(): Promise<TrackReport> {
    const now = this.now();
    const calls = await this.load();
    const slots = await this.todaySlots(now);
    const price = await this.deps.price().catch(() => null);
    let startRaw: { at: number; usd: number; btc: number } | null = null;
    try {
      startRaw = JSON.parse((await this.deps.store.getSetting(WALLET_KEY)) ?? 'null');
    } catch {
      startRaw = null;
    }
    const start = startRaw ?? { at: 0, usd: TRACK.spotStartUsd / 2, btc: 0 };
    const w = replayWallet(calls, start);
    const px = price ?? calls.at(-1)?.exitMid ?? calls.at(-1)?.entryMid ?? 0;
    const wallet: TrackSpotWallet = {
      startedAt: startRaw?.at ?? null,
      startUsd: start.usd,
      startBtc: start.btc,
      cashUsd: w.cashUsd,
      btc: w.btc,
      valueUsd: startRaw ? w.cashUsd + w.btc * px : TRACK.spotStartUsd,
      holdValueUsd: startRaw ? start.usd + start.btc * px : TRACK.spotStartUsd,
      allBtcValueUsd: startRaw && start.btc > 0 ? (TRACK.spotStartUsd / (start.usd / start.btc)) * px : TRACK.spotStartUsd,
    };

    const groups: (number | null)[] = [null, ...TRACK_HORIZONS];
    return {
      at: now,
      price,
      slippagePct: TRACK.slippagePct,
      futuresNotionalUsd: TRACK.futuresNotionalUsd,
      spotTradeShare: TRACK.spotTradeShare,
      horizons: [...TRACK_HORIZONS],
      inputs: this.deps.inputs,
      slots: slots.at.map((at, i) => ({ at, state: slots.state[i] })),
      accuracy: groups.map((h) => accuracyOf(calls, h)),
      futures: groups.map((h) => tradeStatsOf(calls, 'futures', h)),
      spot: groups.map((h) => tradeStatsOf(calls, 'spot', h)),
      wallet,
      equity: groups.map((h) => ({ horizonHours: h, points: equityCurve(calls, start, h) })),
      nextCloseAt: calls.reduce<number | null>((m, c) => (c.status === 'open' && (m == null || c.closesAt < m) ? c.closesAt : m), null),
    };
  }

  /** One page of calls for the list, sorted on any column (newest first by default). */
  async page(query: TrackQuery = {}): Promise<TrackCallsPage> {
    const kind = query.kind ?? 'futures';
    const sort = query.sort ?? 'opened';
    const dir = query.dir ?? 'desc';
    const price = await this.deps.price().catch(() => null);
    const sign = dir === 'asc' ? 1 : -1;
    const listed = (await this.load())
      .filter((c) => query.horizon == null || c.horizonHours === query.horizon)
      .map((c) => ({ c, v: sortValue(c, sort, kind, price) }))
      .sort((a, b) => {
        if (a.v == null || b.v == null) return a.v == null ? (b.v == null ? 0 : 1) : -1;
        // Ties fall back to newest first, then the shorter horizon.
        return sign * (a.v - b.v) || b.c.openedAt - a.c.openedAt || a.c.horizonHours - b.c.horizonHours;
      })
      .map((x) => x.c);
    const pageSize = Math.max(1, query.pageSize ?? TRACK_PAGE_SIZE);
    const pages = Math.max(1, Math.ceil(listed.length / pageSize));
    const page = Math.min(Math.max(0, query.page ?? 0), pages - 1);
    return {
      at: this.now(),
      price,
      kind,
      calls: listed.slice(page * pageSize, (page + 1) * pageSize),
      total: listed.length,
      page,
      pageSize,
      horizon: query.horizon ?? null,
      sort,
      dir,
    };
  }
}
