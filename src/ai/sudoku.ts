/**
 * Sudoku: models often get them wrong (a digit twice in a row, then apology loops). When a
 * 9x9 puzzle is in the recent conversation, it is solved here exactly, and the model is given the
 * verified solution to present and explain, so the answer is always correct.
 */

/** 81 cells, row by row; 0 = empty. */
export type SudokuGrid = number[];

const CELL = /^[0-9.xX_*?]$/;
// "Row1:", "R1 -", "row 1 =" before the cells
const ROW_LABEL = /^\s*(?:row|r)\s*\d\s*[:=\-.)]?\s*/i;
// "------+-------+------", "=====", blank: between rows, doesn't break the grid
const SEPARATOR = /^[\s\-+=_|─━┼╋│┃]*$/;

function rowCells(line: string): number[] | null {
  const compact = line.replace(ROW_LABEL, '').replace(/[|│┃,;]/g, ' ').replace(/\s+/g, '');
  if (compact.length !== 9 || !compact.split('').every((c) => CELL.test(c))) return null;
  return compact.split('').map((c) => (/[1-9]/.test(c) ? Number(c) : 0));
}

/**
 * The first 9x9 puzzle written in the text: nine rows of digits with `.`, `0`, `_` or `x` for
 * blanks (with or without `|` and `---+---` lines, "Row1:" labels allowed), or 81 characters in a
 * row. Only puzzles with blanks and enough givens count (a finished grid is not a puzzle).
 */
export function parseSudoku(text: string): SudokuGrid | null {
  if (!text) return null;
  let rows: number[][] = [];
  for (const line of text.split('\n')) {
    if (rows.length > 0 && SEPARATOR.test(line)) continue;
    const cells = rowCells(line);
    if (!cells) {
      rows = [];
      continue;
    }
    rows.push(cells);
    if (rows.length === 9) {
      const grid = rows.flat();
      if (isPuzzle(grid)) return grid;
      rows = [];
    }
  }
  const flat = text.match(/(?<![0-9.])[0-9.]{81}(?![0-9.])/);
  if (flat) {
    const grid = flat[0].split('').map((c) => (c === '.' ? 0 : Number(c)));
    if (isPuzzle(grid)) return grid;
  }
  return null;
}

const isPuzzle = (grid: SudokuGrid) => {
  const givens = grid.filter((n) => n !== 0).length;
  return givens >= 10 && givens < 81;
};

const box = (r: number, c: number) => Math.floor(r / 3) * 3 + Math.floor(c / 3);

/** "row 3 has two 9s": the first rule the given numbers break, or null. */
export function findConflict(grid: SudokuGrid): string | null {
  const seen = new Map<string, number>();
  for (let i = 0; i < 81; i++) {
    const n = grid[i];
    if (!n) continue;
    const r = Math.floor(i / 9);
    const c = i % 9;
    for (const [unit, label] of [
      [`r${r}`, `row ${r + 1}`],
      [`c${c}`, `column ${c + 1}`],
      [`b${box(r, c)}`, `box ${box(r, c) + 1}`],
    ] as const) {
      const key = `${unit}:${n}`;
      if (seen.has(key)) return `${label} has two ${n}s`;
      seen.set(key, i);
    }
  }
  return null;
}

// Hard puzzles need a few thousand steps; this only guards against pathological input
const MAX_STEPS = 2_000_000;

/**
 * Exact solver (backtracking, the cell with the fewest options first). Returns up to `limit`
 * solutions, so 1 = unique when limit is 2. Empty when the puzzle has no solution.
 */
