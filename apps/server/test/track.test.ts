import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ForecastStamp, TrackCall } from '@smart-btc/shared';
import { accuracyOf, closePosition, drawSlots, openFutures, openSpot, replayWallet, scoreCall, tradeStatsOf, TRACK } from '../src/track/tracker.js';

const stamp = (over: Partial<ForecastStamp> = {}): ForecastStamp => ({
  asOf: 0, takenAt: 0, horizon: 14, price: 100, direction: 'up', strength: 'slight', pUp: 0.6, basePUp: 0.55, edge: 'weak',
  confidence: 'moderate', agreement: 'bullish', skill: 0.01, medianPct: 2, q10Pct: -10, q90Pct: 12, pRally: 0.4, pDecline: 0.2, thresholdPct: 5,
  ...over,
});
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test('three random checks a day, inside the day, sorted and spread apart', () => {
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let d = 0; d < 50; d++) {
    const day = d * 86_400_000;
    const at = drawSlots(day, rnd);
    assert.equal(at.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.ok(at[i] >= day && at[i] < day + 86_400_000);
      if (i) assert.ok(at[i] - at[i - 1] >= TRACK.minSlotGapMs);
    }
  }
});

test('a day first seen in the afternoon draws its checks from what is left of it', () => {
  const day = 86_400_000 * 100;
  const from = day + 15 * 3_600_000;
  for (let i = 0; i < 20; i++) {
    const at = drawSlots(day, Math.random, from);
    assert.equal(at.length, 3);
    for (const x of at) assert.ok(x >= from && x < day + 86_400_000);
  }
});

test('a long pays the slippage on the way in and out: a 2% rise still loses', () => {
  const p = openFutures(stamp(), 100, 2);
  assert.equal(p.side, 'long');
  assert.ok(close(p.entryFill!, 102));
  const c = closePosition(p, 102, 2, 'futures');
  assert.ok(close(c.exitFill!, 99.96));
  assert.equal(c.win, false);
  // It takes a rise of more than ~4.1% to win.
  assert.equal(closePosition(p, 104.2, 2, 'futures').win, true);
});

test('a short wins when price falls past both slippages', () => {
  const p = openFutures(stamp({ direction: 'down', pUp: 0.4 }), 100, 2);
  assert.equal(p.side, 'short');
  assert.ok(close(p.entryFill!, 98));
  const c = closePosition(p, 90, 2, 'futures');
  assert.ok(close(c.exitFill!, 91.8));
  assert.ok(close(c.pnlUsd!, 1000 * (1 - 91.8 / 98)));
  assert.equal(c.win, true);
});

test('a neutral reading still trades the side the consensus favours; exactly even opens nothing', () => {
  assert.equal(openFutures(stamp({ direction: 'neutral', pUp: 0.46 }), 100, 2).side, 'short');
  assert.equal(openSpot(stamp({ direction: 'neutral', pUp: 0.53 }), 100, 2, { cashUsd: 5000, btc: 50 }).side, 'long');
  assert.equal(openFutures(stamp({ pUp: 0.5 }), 100, 2).side, 'none');
});

test('spot sell: the cash raised buys the BTC back, the result is the BTC gained', () => {
  const p = openSpot(stamp({ direction: 'down', pUp: 0.4 }), 100, 2, { cashUsd: 5000, btc: 50 });
  assert.equal(p.side, 'short');
  assert.ok(close(p.btc, 5));
  assert.ok(close(p.notionalUsd, 5 * 98));
  const c = closePosition(p, 80, 2, 'spot');
  const rebought = 490 / 81.6;
  assert.ok(close(c.pnlUsd!, (rebought - 5) * 80));
  assert.equal(c.win, true);
});

test('scoring: direction, range, Brier against the base rate', () => {
  const o = scoreCall(stamp(), 100, 105);
  assert.ok(close(o.movePct, 5));
  assert.equal(o.directionRight, true);
  assert.equal(o.inRange80, true);
  assert.ok(close(o.medianErrorPct, 3));
  assert.ok(close(o.brier, 0.16));
  assert.ok(close(o.baseBrier, 0.2025));
  assert.equal(scoreCall(stamp({ pUp: 0.5 }), 100, 105).directionRight, null);
  assert.equal(scoreCall(stamp({ direction: 'neutral', pUp: 0.46 }), 100, 105).directionRight, false);
  assert.equal(scoreCall(stamp(), 100, 80).inRange80, false);
});

const call = (over: Partial<TrackCall>): TrackCall => {
  const f = stamp();
  return {
    id: 'x', slot: 0, horizonHours: 336, openedAt: 0, closesAt: 0, closedAt: null, status: 'open', slippagePct: 2, entryMid: 100, exitMid: null,
    exitSource: null, forecastAtOpen: f, forecastAtClose: null, outcome: null,
    futures: openFutures(f, 100, 2), spot: openSpot(f, 100, 2, { cashUsd: 5000, btc: 50 }),
    ...over,
  };
};

