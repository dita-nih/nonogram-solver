/**
 * Nonogram solver — make.fun entry (Node 22, stdlib only, no network).
 *
 * Run as: node /bot/main.ts
 * Reads every instance at /input/<id>/puzzle.txt and writes
 * /output/<id>/solution.txt (one line per puzzle row, '#' filled, '.' empty).
 * If MAKEFUN_OUTPUT_DIR is set, the same files are mirrored there too.
 *
 * Determinism: the search budget is a NODE count, never wall-clock time.
 * No Date, no Math.random, no environment-dependent variation: two runs
 * write byte-identical files.
 *
 * Algorithm: line solving by exact forward/backward dynamic programming
 * (every placement of every row/column is considered; a cell is fixed only
 * when every placement agrees) + queue propagation to a fixpoint +
 * probing (try both values of an unknown cell; if one value contradicts,
 * the other is forced) + depth-first search that branches on the
 * placements of the most constrained line (fewest placements), falling
 * back to a single-cell branch when a line has too many placements to
 * enumerate. The search uses seeded-random placement order and geometric
 * restarts (each attempt gets a bigger node cap), so restarts explore
 * different paths; the seed is fixed, so two runs write byte-identical
 * files.
 *
 * puzzle.txt format (assumptions — the kit's generator header could not be
 * read, so the parser is tolerant):
 *   - first non-empty line: "W H" (width height, space separated;
 *     "WxH" and "W,H" also accepted)
 *   - then H lines of row clues, top to bottom, then W lines of column
 *     clues, left to right
 *   - each clue line holds space- or comma-separated block lengths;
 *     an empty line or "0" means no blocks
 *   - missing lines are treated as empty clues; extra lines are ignored
 */
import fs from "node:fs";
import path from "node:path";

const UNKNOWN = 0;
const EMPTY = 1;
const FILLED = 2;

// Placement counts are capped: a line with more than this many placements
// is reported as COUNT_CAP (i.e. "very many").
const COUNT_CAP = 10000;
// Branch on a line's placements only when it has at most this many.
const ENUM_LIMIT = 256;
// Seeded RNG (mulberry32): deterministic across runs. Used only to order
// branch placements, so two runs still write byte-identical files.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Deterministic search budget, per puzzle, counted in DFS nodes.
const NODE_BUDGET = 5000;
// Nodes allowed per restart attempt, starting here and doubling every
// attempt (geometric restarts). A restart abandons a search path that is
// going nowhere and retries with different (seeded) placement order: with
// many solutions in the puzzle this beats systematic DFS, whose runtime is
// heavy-tailed here. Doubling guarantees an attempt eventually runs deep
// enough for puzzles that need a long path.
// Deterministic probing budget, per puzzle, counted in probe operations
// (one probe = one trial assignment + propagation). Probing forces cells
// whose one value contradicts, which line solving alone cannot see.
const PROBE_BUDGET = 3000;
const PROBE_ROUNDS = 5;
// Stop a probing round after this many probes in a row force nothing.
const PROBE_IDLE_LIMIT = 800;
// Guard against pathological recursion depth.
const MAX_DEPTH = 1000;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseClueLine(s) {
  const t = s.trim();
  if (t === "" || t === "0") return [];
  const out = [];
  for (const part of t.split(/[\s,;]+/)) {
    if (part === "") continue;
    const n = parseInt(part, 10);
    if (!Number.isNaN(n) && n > 0) out.push(n);
  }
  return out;
}