export function solveSudoku(puzzle: SudokuGrid, limit = 2): SudokuGrid[] {
  if (puzzle.length !== 81 || findConflict(puzzle)) return [];
  const grid = [...puzzle];
  const rows = Array.from({ length: 9 }, () => 0);
  const cols = Array.from({ length: 9 }, () => 0);
  const boxes = Array.from({ length: 9 }, () => 0);
  for (let i = 0; i < 81; i++) {
    if (!grid[i]) continue;
    const bit = 1 << grid[i];
    rows[Math.floor(i / 9)] |= bit;
    cols[i % 9] |= bit;
    boxes[box(Math.floor(i / 9), i % 9)] |= bit;
  }
  const solutions: SudokuGrid[] = [];
  let steps = 0;

  const search = (): boolean => {
    if (++steps > MAX_STEPS) return true;
    let best = -1;
    let bestOptions = 0;
    let bestCount = 10;
    for (let i = 0; i < 81; i++) {
      if (grid[i]) continue;
      const r = Math.floor(i / 9);
      const c = i % 9;
      const options = ~(rows[r] | cols[c] | boxes[box(r, c)]) & 0b1111111110;
      let count = 0;
      for (let n = 1; n <= 9; n++) if (options & (1 << n)) count++;
      if (count === 0) return false;
      if (count < bestCount) {
        best = i;
        bestOptions = options;
        bestCount = count;
        if (count === 1) break;
      }
    }
    if (best === -1) {
      solutions.push([...grid]);
      return solutions.length >= limit;
    }
    const r = Math.floor(best / 9);
    const c = best % 9;
    const b = box(r, c);
    for (let n = 1; n <= 9; n++) {
      const bit = 1 << n;
      if (!(bestOptions & bit)) continue;
      grid[best] = n;
      rows[r] |= bit;
      cols[c] |= bit;
      boxes[b] |= bit;
      const done = search();
      grid[best] = 0;
      rows[r] &= ~bit;
      cols[c] &= ~bit;
      boxes[b] &= ~bit;
      if (done) return true;
    }
    return false;
  };
  search();
  return steps > MAX_STEPS ? [] : solutions;
}

const cellName = (i: number) => `R${Math.floor(i / 9) + 1}C${(i % 9) + 1}`;
const boxCells = (b: number) => {
  const r0 = Math.floor(b / 3) * 3;
  const c0 = (b % 3) * 3;
  return [0, 1, 2].flatMap((dr) => [0, 1, 2].map((dc) => (r0 + dr) * 9 + c0 + dc));
};
const UNITS: { name: string; cells: number[] }[] = [
  ...Array.from({ length: 9 }, (_, r) => ({ name: `row ${r + 1}`, cells: Array.from({ length: 9 }, (_, c) => r * 9 + c) })),
  ...Array.from({ length: 9 }, (_, c) => ({ name: `column ${c + 1}`, cells: Array.from({ length: 9 }, (_, r) => r * 9 + c) })),
  ...Array.from({ length: 9 }, (_, b) => ({ name: `box ${b + 1}`, cells: boxCells(b) })),
];

function candidates(grid: SudokuGrid, i: number): number[] {
  if (grid[i]) return [];
  const r = Math.floor(i / 9);
  const c = i % 9;
  const used = new Set<number>();
  for (let k = 0; k < 9; k++) {
    used.add(grid[r * 9 + k]);
    used.add(grid[k * 9 + c]);
  }
  for (const j of boxCells(box(r, c))) used.add(grid[j]);
  return [1, 2, 3, 4, 5, 6, 7, 8, 9].filter((n) => !used.has(n));
}

export interface SudokuStep {
  cell: string;
  value: number;
  technique: 'naked single' | 'hidden single' | 'trial';
  reason: string;
}

/**
 * How a person solves it: the order in which cells can be filled by logic, each with its reason.
 *  - naked single: the cell's row, column and box already hold the eight other numbers
 *  - hidden single: in a row, column or box, a number fits in only one cell
 * When neither applies (hard puzzles), the cell with the fewest options is filled from the verified
 * solution and marked "trial", so every step is true and leads exactly to `solution`.
 */
