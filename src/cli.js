#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { scanProject } from "./scanner.js";
import { formatReport, toJSON, getVersion } from "./report.js";
import { DEFAULT_PROFILE, PROFILES, normalizeModuleName } from "./profiles.js";

const HELP = `
edge-compat-check — scan your dependency tree for Node.js APIs that break on
edge runtimes (Vercel Edge / Middleware, Cloudflare Workers) before you deploy.

Usage:
  edge-compat-check [path] [options]

Arguments:
  path                  Project directory to scan (default: current directory)

Options:
  --target <name>       Compatibility target profile (default: ${DEFAULT_PROFILE})
                        Available: ${Object.keys(PROFILES).join(", ")}
  --deep                Scan the full transitive tree (via lockfile), not just
                        direct dependencies
  --include-dev         Include root devDependencies in the scan
  --ignore <modules>    Comma-separated list of modules to ignore (e.g. fs,crypto)
  --ci                  CI mode: exit code 1 if any incompatible API is found
  --json                Output machine-readable JSON
  --no-suggestions      Hide alternative suggestions
  --no-color            Disable colored output
  -v, --version         Show tool version
  -h, --help            Show this help

Examples:
  edge-compat-check
  edge-compat-check ./apps/web --target cloudflare-workers
  edge-compat-check --deep --ci
  edge-compat-check --json > report.json
`;

function parseIgnoreList(value) {
  const modules = value
    .split(",")
    .map((name) => normalizeModuleName(name.trim()))
    .filter(Boolean);
  return new Set(modules);
}

function usageError(message) {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
}

export function parseArgs(argv) {
  const opts = { path: ".", target: DEFAULT_PROFILE, deep: false, ci: false,
    json: false, suggestions: true, color: true, help: false, includeDev: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--ci") opts.ci = true;
    else if (arg === "--deep") opts.deep = true;
    else if (arg === "--include-dev") opts.includeDev = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--no-suggestions") opts.suggestions = false;
    else if (arg === "--no-color") opts.color = false;
    else if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--target") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) {
        throw usageError("--target requires a profile name");
      }
      opts.target = val;
    }
    else if (arg.startsWith("--target=")) { opts.target = arg.split("=")[1]; }
    else if (arg === "--ignore") {
      const val = argv[++i];
      if (!val || val.startsWith("-")) {
        throw usageError("--ignore requires a comma-separated list of modules");
      }
      opts.ignore = parseIgnoreList(val);
    }
    else if (arg.startsWith("--ignore=")) { opts.ignore = parseIgnoreList(arg.slice("--ignore=".length)); }
    else if (arg === "-v" || arg === "--version") opts.version = true;
    else if (arg.startsWith("-")) {
      throw usageError(`unknown flag "${arg}"`);
    }
    else opts.path = arg;
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exit(err.exitCode || 2);
  }
  if (opts.help) { process.stdout.write(HELP); return; }

  if (opts.version) { process.stdout.write(`${getVersion()}\n`); return; }

  let scan;
  try {
    scan = await scanProject(opts.path, {
      profile: opts.target,
      deep: opts.deep,
      includeDev: opts.includeDev,
      ignore: opts.ignore,
      onProgress: (depName, done, total) => {
        if (!opts.json && process.stderr.isTTY) {
          process.stderr.write(`\rScanning ${done + 1}/${total}: ${depName}`.padEnd(80) + "\r");
        }
      }
    });
    if (!opts.json && process.stderr.isTTY) {
      process.stderr.write("".padEnd(80) + "\r"); // clear progress
    }
  } catch (err) {
    process.stderr.write(`edge-compat-check: ${err.message}\n`);
    process.exit(2);
  }

  const flaggedCount = scan.results.filter((r) => r.findings.length > 0).length;

  if (opts.json) {
    process.stdout.write(toJSON(scan) + "\n");
  } else {
    const useColor = opts.color && process.stdout.isTTY !== false;
    process.stdout.write(formatReport(scan, { showSuggestions: opts.suggestions, color: useColor }));
  }

  if (opts.ci && flaggedCount > 0) process.exit(1);
}

export function isEntrypoint(entryPath = process.argv[1], moduleUrl = import.meta.url) {
  if (!entryPath) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(entryPath);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main();
}
