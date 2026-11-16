export const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Minimal p-limit: run(fn) queues fn and resolves with its result. */
export function createLimiter(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= concurrency || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  const run = (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
  run.pending = () => active + queue.length;
  return run;
}

/** Run worker over items with bounded concurrency. Stops scheduling when shouldStop() is true. */
export async function forEachConcurrent(items, concurrency, worker, shouldStop = () => false) {
  let i = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length && !shouldStop()) {
      const idx = i++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

/** Path segment for registry-style URLs: "@scope/name" -> "%40scope%2Fname". */
export const encodePackage = (name) => encodeURIComponent(name);

export const scopeOf = (name) => (name.startsWith('@') ? name.split('/')[0].toLowerCase() : null);

export const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));

export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Extract "owner/repo" from a GitHub repository URL in any of npm's many formats. */
export function githubRepoFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i);
  if (m) return { owner: m[1], repo: m[2], fullName: `${m[1]}/${m[2]}` };
  const short = url.match(/^(?:github:)?([\w.-]+)\/([\w.-]+)$/);
  if (short) return { owner: short[1], repo: short[2], fullName: `${short[1]}/${short[2]}` };
  return null;
}

export const isAbortError = (err) =>
  err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.name === 'InterruptedError';

/**
 * Parse CLI input:
 *   "user"               -> { user }
 *   "user/pkg"           -> { user, pkg }
 *   "user/@scope/pkg"    -> { user, pkg: "@scope/pkg" }
 *   "@scope/pkg"         -> { pkg: "@scope/pkg" }
 */
export function parseInput(raw) {
  const input = String(raw || '').trim().replace(/^~/, '');
  if (!input) throw new Error('Missing input: expected <username> or <username>/<package>');
  if (input.startsWith('@')) {
    if (!/^@[^/\s]+\/[^/\s]+$/.test(input)) throw new Error(`Invalid scoped package: ${input}`);
    return { pkg: input };
  }
  const slash = input.indexOf('/');
  if (slash === -1) return { user: input.toLowerCase() };
  const user = input.slice(0, slash).toLowerCase();
  const pkg = input.slice(slash + 1);
  if (!user || !pkg || /\s/.test(pkg) || (pkg.startsWith('@') ? !/^@[^/]+\/[^/]+$/.test(pkg) : pkg.includes('/'))) {
    throw new Error(`Invalid input: ${input}`);
  }
  return { user, pkg };
}