export function explainSudoku(puzzle: SudokuGrid, solution: SudokuGrid): SudokuStep[] {
  const grid = [...puzzle];
  const steps: SudokuStep[] = [];
  while (grid.some((n) => !n)) {
    let step: SudokuStep | undefined;
    // Hidden singles first: they read most naturally ("in box 4, the 7 can only go here")
    for (const unit of UNITS) {
      for (let n = 1; n <= 9 && !step; n++) {
        if (unit.cells.some((i) => grid[i] === n)) continue;
        const spots = unit.cells.filter((i) => candidates(grid, i).includes(n));
        if (spots.length === 1) {
          step = { cell: cellName(spots[0]), value: n, technique: 'hidden single', reason: `in ${unit.name}, ${n} fits only in ${cellName(spots[0])} (every other empty cell of it already sees a ${n})` };
          grid[spots[0]] = n;
        }
      }
      if (step) break;
    }
    if (!step) {
      for (let i = 0; i < 81 && !step; i++) {
        const options = candidates(grid, i);
        if (options.length === 1) {
          const missing = [1, 2, 3, 4, 5, 6, 7, 8, 9].filter((n) => n !== options[0]).join(', ');
          step = { cell: cellName(i), value: options[0], technique: 'naked single', reason: `its row, column and box already contain ${missing}, so only ${options[0]} is left` };
          grid[i] = options[0];
        }
      }
    }
    if (!step) {
      // No simple move: the cell with the fewest options, its value taken from the verified solution
      let best = -1;
      let bestOptions: number[] = [];
      for (let i = 0; i < 81; i++) {
        const options = candidates(grid, i);
        if (!grid[i] && (best === -1 || options.length < bestOptions.length)) {
          best = i;
          bestOptions = options;
        }
      }
      if (best === -1 || !solution[best]) break;
      step = {
        cell: cellName(best),
        value: solution[best],
        technique: 'trial',
        reason: `no simple move is left; ${cellName(best)} can only be ${bestOptions.join(' or ')}, and trying ${solution[best]} is the choice that leads to a valid grid (the others end in a contradiction)`,
      };
      grid[best] = solution[best];
    }
    steps.push(step);
  }
  return steps;
}

// The user wants to know HOW it is solved, not only the answer
const ASKS_FOR_STEPS =
  /\b(?:steps?|step[- ]by[- ]step|how|explain|explanation|logic|method|technique|walk me through|kaise|kese|kaise kiya|samjha(?:o|iye|na|do)?|samjh|tarika|process|batao kaise)\b|कैसे|समझा/i;

/** Whether a finished grid follows every rule and keeps the puzzle's numbers. */
export function isValidSolution(puzzle: SudokuGrid, solution: SudokuGrid): boolean {
  if (solution.length !== 81 || solution.some((n) => n < 1 || n > 9)) return false;
  if (puzzle.some((n, i) => n !== 0 && n !== solution[i])) return false;
  return findConflict(solution) === null;
}

/** Nine lines like "4 8 3 | 6 7 5 | 1 2 9", with a line between the bands of boxes. */
export function formatSudoku(grid: SudokuGrid): string {
  const lines: string[] = [];
  for (let r = 0; r < 9; r++) {
    if (r === 3 || r === 6) lines.push('------+-------+------');
    const cells = grid.slice(r * 9, r * 9 + 9).map((n) => (n ? String(n) : '.'));
    lines.push(`${cells.slice(0, 3).join(' ')} | ${cells.slice(3, 6).join(' ')} | ${cells.slice(6).join(' ')}`);
  }
  return lines.join('\n');
}

// The latest message is about the puzzle: it asks to solve, agrees ("yes", "haan"), or is short
const ABOUT_PUZZLE = /\b(?:sudoku|solve|solution|solved|answer|hal|jawab|grid|steps?|explain|check|verify)\b/i;
const RECENT_MESSAGES = 6;

// "Solve this", "isko hal karo", "answer?", "complete it": a picture sent with these may be a puzzle
const SOLVE_REQUEST = /\b(?:solve|solution|answer|hal|jawab|complete|fill|finish|kar\s*do|karo|bata(?:o|do)?)\b/i;
// "yes", "haan", "ok do it": a short agreement that continues the puzzle just discussed
const AGREES = /^(?:yes|yeah|yep|yup|ok(?:ay)?|sure|please|haan?|han|ji|theek|thik|do it|go ahead|karo|kar do|continue|next)\b/i;
const SUDOKU_WORD = /\bsudoku\b|सुडोकू/i;

/**
 * Whether to read a Sudoku from a picture. With a picture in the latest message: the message names
 * a Sudoku, asks to solve it ("solve this", a photo of a Sudoku sent with these words was answered
 * with a made-up grid, Dec 2026), is empty, or continues a Sudoku chat. With a picture sent earlier
 * in the chat: the recent chat is about a Sudoku and the latest message asks about it ("ok give me
 * final solve sudoku" was answered with "please upload the image", Dec 2026). The reader answers
 * {"rows": []} for any other picture, so a wrong guess costs one small call, never a wrong answer.
 */
