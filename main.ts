// Nonogram solver — fast deterministic line solving + search.
//
// Method (written from the bounty rules, no starter code used):
//  * Every row and column is solved by an exact dynamic program over its
//    clue blocks: a forward table of which prefixes are placeable and a
//    backward table of which suffixes are placeable. From those two tables
//    each cell is classified as must-fill, must-empty, or still free, so a
//    line solve never enumerates placements and never explodes on lines
//    with many tiny blocks (the common case in random planted grids).
//  * Lines are propagated with a dirty queue until a fixed point: a cell
//    fixed by a row re-queues its column and vice versa.
//  * If propagation stalls, the solver searches. It branches on the
//    unfinished line with the fewest unknown cells, counting that
//    line's completions with a capped DP: when the line has few
//    completions it tries each placement in turn; otherwise it branches
//    on the single cell of that line whose line marginal is farthest
//    from a coin flip, trying the value the line favours first.
//  * The search budget is counted in search nodes, never in wall-clock
//    time, so two executions on the same set write byte-identical output.
//    A puzzle whose node budget is exhausted still gets a well-formed
//    grid written (unfilled cells become '.'), so every instance is
//    always answered in the stated format.
//
// Runtime: Node 22, plain TypeScript with erasable syntax only, no
// dependencies, no network, no clock, no randomness.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const INPUT_DIR = process.argv[2] ?? "/input";
const OUTPUT_DIR = process.argv[3] ?? "/output";

// Deterministic work budgets (nodes of search, not seconds). The limits
// are deliberately small for big grids: on the practice set the 60-70
// cell puzzles do not solve even at 20,000 nodes, so a large limit there
// would only burn the shared 60 s wall. Small puzzles solve in a few
// hundred nodes, so their limit is only a safety net.
const NODE_LIMIT_SMALL = 10000;
const NODE_LIMIT_MEDIUM = 4000;
const NODE_LIMIT_LARGE = 1000;
const BRANCH_PLACEMENT_CAP = 64;
const COUNT_CAP = 100000;

type Clues = number[][];

interface Puzzle {
  id: string;
  w: number;
  h: number;
  rows: Clues;
  cols: Clues;
  density: number;
}

function parsePuzzle(id: string, text: string): Puzzle {
  const lines = text.split(/\r?\n/);
  const head = lines[0].trim().split(/\s+/).map(Number);
  const w = head[0];
  const h = head[1];
  const clueOf = (line: string | undefined): number[] => {
    if (line === undefined) return [];
    const s = line.trim();
    if (s === "" || s === "0") return [];
    return s.split(/\s+/).map(Number);
  };
  const rows: Clues = [];
  for (let r = 0; r < h; r++) rows.push(clueOf(lines[1 + r]));
  const cols: Clues = [];
  for (let c = 0; c < w; c++) cols.push(clueOf(lines[1 + h + c]));
  let filled = 0;
  for (const cl of rows) for (const b of cl) filled += b;
  return { id, w, h, rows, cols, density: filled / Math.max(1, w * h) };
}

// ---------------------------------------------------------------------------
// Line solving by forward/backward DP over block placements.
// known[i]: -1 unknown, 0 empty, 1 filled. out[i] receives the forced value
// (or the known value) for every cell. Returns -1 on contradiction, else
// the number of cells whose value changed (0 = line already stable).
// Scratch buffers are owned by the caller and reused across calls.
// ---------------------------------------------------------------------------
class LineSolver {
  // Four boolean DPs over (position p, blocks placed k), stride S = m+1:
  //   E[k][p]: first k blocks placed in cells [0,p), cell p-1 empty (p==0 ok)
  //   F[k][p]: first k blocks placed in cells [0,p), no condition on p-1
  //   G[k][p]: blocks k.. placed in cells [p,n), no condition on p
  //   H[k][p]: blocks k.. placed in cells [p,n), cell p empty (p==n ok)
  // E/F are computed forward, G/H backward. A cell is forced by testing
  // both values against these tables; no placement is ever enumerated.
  dpE: Uint8Array;
  dpF: Uint8Array;
  dpG: Uint8Array;
  dpH: Uint8Array;
  cnt: Float64Array;
  changedIdx: number[];
  // Prefix counts of known-empty / known-filled cells, for O(1) block-fit
  // tests inside the DPs (a block fits iff it covers no known-empty cell).
  zeroPref: Int32Array;
  onePref: Int32Array;

