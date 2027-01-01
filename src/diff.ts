type Change = { type: 'equal' | 'insert' | 'delete'; value: string };

type DiffRow = {
  sign: ' ' | '+' | '-';
  text: string;
  // The row's line on each side. A row that one side lacks holds the line that follows it on that side.
  fromLine: number;
  toLine: number;
};

export type UnifiedDiff = {
  diff: string;
  added: number;
  removed: number;
  truncated: boolean;
  nextFromLine: number | null;
};

const splitLines = (value: string): string[] => (value === '' ? [] : value.split('\n'));

// The search for an edit script stops after this many edits. Each step keeps a copy of the frontier for the way
// back, so an unbounded search between two large texts with little in common holds hundreds of megabytes.
export const MAX_EDIT_DEPTH = 2000;

// Myers shortest edit script. trace[d] is the frontier before depth d, for the diagonals -d..d that depth d can read.
// When MAX_EDIT_DEPTH edits do not reach the end, the lines aligned so far are kept and the rest is shown as removed
// then added.
const editScript = (before: string[], after: string[]): Change[] => {
  const beforeLength = before.length;
  const afterLength = after.length;
  const limit = Math.min(beforeLength + afterLength, MAX_EDIT_DEPTH);
  const offset = limit + 1;
  const frontier = new Int32Array(2 * limit + 3);
  frontier[offset + 1] = 0;
  const trace: Int32Array[] = [];

  for (let depth = 0; depth <= limit; depth += 1) {
    trace.push(frontier.slice(offset - depth, offset + depth + 1));
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      const index = offset + diagonal;
      const down = diagonal === -depth || (diagonal !== depth && frontier[index - 1]! < frontier[index + 1]!);
      let x = down ? frontier[index + 1]! : frontier[index - 1]! + 1;
      let y = x - diagonal;
      while (x < beforeLength && y < afterLength && before[x] === after[y]) {
        x += 1;
        y += 1;
      }
      frontier[index] = x;
      if (x >= beforeLength && y >= afterLength) {
        return backtrack(before, after, trace, depth, beforeLength, afterLength);
      }
    }
  }

  // The point the search got furthest to. Between equals the one with more of `before` read wins, which puts
  // removals ahead of additions the way the rest of the diff does. A frontier can run past the end of one side;
  // those points are not on any path and are skipped.
  let reachedX = 0;
  let reachedY = 0;
  for (let diagonal = -limit; diagonal <= limit; diagonal += 2) {
    const x = frontier[offset + diagonal]!;
    const y = x - diagonal;
    if (x <= beforeLength && y <= afterLength && x + y >= reachedX + reachedY) {
      reachedX = x;
      reachedY = y;
    }
  }
  const aligned = reachedX + reachedY === 0 ? [] : backtrack(before, after, trace, limit, reachedX, reachedY);
  return [
    ...aligned,
    ...before.slice(reachedX).map((value): Change => ({ type: 'delete', value })),
    ...after.slice(reachedY).map((value): Change => ({ type: 'insert', value })),
  ];
};

