import fs from 'node:fs';
import { scopeOf } from './util.js';

const BUILTIN = new URL('./data/companies.json', import.meta.url);

const CONFIDENCE_RANK = { high: 3, medium: 2, low: 1 };

/** Load the built-in company list, plus an optional user file (same shape) that extends or overrides it. */
export function loadCompanies(extraFile) {
  const list = JSON.parse(fs.readFileSync(BUILTIN, 'utf8'));
  if (extraFile) {
    const extra = JSON.parse(fs.readFileSync(extraFile, 'utf8'));
    for (const c of extra) {
      const existing = list.find((x) => x.name.toLowerCase() === c.name.toLowerCase());
      if (existing) {
        for (const k of ['github', 'npmScopes', 'npmUsers', 'domains']) {
          existing[k] = [...new Set([...(existing[k] ?? []), ...(c[k] ?? [])])];
        }
      } else list.push(c);
    }
  }
  return list;
}

export function buildCompanyIndex(companies) {
  const idx = { github: new Map(), scope: new Map(), npmUser: new Map(), domain: new Map(), companies };
  for (const c of companies) {
    for (const g of c.github ?? []) idx.github.set(g.toLowerCase(), c);
    for (const s of c.npmScopes ?? []) idx.scope.set(s.toLowerCase(), c);
    for (const u of c.npmUsers ?? []) idx.npmUser.set(u.toLowerCase(), c);
    for (const d of c.domains ?? []) idx.domain.set(d.toLowerCase(), c);
  }
  return idx;
}

export function matchDomain(idx, email) {
  if (!email || !email.includes('@')) return null;
  let domain = email.split('@').pop().toLowerCase().trim();
  // "corp.microsoft.com" -> "microsoft.com"
  while (domain.includes('.')) {
    const c = idx.domain.get(domain);
    if (c) return { company: c, domain };
    domain = domain.slice(domain.indexOf('.') + 1);
  }
  return null;
}

/**
 * Find the signals that tie one dependent package to a known company.
 * Returns [{ company, confidence, signal }].
 */
export function packageSignals(idx, node) {
  const hits = [];
  const scope = scopeOf(node.name);
  if (scope && idx.scope.has(scope)) hits.push({ company: idx.scope.get(scope), confidence: 'high', signal: `npm scope ${scope}` });

  const owner = node.owner?.login?.toLowerCase();
  if (owner && idx.github.has(owner)) {
    hits.push({ company: idx.github.get(owner), confidence: 'medium', signal: `GitHub repo ${node.repository ?? owner}`, via: 'owner' });
  }

  for (const m of node.maintainers ?? []) {
    const user = m.name?.toLowerCase();
    if (user && idx.npmUser.has(user)) hits.push({ company: idx.npmUser.get(user), confidence: 'high', signal: `npm maintainer ~${m.name}` });
    const d = matchDomain(idx, m.email);
    if (d) hits.push({ company: d.company, confidence: 'medium', signal: `maintainer ~${m.name} has an @${d.domain} email` });
  }
  // The repository field is self-declared (forks keep it), so it only counts as high
  // confidence when another signal points to the same company.
  for (const h of hits) {
    if (h.via === 'owner' && hits.some((o) => o !== h && o.company === h.company)) h.confidence = 'high';
  }
  return hits;
}

/**
 * Group graph nodes, repos and code-search hits by company.
 *
 * Returns:
 *   companies: known companies (from companies.json) with their usages
 *   notableOrgs: GitHub organizations not in the list but popular enough to call out
 */
