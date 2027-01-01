type Change = { type: 'equal' | 'insert' | 'delete'; value: string };

type DiffRow = {
  sign: ' ' | '+' | '-';
  text: string;
  fromLine: number | null;
  toLine: number | null;
};

export type UnifiedDiff = {
  diff: string;
  added: number;
  removed: number;
  truncated: boolean;
  nextFromLine: number | null;
};

const splitLines = (value: string): string[] => (value === '' ? [] : value.split('\n'));

// Myers shortest edit script. trace[d] is the frontier before depth d.
const editScript = (before: string[], after: string[]): Change[] => {
  const beforeLength = before.length;
  const afterLength = after.length;
  const max = beforeLength + afterLength;
  const offset = max;
  const frontier = new Int32Array(2 * max + 1);
  frontier[offset + 1] = 0;
  const trace: Int32Array[] = [];

  for (let depth = 0; depth <= max; depth += 1) {
    trace.push(frontier.slice());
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
        return backtrack(before, after, trace, offset, depth);
      }
    }
  }
  return [];
};

const backtrack = (before: string[], after: string[], trace: Int32Array[], offset: number, depth: number): Change[] => {
  const changes: Change[] = [];
  let x = before.length;
  let y = after.length;
  for (let d = depth; d > 0; d -= 1) {
    const frontier = trace[d] ?? new Int32Array();
    const diagonal = x - y;
    const down =
      diagonal === -d || (diagonal !== d && frontier[offset + diagonal - 1]! < frontier[offset + diagonal + 1]!);
    const previousDiagonal = down ? diagonal + 1 : diagonal - 1;
    const previousX = frontier[offset + previousDiagonal] ?? 0;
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

// Myers keeps one frontier per edit step, so memory grows with (edits x lines). Shared head and tail lines are
// matched first; a middle still over MAX_MYERS_LINES is shown as removed then added instead of risking the heap.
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
    if (change.type === 'equal') {
      rows.push({ sign: ' ', text: change.value, fromLine, toLine });
      fromLine += 1;
      toLine += 1;
    } else if (change.type === 'delete') {
      rows.push({ sign: '-', text: change.value, fromLine, toLine: null });
      fromLine += 1;
    } else {
      rows.push({ sign: '+', text: change.value, fromLine: null, toLine });
      toLine += 1;
    }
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
  const fromLines = rows.flatMap((row) => (row.fromLine === null ? [] : [row.fromLine]));
  const toLines = rows.flatMap((row) => (row.toLine === null ? [] : [row.toLine]));
  const fromCount = rows.filter((row) => row.sign !== '+').length;
  const toCount = rows.filter((row) => row.sign !== '-').length;
  const fromStart = fromCount === 0 ? (fromLines[0] ?? 1) - 1 : (fromLines[0] ?? 1);
  const toStart = toCount === 0 ? (toLines[0] ?? 1) - 1 : (toLines[0] ?? 1);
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
  const lines = ['--- from', '+++ to'];
  let truncated = false;
  let nextFromLine: number | null = null;
  const rememberCut = (pending: DiffRow[]) => {
    truncated = true;
    const pendingFrom = pending.find((row) => row.fromLine !== null)?.fromLine;
    nextFromLine = pendingFrom ?? (from.length === 0 ? 1 : from.length + 1);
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
