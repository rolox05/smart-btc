/**
 * Gradient-boosted regression trees (Friedman, 2001) with the Huber loss, small enough to fit in the
 * walk-forward test. Trees are shallow and heavily shrunk: on a few thousand overlapping windows, deeper
 * or faster-learning ensembles memorise noise.
 */

export interface BoostParams {
  trees: number;
  depth: number;
  learningRate: number;
  /** Smallest number of rows a leaf may hold. */
  minLeaf: number;
  /** Share of rows each tree is grown on (stochastic gradient boosting). */
  subsample: number;
  /** Huber threshold, in units of the target. */
  delta: number;
  /** Candidate split points per input. */
  bins: number;
}

export const BOOST_DEFAULTS: BoostParams = { trees: 60, depth: 2, learningRate: 0.05, minLeaf: 150, subsample: 0.5, delta: 1, bins: 24 };

/** A tree stored as flat arrays; node 0 is the root, a leaf has feature -1. */
interface Tree {
  feature: Int16Array;
  threshold: Float64Array;
  left: Int32Array;
  right: Int32Array;
  value: Float64Array;
}

export interface Booster {
  base: number;
  trees: Tree[];
  learningRate: number;
}

/** Small deterministic generator, so a refit on the same data gives the same model. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/**
 * Fit on rows of X (n rows, p columns, row-major; column 0 is skipped as the intercept) against y.
 */
export function fitBoost(X: Float64Array, y: Float64Array, n: number, p: number, params: BoostParams = BOOST_DEFAULTS): Booster {
  const F = p - 1;
  // Candidate thresholds per input: evenly spaced quantiles of its values.
  const cuts: Float64Array[] = [];
  const bin = new Uint8Array(n * F);
  for (let f = 0; f < F; f++) {
    const vals = new Float64Array(n);
    for (let i = 0; i < n; i++) vals[i] = X[i * p + f + 1];
    vals.sort();
    const c: number[] = [];
    for (let b = 1; b < params.bins; b++) {
      const v = vals[Math.floor((b / params.bins) * (n - 1))];
      if (!c.length || v > c[c.length - 1]) c.push(v);
    }
    cuts.push(Float64Array.from(c));
    for (let i = 0; i < n; i++) {
      const x = X[i * p + f + 1];
      let k = 0;
      while (k < c.length && x > c[k]) k++;
      bin[i * F + f] = k;
    }
  }

  const sorted = Float64Array.from(y).sort();
  const base = sorted[Math.floor(n / 2)] ?? 0;
  const pred = new Float64Array(n).fill(base);
  const grad = new Float64Array(n);
  const random = rng(n * 7919 + F);
  const trees: Tree[] = [];
  const maxNodes = 2 ** (params.depth + 1);
  const sumB = new Float64Array(params.bins + 1);
  const cntB = new Float64Array(params.bins + 1);

  for (let t = 0; t < params.trees; t++) {
    // Negative gradient of the Huber loss: the residual, clipped.
    for (let i = 0; i < n; i++) {
      const r = y[i] - pred[i];
      grad[i] = r > params.delta ? params.delta : r < -params.delta ? -params.delta : r;
    }
    const rows: number[] = [];
    for (let i = 0; i < n; i++) if (random() < params.subsample) rows.push(i);
    const tree: Tree = {
      feature: new Int16Array(maxNodes).fill(-1),
      threshold: new Float64Array(maxNodes),
      left: new Int32Array(maxNodes),
      right: new Int32Array(maxNodes),
      value: new Float64Array(maxNodes),
    };
    let nodes = 1;
    const grow = (node: number, idx: number[], depth: number) => {
      let s = 0;
      for (const i of idx) s += grad[i];
      tree.value[node] = idx.length ? s / idx.length : 0;
      if (depth >= params.depth || idx.length < 2 * params.minLeaf) return;
      const parent = (s * s) / idx.length;
      let best = { gain: 1e-9, f: -1, k: -1 };
      for (let f = 0; f < F; f++) {
        const nb = cuts[f].length + 1;
        sumB.fill(0, 0, nb);
        cntB.fill(0, 0, nb);
        for (const i of idx) {
          const k = bin[i * F + f];
          sumB[k] += grad[i];
          cntB[k]++;
        }
        let sl = 0;
        let cl = 0;
        for (let k = 0; k < nb - 1; k++) {
          sl += sumB[k];
          cl += cntB[k];
          const cr = idx.length - cl;
          if (cl < params.minLeaf || cr < params.minLeaf) continue;
          const sr = s - sl;
          const gain = (sl * sl) / cl + (sr * sr) / cr - parent;
          if (gain > best.gain) best = { gain, f, k };
        }
      }
      if (best.f < 0) return;
      const L: number[] = [];
      const R: number[] = [];
      for (const i of idx) (bin[i * F + best.f] <= best.k ? L : R).push(i);
      const l = nodes++;
      const r = nodes++;
      tree.feature[node] = best.f;
      tree.threshold[node] = cuts[best.f][best.k];
      tree.left[node] = l;
      tree.right[node] = r;
      grow(l, L, depth + 1);
      grow(r, R, depth + 1);
    };
    grow(0, rows, 0);
    trees.push(tree);
    for (let i = 0; i < n; i++) pred[i] += params.learningRate * leafValue(tree, X, i * p);
  }
  return { base, trees, learningRate: params.learningRate };
}

/** Leaf value for the row starting at X[offset] (column 0 is the intercept). */
function leafValue(tree: Tree, X: ArrayLike<number>, offset: number): number {
  let node = 0;
  while (tree.feature[node] >= 0) node = X[offset + tree.feature[node] + 1] <= tree.threshold[node] ? tree.left[node] : tree.right[node];
  return tree.value[node];
}

/** Prediction for one row laid out like the fitting rows (intercept first). */
export function predictBoost(b: Booster, row: ArrayLike<number>, offset = 0): number {
  let v = b.base;
  for (const tree of b.trees) v += b.learningRate * leafValue(tree, row, offset);
  return v;
}
