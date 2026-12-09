import {
  explainSudoku,
  findConflict,
  formatSudoku,
  gridFromPictureReply,
  isValidSolution,
  parseSudoku,
  solveSudoku,
  sudokuNote,
  sudokuReadScore,
  sudokuRecheckPrompt,
  wantsSudokuFromPicture,
  hasSudokuInText,
} from './sudoku.js';

// Classic puzzle with a known unique solution
const CLASSIC = '53..7....6..195....98....6.8...6...34..8.3..17...2...6.6....28....419..5....8..79';
const CLASSIC_SOLUTION = '534678912672195348198342567859761423426853791713924856961537284287419635345286179';
const toGrid = (s: string) => s.split('').map((c) => (c === '.' ? 0 : Number(c)));

// The puzzle from the chat that went wrong (Dec 2026), as the user pasted it
const PASTED = `now solve this
. . . | . 7 . | . . .
. . 1 | 4 2 8 | 7 . .
. . 7 | . . . | 6 . .
------+-------+------
. . . | . 3 . | . . .
. 3 . | . . . | . 1 .
7 9 . | . . . | . 8 4
------+-------+------
. . . | . 4 . | . . .
. . . | . 8 . | . . .
8 2 6 | 1 5 9 | 4 7 3`;

// The grid a model gave back for it: row 3 has two 9s
const WRONG_ANSWER = `
6 8 3 | 5 7 4 | 1 9 2
5 4 1 | 6 2 8 | 7 3 9
2 9 7 | 1 9 3 | 6 4 5
------+-------+------
1 6 8 | 9 3 7 | 2 5 4
4 3 9 | 8 6 5 | 7 1 2
7 9 2 | 4 1 3 | 5 8 6
------+-------+------
3 5 4 | 2 4 1 | 8 6 7
9 7 6 | 3 8 2 | 4 5 1
8 2 1 | 7 5 9 | 3 4 3`;

describe('parseSudoku', () => {
  it('reads rows with dots, pipes and separator lines', () => {
    const grid = parseSudoku(PASTED)!;
    expect(grid).toHaveLength(81);
    expect(grid.slice(0, 9)).toEqual([0, 0, 0, 0, 7, 0, 0, 0, 0]);
    expect(grid.slice(72)).toEqual([8, 2, 6, 1, 5, 9, 4, 7, 3]);
  });

  it('reads "Row1:" labels, zeros for blanks, and 81 characters in a row', () => {
    const labelled = CLASSIC.match(/.{9}/g)!.map((r, i) => `Row${i + 1}: ${r.replace(/\./g, '0').split('').join(' ')}`).join('\n');
    expect(parseSudoku(labelled)).toEqual(toGrid(CLASSIC));
    expect(parseSudoku(`solve ${CLASSIC} please`)).toEqual(toGrid(CLASSIC));
  });

  it('ignores a finished grid, a partial one and ordinary text', () => {
    expect(parseSudoku(CLASSIC_SOLUTION)).toBeNull();
    expect(parseSudoku('000 000 700\n00 14 28 7\n000 7 006')).toBeNull();
    expect(parseSudoku('What is 2 + 2?')).toBeNull();
  });
});

describe('solveSudoku', () => {
  it('solves a classic puzzle and finds that the solution is unique', () => {
    const solutions = solveSudoku(toGrid(CLASSIC));
    expect(solutions).toHaveLength(1);
    expect(solutions[0]).toEqual(toGrid(CLASSIC_SOLUTION));
  });

  it('gives only valid solutions for the puzzle from the chat', () => {
    const puzzle = parseSudoku(PASTED)!;
    for (const s of solveSudoku(puzzle)) expect(isValidSolution(puzzle, s)).toBe(true);
  });

  it('reports a conflict instead of solving', () => {
    const broken = toGrid(CLASSIC);
    broken[2] = 5; // row 1 already has a 5
    expect(findConflict(broken)).toBe('row 1 has two 5s');
    expect(solveSudoku(broken)).toEqual([]);
  });

  it('finds more than one solution for an under-filled puzzle', () => {
    const sparse = toGrid(CLASSIC).map((n, i) => (i < 20 ? n : 0));
    expect(solveSudoku(sparse, 2)).toHaveLength(2);
  });

  it('rejects the wrong grid a model gave', () => {
    const wrong = toGrid(WRONG_ANSWER.replace(/[^0-9]/g, ''));
    expect(isValidSolution(parseSudoku(PASTED)!, wrong)).toBe(false);
  });
});