function parsePuzzle(text) {
  const lines = text.split(/\r?\n/);
  let i = 0;
  // Find the header: the first line (within the first few non-empty lines)
  // holding at least two integers.
  let W = 0;
  let H = 0;
  let scanned = 0;
  while (i < lines.length && scanned < 5) {
    const t = lines[i].trim();
    i++;
    if (t === "") continue;
    scanned++;
    const nums = t.split(/[\s,x]+/).filter((x) => x !== "").map(Number);
    if (nums.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
      W = nums[0];
      H = nums[1];
      break;
    }
    if (nums.length === 1 && Number.isFinite(nums[0])) {
      // Possible "W" on one line and "H" on the next.
      W = nums[0];
      while (i < lines.length && lines[i].trim() === "") i++;
      if (i < lines.length) {
        const n2 = lines[i].trim().split(/[\s,x]+/).filter((x) => x !== "").map(Number);
        if (n2.length >= 1 && Number.isFinite(n2[0])) {
          H = n2[0];
          i++;
          break;
        }
      }
    }
  }
  if (W <= 0 || H <= 0) throw new Error("puzzle.txt: could not read width and height");
  const rowClues = [];
  const colClues = [];
  for (let r = 0; r < H; r++, i++) {
    rowClues.push(parseClueLine(i < lines.length ? lines[i] : ""));
  }
  for (let c = 0; c < W; c++, i++) {
    colClues.push(parseClueLine(i < lines.length ? lines[i] : ""));
  }
  return { W, H, rowClues, colClues };
}

// ---------------------------------------------------------------------------
// Line solver: exact DP over placements.
// cells: Uint8Array of UNKNOWN/EMPTY/FILLED, length n.
// clues: array of block lengths.
// Returns null on contradiction, else { changed: number[] (indices),
// count: number of placements (capped at COUNT_CAP) }.
// The caller's cells array is updated in place for every forced cell.
// ---------------------------------------------------------------------------

// Reusable scratch (single-threaded use; calls never nest).
const SCRATCH_N = 256;
const SCRATCH_K = 128;
const STRIDE = SCRATCH_K + 1;
const scCnt = new Int32Array((SCRATCH_N + 1) * STRIDE);
const scBwd = new Uint8Array((SCRATCH_N + 1) * STRIDE);
const scEmptyPref = new Int32Array(SCRATCH_N + 1);
const scFilledPref = new Int32Array(SCRATCH_N + 1);
const scCanFill = new Uint8Array(SCRATCH_N);
const scCanEmpty = new Uint8Array(SCRATCH_N);
const scChanged = new Int32Array(SCRATCH_N);

