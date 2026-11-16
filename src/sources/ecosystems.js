import { encodePackage, githubRepoFromUrl } from '../util.js';

/**
 * ecosyste.ms (https://ecosyste.ms) keeps its own copy of the npm registry and
 * a crawl of GitHub repositories with their parsed manifests and lockfiles.
 *
 * Facts checked against its source (ecosyste-ms/packages, ecosyste-ms/repos):
 * - /dependent_packages returns packages whose LATEST version depends on the
 *   package (pass latest=false for "any version"). `kind` filters by
 *   runtime | Development | Optional. peerDependencies are NOT indexed.
 * - dependent_packages_count counts packages where ANY version depends on it,
 *   so 0 safely means "no dependents".
 * - repos usage /dependencies is unsorted and paged by cursor (`after`).
 *   /dependent_repositories currently times out (HTTP 500), so it is not used.
 * - The anonymous rate limit is 5000 requests per hour.
 */
export const PACKAGES_API = 'https://packages.ecosyste.ms/api/v1/registries/npmjs.org';
export const REPOS_API = 'https://repos.ecosyste.ms/api/v1';

export function normalizePackage(p) {
  if (!p) return null;
  const owner = p.repo_metadata?.owner_record;
  const gh = githubRepoFromUrl(p.repository_url) ?? (p.repo_metadata?.full_name ? githubRepoFromUrl(p.repo_metadata.full_name) : null);
  return {
    name: p.name,
    description: p.description ?? undefined,
    downloads: p.downloads ?? undefined, // last month
    dependentPackagesCount: p.dependent_packages_count ?? undefined,
    dependentReposCount: p.dependent_repos_count ?? undefined,
    repository: gh?.fullName ?? p.repo_metadata?.full_name ?? undefined,
    repoStars: p.repo_metadata?.stargazers_count ?? undefined,
    maintainers: (p.maintainers ?? []).map((m) => ({ name: m.login, email: m.email ?? undefined })),
    owner: owner
      ? {
          login: owner.login,
          name: owner.name ?? undefined,
          kind: owner.kind,
          website: owner.website ?? undefined,
          email: owner.email ?? undefined,
          company: owner.company ?? undefined,
          followers: owner.followers ?? undefined,
          totalStars: owner.total_stars ?? undefined,
          description: owner.description ?? undefined,
        }
      : gh
        ? { login: gh.owner }
        : undefined,
  };
}

export async function maintainerPackages(http, login, { onPage } = {}) {
  const per = 1000;
  const out = [];
  for (let page = 1; ; page++) {
    const url = `${PACKAGES_API}/maintainers/${encodeURIComponent(login)}/packages?per_page=${per}&page=${page}`;
    const body = await http.getJson(url, { ttlMs: 6 * 3600e3 });
    if (!Array.isArray(body)) break;
    out.push(...body.map(normalizePackage));
    onPage?.(out.length);
    if (body.length < per) break;
  }
  return out;
}

export async function packageInfo(http, name) {
  return normalizePackage(await http.getJson(`${PACKAGES_API}/packages/${encodePackage(name)}`));
}

/**
 * Packages whose latest version depends on `name`, ordered by downloads (desc).
 * Returns { items, truncated }, where truncated means there may be more than `limit`.
 */
export async function dependentPackages(http, name, { kind = 'runtime', limit = 250 } = {}) {
  const per = Math.min(1000, Math.max(1, limit));
  const items = [];
  for (let page = 1; items.length < limit; page++) {
    const q = new URLSearchParams({ per_page: String(per), page: String(page), sort: 'downloads', order: 'desc' });
    if (kind) q.set('kind', kind);
    const body = await http.getJson(`${PACKAGES_API}/packages/${encodePackage(name)}/dependent_packages?${q}`);
    if (!Array.isArray(body)) break;
    items.push(...body.map(normalizePackage));
    if (body.length < per) return { items: items.slice(0, limit), truncated: false };
  }
  return { items: items.slice(0, limit), truncated: items.length >= limit };
}

/** Summary: how many repos ecosyste.ms knows to depend on `name`. */
export async function repoUsage(http, name) {
  const body = await http.getJson(`${REPOS_API}/usage/npm/${encodePackage(name)}`, { retries: 1 });
  return body ? { dependentsCount: body.dependents_count ?? 0 } : null;
}

/**
 * Repositories whose manifests or lockfiles mention `name`. The list is unsorted,
 * so this is a sample of `pages` pages. Rows include direct/transitive and kind.
 */
export async function repoDependencies(http, name, { pages = 3, perPage = 100, onPage } = {}) {
  const rows = [];
  let after;
  let exhausted = false;
  for (let i = 0; i < pages; i++) {
    const q = new URLSearchParams({ per_page: String(perPage) });
    if (after) q.set('after', String(after));
    let body;
    try {
      body = await http.getJson(`${REPOS_API}/usage/npm/${encodePackage(name)}/dependencies?${q}`, {
        retries: 1,
        timeoutMs: 45e3,
      });
    } catch (err) {
      // Deep cursor pages on very popular packages often time out server-side (HTTP 500).
      // Keep what we already have instead of losing the whole sample.
      if (i > 0 && err.name === 'HttpError') return { rows, exhausted: false, error: err.message };
      throw err;
    }
    if (!Array.isArray(body) || body.length === 0) {
      exhausted = true;
      break;
    }
    for (const d of body) {
      const r = d.repository;
      if (!r) continue;
      rows.push({
        target: name,
        fullName: r.full_name,
        owner: r.owner,
        stars: r.stargazers_count ?? 0,
        fork: !!r.fork,
        archived: !!r.archived,
        description: r.description ?? undefined,
        url: r.html_url ?? `https://github.com/${r.full_name}`,
        direct: !!d.direct,
        kind: d.kind,
        requirements: d.requirements,
        manifest: d.manifest?.filepath,
      });
    }
    after = body[body.length - 1].id;
    onPage?.(rows.length);
    if (body.length < perPage) {
      exhausted = true;
      break;
    }
  }
  return { rows, exhausted };
}