describe('sudokuNote', () => {
  const user = (content: string) => ({ role: 'user', content });
  const leo = (content: string) => ({ role: 'assistant', content });

  it('gives the verified solution when the user says "yes" after the puzzle', () => {
    const classic = formatSudoku(toGrid(CLASSIC));
    const note = sudokuNote([
      user('solve this sudoku and tell how to solve step by step'),
      leo('Please paste the grid.'),
      user(`now solve this\n${classic}`),
      leo('Should I proceed?'),
      user('yes'),
    ])!;
    expect(note).toContain(formatSudoku(toGrid(CLASSIC_SOLUTION)));
    expect(note).toContain('exactly one solution');
  });

  it("uses Leo's own transcription of a picture", () => {
    const note = sudokuNote([user('Convert to text this image'), leo(`Here's the grid:\n\`\`\`\n${formatSudoku(toGrid(CLASSIC))}\n\`\`\``), user('Solve this')]);
    expect(note).toContain('Solution:');
  });

  it('says when the puzzle as written cannot be solved', () => {
    const broken = toGrid(CLASSIC);
    broken[2] = 5;
    const note = sudokuNote([user(`solve\n${formatSudoku(broken)}`)])!;
    expect(note).toContain("can't be solved as written: row 1 has two 5s");
    expect(note).not.toContain('Solution:');
  });

  it('stays out of unrelated messages', () => {
    expect(sudokuNote([user(`solve\n${formatSudoku(toGrid(CLASSIC))}`), leo('Done.'), user('Now write me a leave application for tomorrow, I have a doctor appointment')])).toBeNull();
    expect(sudokuNote([user('hi')])).toBeNull();
  });
});