// Walks back from (endX, endY), a point the search reached at `depth`, to the start.
const backtrack = (
  before: string[],
  after: string[],
  trace: Int32Array[],
  depth: number,
  endX: number,
  endY: number,
): Change[] => {
  const changes: Change[] = [];
  let x = endX;
  let y = endY;
  for (let d = depth; d > 0; d -= 1) {
    const frontier = trace[d] ?? new Int32Array();
    const diagonal = x - y;
    const down = diagonal === -d || (diagonal !== d && frontier[d + diagonal - 1]! < frontier[d + diagonal + 1]!);
    const previousDiagonal = down ? diagonal + 1 : diagonal - 1;
    const previousX = frontier[d + previousDiagonal] ?? 0;
    const previousY = previousX - previousDiagonal;
    while (x > previousX && y > previousY) {
      x -= 1;
      y -= 1;
      changes.push({ type: 'equal', value: before[x] ?? '' });
    }
    if (down) {
      y -= 1;
      changes.push({ type: 'insert', value: after[y] ?? '' });
    } else {
      x -= 1;
      changes.push({ type: 'delete', value: before[x] ?? '' });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    changes.push({ type: 'equal', value: before[x] ?? '' });
  }
  return changes.reverse();
};

// Shared head and tail lines are matched first. A middle still over MAX_MYERS_LINES is shown as removed then added
// without a search, which would take too long on it.
export const MAX_MYERS_LINES = 8000;

const boundedEditScript = (before: string[], after: string[]): Change[] => {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const middleBefore = before.slice(head, before.length - tail);
  const middleAfter = after.slice(head, after.length - tail);
  const middle =
    middleBefore.length + middleAfter.length > MAX_MYERS_LINES
      ? [
          ...middleBefore.map((value): Change => ({ type: 'delete', value })),
          ...middleAfter.map((value): Change => ({ type: 'insert', value })),
        ]
      : editScript(middleBefore, middleAfter);
  const equal = (value: string): Change => ({ type: 'equal', value });
  return [...before.slice(0, head).map(equal), ...middle, ...before.slice(before.length - tail).map(equal)];
};

const toRows = (changes: Change[]): DiffRow[] => {
  const rows: DiffRow[] = [];
  let fromLine = 1;
  let toLine = 1;
  for (const change of changes) {
    const sign = change.type === 'equal' ? ' ' : change.type === 'delete' ? '-' : '+';
    rows.push({ sign, text: change.value, fromLine, toLine });
    fromLine += sign === '+' ? 0 : 1;
    toLine += sign === '-' ? 0 : 1;
  }
  return rows;
};

const hunkRanges = (rows: DiffRow[], context: number): Array<[number, number]> => {
  const ranges: Array<[number, number]> = [];
  rows.forEach((row, index) => {
    if (row.sign === ' ') {
      return;
    }
    const start = Math.max(0, index - context);
    const end = Math.min(rows.length - 1, index + context);
    const previous = ranges.at(-1);
    if (previous !== undefined && start <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], end);
      return;
    }
    ranges.push([start, end]);
  });
  return ranges;
};

const hunkHeader = (rows: DiffRow[]): string => {
  const fromCount = rows.filter((row) => row.sign !== '+').length;
  const toCount = rows.filter((row) => row.sign !== '-').length;
  // A side with no lines is placed after the line before the hunk, which is 0 at the start of the text.
  const fromStart = (rows[0]?.fromLine ?? 1) - (fromCount === 0 ? 1 : 0);
  const toStart = (rows[0]?.toLine ?? 1) - (toCount === 0 ? 1 : 0);
  return `@@ -${fromStart},${fromCount} +${toStart},${toCount} @@`;
};

export const unifiedDiff = (
  before: string,
  after: string,
  options: { context: number; maxLines: number },
): UnifiedDiff => {
  const from = splitLines(before);
  const to = splitLines(after);
  if (from.length === to.length && from.every((line, index) => line === to[index])) {
    return { diff: '', added: 0, removed: 0, truncated: false, nextFromLine: null };
  }
  const rows = toRows(boundedEditScript(from, to));
  const added = rows.filter((row) => row.sign === '+').length;
  const removed = rows.filter((row) => row.sign === '-').length;
  const lines = ['--- from', '+++ to'].slice(0, options.maxLines);
  let truncated = false;
  let nextFromLine: number | null = null;
  const rememberCut = (pending: DiffRow[]) => {
    truncated = true;
    nextFromLine = pending[0]?.fromLine ?? from.length + 1;
  };

  for (const [start, end] of hunkRanges(rows, options.context)) {
    const hunk = rows.slice(start, end + 1);
    const piece = [hunkHeader(hunk), ...hunk.map((row) => `${row.sign}${row.text}`)];
    const room = options.maxLines - lines.length;
    if (room <= 0) {
      rememberCut(hunk);
      break;
    }
    if (piece.length > room) {
      lines.push(...piece.slice(0, room));
      const keptBody = Math.max(0, room - 1);
      rememberCut(hunk.slice(keptBody));
      break;
    }
    lines.push(...piece);
  }

  return {
    diff: lines.join('\n'),
    added,
    removed,
    truncated,
    nextFromLine: truncated ? nextFromLine : null,
  };
};
