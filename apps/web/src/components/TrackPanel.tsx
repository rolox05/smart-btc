import type { ForecastStamp, TrackCall, TrackPosition, TrackReport } from '@smart-btc/shared';
import clsx from 'clsx';
import { Fragment, useState } from 'react';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fmtCompactUsd, fmtPct, fmtProb, fmtUsd } from '../lib/format';
import { LOCALE, useT } from '../lib/i18n';
import { UI } from '../lib/palette';
import { Async, Badge, Card, ChartTip, Legend, Note, Segmented, Stat, Td, Th } from './ui';

type Kind = 'futures' | 'spot';

interface Props {
  kind: Kind;
  query: { data: TrackReport | undefined; error: Error | null; isPending: boolean; isFetching: boolean };
}

/**
 * The forecast's track record, acted on as trades: three random checks a day open one call per horizon, each
 * closed and scored at its horizon. The long/short tab and the spot tab share the calls and their accuracy;
 * they differ in how each call is traded.
 */
export function TrackPanel({ kind, query }: Props) {
  const { t, lang } = useT();
  const [horizon, setHorizon] = useState<number | 'all'>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const locale = LOCALE[lang];
  const when = (ms: number, withTime = true) =>
    new Date(ms).toLocaleString(locale, { day: 'numeric', month: 'short', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) });
  const day = (ms: number) => new Date(ms).toLocaleDateString(locale, { day: 'numeric', month: 'short' });
  const clock = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });

  return (
    <Async query={query} loadingLabel={t('Loading the track record…')}>
      {(r) => {
        const h = horizon === 'all' ? null : horizon;
        const acc = r.accuracy.find((a) => a.horizonDays === h)!;
        const stats = r[kind].find((s) => s.horizonDays === h)!;
        const calls = r.calls.filter((c) => h == null || c.horizonDays === h);
        const nextOpen = r.slots.find((s) => s.state === 'pending');
        const firstClose = r.calls.filter((c) => c.status === 'open').sort((a, b) => a.closesAt - b.closesAt)[0];
        const horizonList = r.horizons.join(' / ');
        const pnlTone = (x: number | null | undefined) => (x == null || x === 0 ? undefined : x > 0 ? 'up' : 'down');
        const equity = r.equity.map((e) => ({ t: e.t, a: kind === 'futures' ? e.futuresPnlUsd : e.spotValueUsd, b: e.holdValueUsd }));

        return (
          <div className="flex flex-col gap-3">
            <Card title={kind === 'futures' ? t('Long/short track') : t('Spot track')} right={query.isFetching ? <span className="text-[11px] text-mute">{t('updating…')}</span> : null}>
              <p className="text-xs leading-relaxed text-ink2">
                {kind === 'futures'
                  ? t('Three times a day, at random times, the forecast for {h} days ahead is acted on: a long when it gives more than even odds of a higher price, a short when less. Each position is {usd} with no leverage and is closed at its horizon.', { h: horizonList, usd: fmtUsd(r.futuresNotionalUsd) })
                  : t('Three times a day, at random times, the forecast for {h} days ahead is acted on from a virtual wallet that started with {usd}, half cash and half BTC: it buys with {share} of the cash when the forecast favours a rise, and sells {share} of the BTC when it favours a fall. Each trade is reversed at its horizon.', { h: horizonList, usd: fmtUsd(r.wallet.startUsd * 2), share: fmtProb(r.spotTradeShare) })}{' '}
                {t('Every fill pays {s}% slippage (buys above the price, sells below), so a trade must move more than about {rt}% to win. The forecast at the open and at the close is recorded with each call.', { s: r.slippagePct, rt: (((1 + r.slippagePct / 100) / (1 - r.slippagePct / 100) - 1) * 100).toFixed(1) })}
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-mute">
                <span>{t("Today's checks")}:</span>
                {r.slots.map((s) => (
                  <span key={s.at} className={clsx('num', s.state === 'done' && 'text-ink', s.state === 'missed' && 'line-through')} title={s.state === 'done' ? t('Ran') : s.state === 'missed' ? t('Missed: the server was off') : t('Pending')}>
                    {clock(s.at)} {s.state === 'done' ? '✓' : s.state === 'missed' ? '✕' : '·'}
                  </span>
                ))}
              </div>
            </Card>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-mute">{t('Horizon')}</span>
              <Segmented
                size="sm"
                label={t('Horizon')}
                value={horizon}
                options={[{ value: 'all' as const, label: t('All') }, ...r.horizons.map((d) => ({ value: d, label: t('{n}d', { n: d }) }))]}
                onChange={setHorizon}
              />
            </div>

            {!r.calls.length && (
              <Note>
                {nextOpen
                  ? t('No calls yet. The next check runs at {time}; the first results arrive once the {h}-day calls close.', { time: clock(nextOpen.at), h: r.horizons[0] })
                  : t('No calls yet. The checks for today have passed; the next ones run tomorrow.')}
              </Note>
            )}

            <Card title={t('Forecast accuracy')} right={<span className="num text-[11px] text-mute">{t('{n} scored · {o} open', { n: acc.closed, o: acc.open })}</span>}>
              <div className="grid grid-cols-2 gap-2">
                <Stat label={t('Direction right')} value={fmtProb(acc.hitRate)} sub={t('always up: {p}', { p: fmtProb(acc.alwaysUpHitRate) })} />
                <Stat label={t('Skill vs base rate')} value={acc.brierSkill == null ? '–' : fmtPct(acc.brierSkill * 100)} tone={pnlTone(acc.brierSkill)} sub={t('Brier, P(up)')} />
                <Stat label={t('In the 80% range')} value={fmtProb(acc.coverage80)} sub={t('should be ≈ 80%')} />
                <Stat label={t('Median miss')} value={acc.medianMaePct == null ? '–' : `${acc.medianMaePct.toFixed(1)} pp`} sub={t('average, either side')} />
              </div>
              <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-mute">
                {acc.byStrength.map((b) => (
                  <span key={b.strength}>
                    {strengthLabel(b.strength, t)}:{' '}
                    <span className="num text-ink2">{fmtProb(b.hitRate)}</span> <span className="num">({b.called})</span>
                  </span>
                ))}
              </div>
              {firstClose && !acc.closed && <p className="mt-2 text-[11px] text-mute">{t('First call closes {when}.', { when: when(firstClose.closesAt) })}</p>}
            </Card>

            <Card title={kind === 'futures' ? t('Long/short results') : t('Spot results')} right={<span className="num text-[11px] text-mute">{t('{n} closed · {o} open', { n: stats.trades, o: stats.open })}</span>}>
              <div className="grid grid-cols-2 gap-2">
                <Stat label={t('Win rate')} value={fmtProb(stats.winRate)} sub={t('{w} of {n}', { w: stats.wins, n: stats.trades })} />
                <Stat label={t('Won when called right')} value={fmtProb(stats.winRateWhenRight)} sub={t('after slippage')} />
                <Stat label={t('Total P&L')} value={money(stats.pnlUsd)} tone={pnlTone(stats.pnlUsd)} sub={t('avg {p} per trade', { p: fmtPct(stats.avgPnlPct) })} />
                <Stat label={t('Profit factor')} value={stats.profitFactor == null ? '–' : stats.profitFactor.toFixed(2)} sub={t('best {b} · worst {w}', { b: fmtPct(stats.bestPct), w: fmtPct(stats.worstPct) })} />
              </div>
              {kind === 'spot' && (
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <Stat label={t('Wallet now')} value={fmtUsd(r.wallet.valueUsd)} tone={pnlTone(r.wallet.valueUsd - r.wallet.holdValueUsd)} sub={`${fmtUsd(r.wallet.cashUsd)} + ${r.wallet.btc.toFixed(4)} BTC`} />
                  <Stat label={t('Untouched wallet')} value={fmtUsd(r.wallet.holdValueUsd)} sub={t('same start, no trades')} />
                  <Stat label={t('All in BTC')} value={fmtUsd(r.wallet.allBtcValueUsd)} sub={t('the start money in BTC')} />
                  <Stat label={t('vs untouched')} value={money(r.wallet.valueUsd - r.wallet.holdValueUsd)} tone={pnlTone(r.wallet.valueUsd - r.wallet.holdValueUsd)} sub={r.wallet.holdValueUsd ? fmtPct((r.wallet.valueUsd / r.wallet.holdValueUsd - 1) * 100) : '–'} />
                </div>
              )}
              {stats.horizonDays != null && kind === 'spot' && <p className="mt-2 text-[11px] text-mute">{t('The wallet figures cover every horizon together.')}</p>}
            </Card>

            {equity.length >= 2 && (
              <Card title={kind === 'futures' ? t('Running P&L') : t('Wallet value')}>
                <div className="h-44">
                  <ResponsiveContainer>
                    <LineChart data={equity} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                      <CartesianGrid stroke={UI.grid} vertical={false} />
                      <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tickFormatter={(x: number) => when(x, false)} tick={{ fontSize: 10, fill: UI.mute }} stroke={UI.line} />
                      <YAxis width={52} tickFormatter={(x: number) => fmtCompactUsd(x)} tick={{ fontSize: 10, fill: UI.mute }} stroke={UI.line} domain={['auto', 'auto']} />
                      {kind === 'futures' && <ReferenceLine y={0} stroke={UI.line} />}
                      <Tooltip
                        content={({ active, payload }) =>
                          active && payload?.length ? (
                            <ChartTip
                              title={when(Number(payload[0].payload.t))}
                              rows={[
                                { label: kind === 'futures' ? t('P&L') : t('Wallet'), value: kind === 'futures' ? money(Number(payload[0].payload.a)) : fmtUsd(Number(payload[0].payload.a)), color: UI.accent },
                                ...(kind === 'spot' ? [{ label: t('Untouched'), value: fmtUsd(Number(payload[0].payload.b)), color: UI.mute }] : []),
                              ]}
                            />
                          ) : null
                        }
                      />
                      <Line dataKey="a" stroke={UI.accent} dot={false} strokeWidth={1.75} isAnimationActive={false} />
                      {kind === 'spot' && <Line dataKey="b" stroke={UI.mute} dot={false} strokeDasharray="4 3" strokeWidth={1.25} isAnimationActive={false} />}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
                {kind === 'spot' && <Legend items={[{ label: t('Wallet'), color: UI.accent }, { label: t('Untouched wallet'), color: UI.mute, dashed: true }]} />}
              </Card>
            )}

            <Card title={t('Calls')} right={<span className="num text-[11px] text-mute">{calls.length}</span>}>
              {calls.length ? (
                <div className="-mx-1.5 overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr>
                        <Th>{t('Opened')}</Th>
                        <Th right title={t('Horizon')}>{t('Days')}</Th>
                        <Th right title={t('Chance of a higher price at the horizon, at the open')}>{t('P(up)')}</Th>
                        <Th>{t('Side')}</Th>
                        <Th right title={t('Price move, mid to mid')}>{t('Change')}</Th>
                        <Th right>{t('P&L')}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {calls.map((c) => {
                        const p = c[kind];
                        const expanded = openId === c.id;
                        return (
                          <Fragment key={c.id}>
                            <tr className="cursor-pointer border-t border-line hover:bg-raised/60" onClick={() => setOpenId(expanded ? null : c.id)} aria-expanded={expanded}>
                              <Td className="text-ink2">
                                {day(c.openedAt)}
                                <div className="text-[10px] text-mute">{clock(c.openedAt)}</div>
                              </Td>
                              <Td right>
                                {t('{n}d', { n: c.horizonDays })}
                                {c.status === 'open' && <div className="text-[10px] text-mute">{t('in {d}', { d: daysLeft(c.closesAt, r.at, t) })}</div>}
                              </Td>
                              <Td right title={strengthLabel(c.forecastAtOpen.direction === 'neutral' ? 'neutral' : (c.forecastAtOpen.strength ?? 'slight'), t)}>
                                {fmtProb(c.forecastAtOpen.pUp)}
                              </Td>
                              <Td><SideBadge kind={kind} p={p} /></Td>
                              <Td right className={clsx(c.outcome && (c.outcome.directionRight ? 'text-up' : c.outcome.directionRight === false ? 'text-down' : ''))}>
                                {c.outcome ? fmtPct(c.outcome.movePct) : r.price ? <span className="text-mute">{fmtPct((r.price / c.entryMid - 1) * 100)}</span> : '–'}
                              </Td>
                              <Td right className={clsx(p.pnlUsd != null && (p.pnlUsd > 0 ? 'text-up' : 'text-down'))}>
                                {p.pnlUsd != null ? money(p.pnlUsd) : p.side !== 'none' && r.price ? <span className="text-mute">{money(openPnl(p, r.price, c.slippagePct, kind))}</span> : '–'}
                              </Td>
                            </tr>
                            {expanded && (
                              <tr className="bg-raised/40">
                                <td colSpan={6} className="px-2 py-2">
                                  <CallDetail call={c} kind={kind} when={when} />
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-xs text-mute">{t('Nothing recorded yet.')}</p>
              )}
              <p className="mt-2 text-[11px] text-mute">{t('Grey figures on open calls are where they stand at the current price, after the exit slippage. Click a call for the forecast at its open and close.')}</p>
            </Card>
          </div>
        );
      }}
    </Async>
  );
}

/** Signed dollars: -$1,234 rather than $-1,234. */
const money = (x: number | null | undefined) => (x != null && x < 0 ? `-${fmtUsd(-x)}` : fmtUsd(x));

function strengthLabel(s: 'neutral' | 'slight' | 'clear', t: ReturnType<typeof useT>['t']) {
  return s === 'neutral' ? t('Near even') : s === 'slight' ? t('Slight lean') : t('Clear lean');
}

function daysLeft(closesAt: number, now: number, t: ReturnType<typeof useT>['t']) {
  const hours = Math.max(0, (closesAt - now) / 3_600_000);
  return hours >= 36 ? t('{n}d', { n: Math.round(hours / 24) }) : t('{n}h', { n: Math.max(1, Math.round(hours)) });
}

/** Result of an open position if it were closed at `price` now, after the exit slippage. */
function openPnl(p: TrackPosition, price: number, slippagePct: number, kind: Kind): number | null {
  if (p.entryFill == null) return null;
  const exit = price * (1 + ((p.side === 'short' ? 1 : -1) * slippagePct) / 100);
  if (p.side === 'long') return p.btc * exit - p.notionalUsd;
  if (kind === 'futures') return p.notionalUsd * (1 - exit / p.entryFill);
  return (p.notionalUsd / exit - p.btc) * price;
}

function SideBadge({ kind, p }: { kind: Kind; p: TrackPosition }) {
  const { t } = useT();
  if (p.side === 'none') return <span className="text-mute">–</span>;
  const label = kind === 'futures' ? (p.side === 'long' ? t('Long') : t('Short')) : p.side === 'long' ? t('Buy') : t('Sell');
  return <Badge tone={p.side === 'long' ? 'good' : 'crit'}>{label}</Badge>;
}

function CallDetail({ call: c, kind, when }: { call: TrackCall; kind: Kind; when: (ms: number) => string }) {
  const { t } = useT();
  const p = c[kind];
  const o = c.forecastAtOpen;
  const z = c.forecastAtClose;
  const pending = c.status === 'open' ? t('when it closes') : t('not available');
  const reading = (f: ForecastStamp) => `${f.edge === 'present' ? t('edge') : f.edge === 'weak' ? t('weak edge') : t('no edge')}${f.confidence ? ` · ${t(f.confidence)}` : ''}`;
  // One row per figure, with the forecast at the open, at the close, and what happened.
  const rows: { label: string; open: string; close: string; actual: string; tone?: string; title?: string }[] = [
    { label: t('Price'), open: fmtUsd(o.price), close: z ? fmtUsd(z.price) : pending, actual: c.exitMid != null ? fmtUsd(c.exitMid) : '' },
    {
      label: t('P(up)'),
      title: t('Chance of a higher price at the horizon; in brackets, the plain history'),
      open: `${fmtProb(o.pUp)} (${fmtProb(o.basePUp)})`,
      close: z ? `${fmtProb(z.pUp)} (${fmtProb(z.basePUp)})` : '',
      actual: c.outcome ? (c.outcome.movePct > 0 ? t('higher') : t('lower')) : '',
    },
    { label: t('Median'), open: fmtPct(o.medianPct), close: z ? fmtPct(z.medianPct) : '', actual: c.outcome ? fmtPct(c.outcome.movePct) : '' },
    {
      label: t('80% range'),
      open: `${fmtPct(o.q10Pct, 0)} … ${fmtPct(o.q90Pct, 0)}`,
      close: z ? `${fmtPct(z.q10Pct, 0)} … ${fmtPct(z.q90Pct, 0)}` : '',
      actual: c.outcome ? (c.outcome.inRange80 ? t('inside') : t('outside')) : '',
    },
    {
      label: t('Reading'),
      open: reading(o),
      close: z ? reading(z) : '',
      actual: c.outcome ? (c.outcome.directionRight == null ? t('even call') : c.outcome.directionRight ? t('direction right') : t('direction wrong')) : '',
      tone: c.outcome?.directionRight ? 'text-up' : c.outcome?.directionRight === false ? 'text-down' : undefined,
    },
  ];
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5 text-[11px] text-mute">
        <span>
          {t('Opened')} <span className="num text-ink2">{when(c.openedAt)}</span> {t('at')} <span className="num text-ink2">{fmtUsd(c.entryMid)}</span>
          {p.entryFill != null && <> · {t('filled at')} <span className="num text-ink2">{fmtUsd(p.entryFill)}</span></>}
        </span>
        <span>
          {c.status === 'closed' ? t('Closed') : t('Closes')} <span className="num text-ink2">{when(c.closedAt ?? c.closesAt)}</span>
          {c.exitMid != null && <> {t('at')} <span className="num text-ink2">{fmtUsd(c.exitMid)}</span></>}
          {p.exitFill != null && <> · {t('filled at')} <span className="num text-ink2">{fmtUsd(p.exitFill)}</span></>}
          {c.exitSource === 'candle' && <> · {t('from the 15-minute candle (the server was off)')}</>}
        </span>
        <span>
          {p.side !== 'none' && (
            <>
              {t('Size')} <span className="num text-ink2">{fmtUsd(p.notionalUsd)}</span> · <span className="num">{p.btc.toFixed(5)} BTC</span> ·{' '}
            </>
          )}
          {t('Slippage {s}% per fill', { s: c.slippagePct })}
        </span>
      </div>
      <div className="grid grid-cols-[minmax(0,0.9fr)_repeat(3,minmax(0,1fr))] gap-x-2 text-[11px]">
        {[t('Forecast'), t('At the open'), t('At the close'), t('What happened')].map((h, i) => (
          <div key={h} className={clsx('pb-1 text-[10px] font-medium uppercase leading-tight tracking-wider text-mute', i > 0 && 'text-right')}>
            {h}
          </div>
        ))}
        {rows.map((row) => (
          <Fragment key={row.label}>
            <div className="border-t border-line py-1 text-ink2" title={row.title}>{row.label}</div>
            <div className="num border-t border-line py-1 text-right text-ink">{row.open}</div>
            <div className={clsx('num border-t border-line py-1 text-right', z ? 'text-ink' : 'text-mute')}>{row.close}</div>
            <div className={clsx('num border-t border-line py-1 text-right', row.tone ?? 'text-ink')}>{row.actual}</div>
          </Fragment>
        ))}
      </div>
    </div>
  );
}