function solveLine(cells, clues) {
  const n = cells.length;
  const k = clues.length;
  if (n > SCRATCH_N || k > SCRATCH_K) return solveLineSlow(cells, clues);
  const W = STRIDE;
  // Prefix sums: emptyPref[i] = #EMPTY cells in [0,i); filledPref likewise.
  scEmptyPref[0] = 0;
  scFilledPref[0] = 0;
  for (let i = 0; i < n; i++) {
    scEmptyPref[i + 1] = scEmptyPref[i] + (cells[i] === EMPTY ? 1 : 0);
    scFilledPref[i + 1] = scFilledPref[i] + (cells[i] === FILLED ? 1 : 0);
  }
  // Forward count DP: cnt[p][j] = ways to place first j blocks in [0,p).
  scCnt.fill(0, 0, (n + 1) * W);
  scCnt[0] = 1;
  for (let p = 1; p <= n; p++) {
    const base = p * W;
    const prev = (p - 1) * W;
    scCnt[base] = cells[p - 1] !== FILLED ? scCnt[prev] : 0;
    for (let j = 1; j <= k; j++) {
      let v = 0;
      if (cells[p - 1] !== FILLED) v += scCnt[prev + j];
      const c = clues[j - 1];
      const s = p - c;
      if (s >= 0 && scEmptyPref[p] - scEmptyPref[s] === 0) {
        let prevWays;
        if (s === 0) prevWays = j === 1 ? 1 : 0;
        else prevWays = cells[s - 1] !== FILLED ? scCnt[(s - 1) * W + (j - 1)] : 0;
        v += prevWays;
      }
      scCnt[base + j] = v > COUNT_CAP ? COUNT_CAP : v;
    }
  }
  const total = scCnt[n * W + k];
  if (total === 0) return null;
  // Backward DP: bwd[p][j] = blocks j..k-1 fit in [p,n).
  scBwd.fill(0, 0, (n + 1) * W);
  scBwd[n * W + k] = 1;
  for (let p = n - 1; p >= 0; p--) {
    const base = p * W;
    const next = (p + 1) * W;
    scBwd[base + k] = cells[p] !== FILLED && scBwd[next + k] ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      let v = 0;
      if (cells[p] !== FILLED && scBwd[next + j]) v = 1;
      const c = clues[j];
      const end = p + c;
      if (end <= n && scEmptyPref[end] - scEmptyPref[p] === 0) {
        let nxt;
        if (end >= n) nxt = j + 1 === k ? 1 : 0;
        else nxt = cells[end] !== FILLED ? scBwd[(end + 1) * W + (j + 1)] : 0;
        if (nxt) v = 1;
      }
      scBwd[base + j] = v;
    }
  }
  // Per-cell possibilities.
  scCanFill.fill(0, 0, n);
  scCanEmpty.fill(0, 0, n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= k; j++) {
      if (scCnt[i * W + j] > 0 && scBwd[(i + 1) * W + j]) {
        scCanEmpty[i] = 1;
        break;
      }
    }
  }
  for (let j = 0; j < k; j++) {
    const c = clues[j];
    for (let s = 0; s + c <= n; s++) {
      // First j blocks must fit in [0,s) with cell s-1 empty (the separator):
      // placements counted in cnt[s][j] may cover s-1, so use cnt[s-1][j].
      let prevCnt;
      if (s === 0) prevCnt = j === 0 ? 1 : 0;
      else prevCnt = cells[s - 1] !== FILLED ? scCnt[(s - 1) * W + j] : 0;
      if (prevCnt === 0) continue;
      if (scEmptyPref[s + c] - scEmptyPref[s] !== 0) continue;
      const end = s + c;
      let nxt;
      if (end >= n) nxt = j + 1 === k ? 1 : 0;
      else nxt = cells[end] !== FILLED ? scBwd[(end + 1) * W + (j + 1)] : 0;
      if (!nxt) continue;
      for (let t = s; t < end; t++) scCanFill[t] = 1;
    }
  }
  let changedCount = 0;
  for (let i = 0; i < n; i++) {
    const cf = scCanFill[i];
    const ce = scCanEmpty[i];
    if (!cf && !ce) return null; // no placement covers this cell: contradiction
    if (cf && !ce && cells[i] !== FILLED) {
      cells[i] = FILLED;
      scChanged[changedCount++] = i;
    } else if (ce && !cf && cells[i] !== EMPTY) {
      cells[i] = EMPTY;
      scChanged[changedCount++] = i;
    }
  }
  return { changed: Array.from(scChanged.subarray(0, changedCount)), count: total };
}

