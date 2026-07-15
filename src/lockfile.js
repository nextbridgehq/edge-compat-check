import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

// Best-effort transitive dependency name extraction from a lockfile.
// Returns an array of { name, path?, version?, workspace? } objects. For npm, path is
// the exact relative path to the package in node_modules, allowing unhoisted
// resolution. For pnpm/yarn, the scanner expands these lockfile identities to
// every matching physical installation before scanning.
// `workspace: true` marks a dependency the lockfile identifies as a
// workspace/`link:` reference rather than a real installed package.

const SUPPORTED_NPM_LOCKFILE_VERSIONS = new Set([1, 2, 3]);
// Known-good range of pnpm lockfileVersion majors we've verified our
// best-effort regex parser against (pnpm 6.x through 9.x).
const PNPM_LOCKFILE_MIN_MAJOR = 5;
const PNPM_LOCKFILE_MAX_MAJOR = 9;

async function tryRead(path) {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function fromNpmLock(json) {
  const deps = new Map();
  const data = JSON.parse(json);
  let unsupportedVersion = false;
  if (data.lockfileVersion !== undefined && !SUPPORTED_NPM_LOCKFILE_VERSIONS.has(data.lockfileVersion)) {
    unsupportedVersion = true;
  }
  // npm v7+ lockfileVersion 2/3: "packages" keyed by node_modules path
  if (data.packages) {
    for (const [key, info] of Object.entries(data.packages)) {
      if (!key) continue; // root
      // key like "node_modules/foo" or "node_modules/foo/node_modules/bar"
      const idx = key.lastIndexOf("node_modules/");
      if (idx !== -1) {
        deps.set(key, { name: key.slice(idx + "node_modules/".length), path: key, workspace: !!info?.link });
      }
    }
  }
  // npm v6: "dependencies" recursive
  function walk(depsObj, currentPath) {
    if (!depsObj) return;
    for (const [name, info] of Object.entries(depsObj)) {
      const p = currentPath ? `${currentPath}/node_modules/${name}` : `node_modules/${name}`;
      deps.set(p, { name, path: p });
      if (info.dependencies) walk(info.dependencies, p);
    }
  }
  walk(data.dependencies, "");
  return { deps: Array.from(deps.values()), unsupportedVersion };
}

function fromPnpmLock(text) {
  const deps = new Map();
  // Package snapshot keys retain version/peer identity. Examples:
  //   foo@1.2.3:
  //   '@scope/foo@1.2.3(peer@2.0.0)':
  //   /foo@1.2.3:  (older pnpm lockfiles)
  const packageKeyRe = /^\s{2,}['"]?\/?((?:@[^/@\s'"]+\/)?[^@/\s'"]+)@([^\s:'"]+)['"]?\s*:/gm;
  let m;
  while ((m = packageKeyRe.exec(text)) !== null) {
    const name = m[1];
    const locator = m[2];
    const version = locator.split("(")[0];
    deps.set(`${name}\0${locator}`, { name, version, locator, manager: "pnpm" });
  }

  // importers: <path>: dependencies/devDependencies: <name>: { version: link:../foo }
  // Best-effort line-based walk since these are nested under indented YAML keys.
  const workspaceNames = new Set();
  const lines = text.split("\n");
  const nameRe = /^(\s+)['"]?((?:@[^/@\s'":]+\/)?[^@/\s'":]+)['"]?:\s*$/;
  let pendingIndent = -1;
  let pendingName = null;
  const versionRe = /^\s+version:\s*link:/;
  for (const line of lines) {
    const nm = nameRe.exec(line);
    if (nm) {
      pendingIndent = nm[1].length;
      pendingName = nm[2];
      continue;
    }
    if (pendingName && versionRe.test(line)) {
      workspaceNames.add(pendingName);
      pendingName = null;
      pendingIndent = -1;
    }
  }

  for (const wsName of workspaceNames) {
    deps.set(`${wsName}\0workspace`, { name: wsName, workspace: true, manager: "pnpm" });
  }

  const versionMatch = /^lockfileVersion:\s*['"]?([\d.]+)['"]?/m.exec(text);
  let unsupportedVersion = false;
  if (versionMatch) {
    const major = parseInt(versionMatch[1], 10);
    if (Number.isNaN(major) || major < PNPM_LOCKFILE_MIN_MAJOR || major > PNPM_LOCKFILE_MAX_MAJOR) {
      unsupportedVersion = true;
    }
  }

  return {
    deps: Array.from(deps.values()),
    unsupportedVersion,
  };
}

function fromYarnLock(text) {
  const names = new Set();
  // yarn.lock entries: lines like `"foo@^1.0.0", "foo@~1.2.0":`
  const re = /^"?((?:@[^/@\s"]+\/)?[^@/\s"]+)@/gm;
  let m;
  while ((m = re.exec(text)) !== null) names.add(m[1]);
  const isBerry = /^__metadata:/m.test(text);
  return { deps: Array.from(names).map((name) => ({ name, manager: "yarn" })), isBerry };
}

/**
 * Resolve the full transitive set of dependency names from whatever lockfile
 * is present.
 *
 * Returns `{ deps, warning }`. `deps` is null when no lockfile could be used
 * at all (missing, or a format we can't extract names from), in which case
 * the caller should fall back to direct-dependency scanning. `warning`,
 * when non-null, is a human-readable message the caller should surface
 * before falling back (or alongside a partial result).
 */
export async function resolveTransitive(projectDir) {
  const npmText = await tryRead(join(projectDir, "package-lock.json"));
  if (npmText) {
    try {
      const { deps, unsupportedVersion } = fromNpmLock(npmText);
      const warning = unsupportedVersion
        ? `package-lock.json uses an unrecognized lockfileVersion — transitive dependency extraction may be incomplete.`
        : null;
      return { deps, warning };
    } catch {
      return {
        deps: null,
        warning: "package-lock.json could not be parsed (unsupported or corrupt format) — falling back to direct scan.",
      };
    }
  }

  const pnpmText = await tryRead(join(projectDir, "pnpm-lock.yaml"));
  if (pnpmText) {
    const { deps, unsupportedVersion } = fromPnpmLock(pnpmText);
    const warning = unsupportedVersion
      ? "pnpm-lock.yaml uses an unrecognized lockfileVersion — transitive dependency extraction may be incomplete."
      : null;
    return { deps, warning };
  }

  const yarnText = await tryRead(join(projectDir, "yarn.lock"));
  if (yarnText) {
    const { deps, isBerry } = fromYarnLock(yarnText);
    const pnpActive = (await exists(join(projectDir, ".pnp.cjs"))) || (await exists(join(projectDir, ".pnp.js")));
    const warning = pnpActive
      ? "Yarn Plug'n'Play detected (.pnp.cjs/.pnp.js) — dependencies are not extracted to node_modules, so file-based scanning cannot resolve most packages. Results will be incomplete."
      : isBerry
        ? "yarn.lock is in Yarn Berry format — package names were extracted on a best-effort basis; resolution accuracy is not fully verified for this format."
        : null;
    return { deps, warning };
  }

  if (await exists(join(projectDir, "bun.lockb"))) {
    return {
      deps: null,
      warning: "Found bun.lockb — Bun lockfiles are not supported for transitive scanning. Falling back to direct (non-transitive) scan.",
    };
  }

  return { deps: null, warning: null };
}
