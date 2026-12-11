import { markToMarket, type ForecastStamp, type TrackCall, type TrackPosition, type TrackSort } from '@smart-btc/shared';
import clsx from 'clsx';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, List, X } from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { useTrack, useTrackCalls } from '../hooks/useData';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { fmtCompactUsd, fmtPct, fmtProb, fmtUsd } from '../lib/format';
import { LOCALE, useT } from '../lib/i18n';
import { UI } from '../lib/palette';
import { Async, Badge, Card, ChartTip, Legend, Note, Segmented, Stat, Td } from './ui';

type Kind = 'futures' | 'spot';

interface Props {
  kind: Kind;
}

/**
 * The forecast's track record, acted on as trades: three random checks a day open one call per horizon, each
 * closed and scored at its horizon. The long/short tab and the spot tab share the calls and their accuracy;
 * they differ in how each call is traded.
 */
export function TrackPanel({ kind }: Props) {
  const { t, lang } = useT();
  const [horizon, setHorizon] = useState<number | 'all'>('all');
  // The list of calls is only fetched once asked for; the page shows the summaries built from every call.
  const [showAll, setShowAll] = useState(false);
  const query = useTrack();
  const { when, clock } = useDates(lang);

  return (
    <Async query={query} loadingLabel={t('Loading the track record…')}>
      {(r) => {
        const h = horizon === 'all' ? null : horizon;
        const acc = r.accuracy.find((a) => a.horizonHours === h)!;
        const stats = r[kind].find((s) => s.horizonHours === h)!;
        const totalCalls = r.accuracy.find((a) => a.horizonHours == null)!;
        const nextOpen = r.slots.find((s) => s.state === 'pending');
        const horizonList = r.horizons.map((x) => hoursLabel(x, t)).join(' / ');
        const pnlTone = (x: number | null | undefined) => (x == null || x === 0 ? undefined : x > 0 ? 'up' : 'down');
        // The whole spot wallet is shared by every horizon, so a single horizon shows its trades' running P&L instead.
        const walletView = kind === 'spot' && h == null;
        const points = r.equity.find((e) => e.horizonHours === h)?.points ?? [];
        const equity = points.map((e) => ({ t: e.t, a: kind === 'futures' ? e.futuresPnlUsd : walletView ? e.spotValueUsd : e.spotPnlUsd, b: e.holdValueUsd }));

        return (
          <div className="flex flex-col gap-3">
            <Card title={kind === 'futures' ? t('Long/short track') : t('Spot track')} right={query.isFetching ? <span className="text-[11px] text-mute">{t('updating…')}</span> : null}>
              <p className="text-xs leading-relaxed text-ink2">
                {kind === 'futures'
                  ? t('Three times a day, at random times, the forecast for {h} ahead is acted on: a long when it gives more than even odds of a higher price, a short when less. Each position is {usd} with no leverage and is closed at its horizon.', { h: horizonList, usd: fmtUsd(r.futuresNotionalUsd) })
                  : t('Three times a day, at random times, the forecast for {h} ahead is acted on from a virtual wallet that started with {usd}, half cash and half BTC: it buys with {share} of the cash when the forecast favours a rise, and sells {share} of the BTC when it favours a fall. Each trade is reversed at its horizon.', { h: horizonList, usd: fmtUsd(r.wallet.startUsd * 2), share: fmtProb(r.spotTradeShare) })}{' '}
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
                options={[{ value: 'all' as const, label: t('All') }, ...r.horizons.map((d) => ({ value: d, label: hoursLabel(d, t) }))]}
                onChange={setHorizon}
              />
            </div>

            {totalCalls.closed + totalCalls.open === 0 && (
              <Note>
                {nextOpen
                  ? t('No calls yet. The next check runs at {time}; the first results arrive once the {h} calls close.', { time: clock(nextOpen.at), h: hoursLabel(r.horizons[0], t) })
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
              {r.nextCloseAt != null && !acc.closed && <p className="mt-2 text-[11px] text-mute">{t('First call closes {when}.', { when: when(r.nextCloseAt) })}</p>}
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
              {stats.horizonHours != null && kind === 'spot' && <p className="mt-2 text-[11px] text-mute">{t('The wallet figures cover every horizon together.')}</p>}
            </Card>

            {equity.length >= 2 && (
              <Card
                title={walletView ? t('Wallet value') : t('Running P&L')}
                right={h != null ? <span className="text-[11px] text-mute">{t('{h} calls only', { h: hoursLabel(h, t) })}</span> : null}
              >
                <div className="h-44">
                  <ResponsiveContainer>
                    <LineChart data={equity} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                      <CartesianGrid stroke={UI.grid} vertical={false} />
                      <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tickFormatter={(x: number) => when(x, false)} tick={{ fontSize: 10, fill: UI.mute }} stroke={UI.line} />
                      <YAxis width={52} tickFormatter={(x: number) => fmtCompactUsd(x)} tick={{ fontSize: 10, fill: UI.mute }} stroke={UI.line} domain={['auto', 'auto']} />
                      {!walletView && <ReferenceLine y={0} stroke={UI.line} />}
                      <Tooltip
                        content={({ active, payload }) =>
                          active && payload?.length ? (
                            <ChartTip
                              title={when(Number(payload[0].payload.t))}
                              rows={[
                                { label: walletView ? t('Wallet') : t('P&L'), value: walletView ? fmtUsd(Number(payload[0].payload.a)) : money(Number(payload[0].payload.a)), color: UI.accent },
                                ...(walletView ? [{ label: t('Untouched'), value: fmtUsd(Number(payload[0].payload.b)), color: UI.mute }] : []),
                              ]}
                            />
                          ) : null
                        }
                      />
                      <Line dataKey="a" stroke={UI.accent} dot={false} strokeWidth={1.75} isAnimationActive={false} />
                      {walletView && <Line dataKey="b" stroke={UI.mute} dot={false} strokeDasharray="4 3" strokeWidth={1.25} isAnimationActive={false} />}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
                {walletView && <Legend items={[{ label: t('Wallet'), color: UI.accent }, { label: t('Untouched wallet'), color: UI.mute, dashed: true }]} />}
              </Card>
            )}

            {showAll ? (
              <CallsTable kind={kind} horizon={h} onClose={() => setShowAll(false)} />
            ) : (
              <Card title={t('Transactions')} right={<span className="num text-[11px] text-mute">{t('{n} scored · {o} open', { n: acc.closed, o: acc.open })}</span>}>
                <div className="flex items-center justify-between gap-3">
                  <p className="text-xs text-ink2">{t('Every call is recorded with the forecast at its open and close. The list loads only when you open it.')}</p>
                  <button
                    className="flex shrink-0 items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-xs text-ink hover:bg-raised disabled:opacity-40"
                    onClick={() => setShowAll(true)}
                    disabled={acc.closed + acc.open === 0}
                  >
                    <List size={13} />
                    {t('View all transactions')}
                  </button>
                </div>
              </Card>
            )}
          </div>
        );
      }}
    </Async>
  );
}

function useDates(lang: ReturnType<typeof useT>['lang']) {
  const locale = LOCALE[lang];
  return {
    when: (ms: number, withTime = true) =>
      new Date(ms).toLocaleString(locale, { day: 'numeric', month: 'short', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) }),
    day: (ms: number) => new Date(ms).toLocaleDateString(locale, { day: 'numeric', month: 'short' }),
    clock: (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
  };
}

/** Every recorded call, fetched a page at a time from the server and sortable on any column. */
function CallsTable({ kind, horizon, onClose }: { kind: Kind; horizon: number | null; onClose: () => void }) {
  const { t, lang } = useT();
  const { when, day, clock } = useDates(lang);
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<{ by: TrackSort; dir: 'asc' | 'desc' }>({ by: 'opened', dir: 'desc' });
  const [openId, setOpenId] = useState<string | null>(null);
  // A new horizon starts again from the first page.
  const [shownHorizon, setShownHorizon] = useState(horizon);
  if (shownHorizon !== horizon) {
    setShownHorizon(horizon);
    setPage(0);
    setOpenId(null);
  }
  const query = useTrackCalls({ kind, horizon, page, sort: sort.by, dir: sort.dir }, true);
  const onSort = (by: TrackSort) => {
    // A new column starts from its highest value (newest, longest, biggest); the same column flips.
    setSort((s) => (s.by === by ? { by, dir: s.dir === 'desc' ? 'asc' : 'desc' } : { by, dir: 'desc' }));
    setPage(0);
    setOpenId(null);
  };
  const head = (by: TrackSort, label: ReactNode, opts: { right?: boolean; title?: string } = {}) => (
    <SortTh by={by} sort={sort} onSort={onSort} {...opts}>
      {label}
    </SortTh>
  );

  return (
    <Card
      title={t('Transactions')}
      right={
        <div className="flex items-center gap-2">
          {query.isFetching && <span className="text-[11px] text-mute">{t('updating…')}</span>}
          <button className="rounded p-0.5 text-mute hover:bg-raised hover:text-ink" onClick={onClose} aria-label={t('Hide transactions')} title={t('Hide transactions')}>
            <X size={14} />
          </button>
        </div>
      }
    >
      <Async query={query} loadingLabel={t('Loading transactions…')}>
        {(r) => {
          const pages = Math.max(1, Math.ceil(r.total / r.pageSize));
          return (
            <>
              {r.calls.length ? (
                <div className={clsx('-mx-1.5 overflow-x-auto', query.isPlaceholderData && 'opacity-60')}>
                  <table className="w-full">
                    <thead>
                      <tr>
                        {head('opened', t('Opened'))}
                        {head('horizon', t('Days'), { right: true, title: t('Horizon') })}
                        {head('pUp', t('P(up)'), { right: true, title: t('Chance of a higher price at the horizon, at the open') })}
                        {head('side', t('Side'))}
                        {head('change', t('Change'), { right: true, title: t('Price move, mid to mid') })}
                        {head('pnl', t('P&L'), { right: true })}
                      </tr>
                    </thead>
                    <tbody>
                      {r.calls.map((c) => {
                        const p = c[kind];
                        const expanded = openId === c.id;
                        return (
                          <Fragment key={c.id}>
                            <tr className="cursor-pointer border-t border-line hover:bg-raised/60" onClick={() => setOpenId(expanded ? null : c.id)} aria-expanded={expanded}>
                              <Td className="text-ink2">
                                {day(c.openedAt)}
                                <div className="text-[10px] text-mute">
                                  {clock(c.openedAt)}
                                  {c.backfilled && (
                                    <span className="ml-1 rounded bg-raised px-1 text-[9px] uppercase tracking-wider" title={t('Added afterwards: the reading was rebuilt from the bars closed at that time.')}>
                                      {t('rebuilt')}
                                    </span>
                                  )}
                                </div>
                              </Td>
                              <Td right>
                                {hoursLabel(c.horizonHours, t)}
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
                                {p.pnlUsd != null ? money(p.pnlUsd) : p.side !== 'none' && r.price ? <span className="text-mute">{money(markToMarket(p, r.price, c.slippagePct, kind))}</span> : '–'}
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
              {pages > 1 && (
                <Pager
                  page={r.page}
                  pages={pages}
                  from={r.page * r.pageSize + 1}
                  to={Math.min(r.total, (r.page + 1) * r.pageSize)}
                  total={r.total}
                  loading={query.isPlaceholderData}
                  onPage={(p) => {
                    setPage(p);
                    setOpenId(null);
                  }}
                />
              )}
              <p className="mt-2 text-[11px] text-mute">{t('Grey figures on open calls are where they stand at the current price, after the exit slippage. Click a call for the forecast at its open and close.')}</p>
            </>
          );
        }}
      </Async>
    </Card>
  );
}

function SortTh({ by, sort, onSort, right, title, children }: { by: TrackSort; sort: { by: TrackSort; dir: 'asc' | 'desc' }; onSort: (by: TrackSort) => void; right?: boolean; title?: string; children: ReactNode }) {
  const { t } = useT();
  const active = sort.by === by;
  const Icon = !active ? ArrowUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th
      title={title}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={clsx('whitespace-nowrap px-1.5 py-1 text-[10px] font-medium uppercase tracking-wider', right ? 'text-right' : 'text-left', active ? 'text-ink' : 'text-mute')}
    >
      <button
        className={clsx('inline-flex items-center gap-0.5 uppercase tracking-wider hover:text-ink', right && 'flex-row-reverse')}
        onClick={() => onSort(by)}
        aria-label={t('Sort by {col}', { col: title ?? String(children) })}
      >
        {children}
        <Icon size={10} className={clsx(!active && 'opacity-40')} />
      </button>
    </th>
  );
}

function Pager({ page, pages, from, to, total, loading, onPage }: { page: number; pages: number; from: number; to: number; total: number; loading: boolean; onPage: (p: number) => void }) {
  const { t } = useT();
  const btn = 'rounded border border-line p-1 text-ink2 hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent';
  return (
    <nav aria-label={t('Pages of calls')} className="mt-2 flex items-center justify-between gap-2 border-t border-line pt-2 text-[11px] text-mute">
      <span className={clsx('num', loading && 'opacity-60')}>{t('{from}–{to} of {total}', { from, to, total })}</span>
      <div className="flex items-center gap-1">
        <button className={btn} onClick={() => onPage(0)} disabled={page === 0} aria-label={t('First page')} title={t('First page')}>
          <ChevronsLeft size={13} />
        </button>
        <button className={btn} onClick={() => onPage(page - 1)} disabled={page === 0} aria-label={t('Previous page')} title={t('Previous page')}>
          <ChevronLeft size={13} />
        </button>
        <span className="num px-1.5 text-ink2">{t('Page {n} of {m}', { n: page + 1, m: pages })}</span>
        <button className={btn} onClick={() => onPage(page + 1)} disabled={page >= pages - 1} aria-label={t('Next page')} title={t('Next page')}>
          <ChevronRight size={13} />
        </button>
        <button className={btn} onClick={() => onPage(pages - 1)} disabled={page >= pages - 1} aria-label={t('Last page')} title={t('Last page')}>
          <ChevronsRight size={13} />
        </button>
      </div>
    </nav>
  );
}

/** Signed dollars: -$1,234 rather than $-1,234. */
const money = (x: number | null | undefined) => (x != null && x < 0 ? `-${fmtUsd(-x)}` : fmtUsd(x));

function strengthLabel(s: 'neutral' | 'slight' | 'clear', t: ReturnType<typeof useT>['t']) {
  return s === 'neutral' ? t('Near even') : s === 'slight' ? t('Slight lean') : t('Clear lean');
}

/** A horizon in hours as the app writes durations: 4h below a day, 7d from a day up. */
function hoursLabel(hours: number, t: ReturnType<typeof useT>['t']) {
  return hours < 24 ? t('{n}h', { n: hours }) : t('{n}d', { n: Math.round(hours / 24) });
}

function daysLeft(closesAt: number, now: number, t: ReturnType<typeof useT>['t']) {
  const hours = Math.max(0, (closesAt - now) / 3_600_000);
  return hours >= 36 ? t('{n}d', { n: Math.round(hours / 24) }) : t('{n}h', { n: Math.max(1, Math.round(hours)) });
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
        {c.backfilled && <span>{t('Added afterwards: the reading was rebuilt from the bars closed at that time, without the live order books or the event calendar of that day.')}</span>}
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
