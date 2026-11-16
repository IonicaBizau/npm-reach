import { fmt, fmtDuration } from './util.js';

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const c = (code) => (s) => `\x1b[${code}m${s}\x1b[0m`;
const color = { green: c(32), yellow: c(33), red: c(31), dim: c(2), cyan: c(36), bold: c(1) };
const plain = Object.fromEntries(Object.keys(color).map((k) => [k, (s) => s]));

/**
 * Live progress display on stderr.
 * On a TTY it redraws a status block about 10 times a second; otherwise it prints a status line every few seconds.
 */
export class Progress {
  constructor({ stream = process.stderr, http, quiet = false } = {}) {
    this.stream = stream;
    this.http = http;
    this.quiet = quiet;
    this.tty = !!stream.isTTY && !quiet && !process.env.CI;
    this.col = this.tty ? color : plain;
    this.startedAt = Date.now();
    this.stageInfo = null;
    this.lines = 0;
    this.frame = 0;
    this.lastPlain = 0;
    if (this.tty) {
      this.timer = setInterval(() => this.render(), 100);
      this.timer.unref();
    }
  }

  stage(title) {
    this.finishStage();
    this.stageInfo = { title, detail: '', current: '', startedAt: Date.now() };
    if (!this.tty && !this.quiet) this.stream.write(`▶ ${title}\n`);
    this.render();
  }

  update(detail, current) {
    if (!this.stageInfo) return;
    if (detail != null) this.stageInfo.detail = detail;
    if (current != null) this.stageInfo.current = current;
    if (!this.tty && !this.quiet && Date.now() - this.lastPlain > 5000) {
      this.lastPlain = Date.now();
      this.stream.write(`  … ${this.stageInfo.detail} ${this.statsLine()}\n`);
    }
  }

  finishStage(summary, status = 'ok') {
    if (!this.stageInfo) return;
    const s = this.stageInfo;
    this.stageInfo = null;
    const icon = status === 'ok' ? this.col.green('✔') : status === 'warn' ? this.col.yellow('▲') : this.col.red('✖');
    const text = `${icon} ${s.title}${summary ?? (s.detail ? this.col.dim(` · ${s.detail}`) : '')} ${this.col.dim(`(${fmtDuration(Date.now() - s.startedAt)})`)}`;
    this.print(text);
  }

  /** Print a permanent line above the live block. */
  print(text) {
    if (this.quiet) return;
    this.clear();
    this.stream.write(text + '\n');
    this.render();
  }

  warn(text) {
    this.print(this.col.yellow(`⚠ ${text}`));
  }

  statsLine() {
    const st = this.http?.stats;
    if (!st) return '';
    const total = st.requests + st.cacheHits;
    const hit = total ? Math.round((st.cacheHits / total) * 100) : 0;
    const eco = this.http.rateInfo('packages.ecosyste.ms');
    const parts = [
      `${fmt(st.requests)} req`,
      `${hit}% cached`,
      `${st.inflight} in flight`,
      st.retries ? `${st.retries} retries` : null,
      eco ? `ecosyste.ms quota ${fmt(eco.remaining)}/${fmt(eco.limit)}` : null,
      ...this.http.pausedHosts().map((p) => `⏸ ${p.host} rate-limited, resuming in ${fmtDuration(p.resumeAt - Date.now())}`),
      fmtDuration(Date.now() - this.startedAt),
    ];
    return parts.filter(Boolean).join(' · ');
  }

  clear() {
    if (!this.tty || !this.lines) return;
    this.stream.write(`\x1b[${this.lines}A\x1b[0J`);
    this.lines = 0;
  }

  render() {
    if (!this.tty || !this.stageInfo) return;
    const width = Math.max(40, (this.stream.columns || 100) - 1);
    const cut = (s) => {
      // measure without ANSI codes
      const visible = s.replace(/\x1b\[[0-9;]*m/g, '');
      return visible.length <= width ? s : visible.slice(0, width - 1) + '…';
    };
    const s = this.stageInfo;
    const lines = [
      `${this.col.cyan(SPIN[this.frame++ % SPIN.length])} ${this.col.bold(s.title)}${s.detail ? ` · ${s.detail}` : ''}`,
      s.current ? this.col.dim(`  └ ${s.current}`) : null,
      this.col.dim(`  ${this.statsLine()}`),
    ]
      .filter(Boolean)
      .map(cut);
    this.clear();
    this.stream.write(lines.join('\n') + '\n');
    this.lines = lines.length;
  }

  stop() {
    this.finishStage();
    if (this.timer) clearInterval(this.timer);
    this.clear();
  }
}
