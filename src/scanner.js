import { readFile, readdir, stat, realpath } from "node:fs/promises";
import { isAbsolute, relative, join, resolve, dirname } from "node:path";
import {
  getProfile,
  moduleReason,
  moduleSuggestion,
  normalizeModuleName,
  NODE_CORE_MODULES,
  DEFAULT_PROFILE,
} from "./profiles.js";
import { resolveTransitive } from "./lockfile.js";

// Bound keyword-to-specifier matching so generated bundles cannot trigger
// catastrophic backtracking in the source scanner.
const STATIC_IMPORT_RE =
  /\b(import|export)\s+(?!type\b)(?:[^'"\r\n;]{0,2000}\bfrom\s*)?["']([^"'\r\n]+)["']/g;
const CALL_IMPORT_RE =
  /\b(import|require)(?:\s|\/\*[\s\S]{0,2000}?\*\/)*\(\s*["']([^"'\r\n]+)["']/g;
const EVAL_RE = /\beval\s*\(|new\s+Function\s*\(/;

const JS_EXT = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const NODE_CORE_SET = new Set(NODE_CORE_MODULES);
const DEFAULT_FS_TIMEOUT_MS = 5_000;

class ScanOperationTimeout extends Error {
  constructor(operation, path, timeoutMs) {
    super(`${operation} timed out after ${timeoutMs}ms: ${path}`);
    this.name = "ScanOperationTimeout";
  }
}

function withTimeout(promise, timeoutMs, operation, path) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ScanOperationTimeout(operation, path, timeoutMs)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isJsFile(name) {
  if (name.endsWith(".d.ts") || name.endsWith(".d.mts") || name.endsWith(".d.cts")) return false;
  const dot = name.lastIndexOf(".");
  return dot !== -1 && JS_EXT.has(name.slice(dot));
}

async function readDirectDeps(projectDir, opts = {}) {
  const pkgPath = join(projectDir, "package.json");
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  } catch {
    throw new Error(`Could not read package.json at ${pkgPath}`);
  }
  const deps = [...new Set(Object.keys({
    ...(pkg.dependencies || {}),
    ...(pkg.optionalDependencies || {}),
    ...(opts.includeDev ? pkg.devDependencies || {} : {})
  }))];
  return deps.map(name => ({ name }));
}

async function collectJsFiles(dir, cap, acc = [], visited = new Set(), boundary, timeoutMs = DEFAULT_FS_TIMEOUT_MS) {
  if (acc.length >= cap) return acc;
  const realDir = await withTimeout(realpath(dir), timeoutMs, "realpath", dir).catch((err) => {
    if (err instanceof ScanOperationTimeout) throw err;
    return dir;
  });
  if (boundary && !isWithinBoundary(realDir, boundary)) return acc;
  if (visited.has(realDir)) return acc;
  visited.add(realDir);

  let entries;
  try {
    entries = await withTimeout(readdir(realDir, { withFileTypes: true }), timeoutMs, "readdir", realDir);
  } catch (err) {
    if (err instanceof ScanOperationTimeout) throw err;
    return acc;
  }
  for (const entry of entries) {
    if (acc.length >= cap) break;
    const full = join(realDir, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      const fullStat = await withTimeout(stat(full), timeoutMs, "stat", full).catch((err) => {
        if (err instanceof ScanOperationTimeout) throw err;
        return null;
      });
      if (fullStat?.isDirectory()) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        await collectJsFiles(full, cap, acc, visited, boundary, timeoutMs);
      }
    } else if (entry.isFile() && isJsFile(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * NOTE: This is still lexical rather than a full parser, but blanking literals
 * avoids reporting import/require/eval text that appears only inside strings.
 */
function stripNonCode(src) {
  return src.replace(
    /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\/(?:[^\/\\]|\\.)+\/[dgimsuyv]*)|\/\*[\s\S]*?\*\/|\/\/.*/g,
    (match) => " ".repeat(match.length)
  );
}

function scanSource(src, profile, opts = {}) {
  const codeMask = stripNonCode(src);
  const hits = new Map();
  function recordModule(rawSpec, matchIndex, requireCall) {
    if (codeMask[matchIndex] !== src[matchIndex]) return;
    const spec = normalizeModuleName(rawSpec);
    const nodePrefixed = rawSpec.startsWith("node:");
    const prefixViolation = profile.requireNodePrefix && NODE_CORE_SET.has(spec) && !nodePrefixed;
    const requireViolation = profile.flagRequire && requireCall && NODE_CORE_SET.has(spec);
    if ((profile.unsafeModules.has(spec) || prefixViolation || requireViolation) &&
        !(opts.ignore && opts.ignore.has(spec))) {
      hits.set(`mod:${spec}`, {
        type: "module",
        name: spec,
        reason: moduleReason(profile, spec, { nodePrefixed, requireCall }),
        suggest: requireViolation
          ? `Use an ES module import instead of require().`
          : prefixViolation
            ? `Import "node:${spec}" instead of the bare built-in specifier.`
            : moduleSuggestion(spec),
      });
    }
  }
  for (const pattern of [STATIC_IMPORT_RE, CALL_IMPORT_RE]) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(src)) !== null) {
      recordModule(m[2], m.index, pattern === CALL_IMPORT_RE && m[1] === "require");
    }
  }
  if (profile.flagEval && EVAL_RE.test(codeMask)) {
    hits.set("eval", {
      type: "syntax",
      name: "eval / new Function",
      reason: `Dynamic code execution is disabled on ${profile.label}.`,
      suggest: "Remove eval()/new Function(); precompute or restructure the logic.",
    });
  }
  return [...hits.values()];
}

function isWithinBoundary(path, boundary) {
  const rel = relative(boundary, path);
  return rel === "" || (rel && !rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Walk up from `startDir` looking for an npm/yarn "workspaces" field or a
 * pnpm-workspace.yaml, which marks the root of a monorepo. Used to decide how
 * far a workspace/file:/npm-link symlink is allowed to point before it's
 * treated as a boundary escape rather than a legitimate sibling package.
 * Falls back to `startDir` itself (no widening) when no workspace root is found.
 */
async function findWorkspaceRoot(startDir) {
  let dir = resolve(startDir);
  for (let i = 0; i < 10; i++) {
    try {
      const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
      if (pkg.workspaces) return dir;
    } catch {
      /* not readable/parseable here, keep walking */
    }
    try {
      await stat(join(dir, "pnpm-workspace.yaml"));
      return dir;
    } catch {
      /* no pnpm workspace marker here */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(startDir);
}

async function exists(path, timeoutMs = DEFAULT_FS_TIMEOUT_MS) {
  try {
    await withTimeout(stat(path), timeoutMs, "stat", path);
    return true;
  } catch (err) {
    if (err instanceof ScanOperationTimeout) throw err;
    return false;
  }
}

// pnpm's content-addressable store: node_modules/.pnpm/<name>@<version>/node_modules/<name>
// Scoped packages encode their "/" as "+" in the store directory name.
async function readPnpmStoreEntries(nmDir, cache) {
  if (cache.entries === undefined) {
    try {
      cache.entries = await readdir(join(nmDir, ".pnpm"), { withFileTypes: true });
    } catch {
      cache.entries = null;
    }
  }
  return cache.entries;
}

function pnpmEntryMatches(entryName, dep) {
  const prefix = `${dep.name.replace("/", "+")}@${dep.version}`;
  if (!entryName.startsWith(prefix)) return false;
  const suffix = entryName.slice(prefix.length);
  return suffix === "" || suffix.startsWith("_") || suffix.startsWith("(");
}

async function expandPnpmDependencies(projectDir, nmDir, deps, cache) {
  const entries = await readPnpmStoreEntries(nmDir, cache);
  if (!entries) return deps;
  const expanded = [];
  const seenPaths = new Set();
  for (const dep of deps) {
    if (dep.manager !== "pnpm" || dep.workspace || !dep.version) {
      expanded.push(dep);
      continue;
    }
    let matched = false;
    for (const entry of entries) {
      if (!entry.isDirectory() || !pnpmEntryMatches(entry.name, dep)) continue;
      const absolutePath = join(nmDir, ".pnpm", entry.name, "node_modules", ...dep.name.split("/"));
      if (!(await exists(absolutePath))) continue;
      matched = true;
      const path = relative(projectDir, absolutePath);
      if (seenPaths.has(path)) continue;
      seenPaths.add(path);
      expanded.push({ ...dep, path, location: path });
    }
    if (!matched) expanded.push(dep);
  }
  return expanded;
}

async function readPackageVersion(packageDir) {
  try {
    return JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

async function expandYarnDependencies(projectDir, nmDir, deps) {
  const yarnNames = new Set(deps.filter((dep) => dep.manager === "yarn").map((dep) => dep.name));
  if (yarnNames.size === 0) return deps;

  const discovered = [];
  const seenNodeModules = new Set();
  async function walkNodeModules(dir) {
    const realDir = await realpath(dir).catch(() => null);
    if (!realDir || seenNodeModules.has(realDir)) return;
    seenNodeModules.add(realDir);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const packageEntries = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.name.startsWith("@") && entry.isDirectory()) {
        const scopeDir = join(dir, entry.name);
        const scoped = await readdir(scopeDir, { withFileTypes: true }).catch(() => []);
        for (const child of scoped) {
          if (child.isDirectory() || child.isSymbolicLink()) {
            packageEntries.push({ name: `${entry.name}/${child.name}`, dir: join(scopeDir, child.name), symlink: child.isSymbolicLink() });
          }
        }
      } else if (entry.isDirectory() || entry.isSymbolicLink()) {
        packageEntries.push({ name: entry.name, dir: join(dir, entry.name), symlink: entry.isSymbolicLink() });
      }
    }
    for (const pkg of packageEntries) {
      if (yarnNames.has(pkg.name)) {
        const path = relative(projectDir, pkg.dir);
        discovered.push({
          name: pkg.name,
          path,
          location: path,
          version: pkg.symlink ? undefined : await readPackageVersion(pkg.dir),
          manager: "yarn",
        });
      }
      if (!pkg.symlink) await walkNodeModules(join(pkg.dir, "node_modules"));
    }
  }
  await walkNodeModules(nmDir);

  const nonYarn = deps.filter((dep) => dep.manager !== "yarn");
  const foundNames = new Set(discovered.map((dep) => dep.name));
  const unresolved = deps.filter((dep) => dep.manager === "yarn" && !foundNames.has(dep.name));
  return [...nonYarn, ...discovered, ...unresolved];
}

/**
 * Scan a project's dependency tree for edge-incompatible Node.js APIs.
 *
 * @param {string} projectDir - Path to the project root
 * @param {object} opts - Options
 * @param {string} [opts.profile] - Target profile name (defaults to DEFAULT_PROFILE)
 * @param {boolean} [opts.deep=false] - Scan transitive dependencies
 * @param {boolean} [opts.includeDev=false] - Include root devDependencies
 * @param {number} [opts.filesPerDep=80] - Max files to scan per dependency
 * @param {Set<string>} [opts.ignore] - Set of modules to ignore
 * @param {string} [opts.boundary] - Boundary path for lockfile traversal
 * @param {number} [opts.fsTimeoutMs=5000] - Per-operation filesystem timeout
 * @param {(depName: string, done: number, total: number) => void} [opts.onProgress]
 */
export async function scanProject(projectDir, opts = {}) {
  const profile = getProfile(opts.profile || DEFAULT_PROFILE);
  const filesPerDep = opts.filesPerDep ?? 80;
  const fsTimeoutMs = opts.fsTimeoutMs ?? DEFAULT_FS_TIMEOUT_MS;
  const nmDir = join(projectDir, "node_modules");
  const pnpmStoreCache = {};

  let depNames;
  let mode = "direct";
  const warnings = [];
  if (opts.deep) {
    const { deps, warning } = await resolveTransitive(projectDir);
    if (warning) warnings.push(warning);
    if (deps) {
      depNames = [...deps];
      mode = "deep";
    } else {
      depNames = await readDirectDeps(projectDir, opts);
      mode = "direct-no-lockfile";
    }
  } else {
    depNames = await readDirectDeps(projectDir, opts);
  }

  if (opts.deep) {
    depNames = await expandPnpmDependencies(projectDir, nmDir, depNames, pnpmStoreCache);
    depNames = await expandYarnDependencies(projectDir, nmDir, depNames);
  }
  const results = [];

  const CONCURRENCY = 8;
  const queue = [...depNames];
  let doneCount = 0;

  // Strict boundary: the resolved dependency must physically live in
  // node_modules (this also covers pnpm's .pnpm store, which nests inside it).
  const strictBoundaryPath = opts.boundary ? resolve(opts.boundary) : resolve(nmDir);
  const strictBoundary = await realpath(strictBoundaryPath).catch(() => strictBoundaryPath);

  // Wide boundary: how far a workspace/file:/npm-link symlink may point
  // before it's rejected as a boundary escape rather than followed.
  const workspaceBoundaryPath = opts.boundary ? strictBoundaryPath : await findWorkspaceRoot(projectDir);
  const workspaceBoundary = await realpath(workspaceBoundaryPath).catch(() => workspaceBoundaryPath);

  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const dep = queue.shift();
      try {
        if (opts.onProgress) opts.onProgress(dep.version ? `${dep.name}@${dep.version}` : dep.name, doneCount, depNames.length);

        let depDir = null;
        if (dep.path) {
          depDir = resolve(join(projectDir, dep.path));
        } else {
          const flatPath = resolve(join(nmDir, ...dep.name.split("/")));
          if (await exists(flatPath, fsTimeoutMs)) {
            depDir = flatPath;
          }
        }

        if (depDir === null || !(await exists(depDir, fsTimeoutMs))) {
          // dep.path means the lockfile told us the exact expected
          // node_modules location (npm layout) — absence there is a genuine
          // "not installed", not a layout we failed to understand. Name-only
          // entries (pnpm/yarn) went through flat + .pnpm-store resolution
          // above and failed both, which is a distinct "unresolvedLayout".
          const skipReason = dep.workspace
            ? "workspaceSkipped"
            : mode === "deep" && !dep.path
              ? "unresolvedLayout"
              : "notInstalled";
          results.push({ dep: dep.name, path: dep.path, version: dep.version, location: dep.location, findings: [], skipReason });
          continue;
        }

        if (!isWithinBoundary(depDir, strictBoundary) && !isWithinBoundary(depDir, workspaceBoundary)) {
          results.push({ dep: dep.name, path: dep.path, version: dep.version, location: dep.location, findings: [], skipReason: "boundaryViolation" });
          continue;
        }

        const realDepDir = await withTimeout(realpath(depDir), fsTimeoutMs, "realpath", depDir).catch((err) => {
          if (err instanceof ScanOperationTimeout) throw err;
          return depDir;
        });
        const withinStrict = isWithinBoundary(realDepDir, strictBoundary);
        const withinWorkspace = isWithinBoundary(realDepDir, workspaceBoundary);
        if (!withinStrict && !withinWorkspace) {
          results.push({ dep: dep.name, path: dep.path, version: dep.version, location: dep.location, findings: [], skipReason: "boundaryViolation" });
          continue;
        }

        const traversalBoundary = withinStrict ? strictBoundary : workspaceBoundary;
        const discoveredFiles = await collectJsFiles(realDepDir, filesPerDep + 1, [], new Set(), traversalBoundary, fsTimeoutMs);
        const hitLimit = discoveredFiles.length > filesPerDep;
        const files = discoveredFiles.slice(0, filesPerDep);
        const findingMap = new Map();
        for (const file of files) {
          let src;
          try {
            const fileStat = await withTimeout(stat(file), fsTimeoutMs, "stat", file);
            if (fileStat.size > 2 * 1024 * 1024) continue;
            src = await withTimeout(readFile(file, "utf8"), fsTimeoutMs, "readFile", file);
          } catch (err) {
            if (err instanceof ScanOperationTimeout) throw err;
            continue;
          }
          for (const hit of scanSource(src, profile, opts)) {
            const key = `${hit.type}:${hit.name}`;
            if (!findingMap.has(key)) findingMap.set(key, hit);
          }
        }
        results.push({
          dep: dep.name,
          path: dep.path,
          version: dep.version,
          location: dep.location,
          hitLimit,
          findings: [...findingMap.values()],
        });
      } catch (err) {
        const skipReason = err instanceof ScanOperationTimeout ? "scanTimeout" : "scanError";
        results.push({
          dep: dep.name,
          path: dep.path,
          version: dep.version,
          location: dep.location,
          findings: [],
          skipReason,
          skipDetail: err.message,
        });
        warnings.push(`Skipped ${dep.name}: ${err.message}`);
      } finally {
        doneCount++;
      }
    }
  });

  await Promise.all(workers);

  const depOrder = new Map(depNames.map((d, i) => [d.name + (d.path || "") + (d.version || ""), i]));
  results.sort((a, b) => {
    const aKey = a.dep + (a.path || "") + (a.version || "");
    const bKey = b.dep + (b.path || "") + (b.version || "");
    return (depOrder.get(aKey) ?? 0) - (depOrder.get(bKey) ?? 0);
  });
  results.forEach((r) => delete r.path);

  return { profile: profile.label, mode, results, warnings };
}