describe('a Sudoku in a picture', () => {
  const user = (content: string) => ({ role: 'user', content });
  const rows = CLASSIC.match(/.{9}/g)!;

  it('reads the vision model reply into a puzzle', () => {
    expect(gridFromPictureReply(JSON.stringify({ rows }))).toEqual(toGrid(CLASSIC));
    expect(gridFromPictureReply(`Here you go:\n${JSON.stringify({ rows })}`)).toEqual(toGrid(CLASSIC));
  });

  // Dec 2026: a correct read in another shape (rows of numbers, Gemini's habit) counted as unreadable
  it('reads the other shapes vision models answer in', () => {
    const grid = toGrid(CLASSIC);
    const numbers = rows.map((r) => r.split('').map((c) => (c === '.' ? 0 : Number(c))));
    expect(gridFromPictureReply(JSON.stringify({ rows: numbers }))).toEqual(grid);
    expect(gridFromPictureReply(JSON.stringify({ rows: rows.map((r) => r.split('')) }))).toEqual(grid);
    expect(gridFromPictureReply(JSON.stringify({ grid: rows }))).toEqual(grid);
    expect(gridFromPictureReply(JSON.stringify(numbers))).toEqual(grid);
    expect(gridFromPictureReply('```json\n' + JSON.stringify({ rows: rows.map((r) => r.split('').join(' ')) }) + '\n```')).toEqual(grid);
    expect(gridFromPictureReply(JSON.stringify({ rows: rows.map((r) => r.replace(/\./g, '0')) }))).toEqual(grid);
  });

  it('rejects a reply that is not a whole 9x9 puzzle', () => {
    expect(gridFromPictureReply('{"rows": []}')).toBeNull();
    expect(gridFromPictureReply(JSON.stringify({ rows: rows.slice(0, 8) }))).toBeNull();
    expect(gridFromPictureReply(JSON.stringify({ rows: rows.map((r) => r + '1') }))).toBeNull();
    expect(gridFromPictureReply('not json')).toBeNull();
  });

  it('reads the picture only when the message is about a Sudoku', () => {
    expect(wantsSudokuFromPicture([user('solve this sudoku and tell how u solve this step by step')])).toBe(true);
    expect(wantsSudokuFromPicture([user('sudoku hai ye'), { role: 'assistant', content: 'Haan' }, user('solve it')])).toBe(true);
    expect(wantsSudokuFromPicture([user('what is in this photo?')])).toBe(false);
  });

  // Real chat, Dec 2026: "solve this" with a Sudoku photo, then an empty message with the photo again
  it('reads a photo sent with "solve this", "hal karo" or no words at all', () => {
    expect(wantsSudokuFromPicture([user('solve this')])).toBe(true);
    expect(wantsSudokuFromPicture([user('isko hal karo')])).toBe(true);
    expect(wantsSudokuFromPicture([user('')])).toBe(true);
    expect(wantsSudokuFromPicture([user('describe this photo')])).toBe(false);
  });

  // Real chat, Dec 2026: the user sent the photo again with "see this" and was asked to upload a clear photo
  it('reads any new photo in a chat about a Sudoku, whatever the words', () => {
    const chat = [user('solve this sudoku'), { role: 'assistant', content: 'Please upload a clear photo' }];
    expect(wantsSudokuFromPicture([...chat, user('see this')])).toBe(true);
    expect(wantsSudokuFromPicture([...chat, user('ye dekho')])).toBe(true);
    expect(wantsSudokuFromPicture([user('hello'), { role: 'assistant', content: 'Hi' }, user('see this')])).toBe(false);
  });

  it('re-reads an earlier photo only for a follow-up about the Sudoku', () => {
    const chat = [user('solve this'), { role: 'assistant', content: 'Here is the solved Sudoku puzzle' }];
    expect(wantsSudokuFromPicture([...chat, user('ok give me final solve sudoku')], false)).toBe(true);
    expect(wantsSudokuFromPicture([...chat, user('i want to know how u solve this tell me step by step')], false)).toBe(true);
    expect(wantsSudokuFromPicture([...chat, user('haan')], false)).toBe(true);
    expect(wantsSudokuFromPicture([...chat, user('ok tell what is the capital of france')], false)).toBe(false);
    expect(wantsSudokuFromPicture([user('hello'), { role: 'assistant', content: 'Hi' }, user('solve it')], false)).toBe(false);
  });

  it('knows when the grid is already in the chat text', () => {
    expect(hasSudokuInText([user(`solve\n${formatSudoku(toGrid(CLASSIC))}`), user('again')])).toBe(true);
    expect(hasSudokuInText([user('solve this'), user('again')])).toBe(false);
  });

  it('adds no note to a short new question after a Sudoku', () => {
    const chat = [user(`solve this sudoku\n${formatSudoku(toGrid(CLASSIC))}`), { role: 'assistant', content: 'Done.' }];
    expect(sudokuNote([...chat, user('ok tell what is the capital of france')])).toBeNull();
    expect(sudokuNote([...chat, user('haan')])).toContain('Solution:');
  });

  it('solves the puzzle read from the picture and asks to show the read grid first', () => {
    const note = sudokuNote([user('solve this sudoku')], toGrid(CLASSIC))!;
    expect(note).toContain('read from the picture');
    expect(note).toContain('never call it cropped');
    expect(note).toContain(formatSudoku(toGrid(CLASSIC_SOLUTION)));
  });
});

