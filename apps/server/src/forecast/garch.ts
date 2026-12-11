/**
 * GJR-GARCH(1,1) with Student-t innovations (Glosten, Jagannathan & Runkle, 1993; Bollerslev, 1987),
 * fitted by maximum likelihood. Unlike the fixed-persistence volatility used elsewhere, every parameter is
 * estimated from the data: how fast volatility reacts, how long it lasts, how much more a drop moves it
 * than a rise, and how fat the tails are.
 *
 *   σ²ₜ = ω + (α + γ·1[rₜ₋₁ < 0])·r²ₜ₋₁ + β·σ²ₜ₋₁,   rₜ = σₜ·zₜ,  zₜ ~ standardised t(ν)
 */

export interface Garch {
  omega: number;
  alpha: number;
  gamma: number;
  beta: number;
  nu: number;
  /** Mean bar return removed before fitting. */
  mu: number;
}

const logistic = (x: number) => 1 / (1 + Math.exp(-x));

/** Unconstrained vector → parameters that keep the variance positive and the process stationary. */
function unpack(v: number[], variance: number, mu: number): Garch {
  // Persistence below 0.999, split between the shock terms and β.
  const persist = 0.999 * logistic(v[0]);
  const shock = logistic(v[1]);
  const asym = logistic(v[2]);
  const a = persist * shock;
  const alpha = a * (1 - asym);
  const gamma = 2 * a * asym;
  const beta = persist - alpha - gamma / 2;
  const nu = 2.5 + Math.exp(v[3]);
  return { omega: variance * (1 - persist), alpha, gamma, beta, nu, mu };
}

function lgamma(x: number): number {
  // Lanczos approximation.
  const g = 7;
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  x -= 1;
  let a = c[0];
  const t = x + g + 0.5;
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

/** Negative log-likelihood of returns r[0..n) under the parameters. */
function nll(r: Float64Array, g: Garch): number {
  const { omega, alpha, gamma, beta, nu } = g;
  const k = lgamma((nu + 1) / 2) - lgamma(nu / 2) - 0.5 * Math.log(Math.PI * (nu - 2));
  let s2 = omega / Math.max(1e-6, 1 - alpha - gamma / 2 - beta);
  let ll = 0;
  for (let t = 0; t < r.length; t++) {
    if (t > 0) {
      const e = r[t - 1];
      s2 = omega + (alpha + (e < 0 ? gamma : 0)) * e * e + beta * s2;
    }
    if (!(s2 > 0)) return Infinity;
    const z2 = (r[t] * r[t]) / s2;
    ll += k - 0.5 * Math.log(s2) - ((nu + 1) / 2) * Math.log(1 + z2 / (nu - 2));
  }
  return -ll;
}

/** Nelder-Mead simplex minimisation. */
function nelderMead(f: (v: number[]) => number, x0: number[], iters = 250, step = 0.6): number[] {
  const d = x0.length;
  let simplex = [x0, ...x0.map((_, i) => x0.map((x, j) => (i === j ? x + step : x)))].map((v) => ({ v, y: f(v) }));
  for (let it = 0; it < iters; it++) {
    simplex.sort((a, b) => a.y - b.y);
    const best = simplex[0];
    const worst = simplex[d];
    if (Math.abs(worst.y - best.y) < 1e-7 * (1 + Math.abs(best.y))) break;
    const centroid = x0.map((_, j) => simplex.slice(0, d).reduce((a, s) => a + s.v[j], 0) / d);
    const at = (t: number) => centroid.map((c, j) => c + t * (worst.v[j] - c));
    const refl = at(-1);
    const yr = f(refl);
    if (yr < best.y) {
      const exp = at(-2);
      const ye = f(exp);
      simplex[d] = ye < yr ? { v: exp, y: ye } : { v: refl, y: yr };
    } else if (yr < simplex[d - 1].y) {
      simplex[d] = { v: refl, y: yr };
    } else {
      const con = at(0.5);
      const yc = f(con);
      if (yc < worst.y) simplex[d] = { v: con, y: yc };
      else simplex = simplex.map((s, i) => (i === 0 ? s : { v: s.v.map((x, j) => best.v[j] + 0.5 * (x - best.v[j])), y: NaN })).map((s) => ({ v: s.v, y: Number.isNaN(s.y) ? f(s.v) : s.y }));
    }
  }
  simplex.sort((a, b) => a.y - b.y);
  return simplex[0].v;
}

/** Warm-start vector of a previous fit, so refits in the walk-forward converge in a few steps. */
export type GarchStart = number[];
const DEFAULT_START: GarchStart = [4, -1.5, 0, 1.5];

/**
 * Fit on bar log returns r (oldest first). Returns the parameters and the unconstrained vector to warm-start
 * the next fit with.
 */
export function fitGarch(r: Float64Array, start: GarchStart = DEFAULT_START, iters = 250): { model: Garch; start: GarchStart } | null {
  if (r.length < 250) return null;
  let mu = 0;
  for (const x of r) mu += x;
  mu /= r.length;
  const e = Float64Array.from(r, (x) => x - mu);
  let variance = 0;
  for (const x of e) variance += x * x;
  variance /= e.length;
  if (!(variance > 0)) return null;
  const best = nelderMead((v) => nll(e, unpack(v, variance, mu)), start, iters);
  return { model: unpack(best, variance, mu), start: best };
}

/**
 * One-bar-ahead conditional variance for every bar of `logC` (σ²ₜ₊₁ given returns up to t), filtered with
 * fixed parameters. Entry t uses returns up to bar t only.
 */
export function filterVariance(logC: ArrayLike<number>, g: Garch): Float64Array {
  const n = logC.length;
  const out = new Float64Array(n).fill(NaN);
  const uncond = g.omega / Math.max(1e-6, 1 - g.alpha - g.gamma / 2 - g.beta);
  let s2 = uncond;
  for (let t = 1; t < n; t++) {
    const e = logC[t] - logC[t - 1] - g.mu;
    if (Number.isNaN(e)) {
      out[t] = s2;
      continue;
    }
    s2 = g.omega + (g.alpha + (e < 0 ? g.gamma : 0)) * e * e + g.beta * s2;
    out[t] = s2;
  }
  return out;
}

/** Variance of the sum of the next H returns, from the one-step variance (the GARCH term structure). */
export function horizonVariance(g: Garch, nextVar: number, H: number): number {
  const persist = g.alpha + g.gamma / 2 + g.beta;
  const uncond = g.omega / Math.max(1e-6, 1 - persist);
  let total = 0;
  let dev = nextVar - uncond;
  for (let k = 0; k < H; k++) {
    total += uncond + dev;
    dev *= persist;
  }
  return total;
}