// Slow path for lines beyond the scratch caps (not expected for this bounty).
function solveLineSlow(cells, clues) {
  const n = cells.length;
  const k = clues.length;
  const W = k + 1;
  const cnt = new Int32Array((n + 1) * W);
  const bwd = new Uint8Array((n + 1) * W);
  const emptyPref = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) emptyPref[i + 1] = emptyPref[i] + (cells[i] === EMPTY ? 1 : 0);
  cnt[0] = 1;
  for (let p = 1; p <= n; p++) {
    const base = p * W;
    const prev = (p - 1) * W;
    cnt[base] = cells[p - 1] !== FILLED ? cnt[prev] : 0;
    for (let j = 1; j <= k; j++) {
      let v = 0;
      if (cells[p - 1] !== FILLED) v += cnt[prev + j];
      const c = clues[j - 1];
      const s = p - c;
      if (s >= 0 && emptyPref[p] - emptyPref[s] === 0) {
        let prevWays;
        if (s === 0) prevWays = j === 1 ? 1 : 0;
        else prevWays = cells[s - 1] !== FILLED ? cnt[(s - 1) * W + (j - 1)] : 0;
        v += prevWays;
      }
      cnt[base + j] = v > COUNT_CAP ? COUNT_CAP : v;
    }
  }
  const total = cnt[n * W + k];
  if (total === 0) return null;
  bwd[n * W + k] = 1;
  for (let p = n - 1; p >= 0; p--) {
    const base = p * W;
    const next = (p + 1) * W;
    bwd[base + k] = cells[p] !== FILLED && bwd[next + k] ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      let v = 0;
      if (cells[p] !== FILLED && bwd[next + j]) v = 1;
      const c = clues[j];
      const end = p + c;
      if (end <= n && emptyPref[end] - emptyPref[p] === 0) {
        let nxt;
        if (end >= n) nxt = j + 1 === k ? 1 : 0;
        else nxt = cells[end] !== FILLED ? bwd[(end + 1) * W + (j + 1)] : 0;
        if (nxt) v = 1;
      }
      bwd[base + j] = v;
    }
  }
  const canFill = new Uint8Array(n);
  const canEmpty = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= k; j++) {
      if (cnt[i * W + j] > 0 && bwd[(i + 1) * W + j]) {
        canEmpty[i] = 1;
        break;
      }
    }
  }
  for (let j = 0; j < k; j++) {
    const c = clues[j];
    for (let s = 0; s + c <= n; s++) {
      // First j blocks must fit in [0,s) with cell s-1 empty (the separator):
      // placements counted in cnt[s][j] may cover s-1, so use cnt[s-1][j].
      let prevCnt;
      if (s === 0) prevCnt = j === 0 ? 1 : 0;
      else prevCnt = cells[s - 1] !== FILLED ? cnt[(s - 1) * W + j] : 0;
      if (prevCnt === 0) continue;
      if (emptyPref[s + c] - emptyPref[s] !== 0) continue;
      const end = s + c;
      let nxt;
      if (end >= n) nxt = j + 1 === k ? 1 : 0;
      else nxt = cells[end] !== FILLED ? bwd[(end + 1) * W + (j + 1)] : 0;
      if (!nxt) continue;
      for (let t = s; t < end; t++) canFill[t] = 1;
    }
  }
  const changed = [];
  for (let i = 0; i < n; i++) {
    if (!canFill[i] && !canEmpty[i]) return null;
    if (canFill[i] && !canEmpty[i] && cells[i] !== FILLED) {
      cells[i] = FILLED;
      changed.push(i);
    } else if (canEmpty[i] && !canFill[i] && cells[i] !== EMPTY) {
      cells[i] = EMPTY;
      changed.push(i);
    }
  }
  return { changed, count: total };
}

// ---------------------------------------------------------------------------
// Placement enumeration (for branching). Returns all placements consistent
// with the current known cells, up to `limit` of them. A placement is a
// Uint8Array of EMPTY/FILLED for the whole line.
// ---------------------------------------------------------------------------

function enumPlacements(cells, clues, limit) {
  const n = cells.length;
  const k = clues.length;
  const total = clues.reduce((a, b) => a + b, 0);
  const free = n - total;
  const results = [];
  const gaps = new Array(k + 1);
  const assign = new Uint8Array(n);
  function build() {
    let pos = 0;
    for (let j = 0; j <= k; j++) {
      for (let t = 0; t < gaps[j]; t++) assign[pos++] = EMPTY;
      if (j < k) {
        for (let t = 0; t < clues[j]; t++) assign[pos++] = FILLED;
      }
    }
    results.push(assign.slice());
  }
  function rec(gi, remaining, pos) {
    if (results.length >= limit) return;
    if (gi === k) {
      for (let i = pos; i < n; i++) if (cells[i] === FILLED) return;
      gaps[k] = remaining;
      build();
      return;
    }
    const min = gi === 0 ? 0 : 1;
    const max = remaining - Math.max(0, k - 1 - gi);
    for (let g = min; g <= max; g++) {
      let ok = true;
      for (let i = pos; i < pos + g; i++) {
        if (cells[i] === FILLED) {
          ok = false;
          break;
        }
      }
      if (!ok) break; // a bigger gap covers the same filled cell
      gaps[gi] = g;
      const bs = pos + g;
      const c = clues[gi];
      let bad = -1;
      for (let i = bs; i < bs + c; i++) {
        if (cells[i] === EMPTY) {
          bad = i;
          break;
        }
      }
      if (bad >= 0) {
        // Next start that avoids the empty cell is bad+1.
        g = bad - pos;
        continue;
      }
      rec(gi + 1, remaining - g, bs + c);
      if (results.length >= limit) return;
    }
  }
  rec(0, free, 0);
  return results;
}