  constructor(maxN: number, maxM: number) {
    const size = (maxN + 1) * (maxM + 1);
    this.dpE = new Uint8Array(size);
    this.dpF = new Uint8Array(size);
    this.dpG = new Uint8Array(size);
    this.dpH = new Uint8Array(size);
    this.cnt = new Float64Array(size);
    this.changedIdx = [];
    this.zeroPref = new Int32Array(maxN + 1);
    this.onePref = new Int32Array(maxN + 1);
  }

  // Fill zeroPref/onePref from a known line (length n).
  prefix(known: Int8Array, n: number): void {
    let z = 0;
    let o = 0;
    this.zeroPref[0] = 0;
    this.onePref[0] = 0;
    for (let i = 0; i < n; i++) {
      if (known[i] === 0) z++;
      else if (known[i] === 1) o++;
      this.zeroPref[i + 1] = z;
      this.onePref[i + 1] = o;
    }
  }

  solve(known: Int8Array, clues: number[], n: number, out: Int8Array): number {
    const m = clues.length;
    const S = m + 1;
    const E = this.dpE;
    const F = this.dpF;
    const G = this.dpG;
    const H = this.dpH;
    const region = (n + 1) * S;
    E.fill(0, 0, region);
    F.fill(0, 0, region);
    G.fill(0, 0, region);
    H.fill(0, 0, region);
    this.prefix(known, n);
    const zeroPref = this.zeroPref;
    // Forward tables.
    E[0] = 1; // E[0][0]
    for (let p = 0; p <= n; p++) {
      if (p > 0) {
        const prev = (p - 1) * S;
        const base = p * S;
        const emptyOk = known[p - 1] !== 1 ? 1 : 0;
        for (let k = 0; k <= m; k++) E[base + k] = emptyOk & F[prev + k];
      }
      const base = p * S;
      for (let k = 0; k <= m; k++) {
        if (E[base + k] === 1) { F[base + k] = 1; continue; }
        if (k === 0) continue;
        const L = clues[k - 1];
        if (p < L) continue;
        // Block k-1 ends at p-1; the cell before it (p-L-1) must be the
        // separator, which is exactly what E[k-1][p-L] states.
        if (zeroPref[p] - zeroPref[p - L] === 0 && E[(p - L) * S + k - 1] === 1) F[base + k] = 1;
      }
    }
    if (F[n * S + m] === 0) return -1;
    // Backward tables.
    G[n * S + m] = 1;
    H[n * S + m] = 1;
    for (let p = n - 1; p >= 0; p--) {
      const base = p * S;
      const next = (p + 1) * S;
      const emptyOk = known[p] !== 1 ? 1 : 0;
      for (let k = 0; k <= m; k++) H[base + k] = emptyOk & G[next + k];
      for (let k = 0; k <= m; k++) {
        if (H[base + k] === 1) { G[base + k] = 1; continue; }
        if (k >= m) continue;
        const L = clues[k];
        const end0 = p + L;
        if (end0 > n) continue;
        if (zeroPref[end0] - zeroPref[p] !== 0) continue;
        if (end0 === n) {
          if (k + 1 === m) G[base + k] = 1;
        } else if (known[end0] !== 1 && G[(end0 + 1) * S + k + 1] === 1) {
          G[base + k] = 1;
        }
      }
    }
    this.changedIdx.length = 0;
    for (let i = 0; i < n; i++) {
      let canEmpty = false;
      for (let k = 0; k <= m; k++) {
        if (F[i * S + k] === 1 && G[(i + 1) * S + k] === 1) { canEmpty = true; break; }
      }
      let canFill = false;
      for (let k = 0; k < m && !canFill; k++) {
        const L = clues[k];
        const lo = Math.max(0, i - L + 1);
        const hi = Math.min(i, n - L);
        for (let s = lo; s <= hi; s++) {
          if (E[s * S + k] === 0) continue;
          if (zeroPref[s + L] - zeroPref[s] !== 0) continue;
          const end0 = s + L;
          if (end0 === n) {
            if (k + 1 === m) { canFill = true; break; }
          } else if (known[end0] !== 1 && G[(end0 + 1) * S + k + 1] === 1) {
            canFill = true; break;
          }
        }
      }
      const kv = known[i];
      if (kv === 1) {
        if (!canFill) return -1;
        out[i] = 1;
      } else if (kv === 0) {
        if (!canEmpty) return -1;
        out[i] = 0;
      } else {
        if (!canEmpty && !canFill) return -1;
        if (canFill && !canEmpty) { out[i] = 1; this.changedIdx.push(i); }
        else if (canEmpty && !canFill) { out[i] = 0; this.changedIdx.push(i); }
        else out[i] = -1;
      }
    }
    return this.changedIdx.length;
  }

