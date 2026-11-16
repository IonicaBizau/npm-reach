import { findEdge, manifestMaintainers } from './sources/npm.js';
import { forEachConcurrent, isAbortError } from './util.js';
import { RateLimitError } from './http.js';

/**
 * Breadth-first crawl of reverse dependencies.
 *
 * `source` is an adapter (so it can be faked in tests):
 *   dependents(name, { kind, limit }) -> { items: NormalizedPackage[], truncated }
 *   latest(name)                      -> npm manifest of the latest version, or null
 *
 * Each candidate dependent from the index is VERIFIED against its npm `latest`
 * manifest, so stale index entries are dropped. devDependency edges are
 * recorded but never followed, because consumers never install them.
 */
export async function crawlDependents({ targets, source, opts, progress = noopProgress, shouldStop = () => false }) {
  const {
    depth: maxDepth = 2,
    maxPerPackage = 250,
    maxPackages = 3000,
    includeDev = false,
    concurrency = 8,
  } = opts;

  const nodes = new Map(); // name -> node
  const edges = []; // { from (dependent), to (dependency), kind, range }
  const edgeKeys = new Set();
  const stale = []; // index said X depends on Y, npm latest disagrees
  const truncated = []; // { name, kind, limit }
  const errors = [];
  const reserved = new Set(); // names being verified that are not yet in `nodes`
  let capped = false;
  let stopReason = null;

  for (const t of targets) {
    nodes.set(t.name, { ...t, depth: 0, isTarget: true, parent: null, edgeKind: null, followed: true });
  }

  const manifests = new Map(); // name -> Promise<manifest>
  const getManifest = (name) => {
    if (!manifests.has(name)) manifests.set(name, source.latest(name));
    return manifests.get(name);
  };

  const counters = { scanned: 0, frontier: 0, candidates: 0, verified: 0, stale: 0 };
  const report = (depth, current) =>
    progress.update(
      `depth ${depth}/${maxDepth} · scanned ${counters.scanned}/${counters.frontier} · ` +
        `${counters.verified} dependents verified · ${counters.stale} stale · ${nodes.size - targets.length} total`,
      current,
    );

  const halt = (err) => {
    if (err instanceof RateLimitError) stopReason = err.message;
    else if (isAbortError(err) || shouldStop()) stopReason = stopReason ?? 'interrupted';
    else return false;
    return true;
  };

  let frontier = targets.filter((t) => t.dependentPackagesCount !== 0);
  for (let depth = 1; depth <= maxDepth && frontier.length && !stopReason; depth++) {
    frontier.sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0));
    counters.scanned = 0;
    counters.frontier = frontier.length;
    const next = [];

    await forEachConcurrent(
      frontier,
      concurrency,
      async (parent) => {
        report(depth, parent.name);
        const kinds = ['runtime', ...(includeDev && depth === 1 ? ['Development'] : [])];
        for (const kind of kinds) {
          let res;
          try {
            res = await source.dependents(parent.name, { kind, limit: maxPerPackage });
          } catch (err) {
            if (halt(err)) return;
            errors.push({ package: parent.name, step: `dependents(${kind})`, error: err.message });
            continue;
          }
          if (res.truncated) truncated.push({ name: parent.name, kind, limit: maxPerPackage });

          await Promise.all(
            res.items.map(async (cand) => {
              if (stopReason || shouldStop()) return;
              const isNew = !nodes.has(cand.name) && !reserved.has(cand.name);
              if (isNew && nodes.size + reserved.size >= maxPackages + targets.length) {
                capped = true;
                return;
              }
              // Reserve a slot synchronously so concurrent workers cannot overshoot maxPackages.
              if (isNew) reserved.add(cand.name);
              counters.candidates++;
              let manifest;
              try {
                manifest = await getManifest(cand.name);
              } catch (err) {
                if (halt(err)) return;
                errors.push({ package: cand.name, step: 'verify', error: err.message });
                return;
              } finally {
                if (isNew) reserved.delete(cand.name);
              }
              const edge = findEdge(manifest, parent.name);
              if (!edge) {
                counters.stale++;
                stale.push({
                  dependent: cand.name,
                  dependency: parent.name,
                  reason: manifest ? `latest (${manifest.version}) does not depend on it` : 'unpublished or removed from npm',
                });
                return;
              }
              const key = `${cand.name}>${parent.name}`;
              if (!edgeKeys.has(key)) {
                edgeKeys.add(key);
                edges.push({ from: cand.name, to: parent.name, kind: edge.kind, range: edge.range, alias: edge.alias });
                counters.verified++;
              }

              const follow = edge.kind !== 'dev';
              const existing = nodes.get(cand.name);
              if (!existing) {
                const npmMaintainers = manifestMaintainers(manifest);
                const node = {
                  ...cand,
                  version: manifest.version,
                  description: manifest.description ?? cand.description,
                  maintainers: mergeMaintainers(npmMaintainers, cand.maintainers),
                  deprecated: manifest.deprecated ? String(manifest.deprecated) : undefined,
                  depth,
                  isTarget: false,
                  parent: parent.name,
                  edgeKind: edge.kind,
                  followed: follow,
                };
                nodes.set(cand.name, node);
                if (follow && depth < maxDepth && node.dependentPackagesCount !== 0) next.push(node);
              } else if (!existing.isTarget && follow && !existing.followed) {
                // First seen through a dev edge, now reachable at runtime: promote it.
                Object.assign(existing, { followed: true, parent: parent.name, edgeKind: edge.kind, depth });
                if (depth < maxDepth && existing.dependentPackagesCount !== 0) next.push(existing);
              }
            }),
          );
        }
        counters.scanned++;
        report(depth, parent.name);
      },
      () => !!stopReason || shouldStop(),
    );
    if (shouldStop()) stopReason = stopReason ?? 'interrupted';
    frontier = next;
  }

  return finalizeGraph({ nodes, edges, stale, truncated, errors, capped, stopReason, maxDepth });
}