// ---------------------------------------------------------------------------
// Puzzle solver: propagation + DFS.
// ---------------------------------------------------------------------------

function solveOne(puzzle) {
  const { W, H, rowClues, colClues } = puzzle;
  const N = W * H;
  const rowCount = new Int32Array(H);
  const colCount = new Int32Array(W);
  const colBuf = new Uint8Array(H);
  const rng = mulberry32(0x9e3779b9);
  let nodes = 0;
  let attemptNodes = 0;
  let attemptLimit = 400;

  function propagate(grid, initRows, initCols) {
    const queue = [];
    const inQ = new Uint8Array(H + W);
    const push = (id) => {
      if (!inQ[id]) {
        inQ[id] = 1;
        queue.push(id);
      }
    };
    for (let r = 0; r < H; r++) if (initRows[r]) push(r);
    for (let c = 0; c < W; c++) if (initCols[c]) push(H + c);
    let head = 0;
    while (head < queue.length) {
      const id = queue[head++];
      inQ[id] = 0;
      if (id < H) {
        const r = id;
        const line = grid.subarray(r * W, r * W + W);
        const res = solveLine(line, rowClues[r]);
        if (res === null) return false;
        rowCount[r] = res.count;
        for (const c of res.changed) push(H + c);
      } else {
        const c = id - H;
        for (let r = 0; r < H; r++) colBuf[r] = grid[r * W + c];
        const res = solveLine(colBuf, colClues[c]);
        if (res === null) return false;
        colCount[c] = res.count;
        for (const r of res.changed) {
          grid[r * W + c] = colBuf[r];
          push(r);
        }
      }
    }
    return true;
  }

  function lineHasUnknown(grid, isRow, idx) {
    if (isRow) {
      const base = idx * W;
      for (let c = 0; c < W; c++) if (grid[base + c] === UNKNOWN) return true;
    } else {
      for (let r = 0; r < H; r++) if (grid[r * W + idx] === UNKNOWN) return true;
    }
    return false;
  }

  function chooseBranch(grid) {
    let best = null;
    for (let r = 0; r < H; r++) {
      if (rowCount[r] > 1 && lineHasUnknown(grid, true, r)) {
        if (!best || rowCount[r] < best.count) best = { isRow: true, idx: r, count: rowCount[r] };
      }
    }
    for (let c = 0; c < W; c++) {
      if (colCount[c] > 1 && lineHasUnknown(grid, false, c)) {
        if (!best || colCount[c] < best.count) best = { isRow: false, idx: c, count: colCount[c] };
      }
    }
    return best;
  }

  // Probing: for an unknown cell, try both values with propagation. If one
  // value contradicts, the other is forced. Repeats until a full round
  // forces nothing or the probe budget runs out. Deterministic: cells are
  // visited most-constrained first (ties keep row-major order), and the
  // budget counts probe operations, never wall-clock time.
  let probeOps = 0;
  function probeFixpoint(grid) {
    for (let round = 0; round < PROBE_ROUNDS && probeOps < PROBE_BUDGET; round++) {
      const cells = [];
      for (let r = 0; r < H; r++) {
        for (let c = 0; c < W; c++) {
          if (grid[r * W + c] === UNKNOWN) {
            cells.push([r, c, Math.min(rowCount[r], colCount[c])]);
          }
        }
      }
      if (cells.length === 0) return true;
      cells.sort((a, b) => a[2] - b[2]);
      let forcedAny = false;
      let idle = 0;
      for (const [r, c] of cells) {
        if (probeOps >= PROBE_BUDGET || idle >= PROBE_IDLE_LIMIT) break;
        if (grid[r * W + c] !== UNKNOWN) continue;
        const savedR = rowCount.slice();
        const savedC = colCount.slice();
        let contradictionFilled = false;
        let contradictionEmpty = false;
        probeOps++;
        {
          const g2 = grid.slice();
          g2[r * W + c] = FILLED;
          const dR = new Uint8Array(H);
          const dC = new Uint8Array(W);
          dR[r] = 1;
          dC[c] = 1;
          if (!propagate(g2, dR, dC)) contradictionFilled = true;
          rowCount.set(savedR);
          colCount.set(savedC);
        }
        if (!contradictionFilled) {
          probeOps++;
          const g2 = grid.slice();
          g2[r * W + c] = EMPTY;
          const dR = new Uint8Array(H);
          const dC = new Uint8Array(W);
          dR[r] = 1;
          dC[c] = 1;
          if (!propagate(g2, dR, dC)) contradictionEmpty = true;
          rowCount.set(savedR);
          colCount.set(savedC);
        }
        if (contradictionFilled && contradictionEmpty) return false;
        if (contradictionFilled || contradictionEmpty) {
          grid[r * W + c] = contradictionFilled ? EMPTY : FILLED;
          const dR = new Uint8Array(H);
          const dC = new Uint8Array(W);
          dR[r] = 1;
          dC[c] = 1;
          if (!propagate(grid, dR, dC)) return false;
          forcedAny = true;
          idle = 0;
        } else {
          idle++;
        }
      }
      if (!forcedAny) break;
    }
    return true;
  }

  function dfs(grid, depth, dirtyRows, dirtyCols) {
    nodes++;
    attemptNodes++;
    if (nodes > NODE_BUDGET || attemptNodes > attemptLimit || depth > MAX_DEPTH) return null;
    if (!propagate(grid, dirtyRows, dirtyCols)) return null;
    let complete = true;
    for (let i = 0; i < N; i++) {
      if (grid[i] === UNKNOWN) {
        complete = false;
        break;
      }
    }
    if (complete) return grid;
    const br = chooseBranch(grid);
    if (!br) return null;
    if (br.count <= ENUM_LIMIT) {
      let cells;
      let clues;
      if (br.isRow) {
        cells = grid.subarray(br.idx * W, br.idx * W + W);
        clues = rowClues[br.idx];
      } else {
        for (let r = 0; r < H; r++) colBuf[r] = grid[r * W + br.idx];
        cells = colBuf;
        clues = colClues[br.idx];
      }
      const placements = enumPlacements(cells, clues, ENUM_LIMIT);
      if (placements.length === 0) return null;
      // Seeded shuffle: try placements in a different (deterministic) order
      // on every attempt, so restarts explore different paths.
      for (let i = placements.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        const tmp = placements[i];
        placements[i] = placements[j];
        placements[j] = tmp;
      }
      for (const pl of placements) {
        const g2 = grid.slice();
        const dRows = new Uint8Array(H);
        const dCols = new Uint8Array(W);
        if (br.isRow) {
          for (let c = 0; c < W; c++) {
            if (g2[br.idx * W + c] !== pl[c]) {
              g2[br.idx * W + c] = pl[c];
              dCols[c] = 1;
            }
          }
        } else {
          for (let r = 0; r < H; r++) {
            if (g2[r * W + br.idx] !== pl[r]) {
              g2[r * W + br.idx] = pl[r];
              dRows[r] = 1;
            }
          }
        }
        const res = dfs(g2, depth + 1, dRows, dCols);
        if (res) return res;
        if (nodes > NODE_BUDGET || attemptNodes > attemptLimit) return null;
      }
      return null;
    }
    // Too many placements: branch on a single unknown cell of that line.
    let cellIdx = -1;
    let cellR = -1;
    let cellC = -1;
    let filledFrac = 0;
    if (br.isRow) {
      const base = br.idx * W;
      for (let c = 0; c < W; c++) {
        if (grid[base + c] === UNKNOWN) {
          cellIdx = base + c;
          cellR = br.idx;
          cellC = c;
          break;
        }
      }
      let sum = 0;
      for (const x of rowClues[br.idx]) sum += x;
      filledFrac = sum / W;
    } else {
      for (let r = 0; r < H; r++) {
        if (grid[r * W + br.idx] === UNKNOWN) {
          cellIdx = r * W + br.idx;
          cellR = r;
          cellC = br.idx;
          break;
        }
      }
      let sum = 0;
      for (const x of colClues[br.idx]) sum += x;
      filledFrac = sum / H;
    }
    if (cellIdx < 0) return null;
    const order = filledFrac > 0.5 ? [FILLED, EMPTY] : [EMPTY, FILLED];
    for (const v of order) {
      const g2 = grid.slice();
      g2[cellIdx] = v;
      const dRows = new Uint8Array(H);
      const dCols = new Uint8Array(W);
      dRows[cellR] = 1;
      dCols[cellC] = 1;
      const res = dfs(g2, depth + 1, dRows, dCols);
      if (res) return res;
      if (nodes > NODE_BUDGET || attemptNodes > attemptLimit) return null;
    }
    return null;
  }

  const start = new Uint8Array(N);
  const allRows = new Uint8Array(H).fill(1);
  const allCols = new Uint8Array(W).fill(1);
  if (!propagate(start, allRows, allCols)) {
    return { grid: null, nodes, solved: false, probes: probeOps };
  }
  if (!probeFixpoint(start)) {
    return { grid: null, nodes, solved: false, probes: probeOps };
  }
  // DFS with restarts: each attempt gets a fresh copy of the probed grid
  // and a node cap; the seeded RNG has advanced, so the next attempt tries
  // placements in a different order.
  let solved = null;
  while (!solved && nodes < NODE_BUDGET) {
    attemptNodes = 0;
    solved = dfs(start.slice(), 0, allRows, allCols);
    attemptLimit = Math.min(attemptLimit * 2, NODE_BUDGET);
  }
  return { grid: solved, nodes, solved: solved !== null, probes: probeOps };
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || "/input";
  // Primary output is always /output; $MAKEFUN_OUTPUT_DIR (when set and
  // different) is a mirror, so results land in both places.
  const outputDir = "/output";
  const mirrorDir = process.env.MAKEFUN_OUTPUT_DIR || null;
  let ids = [];
  try {
    ids = fs
      .readdirSync(inputDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    ids = [];
  }
  for (const id of ids) {
    const puzzlePath = path.join(inputDir, id, "puzzle.txt");
    if (!fs.existsSync(puzzlePath)) continue;
    let puzzle = null;
    try {
      puzzle = parsePuzzle(fs.readFileSync(puzzlePath, "utf8"));
    } catch (e) {
      process.stderr.write(`nonogram: ${id}: cannot parse puzzle.txt (${e.message})\n`);
    }
    let grid = null;
    let nodes = 0;
    let probes = 0;
    let solved = false;
    if (puzzle) {
      const res = solveOne(puzzle);
      grid = res.grid;
      nodes = res.nodes;
      probes = res.probes;
      solved = res.solved;
    }
    const W = puzzle ? puzzle.W : 0;
    const H = puzzle ? puzzle.H : 0;
    const lines = [];
    for (let r = 0; r < H; r++) {
      let s = "";
      for (let c = 0; c < W; c++) {
        const v = grid ? grid[r * W + c] : UNKNOWN;
        s += v === FILLED ? "#" : ".";
      }
      lines.push(s);
    }
    const outText = lines.join("\n") + (lines.length ? "\n" : "");
    const targets = [path.join(outputDir, id)];
    if (mirrorDir && path.resolve(mirrorDir) !== path.resolve(outputDir)) {
      targets.push(path.join(mirrorDir, id));
    }
    for (const dir of targets) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "solution.txt"), outText);
      } catch (e) {
        // A failed mirror must not lose the primary output (or vice versa).
        process.stderr.write(`nonogram: ${id}: cannot write ${dir} (${e.message})\n`);
      }
    }
    process.stderr.write(
      `nonogram: ${id}: ${W}x${H} ${solved ? "solved" : "unsolved"} nodes=${nodes} probes=${probes}\n`,
    );
  }
}

main();
