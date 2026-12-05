type Level = 'debug' | 'info' | 'warn' | 'error';

const COLORS: Record<Level, string> = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
};

const RESET = '\x1b[0m';

function stamp(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export class Logger {
  constructor(private readonly scope: string, private readonly verbose = false) {}

  private write(level: Level, msg: string, extra?: unknown) {
    if (level === 'debug' && !this.verbose) return;
    const head = `${COLORS[level]}[${stamp()}] ${level.toUpperCase().padEnd(5)} ${this.scope}${RESET}`;
    if (extra === undefined) console.log(`${head} ${msg}`);
    else console.log(`${head} ${msg}`, extra);
  }

  debug(msg: string, extra?: unknown) {
    this.write('debug', msg, extra);
  }
  info(msg: string, extra?: unknown) {
    this.write('info', msg, extra);
  }
  warn(msg: string, extra?: unknown) {
    this.write('warn', msg, extra);
  }
  error(msg: string, extra?: unknown) {
    this.write('error', msg, extra);
  }
}
