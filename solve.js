// SwiftPatch — a faster drop-in for makefun-diff 1.0.0.
//
// run(input) returns exactly the patch makefun-diff 1.0.0 returns for the
// same { old, new }: the same lines, the same Myers edit script, the same
// hunks. It is faster because it never allocates per-step path objects the
// way a jsdiff-style search does, and it never compares the same two lines
// as strings twice.
//
// How it works, in three tight passes over integer line ids:
//  1. Lines are cut exactly like the reference (after every "\n"; a last
//     line without "\n" is a line too) and interned to small integers, so
//     every later comparison is one integer compare.
//  2. The common prefix and suffix are skipped on ids, then Myers's greedy
//     search runs on the middle with the reference's own rules: on each
//     diagonal the path reaching furthest into the old text wins, a
//     deletion wins a tie, no move passes either text's end, and every run
//     of equal lines is followed as far as it goes. Instead of cloning a
//     path object per step, the search keeps one flat Int32Array of the
//     furthest-reached x per (depth, diagonal) — row d lives at offset
//     d*d — and the script is recovered by walking those rows backwards
//     with the same tie-break.
//  3. The patch is rendered from the runs with the reference's hunk rule
//     (3 kept lines of context, runs at most 6 kept lines apart share a
//     hunk, deletions before insertions, "%" after a line with no newline).

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * Exact LCS length of two short slices (classic DP, two rows). Gaps too
 * big to bother with return 0 — still a valid lower bound on their LCS.
 * The two scratch rows are reused across calls instead of allocating a
 * fresh pair per gap (tens of thousands of gaps per case).
 */
let gapPrev = new Int32Array(0);
let gapCur = new Int32Array(0);
function gapLcsLen(A2, a0, a1, B2, b0, b1) {
  const na = a1 - a0;
  const nb = b1 - b0;
  if (na === 0 || nb === 0) return 0;
  if (na * nb > 4096) return 0;
  if (gapPrev.length < nb + 1) {
    gapPrev = new Int32Array(nb + 1);
    gapCur = new Int32Array(nb + 1);
  }
  let prev = gapPrev.subarray(0, nb + 1);
  let cur = gapCur.subarray(0, nb + 1);
  prev.fill(0);
  for (let i = 0; i < na; i++) {
    const ai = A2[a0 + i];
    cur[0] = 0;
    for (let j = 0; j < nb; j++) {
      cur[j + 1] = ai === B2[b0 + j] ? prev[j] + 1 : (prev[j + 1] > cur[j] ? prev[j + 1] : cur[j]);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[nb];
}

/**
 * An upper bound on the middle slice's edit distance, from a common
 * subsequence: the unique lines (count 1 in each side) in old order, with
 * their new positions' longest strictly increasing subsequence, plus the
 * exact LCS of every gap between consecutive anchors. Concatenated, the
 * anchors and the gap LCS values are a genuine common subsequence of
 * length L, so D <= n2 + m2 - 2*L. The anchors are verified line by line;
 * anything off falls back to the trivial bound n2 + m2 (delete all,
 * insert all).
 */
function distanceBound(A2, B2, n2, m2, nextId) {
  const fallback = n2 + m2;
  if (n2 === 0 || m2 === 0) return fallback;
  const cntA = new Int32Array(nextId);
  const cntB = new Int32Array(nextId);
  for (let i = 0; i < n2; i++) cntA[A2[i]]++;
  for (let j = 0; j < m2; j++) cntB[B2[j]]++;
  const posB = new Int32Array(nextId).fill(-1);
  for (let j = 0; j < m2; j++) if (cntB[B2[j]] === 1) posB[B2[j]] = j;
  // Unique-common lines in old order: their new positions and old positions.
  const seqNew = [];
  const seqOld = [];
  for (let i = 0; i < n2; i++) {
    const id = A2[i];
    if (cntA[id] === 1 && cntB[id] === 1) {
      seqNew.push(posB[id]);
      seqOld.push(i);
    }
  }
  const u = seqNew.length;
  if (u === 0) return fallback;
  // Longest strictly increasing subsequence of seqNew (patience, with
  // parent links so the subsequence itself can be recovered and verified).
  const tails = [];
  const tailsIdx = [];
  const prev = new Int32Array(u).fill(-1);
  for (let i = 0; i < u; i++) {
    const x = seqNew[i];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] >= x) hi = mid;
      else lo = mid + 1;
    }
    if (lo > 0) prev[i] = tailsIdx[lo - 1];
    if (lo === tails.length) {
      tails.push(x);
      tailsIdx.push(i);
    } else {
      tails[lo] = x;
      tailsIdx[lo] = i;
    }
  }
  const L = tails.length;
  // Recover the anchors in order and verify each is a genuine match.
  const anchOld = new Array(L);
  const anchNew = new Array(L);
  let idx = tailsIdx[L - 1];
  for (let t = L - 1; t >= 0; t--) {
    if (idx === -1) return fallback;
    anchOld[t] = seqOld[idx];
    anchNew[t] = seqNew[idx];
    idx = prev[idx];
  }
  for (let t = 0; t < L; t++) {
    const o = anchOld[t];
    const p = anchNew[t];
    if (A2[o] !== B2[p]) return fallback;
    if (t > 0 && (o <= anchOld[t - 1] || p <= anchNew[t - 1])) return fallback;
  }
  // Add the exact LCS of every gap between consecutive anchors.
  let total = L;
  let prevO = -1;
  let prevP = -1;
  for (let t = 0; t < L; t++) {
    total += gapLcsLen(A2, prevO + 1, anchOld[t], B2, prevP + 1, anchNew[t]);
    prevO = anchOld[t];
    prevP = anchNew[t];
  }
  total += gapLcsLen(A2, prevO + 1, n2, B2, prevP + 1, m2);
  const bound = n2 + m2 - 2 * total;
  if (bound < Math.abs(n2 - m2) || bound > fallback) return fallback;
  return bound;
}
/**
 * The edit runs of the middle slice A[off .. off+n2) into B[off .. off+m2),
 * as [{ kind, count }] in order, following the reference's greedy Myers
 * search exactly (furthest into old text wins, deletion wins ties, no
 * pruning of edge diagonals, snakes followed to their end).
 *
 * The search keeps one flat Int32Array of the furthest-reached old-lines
 * count + 1 per (depth, diagonal) — row d lives at offset d*d, 0 means
 * dead — and the script is recovered by walking those rows backwards
 * with the same tie-break. The inner loop carries running indexes so a
 * diagonal visit is a few array reads and integer compares, and the snake
 * runs over subarray views of the middle slice.
 *
 * One safe cut: at depth d the optimal path's diagonal k must satisfy
 * |k - (n2 - m2)| <= D - d, since each remaining step moves the diagonal
 * by at most one. With a proven upper bound D_ub >= D (from
 * distanceBound), diagonals outside |k - (n2 - m2)| <= D_ub - d cannot
 * lie on the optimal path, so the search skips them — and every diagonal
 * it does visit gets exactly the value the unpruned search would give,
 * because a visited diagonal's predecessors are visited too. If the
 * bounded search ever failed to reach the end (a bound gone wrong), it
 * retries with the trivial bound n2 + m2, which prunes nothing in range.
 */