export function wantsSudokuFromPicture(messages: { role: string; content: string }[], pictureInLast = true): boolean {
  const last = messages.at(-1);
  if (!last || last.role !== 'user') return false;
  const text = (last.content ?? '').trim();
  if (SUDOKU_WORD.test(text)) return true;
  const mentioned = messages.slice(-RECENT_MESSAGES).some((m) => SUDOKU_WORD.test(m.content ?? ''));
  // In a chat about a Sudoku, any new photo is read ("see this", "ye dekho"); a photo that is not a Sudoku gives no note
  if (pictureInLast) return !text || mentioned || SOLVE_REQUEST.test(text);
  return mentioned && (ABOUT_PUZZLE.test(text) || (text.length <= 25 && AGREES.test(text)));
}

/** Whether the recent chat already contains a puzzle grid in its text (pasted or transcribed). */
export function hasSudokuInText(messages: { role: string; content: string }[]): boolean {
  return messages.slice(-RECENT_MESSAGES).some((m) => parseSudoku(m.content ?? '') !== null);
}

/** Instructions for the vision model that reads a Sudoku from a picture. */
export const SUDOKU_PICTURE_PROMPT =
  'Read the Sudoku puzzle in this picture exactly as printed. Reply with JSON only: ' +
  '{"rows": [[9 integers], ... nine rows, top to bottom]}, where each row has exactly 9 integers left to right: ' +
  '1-9 for every printed digit and 0 for every empty cell. Look at every cell carefully so rows and columns line up with the 9x9 grid. ' +
  'Inside each 3x3 box (especially shaded/tinted boxes), check whether a digit is in the left, middle, or right column of that box! ' +
  'Format only (not this picture): a row with 2 in the 3rd cell and 6 in the 8th is [0,0,2,0,0,0,0,6,0]. ' +
  'Count the 9 integers in each row carefully using the 3x3 box borders and the digits printed above or below it in the same column. ' +
  'If the picture does not show a whole 9x9 Sudoku, reply {"rows": []}.';

/**
 * How much to trust a grid read from a picture: 2 = exactly one solution (a real puzzle, read
 * right), 1 = several solutions, 0 = it breaks a rule or has no solution, so a digit was misread.
 * A read that put four lone digits one column to the right ("column 6 has two 8s") beat the
 * correct read because it came back first (Dec 2026).
 */
export function sudokuReadScore(grid: SudokuGrid): 0 | 1 | 2 {
  const found = solveSudoku(grid, 2).length;
  return found === 1 ? 2 : found === 2 ? 1 : 0;
}

/** For a second read when every first read failed or broke the rules: says what was wrong and where to look. */
export function sudokuRecheckPrompt(misread?: SudokuGrid): string {
  if (!misread) {
    return (
      SUDOKU_PICTURE_PROMPT +
      ' A quick first reading could not extract a valid 9x9 grid. ' +
      'Read it carefully from scratch, row by row and column by column, making sure every row has exactly 9 numbers.'
    );
  }
  const problem = findConflict(misread) ?? 'it has no solution';
  return (
    SUDOKU_PICTURE_PROMPT +
    ` A first reading of this picture was wrong (${problem}), so at least one digit was misread or shifted into an adjacent column:\n` +
    `${formatSudoku(misread)}\n` +
    'Re-read the picture from scratch, row by row and column by column — especially lone digits inside shaded or mostly-empty 3x3 boxes — and check that no row, column or 3x3 box has the same digit twice.'
  );
}

/**
 * The puzzle from the vision model's reply, or null when it is not a 9x9 puzzle. Models answer in
 * many shapes: {"rows": ["....7...."]}, rows of numbers ([[0,0,0,0,7,...]], Gemini's habit), rows of
 * single characters, another key ("grid", "puzzle") or a bare array. Only the "rows of 9-character
 * strings" shape was read before, so a correct read could still end as "unreadable" (Dec 2026).
 */