  // Number of completions of a line, capped at cap+1 (0 means impossible).
  count(known: Int8Array, clues: number[], n: number, cap: number): number {
    const m = clues.length;
    const S = m + 1;
    const cnt = this.cnt;
    cnt.fill(0, 0, (n + 1) * S);
    cnt[0] = 1;
    this.prefix(known, n);
    const zeroPref = this.zeroPref;
    for (let p = 0; p < n; p++) {
      const base = p * S;
      const next = (p + 1) * S;
      for (let k = 0; k <= m; k++) {
        const cur = cnt[base + k];
        if (cur === 0) continue;
        if (known[p] !== 1) {
          const v = cnt[next + k] + cur;
          cnt[next + k] = v > cap ? cap + 1 : v;
        }
        if (k < m) {
          const L = clues[k];
          const end0 = p + L;
          if (end0 <= n && zeroPref[end0] - zeroPref[p] === 0) {
            let ok = true;
            let end = end0;
            if (end < n) {
              if (known[end] === 1) ok = false;
              else end++;
            }
            if (ok) {
              const v = cnt[end * S + k + 1] + cur;
              cnt[end * S + k + 1] = v > cap ? cap + 1 : v;
            }
          }
        }
      }
    }
    return cnt[n * S + m];
  }
}

// Enumerate every placement of a line as a filled Int8Array (1/0), in
// deterministic order (block starts increasing). Stops after `limit`
// placements; returns the placements found.
function enumeratePlacements(
  known: Int8Array, clues: number[], n: number, limit: number,
): Int8Array[] {
  const m = clues.length;
  const out: Int8Array[] = [];
  const starts = new Int32Array(m);
  const rec = (k: number, pos: number): void => {
    if (out.length >= limit) return;
    if (k === m) {
      for (let j = pos; j < n; j++) if (known[j] === 1) return;
      const line = new Int8Array(n);
      for (let b = 0; b < m; b++) {
        for (let j = 0; j < clues[b]; j++) line[starts[b] + j] = 1;
      }
      out.push(line);
      return;
    }
    // Minimum room the remaining blocks need after this one.
    let rest = 0;
    for (let b = k + 1; b < m; b++) rest += clues[b] + 1;
    const maxStart = n - clues[k] - rest;
    for (let s = pos; s <= maxStart; s++) {
      // Cells [pos, s) must be empty; a known fill there can never be
      // covered by a later block, so larger s cannot fix it either.
      let blocked = false;
      for (let j = pos; j < s; j++) {
        if (known[j] === 1) { blocked = true; break; }
      }
      if (blocked) break;
      let ok = true;
      for (let j = s; j < s + clues[k]; j++) {
        if (known[j] === 0) { ok = false; break; }
      }
      if (!ok) continue;
      const after = s + clues[k];
      if (after < n && known[after] === 1) continue;
      starts[k] = s;
      rec(k + 1, after < n ? after + 1 : after);
      if (out.length >= limit) return;
    }
  };
  rec(0, 0);
  return out;
}

class PuzzleSolver {
  p: Puzzle;
  ls: LineSolver;
  nodes: number;
  nodeLimit: number;
  aborted: boolean;
  lineKnown: Int8Array;
  lineOut: Int8Array;
  // Reusable buffers for single-line marginals (forward/backward counts).
  margFwd: Float64Array;
  margBwd: Float64Array;
  margOut: Float64Array;
  margZero: Int32Array;

  constructor(p: Puzzle) {
    this.p = p;
    let maxM = 0;
    for (const cl of p.rows) maxM = Math.max(maxM, cl.length);
    for (const cl of p.cols) maxM = Math.max(maxM, cl.length);
    this.ls = new LineSolver(Math.max(p.w, p.h), maxM);
    this.nodes = 0;
    this.nodeLimit =
      p.w * p.h <= 1600
        ? NODE_LIMIT_SMALL
        : p.w * p.h <= 2500
          ? NODE_LIMIT_MEDIUM
          : NODE_LIMIT_LARGE;
    this.aborted = false;
    this.lineKnown = new Int8Array(Math.max(p.w, p.h));
    this.lineOut = new Int8Array(Math.max(p.w, p.h));
    const msize = (Math.max(p.w, p.h) + 1) * (maxM + 1);
    this.margFwd = new Float64Array(msize);
    this.margBwd = new Float64Array(msize);
    this.margOut = new Float64Array(Math.max(p.w, p.h));
    this.margZero = new Int32Array(Math.max(p.w, p.h) + 1);
  }