test('the spot wallet replays opens and closes in time order', () => {
  const open = call({ openedAt: 10 });
  let w = replayWallet([open], { usd: 5000, btc: 50 });
  assert.ok(close(w.cashUsd, 4500));
  assert.ok(close(w.btc, 50 + 500 / 102));
  const done = { ...open, status: 'closed' as const, closedAt: 20, exitMid: 110, spot: closePosition(open.spot, 110, 2, 'spot') };
  w = replayWallet([done], { usd: 5000, btc: 50 });
  assert.ok(close(w.btc, 50));
  assert.ok(close(w.cashUsd, 4500 + (500 / 102) * 107.8));
  // Before the close, only the open counts.
  assert.ok(close(replayWallet([done], { usd: 5000, btc: 50 }, 15).cashUsd, 4500));
});

test('accuracy and trade stats separate the call from the trade', () => {
  const mk = (exit: number, h = 336) => {
    const c = call({ horizonHours: h });
    return { ...c, status: 'closed' as const, closedAt: 1, exitMid: exit, outcome: scoreCall(c.forecastAtOpen, 100, exit), futures: closePosition(c.futures, exit, 2, 'futures') };
  };
  // Up 2%: direction right but the trade loses to slippage. Up 10%: right and wins. Down 5%: wrong.
  const calls = [mk(102), mk(110), mk(95), call({ horizonHours: 168 })];
  const a = accuracyOf(calls, 336);
  assert.equal(a.closed, 3);
  assert.ok(close(a.hitRate!, 2 / 3));
  const s = tradeStatsOf(calls, 'futures', 336);
  assert.equal(s.trades, 3);
  assert.equal(s.wins, 1);
  assert.ok(close(s.winRateWhenRight!, 0.5));
  assert.equal(tradeStatsOf(calls, 'futures', null).open, 1);
});

test('the service opens one call per horizon at a check and closes each at its horizon', async () => {
  const { ForecastTracker } = await import('../src/track/tracker.js');
  const settings = new Map<string, string>();
  const rows = new Map<string, string>();
  const store = {
    getSetting: async (k: string) => settings.get(k) ?? null,
    setSetting: async (k: string, v: string) => void settings.set(k, v),
    saveTrackCall: async (id: string, _o: number, _s: string, json: string) => void rows.set(id, json),
    getTrackCalls: async () => [...rows.values()],
  } as unknown as import('../src/store/store.js').Store;
  const day = 86_400_000 * 20_000;
  let now = day;
  let price = 100;
  const summary = (horizon: number) =>
    ({ asOf: 0, price, horizon, direction: 'up', strength: 'slight', pUp: 0.6, basePUp: 0.55, edge: 'weak', confidence: 'good', agreement: 'bullish',
      skill: 0.01, medianPct: 2, thresholdPct: 5, levels: [{ kind: 'rangeLow', distancePct: -9 }, { kind: 'rangeHigh', distancePct: 11 }],
      scenarios: [{ id: 'bull', probability: 0.4 }, { id: 'bear', probability: 0.2 }] }) as never;
  const tracker = new ForecastTracker({
    store, inputs: [{ timeframe: '1d', features: ['rsi14'] }], reading: async (h) => summary(h), price: async () => price, priceAt: async () => 120, now: () => now, random: () => 0.5,
  });
  await tracker.tick();
  const r0 = await tracker.report();
  now = r0.slots[0].at + 1000;
  await tracker.tick();
  let r = await tracker.report();
  let list = (await tracker.page()).calls;
  assert.equal(list.length, 7);
  assert.deepEqual(list.map((c) => c.horizonHours).sort((a, b) => a - b), [1, 4, 12, 24, 168, 336, 720]);
  // An hour later the one-hour call has closed on the live price.
  now += 3_600_000 + 1000;
  await tracker.tick();
  const hour = (await tracker.page()).calls.find((c) => c.horizonHours === 1)!;
  assert.equal(hour.status, 'closed');
  assert.equal(hour.exitSource, 'live');
  assert.ok(r.wallet.startedAt != null);
  // The server is off when the 7-day call falls due: it closes on the candle of that moment.
  now += 8 * 86_400_000;
  price = 130;
  await tracker.tick();
  r = await tracker.report();
  list = (await tracker.page()).calls;
  const seven = list.find((c) => c.horizonHours === 168)!;
  assert.equal(seven.status, 'closed');
  assert.equal(seven.exitSource, 'candle');
  assert.equal(seven.exitMid, 120);
  assert.equal(seven.futures.win, true);
  assert.ok(seven.forecastAtClose);
  assert.equal(list.filter((c) => c.status === 'open').length, 2);
  assert.equal(r.accuracy.find((a) => a.horizonHours === 168)!.hitRate, 1);
});