describe('explaining how a Sudoku is solved', () => {
  // A puzzle that needs a guess: every cell of it must still end exactly on the verified solution
  const HARD = '8..........36......7..9.2...5...7.......457.....1...3...1....68..85...1..9....4..';

  it.each([
    ['classic', CLASSIC],
    ['hard', HARD],
  ])('the moves are real and end on the solution (%s)', (_, puzzle) => {
    const grid = toGrid(puzzle);
    const [solution] = solveSudoku(grid);
    const steps = explainSudoku(grid, solution);
    expect(steps).toHaveLength(grid.filter((n) => !n).length);
    const replay = [...grid];
    for (const s of steps) {
      const [r, c] = s.cell.slice(1).split('C').map(Number);
      const i = (r - 1) * 9 + (c - 1);
      expect(replay[i]).toBe(0); // each cell filled once
      expect(s.value).toBe(solution[i]);
      replay[i] = s.value;
      expect(findConflict(replay)).toBeNull();
    }
    expect(replay).toEqual(solution);
  });

  it('the classic puzzle is solved by logic alone, with a reason for every move', () => {
    const grid = toGrid(CLASSIC);
    const steps = explainSudoku(grid, solveSudoku(grid)[0]);
    expect(steps.every((s) => s.technique !== 'trial' && s.reason.length > 10)).toBe(true);
  });

  it('"step by step batao kaise solve kiya" gets the verified moves; a plain "solve" gets only the grid', () => {
    const puzzle = formatSudoku(toGrid(CLASSIC));
    const how = sudokuNote([
      { role: 'user', content: `solve this sudoku\n${puzzle}` },
      { role: 'assistant', content: 'Here is the solution…' },
      { role: 'user', content: 'mujhe step by step batao tumne isse kaise solve kiya' },
    ])!;
    expect(how).toMatch(/## Step by step/);
    expect(how).toMatch(/^1\. R\dC\d = \d \((?:hidden|naked) single\)/m);
    expect(how).toContain('all by pure logic');

    const plain = sudokuNote([{ role: 'user', content: `solve this sudoku\n${puzzle}` }])!;
    expect(plain).not.toMatch(/Step by step/);
    expect(plain).toContain('Solution:');
  });
});

// Real chat, Dec 2026: a misread photo ("column 6 has two 8s") won because it came back first
describe('reading a Sudoku photo: which read to trust', () => {
  const PHOTO = toGrid(['....7....', '..14287..', '..7...6..', '....3....', '.3.....1.', '79.....84', '....4....', '....8....', '826159473'].join(''));
  const MISREAD = toGrid(['.....7...', '..14287..', '..7...6..', '.....3...', '.3.....1.', '79.....84', '.....4...', '.....8...', '826159473'].join(''));

  it('scores a read by how many solutions it has', () => {
    expect(sudokuReadScore(toGrid(CLASSIC))).toBe(2);
    expect(sudokuReadScore(PHOTO)).toBe(1);
    expect(sudokuReadScore(MISREAD)).toBe(0);
  });

  it('tells the re-check what was wrong with the first read', () => {
    expect(sudokuRecheckPrompt(MISREAD)).toContain('column 6 has two 8s');
    expect(sudokuRecheckPrompt(MISREAD)).toContain('. . . | . . 7 | . . .');
    expect(sudokuRecheckPrompt()).toContain('could not extract a valid 9x9 grid');
  });

  it('extracts a fenced json grid even when prose follows it', () => {
    const rows = CLASSIC.match(/.{9}/g)!;
    const reply = '```json\n' + JSON.stringify({ rows }) + '\n```\nNote: {checked}';
    expect(gridFromPictureReply(reply)).toEqual(toGrid(CLASSIC));
  });

  it('asks the vision model to fix shifted OCR digits from the picture and solve instead of refusing', () => {
    const note = sudokuNote([{ role: 'user', content: 'solve this sudoku' }], MISREAD)!;
    expect(note).toContain('```\n. . . | . . 7 | . . .\n');
    expect(note).toContain('column 6 has two 8s');
    expect(note).toContain('ALWAYS output both the corrected puzzle grid and the complete solved grid');
  });
});