  // Propagate one grid to a fixed point with a dirty queue. `seeds` are
  // the line ids (row r, column c as h+c) to start from; when omitted,
  // every line is seeded. Returns false on contradiction.
  // Seeding matters for speed: after a single-cell assignment only its
  // row and column (and their knock-ons) can change, so a search node
  // re-solves a handful of lines instead of all of them.
  propagate(grid: Int8Array, seeds?: number[]): boolean {
    const { w, h } = this.p;
    const total = h + w;
    const inQ = new Uint8Array(total);
    const queue: number[] = [];
    const seedAll = seeds === undefined;
    if (seedAll) {
      for (let i = 0; i < total; i++) { queue.push(i); inQ[i] = 1; }
    } else {
      for (const id of seeds) {
        if (inQ[id] === 0) { inQ[id] = 1; queue.push(id); }
      }
    }
    let head = 0;
    const enqueue = (id: number): void => {
      if (inQ[id] === 0) { inQ[id] = 1; queue.push(id); }
    };
    while (head < queue.length) {
      const id = queue[head++];
      inQ[id] = 0;
      if (id < h) {
        const r = id;
        for (let c = 0; c < w; c++) this.lineKnown[c] = grid[r * w + c];
        const changed = this.ls.solve(this.lineKnown, this.p.rows[r], w, this.lineOut);
        if (changed < 0) return false;
        if (changed > 0) {
          for (const c of this.ls.changedIdx) {
            grid[r * w + c] = this.lineOut[c];
            enqueue(h + c);
          }
        }
      } else {
        const c = id - h;
        for (let r = 0; r < h; r++) this.lineKnown[r] = grid[r * w + c];
        const changed = this.ls.solve(this.lineKnown, this.p.cols[c], h, this.lineOut);
        if (changed < 0) return false;
        if (changed > 0) {
          for (const r of this.ls.changedIdx) {
            grid[r * w + c] = this.lineOut[r];
            enqueue(r);
          }
        }
      }
    }
    return true;
  }