export function detectCompanies({ graph, repos = [], codeHits = [], companyIndex, notable = { followers: 1000, stars: 20000 } }) {
  const byCompany = new Map();
  const ensure = (company) => {
    if (!byCompany.has(company.name)) {
      byCompany.set(company.name, { name: company.name, confidence: 'low', signals: new Set(), usages: [], weight: 0 });
    }
    return byCompany.get(company.name);
  };
  const bump = (entry, confidence) => {
    if (CONFIDENCE_RANK[confidence] > CONFIDENCE_RANK[entry.confidence]) entry.confidence = confidence;
  };

  const notableOrgs = new Map();

  for (const node of graph.nodes.values()) {
    if (node.isTarget) continue;
    const usage = {
      type: 'package',
      name: node.name,
      description: node.description,
      url: `https://www.npmjs.com/package/${node.name}`,
      repository: node.repository,
      downloads: node.downloads,
      direct: node.direct,
      depth: node.depth,
      edgeKind: node.edgeKind,
      chain: node.chain,
      reaches: node.reaches,
      deprecated: node.deprecated,
    };

    const hits = packageSignals(companyIndex, node);
    const seen = new Set();
    for (const h of hits) {
      const entry = ensure(h.company);
      entry.signals.add(h.signal);
      bump(entry, h.confidence);
      if (!seen.has(h.company.name)) {
        seen.add(h.company.name);
        entry.usages.push({ ...usage, signal: h.signal, confidence: h.confidence });
        entry.weight += node.downloads ?? 0;
      }
    }

    // An organization that owns the repo but is not a known company may still be worth calling out.
    if (!hits.some((h) => h.via === 'owner') && node.owner?.kind === 'organization') {
      const o = node.owner;
      if ((o.followers ?? 0) >= notable.followers || (o.totalStars ?? 0) >= notable.stars) {
        const key = o.login.toLowerCase();
        if (!notableOrgs.has(key)) notableOrgs.set(key, { ...o, url: `https://github.com/${o.login}`, usages: [], weight: 0 });
        const org = notableOrgs.get(key);
        org.usages.push(usage);
        org.weight += node.downloads ?? 0;
      }
    }
  }

  for (const r of repos) {
    const company = companyIndex.github.get(r.owner?.toLowerCase());
    if (!company) continue;
    const entry = ensure(company);
    const signal = `GitHub org ${r.owner}`;
    entry.signals.add(signal);
    bump(entry, 'high');
    const testOnly = isTestPath(r.manifest);
    entry.usages.push({ type: 'repo', ...r, testOnly, signal, confidence: 'high' });
    entry.weight += (r.stars ?? 0) * (testOnly ? 1 : 10);
  }

  for (const h of codeHits) {
    const company = companyIndex.github.get(h.owner?.toLowerCase());
    if (!company) continue;
    const entry = ensure(company);
    const signal = `GitHub code search in ${h.owner}`;
    entry.signals.add(signal);
    bump(entry, 'high');
    entry.usages.push({ type: 'code', ...h, signal, confidence: 'high' });
    entry.weight += (h.stars ?? 0) * 10;
  }

  const companies = [...byCompany.values()]
    .map((c) => ({
      ...c,
      signals: [...c.signals],
      usages: c.usages.sort(usageSort),
      reaches: [...new Set(c.usages.flatMap((u) => u.reaches ?? (u.target ? [u.target] : [])))].sort(),
    }))
    .sort((a, b) => CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] || b.weight - a.weight);

  return {
    companies,
    notableOrgs: [...notableOrgs.values()].sort((a, b) => (b.followers ?? 0) - (a.followers ?? 0)),
  };
}

/** Manifests in test fixtures, examples or demos show usage, but weaker usage. */
export function isTestPath(p) {
  return !!p && /(^|\/)(tests?|__tests__|spec|fixtures?|examples?|samples?|demos?|e2e)[^/]*\//i.test(p);
}

function usageSort(a, b) {
  const order = { code: 0, repo: 1, package: 2 };
  return (
    CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence] ||
    !!a.testOnly - !!b.testOnly ||
    order[a.type] - order[b.type] ||
    (b.downloads ?? b.stars ?? 0) - (a.downloads ?? a.stars ?? 0)
  );
}