function mergeMaintainers(a = [], b = []) {
  const map = new Map();
  for (const m of [...a, ...b]) {
    if (!m?.name) continue;
    const k = m.name.toLowerCase();
    const prev = map.get(k);
    map.set(k, { name: m.name, email: prev?.email || m.email });
  }
  return [...map.values()];
}

/** Compute chains and the set of target packages each dependent reaches. */
export function finalizeGraph({ nodes, edges, stale = [], truncated = [], errors = [], capped = false, stopReason = null, maxDepth }) {
  const out = new Map(); // dependent -> [dependency]
  for (const e of edges) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(e);
  }

  const memo = new Map();
  const reach = (name, stack = new Set()) => {
    if (memo.has(name)) return memo.get(name);
    if (stack.has(name)) return new Set();
    stack.add(name);
    const res = new Set();
    for (const e of out.get(name) ?? []) {
      // dev edges count only on the first hop (the dependent itself), never when chaining through
      const to = nodes.get(e.to);
      if (!to) continue;
      if (to.isTarget) res.add(to.name);
      else if (to.followed) for (const t of reach(to.name, stack)) res.add(t);
    }
    stack.delete(name);
    memo.set(name, res);
    return res;
  };

  for (const node of nodes.values()) {
    if (node.isTarget) continue;
    const chain = [node.name];
    let cur = node;
    const seen = new Set([node.name]);
    while (cur?.parent && !seen.has(cur.parent)) {
      chain.push(cur.parent);
      seen.add(cur.parent);
      cur = nodes.get(cur.parent);
    }
    node.chain = chain;
    node.reaches = [...reach(node.name)].sort();
    node.direct = (out.get(node.name) ?? []).some((e) => nodes.get(e.to)?.isTarget);
  }

  return { nodes, edges, stale, truncated, errors, capped, stopReason, maxDepth };
}

const noopProgress = { update() {} };
