import { sleep } from './util.js';

/**
 * Optional GitHub code search: does a known company's GitHub org mention the
 * package in a package.json? Needs a token (GITHUB_TOKEN or GH_TOKEN).
 *
 * The code search API allows about 10 requests per minute, so org qualifiers are
 * batched into one query (GitHub ORs repeated org: qualifiers, and queries are
 * limited to 256 characters) and requests are spaced out.
 */
export async function codeSearch({ http, token, targets, orgs, signal, onProgress = () => {} }) {
  const hits = [];
  const errors = [];
  const batches = [];
  for (const t of targets) {
    const base = `"\\"${t}\\"" filename:package.json`;
    let cur = [];
    for (const org of orgs) {
      const next = [...cur, org];
      const q = `${base} ${next.map((o) => `org:${o}`).join(' ')}`;
      if (q.length > 250 && cur.length) {
        batches.push({ target: t, orgs: cur });
        cur = [org];
      } else cur = next;
    }
    if (cur.length) batches.push({ target: t, orgs: cur });
  }

  for (let i = 0; i < batches.length; i++) {
    if (signal?.aborted) break;
    const b = batches[i];
    onProgress(i, batches.length, b.target);
    const q = `"\\"${b.target}\\"" filename:package.json ${b.orgs.map((o) => `org:${o}`).join(' ')}`;
    try {
      const body = await http.getJson(`https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=100`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
        allow404: false,
        retries: 2,
      });
      for (const item of body?.items ?? []) {
        if (!/(^|\/)package\.json$/.test(item.path)) continue;
        hits.push({
          target: b.target,
          repo: item.repository.full_name,
          owner: item.repository.owner.login,
          path: item.path,
          url: item.html_url,
        });
      }
    } catch (err) {
      if (signal?.aborted) break;
      errors.push({ target: b.target, step: 'github code search', error: err.message });
      if (err.status === 401) break;
    }
    if (i < batches.length - 1) await sleep(6500, signal).catch(() => {});
  }
  onProgress(batches.length, batches.length);
  // Deduplicate (same repo/path/target)
  const seen = new Set();
  return {
    hits: hits.filter((h) => {
      const k = `${h.repo}/${h.path}>${h.target}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }),
    errors,
    queries: batches.length,
  };
}