export function gridFromPictureReply(reply: string): SudokuGrid | null {
  const rowsOf = (json: unknown): unknown[] | null => {
    if (Array.isArray(json)) return json;
    if (json && typeof json === 'object') {
      const o = json as Record<string, unknown>;
      for (const key of ['rows', 'grid', 'puzzle', 'sudoku', 'board']) if (Array.isArray(o[key])) return o[key] as unknown[];
    }
    return null;
  };
  const rowText = (row: unknown): string | null => {
    if (typeof row === 'string') return row;
    if (Array.isArray(row) && row.every((c) => typeof c === 'number' || typeof c === 'string' || c === null)) {
      return row.map((c) => (c === null || c === 0 || c === '' || c === '0' ? '.' : String(c).trim() || '.')).join('');
    }
    return null;
  };
  const parseJsonGrid = (raw: string): SudokuGrid | null => {
    try {
      const rows = rowsOf(JSON.parse(raw));
      if (!rows || rows.length !== 9) return null;
      const lines = rows.map(rowText);
      if (lines.some((l) => l === null)) return null;
      return parseSudoku(lines.join('\n'));
    } catch {
      return null;
    }
  };
  const fenced = reply.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  if (fenced) {
    const grid = parseJsonGrid(fenced.trim());
    if (grid) return grid;
  }
  for (const [open, close] of [['{', '}'], ['[', ']']] as const) {
    const start = reply.indexOf(open);
    const end = reply.lastIndexOf(close);
    if (start === -1 || end <= start) continue;
    const grid = parseJsonGrid(reply.slice(start, end + 1));
    if (grid) return grid;
  }
  return null;
}

/**
 * A system note with the verified answer to the Sudoku in the recent conversation (newest first,
 * user's or Leo's own transcription of a picture) or read from the picture attached now, or null
 * when there is none or the latest message is about something else.
 */