test('the call list is fetched a page at a time, filtered by horizon and sorted on any column', async () => {
  const { ForecastTracker } = await import('../src/track/tracker.js');
  const rows = new Map<string, string>();
  const store = {
    getSetting: async () => null,
    setSetting: async () => {},
    saveTrackCall: async () => {},
    getTrackCalls: async () => [...rows.values()],
  } as unknown as import('../src/store/store.js').Store;
  for (let i = 0; i < 60; i++) {
    const h = [168, 336, 720][i % 3];
    rows.set(String(i), JSON.stringify(call({ id: String(i), horizonHours: h, openedAt: i * 1000 })));
  }
  const tracker = new ForecastTracker({ store, inputs: [], reading: async () => null, price: async () => 100, priceAt: async () => null, now: () => 86_400_000 });
  const p0 = await tracker.page({ page: 0, pageSize: 25 });
  assert.equal(p0.total, 60);
  assert.equal(p0.calls.length, 25);
  assert.equal(p0.calls[0].id, '59');
  const p2 = await tracker.page({ page: 2, pageSize: 25 });
  assert.equal(p2.calls.length, 10);
  // A page past the end shows the last one.
  assert.equal((await tracker.page({ page: 9, pageSize: 25 })).page, 2);
  const h14 = await tracker.page({ horizon: 336, pageSize: 25 });
  assert.equal(h14.total, 20);
  assert.ok(h14.calls.every((c) => c.horizonHours === 336));
  // The summaries carry no list and still cover every call.
  const r = await tracker.report();
  assert.ok(!('calls' in r));
  assert.equal(r.accuracy.find((a) => a.horizonHours == null)!.open, 60);
  // Sorting: oldest first, and by horizon (ties newest first).
  assert.equal((await tracker.page({ sort: 'opened', dir: 'asc' })).calls[0].id, '0');
  const byH = (await tracker.page({ sort: 'horizon', dir: 'desc', pageSize: 100 })).calls;
  assert.deepEqual([byH[0].horizonHours, byH[0].id, byH.at(-1)!.horizonHours], [720, '59', 168]);
});

test('sorting by P&L ranks open calls at the current price and puts untraded calls last', async () => {
  const { ForecastTracker } = await import('../src/track/tracker.js');
  const rows = [
    call({ id: 'a', openedAt: 1 }),
    call({ id: 'b', openedAt: 2 }),
    call({ id: 'c', openedAt: 3 }),
  ];
  rows[0].futures = { ...rows[0].futures, side: 'long', entryFill: 102, btc: 1000 / 102, notionalUsd: 1000, pnlUsd: 50 };
  rows[1].futures = { ...rows[1].futures, side: 'none', entryFill: null, pnlUsd: null };
  // Open long from 102: at 120 it stands at about +$153 after the exit slippage, above the closed +$50.
  rows[2].futures = { ...rows[2].futures, side: 'long', entryFill: 102, btc: 1000 / 102, notionalUsd: 1000, pnlUsd: null };
  const store = { getSetting: async () => null, getTrackCalls: async () => rows.map((r) => JSON.stringify(r)) } as unknown as import('../src/store/store.js').Store;
  const tracker = new ForecastTracker({ store, inputs: [], reading: async () => null, price: async () => 120, priceAt: async () => null, now: () => 86_400_000 });
  assert.deepEqual((await tracker.page({ sort: 'pnl', dir: 'desc' })).calls.map((c) => c.id), ['c', 'a', 'b']);
  assert.deepEqual((await tracker.page({ sort: 'pnl', dir: 'asc' })).calls.map((c) => c.id), ['a', 'c', 'b']);
});

