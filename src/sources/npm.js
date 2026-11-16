import { encodePackage } from '../util.js';

export const NPM_REGISTRY = 'https://registry.npmjs.org';

/**
 * The manifest of the package's `latest` dist-tag. It is small and has
 * dependencies, peerDependencies, maintainers and repository. It is the
 * source of truth that the index data is checked against.
 */
export async function latestManifest(http, name) {
  return http.getJson(`${NPM_REGISTRY}/${encodePackage(name)}/latest`);
}

/** All packages a user maintains, via the npm search API (max 250 per page). */
export async function searchMaintainerPackages(http, user, { onPage } = {}) {
  const size = 250;
  const out = [];
  for (let from = 0; ; from += size) {
    const url = `${NPM_REGISTRY}/-/v1/search?text=${encodeURIComponent(`maintainer:${user}`)}&size=${size}&from=${from}`;
    const body = await http.getJson(url, { ttlMs: 6 * 3600e3 });
    const objects = body?.objects ?? [];
    for (const o of objects) {
      // npm search matches "maintainer:" loosely; keep exact matches only.
      const maintainers = (o.package.maintainers ?? []).map((m) => (m.username || m.name || '').toLowerCase());
      if (maintainers.length && !maintainers.includes(user.toLowerCase())) continue;
      out.push({
        name: o.package.name,
        description: o.package.description,
        version: o.package.version,
        downloads: o.downloads?.monthly,
        npmDependentsCount: o.dependents != null ? Number(o.dependents) : undefined,
      });
    }
    onPage?.(out.length, body?.total);
    if (objects.length < size || from + size >= (body?.total ?? 0)) break;
  }
  return out;
}

/**
 * Determine how `manifest` depends on `dep`. Returns { kind, range } or null.
 * Handles npm aliases ("x": "npm:dep@^1").
 */
export function findEdge(manifest, dep) {
  if (!manifest) return null;
  const fields = [
    ['dependencies', 'prod'],
    ['optionalDependencies', 'optional'],
    ['peerDependencies', 'peer'],
    ['devDependencies', 'dev'],
  ];
  for (const [field, kind] of fields) {
    const deps = manifest[field];
    if (!deps || typeof deps !== 'object') continue;
    if (Object.prototype.hasOwnProperty.call(deps, dep)) return { kind, range: String(deps[dep]) };
    for (const [alias, spec] of Object.entries(deps)) {
      if (typeof spec === 'string' && (spec === `npm:${dep}` || spec.startsWith(`npm:${dep}@`))) {
        return { kind, range: spec, alias };
      }
    }
  }
  return null;
}

export function manifestMaintainers(manifest) {
  const list = Array.isArray(manifest?.maintainers) ? manifest.maintainers : [];
  return list
    .map((m) => (typeof m === 'string' ? parsePerson(m) : { name: m.name || m.username, email: m.email }))
    .filter((m) => m.name);
}

function parsePerson(s) {
  const m = s.match(/^([^<]+?)\s*(?:<([^>]+)>)?/);
  return { name: m?.[1]?.trim(), email: m?.[2] };
}
