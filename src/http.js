import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createLimiter, sleep } from './util.js';

export class HttpError extends Error {
  constructor(status, url, body) {
    super(`HTTP ${status} for ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

export class RateLimitError extends Error {
  constructor(host, resetAt) {
    super(`Rate limit exhausted for ${host}${resetAt ? ` (resets ${new Date(resetAt).toISOString()})` : ''}`);
    this.name = 'RateLimitError';
    this.host = host;
    this.resetAt = resetAt;
  }
}

// Minimum spacing between requests per host. npm's registry (behind Cloudflare) returned 429
// with Retry-After of about 6 minutes at about 70 req/s, so stay well below that.
const DEFAULT_INTERVALS = {
  'registry.npmjs.org': 80,
  'packages.ecosyste.ms': 50,
};

const DEFAULT_LIMITS = {
  'registry.npmjs.org': 16,
  'packages.ecosyste.ms': 6,
  'repos.ecosyste.ms': 3,
  'api.github.com': 1,
};

/**
 * JSON-over-HTTP client with:
 *  - per-host concurrency limits
 *  - on-disk cache (TTL)
 *  - retries with exponential backoff on network errors / 5xx
 *  - rate-limit awareness (X-RateLimit-* headers, 429, Retry-After)
 *  - live stats for the progress UI
 */
export class Http {
  constructor({
    cacheDir,
    ttlMs = 24 * 3600e3,
    useCache = true,
    signal,
    userAgent = 'npm-reach/0.1 (+https://www.npmjs.com/package/npm-reach)',
    limits = {},
    maxRateWaitMs = 10 * 60e3,
    intervals = {},
    onEvent = () => {},
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.cacheDir = cacheDir;
    this.ttlMs = ttlMs;
    this.useCache = useCache && !!cacheDir;
    this.signal = signal;
    this.userAgent = userAgent;
    this.maxRateWaitMs = maxRateWaitMs;
    this.onEvent = onEvent;
    this.fetch = fetchImpl;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.intervals = { ...DEFAULT_INTERVALS, ...intervals };
    this.nextSlot = new Map(); // host -> timestamp of the next allowed request
    this.limiters = new Map();
    this.rate = new Map(); // host -> { remaining, limit, resetAt }
    this.stats = { requests: 0, cacheHits: 0, retries: 0, errors: 0, inflight: 0 };
  }

  limiter(host) {
    if (!this.limiters.has(host)) this.limiters.set(host, createLimiter(this.limits[host] ?? 4));
    return this.limiters.get(host);
  }

  cacheFile(key) {
    const h = createHash('sha1').update(key).digest('hex');
    return path.join(this.cacheDir, h.slice(0, 2), `${h}.json`);
  }

  async readCache(key, ttlMs) {
    if (!this.useCache) return null;
    try {
      const raw = JSON.parse(await fs.readFile(this.cacheFile(key), 'utf8'));
      if (Date.now() - raw.t > ttlMs) return null;
      return raw;
    } catch {
      return null;
    }
  }

  async writeCache(key, entry) {
    if (!this.cacheDir) return;
    const file = this.cacheFile(key);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ t: Date.now(), ...entry }));
      await fs.rename(tmp, file);
    } catch {
      // cache is best-effort
    }
  }

  async pace(host) {
    const interval = this.intervals[host];
    if (!interval) return;
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot.get(host) ?? 0);
    this.nextSlot.set(host, slot + interval);
    if (slot > now) await sleep(slot - now, this.signal);
  }

  /** Hosts that are currently paused because of rate limiting: [{ host, resumeAt }] */
  pausedHosts() {
    const now = Date.now();
    return [...this.rate.entries()]
      .filter(([, r]) => r.remaining <= 0 && r.resetAt > now)
      .map(([host, r]) => ({ host, resumeAt: r.resetAt }));
  }

  rateInfo(host) {
    return this.rate.get(host);
  }

  recordRate(host, headers) {
    const remaining = headers.get('x-ratelimit-remaining');
    if (remaining == null) return;
    const reset = Number(headers.get('x-ratelimit-reset'));
    this.rate.set(host, {
      remaining: Number(remaining),
      limit: Number(headers.get('x-ratelimit-limit')) || undefined,
      // ecosyste.ms + GitHub send epoch seconds
      resetAt: reset ? (reset > 1e12 ? reset : reset * 1000) : undefined,
    });
  }

  async waitForRate(host, resetAt) {
    const wait = Math.max(1000, (resetAt ?? Date.now() + 60e3) - Date.now() + 1000);
    if (wait > this.maxRateWaitMs) throw new RateLimitError(host, resetAt);
    // Pause every request to this host, not only this one
    const prev = this.rate.get(host);
    if (!prev || prev.remaining > 0 || (prev.resetAt ?? 0) < Date.now() + wait - 1500) {
      this.rate.set(host, { ...prev, remaining: 0, resetAt: Date.now() + wait });
      this.onEvent({ type: 'rate-wait', host, ms: wait });
    }
    await sleep(wait, this.signal);
  }

  /**
   * GET a JSON document. Returns the parsed body, or null on 404 (when allow404).
   */
  async getJson(url, { headers = {}, allow404 = true, retries = 3, timeoutMs = 60e3, ttlMs = this.ttlMs } = {}) {
    const key = `${headers.accept || headers.Accept || ''} ${url}`;
    const cached = await this.readCache(key, ttlMs);
    if (cached) {
      this.stats.cacheHits++;
      if (cached.status === 404) return null;
      return cached.body;
    }

    const host = new URL(url).host;
    return this.limiter(host)(async () => {
      for (let attempt = 0; ; attempt++) {
        if (this.signal?.aborted) throw this.signal.reason;

        const r = this.rate.get(host);
        if (r && r.remaining <= 0 && r.resetAt && r.resetAt > Date.now()) await this.waitForRate(host, r.resetAt);

        await this.pace(host);
        let res;
        this.stats.inflight++;
        this.stats.requests++;
        try {
          const signals = [AbortSignal.timeout(timeoutMs)];
          if (this.signal) signals.push(this.signal);
          res = await this.fetch(url, {
            headers: { 'user-agent': this.userAgent, accept: 'application/json', ...headers },
            signal: AbortSignal.any(signals),
          });
        } catch (err) {
          this.stats.inflight--;
          if (this.signal?.aborted) throw this.signal.reason;
          if (attempt < retries) {
            this.stats.retries++;
            await sleep(1000 * 2 ** attempt, this.signal);
            continue;
          }
          this.stats.errors++;
          throw err;
        }
        this.stats.inflight--;
        if (res.status !== 429) this.recordRate(host, res.headers);

        if (res.status === 429) {
          const retryAfter = Number(res.headers.get('retry-after'));
          const resetAt = retryAfter ? Date.now() + retryAfter * 1000 : this.rate.get(host)?.resetAt;
          await this.waitForRate(host, resetAt);
          continue;
        }
        if (res.status === 403 && host === 'api.github.com' && res.headers.get('x-ratelimit-remaining') === '0') {
          await this.waitForRate(host, this.rate.get(host)?.resetAt);
          continue;
        }
        if (res.status === 404 && allow404) {
          await this.writeCache(key, { status: 404 });
          return null;
        }
        if (res.status >= 500 && attempt < retries) {
          this.stats.retries++;
          await sleep(1500 * 2 ** attempt, this.signal);
          continue;
        }
        if (!res.ok) {
          this.stats.errors++;
          const text = await res.text().catch(() => '');
          throw new HttpError(res.status, url, text.slice(0, 500));
        }
        const body = await res.json();
        await this.writeCache(key, { status: res.status, body });
        return body;
      }
    });
  }
}