test('the running results match a full wallet replay at every close, and long histories are thinned', async () => {
  const { equityCurve, MAX_EQUITY_POINTS } = await import('../src/track/tracker.js');
  const start = { usd: 5000, btc: 50 };
  const calls: TrackCall[] = [];
  for (let i = 0; i < 40; i++) {
    const c = call({ id: String(i), openedAt: i * 10, horizonHours: 168 });
    const exit = 95 + (i % 7) * 2;
    calls.push({ ...c, status: 'closed', closedAt: i * 10 + 25, exitMid: exit, spot: closePosition(c.spot, exit, 2, 'spot'), futures: closePosition(c.futures, exit, 2, 'futures') });
  }
  const curve = equityCurve(calls, start);
  assert.equal(curve.length, 40);
  for (const pt of curve) {
    const w = replayWallet(calls, start, pt.t);
    const c = calls.find((x) => x.closedAt === pt.t)!;
    assert.ok(close(pt.spotValueUsd, w.cashUsd + w.btc * c.exitMid!));
  }
  // Per horizon, only that horizon's closes count.
  const mixed = calls.map((c, i) => ({ ...c, horizonHours: i % 2 ? 24 : 168 }));
  const day = equityCurve(mixed, start, 24);
  assert.equal(day.length, 20);
  const dayPnl = mixed.filter((c) => c.horizonHours === 24).reduce((a, c) => a + c.futures.pnlUsd! , 0);
  assert.ok(close(day.at(-1)!.futuresPnlUsd, dayPnl));
  assert.ok(close(day.at(-1)!.spotPnlUsd, mixed.filter((c) => c.horizonHours === 24).reduce((a, c) => a + c.spot.pnlUsd!, 0)));
  const many = Array.from({ length: 1000 }, (_, i) => ({ ...calls[i % 40], id: String(i), closedAt: i * 10 + 25 }));
  const thin = equityCurve(many, start);
  assert.equal(thin.length, MAX_EQUITY_POINTS);
  assert.equal(thin.at(-1)!.t, many.at(-1)!.closedAt);
});

test('calls stored with a horizon in days are read back in hours', async () => {
  const { ForecastTracker } = await import('../src/track/tracker.js');
  const old = { ...call({ id: 'old' }), horizonDays: 14 } as Record<string, unknown>;
  delete old.horizonHours;
  const store = { getSetting: async () => null, getTrackCalls: async () => [JSON.stringify(old)] } as unknown as import('../src/store/store.js').Store;
  const tracker = new ForecastTracker({ store, inputs: [], reading: async () => null, price: async () => 100, priceAt: async () => null, now: () => 86_400_000 });
  const [c] = (await tracker.page()).calls;
  assert.equal(c.horizonHours, 336);
  assert.ok(!('horizonDays' in c));
  assert.equal((await tracker.page({ horizon: 336 })).total, 1);
});

test('backfill adds the missing horizons at past checks, rebuilt as of then and closed on the candle', async () => {
  const { ForecastTracker } = await import('../src/track/tracker.js');
  const settings = new Map<string, string>([['track:spot:start', JSON.stringify({ at: 0, usd: 5000, btc: 50 })]]);
  const rows: string[] = [];
  const store = {
    getSetting: async (k: string) => settings.get(k) ?? null,
    setSetting: async (k: string, v: string) => void settings.set(k, v),
    saveTrackCall: async (_id: string, _o: number, _s: string, json: string) => void rows.push(json),
    getTrackCalls: async () => [JSON.stringify(call({ id: 'live', horizonHours: 168, openedAt: 10_000_000, slot: 1, entryMid: 100 }))],
  } as unknown as import('../src/store/store.js').Store;
  const asked: [number, number][] = [];
  const summary = (horizon: number) =>
    ({ asOf: 0, price: 100, horizon, direction: 'down', strength: 'slight', pUp: 0.4, basePUp: 0.5, edge: 'weak', confidence: 'good', agreement: 'bearish',
      skill: 0.01, medianPct: -1, thresholdPct: 2, levels: [], scenarios: [] }) as never;
  const now = 10_000_000 + 6 * 3_600_000;
  const tracker = new ForecastTracker({
    store, inputs: [], reading: async () => null, price: async () => 100, priceAt: async () => 90, now: () => now,
    readingAt: async (h, at) => (asked.push([h, at]), summary(h)),
  });
  assert.equal(await tracker.backfill([1, 4, 12]), 3);
  const calls = (await tracker.page({ sort: 'horizon', dir: 'asc' })).calls;
  const [one, four, twelve] = calls;
  assert.deepEqual(calls.map((c) => c.horizonHours), [1, 4, 12, 168]);
  // Opened at the live check's time and price; the 1h and 4h calls have passed and closed on the candle.
  assert.ok(one.backfilled && one.openedAt === 10_000_000 && one.entryMid === 100 && one.slot === 1);
  assert.equal(one.status, 'closed');
  assert.equal(one.exitSource, 'candle');
  assert.equal(one.exitMid, 90);
  assert.equal(one.futures.side, 'short');
  assert.equal(one.futures.win, true);
  assert.ok(one.forecastAtClose);
  assert.equal(four.status, 'closed');
  assert.equal(twelve.status, 'open');
  // Readings were rebuilt at the open, and at the close for the calls that closed; none for the live call.
  assert.ok(asked.some(([h, at]) => h === 1 && at === 10_000_000));
  assert.ok(asked.some(([h, at]) => h === 1 && at === 10_000_000 + 3_600_000));
  // Running it again adds nothing.
  assert.equal(await tracker.backfill([1, 4, 12]), 0);
});