function editRuns(A, B, off, n2, m2, nextId) {
  if (n2 === 0 && m2 === 0) return [];
  const A2 = A.subarray(off, off + n2);
  const B2 = B.subarray(off, off + m2);
  // V stores, per depth d, the furthest old-lines-consumed count X + 1 for
  // each diagonal k in [-d, d] at index d*d + (k + d); 0 means dead.
  let cap = 1024;
  let V = new Int32Array(cap * cap);

  // Depth 0: the snake from (0, 0).
  let x = 0;
  let y = 0;
  while (x < n2 && y < m2 && A2[x] === B2[y]) { x++; y++; }
  V[0] = x + 1;
  let D = -1;
  let kFinal = 0;
  if (x === n2 && y === m2) {
    D = 0;
  } else {
    const kEnd = n2 - m2; // the diagonal of the end point
    // Two attempts: first with the proven bound, then (only if that ever
    // failed to reach the end) with the trivial bound, which prunes
    // nothing in range. The search body stays in this scope so V stays a
    // plain local, not a captured variable.
    let bound = distanceBound(A2, B2, n2, m2, nextId);
    for (let attempt = 0; attempt < 2 && D === -1; attempt++) {
      if (attempt === 1) bound = n2 + m2;
      for (let d = 1; d <= n2 + m2; d++) {
        if (d >= cap) {
          const nextCap = cap * 2;
          const grown = new Int32Array(nextCap * nextCap);
          grown.set(V);
          V = grown;
          cap = nextCap;
        }
        // Diagonals the optimal path can still be on at this depth.
        const span = bound - d;
        let klo = kEnd - span;
        if (klo < -d) klo = -d;
        let khi = kEnd + span;
        if (khi > d) khi = d;
        if (klo > khi) break;
        const base = d * d;
        const prevBase = (d - 1) * (d - 1);
        // Running indexes for k = klo, stepping by 2 with k:
        //   store: base + k + d; ins: prevBase + (k+1) + (d-1); del: prevBase + (k-1) + (d-1)
        let iStore = base + klo + d;
        let iIns = prevBase + klo + d;
        let iDel = prevBase + klo + d - 2;
        let done = false;
        for (let k = klo; k <= khi; k += 2) {
          // Predecessor on k-1 (a deletion) and on k+1 (an insertion).
          let xDel = -1; // old-lines-consumed before the deletion, -1 = no candidate
          let xIns = -1; // old-lines-consumed before the insertion, -1 = no candidate
          if (k > -d) {
            const w = V[iDel];
            if (w !== 0 && w - 1 < n2) xDel = w - 1;
          }
          if (k < d) {
            const w = V[iIns];
            if (w !== 0 && w - k - 2 < m2) xIns = w - 1;
          }
          if (xDel === -1 && xIns === -1) {
            V[iStore] = 0;
          } else {
            // Furthest into the old text wins; a deletion wins a tie.
            const takeDel = xDel !== -1 && (xIns === -1 || xDel + 1 >= xIns);
            let nx = takeDel ? xDel + 1 : xIns;
            let ny = nx - k;
            const lim = n2 < m2 + k ? n2 : m2 + k;
            while (nx < lim && A2[nx] === B2[ny]) { nx++; ny++; }
            V[iStore] = nx + 1;
            if (nx === n2 && ny === m2) {
              D = d;
              kFinal = k;
              done = true;
              break;
            }
          }
          iStore += 2;
          iIns += 2;
          iDel += 2;
        }
        if (done) break;
      }
    }
    if (D === -1) throw new Error('SwiftPatch: the search ended without reaching both ends');
  }

  // Walk the stored rows backwards to recover the script.
  const rev = []; // [kind, count] in reverse order
  let k = kFinal;
  for (let d = D; d >= 1; d--) {
    const base = d * d;
    const prevBase = (d - 1) * (d - 1);
    const X = V[base + k + d] - 1; // old lines consumed, after the snake
    let xDel = -1;
    let xIns = -1;
    if (k > -d) {
      const w = V[prevBase + (k - 1) + (d - 1)];
      if (w !== 0 && w - 1 < n2) xDel = w - 1;
    }
    if (k < d) {
      const w = V[prevBase + (k + 1) + (d - 1)];
      if (w !== 0 && w - k - 2 < m2) xIns = w - 1;
    }
    const takeDel = xDel !== -1 && (xIns === -1 || xDel + 1 >= xIns);
    const xPre = takeDel ? xDel + 1 : xIns;
    const snake = X - xPre;
    if (snake > 0) rev.push([KEEP, snake]);
    if (takeDel) {
      rev.push([DELETE, 1]);
      k = k - 1;
    } else {
      rev.push([INSERT, 1]);
      k = k + 1;
    }
  }
  const x0 = V[0] - 1;
  if (x0 > 0) rev.push([KEEP, x0]);

  // Reverse and coalesce consecutive runs of one kind.
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const [kind, count] = rev[i];
    const last = runs.length > 0 ? runs[runs.length - 1] : undefined;
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line, noNewline) {
  return noNewline ? op + line + '\n%\n' : op + line;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  const a = tokenize(oldText);
  const b = tokenize(newText);
  const n = a.length;
  const m = b.length;

  // Intern every line to a small integer, once per case.
  const ids = new Map();
  const A = new Int32Array(n);
  const B = new Int32Array(m);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    let id = ids.get(a[i]);
    if (id === undefined) { id = nextId++; ids.set(a[i], id); }
    A[i] = id;
  }
  for (let j = 0; j < m; j++) {
    let id = ids.get(b[j]);
    if (id === undefined) { id = nextId++; ids.set(b[j], id); }
    B[j] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const minNM = n < m ? n : m;
  while (prefix < minNM && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(A, B, prefix, n2, m2, nextId));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.length > 0 ? changes[changes.length - 1] : undefined;
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.length > 0 ? hunks[hunks.length - 1] : undefined;
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const oldNoNL = n > 0 && !oldText.endsWith('\n');
  const newNoNL = m > 0 && !newText.endsWith('\n');
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at], oldNoNL && at === n - 1));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i], oldNoNL && c.o + i === n - 1));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i], newNoNL && c.p + i === m - 1));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at], oldNoNL && at === n - 1));
  }
  return out.join('');
}