export function sudokuNote(messages: { role: string; content: string }[], fromPicture?: SudokuGrid | null): string | null {
  const recent = messages.slice(-RECENT_MESSAGES);
  const last = recent.at(-1);
  if (!last || last.role !== 'user') return null;
  let puzzle: SudokuGrid | null = fromPicture ?? null;
  for (const m of puzzle ? [] : [...recent].reverse()) {
    puzzle = parseSudoku(m.content ?? '');
    if (puzzle) break;
  }
  if (!puzzle) return null;
  const inLast = !!fromPicture || parseSudoku(last.content) !== null;
  const text = last.content.trim();
  const mentioned = recent.some((m) => SUDOKU_WORD.test(m.content ?? ''));
  // A short agreement ("haan", "ok do it") continues the puzzle; any other short message ("ok tell
  // what is the capital of france") is a new topic and gets no note
  if (!inLast && !ABOUT_PUZZLE.test(text) && !(mentioned && text.length <= 25 && AGREES.test(text))) return null;

  const head =
    "Sudoku check by Ask Leo (exact, already verified). It applies only if the user's latest message is about this puzzle:\n" +
    (fromPicture
      ? 'The puzzle below was read from the picture the user sent in this chat (the picture is readable: never call it cropped or unclear, ' +
        'and never ask the user to upload it again or type the numbers). ' +
        'Show this puzzle grid first so the user can check it was read correctly; if they correct a number, solve the corrected puzzle.\n'
      : '');
  // In a code block: as plain text its rows ran together into one unreadable line (Dec 2026)
  const puzzleBlock = `Puzzle (show it to the user in a code block, exactly as here):\n\`\`\`\n${formatSudoku(puzzle)}\n\`\`\`\n`;
  const conflict = findConflict(puzzle);
  if (conflict) {
    if (fromPicture) {
      return (
        head +
        `Draft OCR reading from the picture (${conflict} — at least one digit was misread or shifted by a column):\n\`\`\`\n${formatSudoku(puzzle)}\n\`\`\`\n` +
        'Do NOT tell the user to upload again or check numbers without solving. Look carefully at the attached picture yourself cell by cell (especially box/column alignment of single digits), fix the misread digit(s), verify each row, column and 3x3 box has 1 to 9 once, and ALWAYS output both the corrected puzzle grid and the complete solved grid in code blocks in this reply. ' +
        'Never give a well-known example Sudoku (such as "5 3 4 | 6 7 8 | 9 1 2").'
      );
    }
    return (
      head +
      puzzleBlock +
      `This puzzle can't be solved as written: ${conflict}. Tell the user this in one or two sentences and ask them to check ` +
      'those numbers (or send a clearer picture). Do not make up a solution.'
    );
  }
  const solutions = solveSudoku(puzzle, 2);
  if (solutions.length === 0) {
    if (fromPicture) {
      return (
        head +
        `Draft OCR reading from the picture (no valid solution with these digits — at least one digit was misread or shifted left/right by a column):\n\`\`\`\n${formatSudoku(puzzle)}\n\`\`\`\n` +
        'Do NOT tell the user to check numbers without solving. Look closely at the attached picture yourself cell by cell (check shaded/white 3x3 box column alignment, especially lone digits in middle columns), identify the shifted/misread digit(s), solve the true puzzle from the picture, verify every row, column and 3x3 box has 1 to 9 once, and ALWAYS output both the corrected puzzle grid and the complete solved grid in code blocks in this reply. ' +
        'Never give a well-known example Sudoku (such as "5 3 4 | 6 7 8 | 9 1 2").'
      );
    }
    return (
      head +
      puzzleBlock +
      'This puzzle has no valid solution as written (some numbers were probably copied wrongly). Tell the user this in one or two ' +
      'sentences and ask them to check the numbers. Do not make up a solution.'
    );
  }
  const answer = `Solution:\n${formatSudoku(solutions[0])}\n`;
  const unique = solutions.length === 1 ? 'It has exactly one solution.' : 'It has more than one solution; this is one valid solution (say so).';
  const base =
    head +
    puzzleBlock +
    answer +
    `${unique} Give exactly this solution grid in a code block, without changing any number, and don't ask for confirmation first. ` +
    'Never write a different grid and never apologise for earlier attempts more than once.';

  if (!ASKS_FOR_STEPS.test(text)) return base;
  // The real order of moves, computed here: the model presents it instead of inventing steps
  const steps = solutions.length === 1 ? explainSudoku(puzzle, solutions[0]) : [];
  const replay = [...puzzle];
  for (const s of steps) {
    const [r, c] = s.cell.slice(1).split('C').map(Number);
    replay[(r - 1) * 9 + (c - 1)] = s.value;
  }
  if (!steps.length || replay.some((n, i) => n !== solutions[0][i])) {
    return base + ' If the user asked how to solve it, explain the general method briefly (naked singles, hidden singles) without inventing specific moves.';
  }
  const trials = steps.filter((s) => s.technique === 'trial').length;
  return (
    base +
    '\n\nThe user asked HOW it is solved. Below is the exact, verified order of moves (R = row, C = column, boxes numbered 1-9 left to right, top to bottom). ' +
    'Answer in this structure, in the user\'s language:\n' +
    '1. One or two sentences on the method (scan rows, columns and boxes; naked single = only one number fits a cell; hidden single = a number fits only one cell of a row, column or box' +
    (trials ? '; "trial" = no simple move was left, so one option was tested' : '') +
    ').\n' +
    '2. "## Step by step": the moves below as a numbered list, in this order, each as "**R3C5 = 7**: reason" in plain words. Use exactly these cells, numbers and reasons; never add, skip or change a move. ' +
    'For more than 30 moves, give the first 25 in full, then group the rest briefly by technique (e.g. "Moves 26-51: hidden singles in rows 7-9, filling …") without skipping any cell.\n' +
    '3. "## Final grid": the solution grid above in a code block.\n\n' +
    `Moves (${steps.length}${trials ? `, ${trials} needed a trial` : ', all by pure logic'}):\n` +
    steps.map((s, i) => `${i + 1}. ${s.cell} = ${s.value} (${s.technique}): ${s.reason}`).join('\n')
  );
}

/**
 * Safety net when the user sent a Sudoku picture and no vision model could read it: the answering
 * model reads it itself, under rules that stop the made-up answer it gave before (the well-known
 * example puzzle's solution, 5 3 4 | 6 7 8 | 9 1 2 ..., for a different puzzle, Dec 2026).
 */
export const SUDOKU_UNREAD_NOTE =
  'Sudoku picture (Ask Leo could not read it automatically this time). The user sent a picture of a Sudoku and wants it solved.\n' +
  '1. Read the given digits from the picture yourself, cell by cell, and show them first as a 9x9 grid in a code block ("." for empty cells).\n' +
  '2. Solve exactly that puzzle: every given digit stays in its place, and each row, column and 3x3 box has 1 to 9 exactly once. Check this before answering.\n' +
  '3. Never give a well-known example Sudoku or its solution (such as the grid starting "5 3 4 | 6 7 8 | 9 1 2"): it is not the user\'s puzzle.\n' +
  '4. If some cells are unclear, solve with your best reading, name the cells you were unsure of, and ALWAYS output the complete solved grid in the same reply. Never ask the user to confirm or upload the picture again.';
