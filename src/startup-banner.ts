// Printed once the HTTP server is listening, so a glance at the console shows the API is up
const LOGO = [
  String.raw`    _    ____  _  __   _     _____  ___  `,
  String.raw`   / \  / ___|| |/ /  | |   | ____|/ _ \ `,
  String.raw`  / _ \ \___ \| ' /   | |   |  _| | | | |`,
  String.raw` / ___ \ ___) | . \   | |___| |___| |_| |`,
  String.raw`/_/   \_\____/|_|\_\  |_____|_____|\___/ `,
];

export function printStartupBanner(info: { port: number | string; environment: string }) {
  // Colour only on an interactive terminal: Docker / log collectors get plain ASCII
  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const paint = (code: number, text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);

  const url = `http://localhost:${info.port}`;
  const rows: [string, string][] = [
    ['Status', 'RUNNING'],
    ['Local', url],
    ['Health', `${url}/health`],
    ['Environment', info.environment],
    ['Node', process.version],
    ['PID', String(process.pid)],
  ];

  const lines = rows.map(([label, value]) => `${`${label}:`.padEnd(14)}${value}`);
  const width = Math.max(...lines.map((l) => l.length)) + 4;
  const border = `  +${'-'.repeat(width)}+`;
  const box = lines.map((line, i) => {
    const padded = `  ${line}`.padEnd(width);
    // Pad before painting so escape codes don't throw the box edges out of line
    return `  |${i === 0 ? paint(32, padded) : padded}|`;
  });

  console.log(
    ['', ...LOGO.map((l) => `  ${paint(36, l)}`), '', border, ...box, border, ''].join('\n'),
  );
}