  unknownCount(grid: Int8Array): number {
    let n = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i] === -1) n++;
    return n;
  }

  // Marginal probability that each cell of one line is filled, over all
  // completions of that line consistent with its known cells. Written
  // into this.margOut. Used only to order values inside the chosen line.
  lineMarginals(known: Int8Array, clues: number[], n: number): void {
    const m = clues.length;
    const S = m + 1;
    const fwd = this.margFwd;
    const bwd = this.margBwd;
    const size = (n + 1) * S;
    fwd.fill(0, 0, size);
    bwd.fill(0, 0, size);
    fwd[0] = 1;
    // Prefix counts of known-empty cells for O(1) block-fit tests.
    const zp = this.margZero;
    zp[0] = 0;
    for (let i = 0; i < n; i++) zp[i + 1] = zp[i] + (known[i] === 0 ? 1 : 0);
    for (let p = 0; p < n; p++) {
      for (let k = 0; k <= m; k++) {
        const cur = fwd[p * S + k];
        if (cur === 0) continue;
        if (known[p] !== 1) fwd[(p + 1) * S + k] += cur;
        if (k < m) {
          const L = clues[k];
          const end0 = p + L;
          if (end0 <= n && zp[end0] - zp[p] === 0) {
            let end = end0;
            let ok = true;
            if (end < n) {
              if (known[end] === 1) ok = false;
              else end++;
            }
            if (ok) fwd[end * S + k + 1] += cur;
          }
        }
      }
    }
    bwd[n * S + m] = 1;
    for (let p = n - 1; p >= 0; p--) {
      for (let k = m; k >= 0; k--) {
        let v = 0;
        if (known[p] !== 1) v += bwd[(p + 1) * S + k];
        if (k < m) {
          const L = clues[k];
          const end0 = p + L;
          if (end0 <= n && zp[end0] - zp[p] === 0) {
            let end = end0;
            let ok = true;
            if (end < n) {
              if (known[end] === 1) ok = false;
              else end++;
            }
            if (ok) v += bwd[end * S + k + 1];
          }
        }
        bwd[p * S + k] = v;
      }
    }
    const total = fwd[n * S + m];
    const out = this.margOut;
    for (let i = 0; i < n; i++) {
      let fill = 0;
      for (let k = 0; k < m; k++) {
        const L = clues[k];
        const lo = Math.max(0, i - L + 1);
        const hi = Math.min(i, n - L);
        for (let s = lo; s <= hi; s++) {
          if (s > 0 && known[s - 1] === 1) continue;
          if (zp[s + L] - zp[s] !== 0) continue;
          let end = s + L;
          if (end < n) {
            if (known[end] === 1) continue;
            end++;
          }
          fill += fwd[s * S + k] * bwd[end * S + k + 1];
        }
      }
      out[i] = total > 0 ? fill / total : 0.5;
    }
  }

  // The unfinished line with the fewest unknown cells (tie: fewest
  // completions, counted with a cap). Returns null when fully assigned.
  pickLine(grid: Int8Array): { isRow: boolean; idx: number; count: number } | null {
    const { w, h } = this.p;
    let bestUnk = 1 << 30;
    let best: { isRow: boolean; idx: number; count: number } | null = null;
    const consider = (isRow: boolean, idx: number, unk: number): void => {
      if (unk === 0 || unk > bestUnk) return;
      if (unk === bestUnk && best !== null) return; // keep the first at this level; count below refines ties
      bestUnk = unk;
      best = { isRow, idx, count: -1 };
    };
    for (let r = 0; r < h; r++) {
      let unk = 0;
      for (let c = 0; c < w; c++) if (grid[r * w + c] === -1) unk++;
      consider(true, r, unk);
    }
    for (let c = 0; c < w; c++) {
      let unk = 0;
      for (let r = 0; r < h; r++) if (grid[r * w + c] === -1) unk++;
      consider(false, c, unk);
    }
    if (best === null) return null;
    const countOf = (isRow: boolean, idx: number): number => {
      if (isRow) {
        for (let c = 0; c < w; c++) this.lineKnown[c] = grid[idx * w + c];
        return this.ls.count(this.lineKnown, this.p.rows[idx], w, COUNT_CAP);
      }
      for (let r = 0; r < h; r++) this.lineKnown[r] = grid[r * w + idx];
      return this.ls.count(this.lineKnown, this.p.cols[idx], h, COUNT_CAP);
    };
    return { isRow: best.isRow, idx: best.idx, count: countOf(best.isRow, best.idx) };
  }

  dfs(grid: Int8Array, seeds?: number[]): boolean {
    this.nodes++;
    if (this.nodes > this.nodeLimit) { this.aborted = true; return false; }
    if (!this.propagate(grid, seeds)) return false;
    if (this.unknownCount(grid) === 0) return this.verify(grid);
    const pick = this.pickLine(grid);
    if (pick === null) return this.verify(grid);
    if (pick.count === 0) return false;
    const { w, h } = this.p;
    if (pick.count <= BRANCH_PLACEMENT_CAP) {
      // Branch on every placement of the most constrained line.
      let known: Int8Array;
      let clues: number[];
      let n: number;
      if (pick.isRow) {
        known = new Int8Array(w);
        for (let c = 0; c < w; c++) known[c] = grid[pick.idx * w + c];
        clues = this.p.rows[pick.idx];
        n = w;
      } else {
        known = new Int8Array(h);
        for (let r = 0; r < h; r++) known[r] = grid[r * w + pick.idx];
        clues = this.p.cols[pick.idx];
        n = h;
      }
      const placements = enumeratePlacements(known, clues, n, BRANCH_PLACEMENT_CAP + 1);
      if (placements.length === 0) return false;
      const seeds2: number[] = [];
      if (pick.isRow) {
        seeds2.push(pick.idx);
        for (let c = 0; c < w; c++) seeds2.push(h + c);
      } else {
        seeds2.push(h + pick.idx);
        for (let r = 0; r < h; r++) seeds2.push(r);
      }
      for (const pl of placements) {
        const child = Int8Array.from(grid);
        if (pick.isRow) {
          for (let c = 0; c < w; c++) child[pick.idx * w + c] = pl[c];
        } else {
          for (let r = 0; r < h; r++) child[r * w + pick.idx] = pl[r];
        }
        if (this.dfs(child, seeds2)) { grid.set(child); return true; }
        if (this.aborted) return false;
      }
      return false;
    }
    // Branch on one cell of the most constrained line: the unknown cell
    // whose line marginal is farthest from a coin flip. Try the value
    // the line itself favours first.
    let known: Int8Array;
    let clues: number[];
    let n: number;
    if (pick.isRow) {
      known = new Int8Array(w);
      for (let c = 0; c < w; c++) known[c] = grid[pick.idx * w + c];
      clues = this.p.rows[pick.idx];
      n = w;
    } else {
      known = new Int8Array(h);
      for (let r = 0; r < h; r++) known[r] = grid[r * w + pick.idx];
      clues = this.p.cols[pick.idx];
      n = h;
    }
    this.lineMarginals(known, clues, n);
    let cell = -1;
    let cellVal = this.p.density >= 0.5 ? 1 : 0;
    let bestConf = -1;
    for (let i = 0; i < n; i++) {
      if (known[i] !== -1) continue;
      const conf = Math.abs(this.margOut[i] - 0.5);
      if (conf > bestConf) {
        bestConf = conf;
        cellVal = this.margOut[i] >= 0.5 ? 1 : 0;
        cell = pick.isRow ? pick.idx * w + i : i * w + pick.idx;
      }
    }
    if (cell < 0) return false;
    const r = Math.floor(cell / w);
    const c = cell % w;
    for (let t = 0; t < 2; t++) {
      const v = t === 0 ? cellVal : 1 - cellVal;
      const child = Int8Array.from(grid);
      child[cell] = v;
      if (this.dfs(child, [r, h + c])) { grid.set(child); return true; }
      if (this.aborted) return false;
    }
    return false;
  }

  // Recompute clues from a full grid and compare with the puzzle clues.
  verify(grid: Int8Array): boolean {
    const { w, h } = this.p;
    const cluesOfLine = (vals: number[]): number[] => {
      const out: number[] = [];
      let run = 0;
      for (const v of vals) {
        if (v === 1) run++;
        else if (run > 0) { out.push(run); run = 0; }
      }
      if (run > 0) out.push(run);
      return out;
    };
    const same = (a: number[], b: number[]): boolean =>
      a.length === b.length && a.every((x, i) => x === b[i]);
    const vals: number[] = [];
    for (let r = 0; r < h; r++) {
      vals.length = 0;
      for (let c = 0; c < w; c++) {
        const v = grid[r * w + c];
        if (v === -1) return false;
        vals.push(v);
      }
      if (!same(cluesOfLine(vals), this.p.rows[r])) return false;
    }
    for (let c = 0; c < w; c++) {
      vals.length = 0;
      for (let r = 0; r < h; r++) vals.push(grid[r * w + c]);
      if (!same(cluesOfLine(vals), this.p.cols[c])) return false;
    }
    return true;
  }

  solve(): { grid: Int8Array; solved: boolean; nodes: number } {
    const grid = new Int8Array(this.p.w * this.p.h).fill(-1);
    const ok = this.dfs(grid);
    if (ok) return { grid, solved: true, nodes: this.nodes };
    // Fallback: keep whatever propagation fixed, fill the rest empty so
    // the answer is always a well-formed grid in the stated format.
    const g2 = new Int8Array(this.p.w * this.p.h).fill(-1);
    this.propagate(g2);
    for (let i = 0; i < g2.length; i++) if (g2[i] === -1) g2[i] = 0;
    return { grid: g2, solved: false, nodes: this.nodes };
  }
}

function gridText(grid: Int8Array, w: number, h: number): string {
  const lines: string[] = [];
  for (let r = 0; r < h; r++) {
    let s = "";
    for (let c = 0; c < w; c++) s += grid[r * w + c] === 1 ? "#" : ".";
    lines.push(s);
  }
  return lines.join("\n") + "\n";
}

function main(): void {
  const ids = readdirSync(INPUT_DIR)
    .filter((name) => {
      try {
        return existsSync(join(INPUT_DIR, name, "puzzle.txt"));
      } catch {
        return false;
      }
    })
    .sort();
  for (const id of ids) {
    const text = readFileSync(join(INPUT_DIR, id, "puzzle.txt"), "utf8");
    const puzzle = parsePuzzle(id, text);
    const solver = new PuzzleSolver(puzzle);
    const { grid } = solver.solve();
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "solution.txt"), gridText(grid, puzzle.w, puzzle.h), "utf8");
  }
}

main();
