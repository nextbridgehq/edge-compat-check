import assertModule from "node:assert";

let assertionCount = 0;
const assert = new Proxy(assertModule, {
  get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver);
    if (typeof value === "function") {
      return (...args) => {
        assertionCount++;
        return value.apply(target, args);
      };
    }
    return value;
  },
});
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { scanProject } from "../src/index.js";
import { formatReport, toJSON } from "../src/report.js";
import { isEntrypoint, parseArgs } from "../src/cli.js";
import { getProfile } from "../src/profiles.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = await mkdtemp(join(tmpdir(), "edge-compat-base-fixture-"));

await mkdir(join(fixture, "node_modules", "bad-pkg", "node_modules", "deep-only"), { recursive: true });
await mkdir(join(fixture, "node_modules", "good-pkg"), { recursive: true });
await mkdir(join(fixture, "node_modules", "dev-pkg"), { recursive: true });
await writeFile(join(fixture, "package.json"), JSON.stringify({
  name: "fixture",
  dependencies: { "bad-pkg": "1.0.0", "good-pkg": "1.0.0", "ghost-pkg": "1.0.0" },
  devDependencies: { "dev-pkg": "1.0.0" },
}));
await writeFile(join(fixture, "package-lock.json"), JSON.stringify({
  name: "fixture",
  lockfileVersion: 3,
  packages: {
    "": { dependencies: { "bad-pkg": "1.0.0", "good-pkg": "1.0.0", "ghost-pkg": "1.0.0" } },
    "node_modules/bad-pkg": { version: "1.0.0" },
    "node_modules/good-pkg": { version: "1.0.0" },
    "node_modules/bad-pkg/node_modules/deep-only": { version: "1.0.0" },
  },
}));
await writeFile(join(fixture, "node_modules", "bad-pkg", "index.js"),
  "import crypto from 'node:crypto';\nimport dgram from 'node:dgram';\nexport { crypto, dgram };\n");
await writeFile(join(fixture, "node_modules", "bad-pkg", "node_modules", "deep-only", "index.mjs"),
  "import net from 'node:net';\nexport default net;\n");
await writeFile(join(fixture, "node_modules", "good-pkg", "index.mjs"),
  "export const value = 'edge-compatible';\n");
await writeFile(join(fixture, "node_modules", "dev-pkg", "index.js"),
  "import os from 'node:os';\nexport default os;\n");

try {

// 1. vercel-edge: crypto AND dgram both unsafe
const ve = await scanProject(fixture, { profile: "vercel-edge" });
const veBad = ve.results.find((r) => r.dep === "bad-pkg").findings.map((f) => f.name).sort();
assert.deepStrictEqual(veBad, ["crypto", "dgram"], "vercel-edge should flag crypto+dgram");

// 2. cloudflare-workers: crypto is SAFE, only dgram flags
const cf = await scanProject(fixture, { profile: "cloudflare-workers" });
const cfBad = cf.results.find((r) => r.dep === "bad-pkg").findings.map((f) => f.name).sort();
assert.deepStrictEqual(cfBad, ["dgram"], "cloudflare-workers should flag only dgram");

// 3. good-pkg clean on both
assert.strictEqual(ve.results.find((r) => r.dep === "good-pkg").findings.length, 0, "good-pkg clean");

// 4. direct mode excludes transitive deep-only
const direct = await scanProject(fixture, { profile: "vercel-edge" });
assert.ok(!direct.results.some((r) => r.dep === "deep-only"), "direct should exclude deep-only");

// 5. deep mode includes transitive deep-only and flags unhoisted dependencies correctly
const deep = await scanProject(fixture, { profile: "vercel-edge", deep: true });
assert.ok(deep.results.some((r) => r.dep === "deep-only"), "deep should include deep-only");
const deepOnlyBad = deep.results.find((r) => r.dep === "deep-only").findings.map((f) => f.name).sort();
assert.deepStrictEqual(deepOnlyBad, ["net"], "deep-only should be scanned and flag net, proving unhoisted dependency resolution works");
assert.strictEqual(deep.mode, "deep", "deep mode flag set");


// 6. netlify-edge: crypto OK (Deno node: compat), only dgram flags
const { scanProject: sp2 } = await import("../src/index.js");
const nl = await sp2(fixture, { profile: "netlify-edge" });
const nlBad = nl.results.find((r) => r.dep === "bad-pkg").findings.map((f) => f.name).sort();
assert.deepStrictEqual(nlBad, ["dgram"], "netlify-edge should flag only dgram (crypto OK on Deno)");

// 7. fastly-compute: no node core at all -> crypto + dgram flag
const fc = await sp2(fixture, { profile: "fastly-compute" });
const fcBad = fc.results.find((r) => r.dep === "bad-pkg").findings.map((f) => f.name).sort();
assert.deepStrictEqual(fcBad, ["crypto", "dgram"], "fastly-compute should flag crypto+dgram");

// 8. aws-lambda-edge is out of scope -> throws helpful error
let threw = false;
try { getProfile("aws-lambda-edge"); } catch (e) { threw = /full Node\.js/.test(e.message); }
assert.ok(threw, "aws-lambda-edge should throw an out-of-scope message");

// 9. include-dev includes devDependencies
const withDev = await scanProject(fixture, { profile: "vercel-edge", includeDev: true });
assert.ok(withDev.results.some((r) => r.dep === "dev-pkg"), "includeDev should include dev-pkg");
const devPkgBad = withDev.results.find((r) => r.dep === "dev-pkg").findings.map((f) => f.name).sort();
assert.deepStrictEqual(devPkgBad, ["os"], "dev-pkg should flag os");

// 10. --ignore trims whitespace and normalizes node: prefixes
const parsedIgnore = parseArgs([
  fixture,
  "--target",
  "vercel-edge",
  "--ignore",
  " node:crypto, dgram "
]);
assert.deepStrictEqual([...parsedIgnore.ignore].sort(), ["crypto", "dgram"], "ignore values should normalize");
const ignoreScan = await scanProject(parsedIgnore.path, {
  profile: parsedIgnore.target,
  ignore: parsedIgnore.ignore
});
assert.strictEqual(ignoreScan.results.find((r) => r.dep === "bad-pkg").findings.length, 0, "normalized ignore should suppress bad-pkg findings");
} finally {
  await rm(fixture, { recursive: true, force: true });
}

// 11. unknown flags fail instead of warning and continuing
assert.throws(
  () => parseArgs([fixture, "--wat"]),
  (err) => err.exitCode === 2 && /unknown flag "--wat"/.test(err.message),
  "unknown flags should be usage errors"
);

// 12. string-only import/require/eval text does not produce findings
const stringOnlyDir = await mkdtemp(join(tmpdir(), "edge-compat-string-"));
try {
  await mkdir(join(stringOnlyDir, "node_modules", "string-pkg"), { recursive: true });
  await writeFile(join(stringOnlyDir, "package.json"), JSON.stringify({
    name: "string-fixture",
    dependencies: { "string-pkg": "1.0.0" }
  }));
  await writeFile(join(stringOnlyDir, "node_modules", "string-pkg", "index.js"), [
    "const a = \"require('fs')\";",
    "const b = 'import(\\\"node:crypto\\\")';",
    "const c = `eval('1 + 1')`;",
    "export const ok = a + b + c;"
  ].join("\n"));
  const stringOnly = await scanProject(stringOnlyDir, { profile: "vercel-edge" });
  assert.deepStrictEqual(stringOnly.results[0].findings, [], "string-only text should not be flagged");
} finally {
  await rm(stringOnlyDir, { recursive: true, force: true });
}

// 13. symlinked dependencies resolving outside node_modules are skipped
const symlinkDir = await mkdtemp(join(tmpdir(), "edge-compat-symlink-"));
try {
  const outsidePkg = join(symlinkDir, "outside-pkg");
  const project = join(symlinkDir, "project");
  await mkdir(outsidePkg, { recursive: true });
  await mkdir(join(project, "node_modules"), { recursive: true });
  await writeFile(join(project, "package.json"), JSON.stringify({
    name: "symlink-fixture",
    dependencies: { "escape-pkg": "1.0.0" }
  }));
  await writeFile(join(outsidePkg, "index.js"), "import fs from 'node:fs';\nexport const x = fs;\n");
  await symlink(outsidePkg, join(project, "node_modules", "escape-pkg"), "dir");
  const symlinkScan = await scanProject(project, { profile: "vercel-edge" });
  const escape = symlinkScan.results.find((r) => r.dep === "escape-pkg");
  assert.strictEqual(escape?.skipReason, "boundaryViolation", "symlink escape should be flagged as a boundary violation");
  assert.deepStrictEqual(escape.findings, [], "symlink escape should not be scanned");
} finally {
  await rm(symlinkDir, { recursive: true, force: true });
}

// 14. unknown short flags fail with exit code 2, like unknown long flags
assert.throws(
  () => parseArgs([fixture, "-x"]),
  (err) => err.exitCode === 2 && /unknown flag "-x"/.test(err.message),
  "unknown short flags should be usage errors"
);

// 15. valid short flags -h and -v still work
assert.strictEqual(parseArgs([fixture, "-h"]).help, true, "-h should set help");
assert.strictEqual(parseArgs([fixture, "-v"]).version, true, "-v should set version");

// 16. CLI runs when invoked through a symlinked bin path
const cliSymlinkDir = await mkdtemp(join(process.cwd(), ".edge-compat-cli-"));
try {
  const cliPath = resolve(here, "..", "src", "cli.js");
  const linkedCli = join(cliSymlinkDir, "edge-compat-check");
  await symlink(cliPath, linkedCli);
  const cliUrl = pathToFileURL(cliPath).href;
  assert.strictEqual(isEntrypoint(linkedCli, cliUrl), true, "symlinked CLI should execute main");
} finally {
  await rm(cliSymlinkDir, { recursive: true, force: true });
}

// 17-18. pnpm --deep resolves packages from the .pnpm content-addressable
// store (H-1 fix), including scoped packages, and emits "unresolvedLayout"
// (not a silent "notInstalled") for a lockfile-known name we can't locate.
const pnpmDir = await mkdtemp(join(tmpdir(), "edge-compat-pnpm-"));
try {
  const nm = join(pnpmDir, "node_modules");
  await mkdir(join(nm, ".pnpm", "pnpm-direct@1.0.0", "node_modules", "pnpm-direct"), { recursive: true });
  await mkdir(join(nm, ".pnpm", "pnpm-transitive@2.0.0", "node_modules", "pnpm-transitive"), { recursive: true });
  await mkdir(join(nm, ".pnpm", "@scope+pnpm-scoped@3.0.0", "node_modules", "@scope", "pnpm-scoped"), { recursive: true });
  await symlink(
    join(nm, ".pnpm", "pnpm-direct@1.0.0", "node_modules", "pnpm-direct"),
    join(nm, "pnpm-direct"),
    "dir"
  );
  await writeFile(join(pnpmDir, "package.json"), JSON.stringify({
    name: "pnpm-fixture",
    dependencies: { "pnpm-direct": "1.0.0" }
  }));
  await writeFile(join(pnpmDir, "pnpm-lock.yaml"), [
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "  .:",
    "    dependencies:",
    "      pnpm-direct:",
    "        specifier: ^1.0.0",
    "        version: 1.0.0",
    "",
    "packages:",
    "  pnpm-direct@1.0.0:",
    "    resolution: {integrity: sha1-aaa}",
    "  pnpm-transitive@2.0.0:",
    "    resolution: {integrity: sha1-bbb}",
    "  '@scope/pnpm-scoped@3.0.0':",
    "    resolution: {integrity: sha1-ccc}",
    "  phantom-pkg@1.0.0:",
    "    resolution: {integrity: sha1-ddd}",
    ""
  ].join("\n"));
  await writeFile(join(nm, ".pnpm", "pnpm-direct@1.0.0", "node_modules", "pnpm-direct", "index.js"), "export const x = 1;\n");
  await writeFile(join(nm, ".pnpm", "pnpm-transitive@2.0.0", "node_modules", "pnpm-transitive", "index.js"),
    "import net from 'node:net';\nexport const x = net;\n");
  await writeFile(join(nm, ".pnpm", "@scope+pnpm-scoped@3.0.0", "node_modules", "@scope", "pnpm-scoped", "index.js"),
    "import net from 'node:net';\nexport const x = net;\n");

  const pnpmScan = await scanProject(pnpmDir, { profile: "vercel-edge", deep: true });
  assert.strictEqual(pnpmScan.mode, "deep", "pnpm-lock.yaml should be parsed and drive deep mode");

  const direct = pnpmScan.results.find((r) => r.dep === "pnpm-direct");
  assert.strictEqual(direct?.skipReason, undefined, "pnpm direct dep symlinked into the store should resolve");
  assert.deepStrictEqual(direct.findings, [], "pnpm-direct should be clean");

  const transitive = pnpmScan.results.find((r) => r.dep === "pnpm-transitive");
  assert.strictEqual(transitive?.skipReason, undefined, "pnpm transitive dep should resolve via the .pnpm store, not be skipped");
  assert.deepStrictEqual(transitive.findings.map((f) => f.name), ["net"], "pnpm-transitive should be scanned and flag net");

  const scoped = pnpmScan.results.find((r) => r.dep === "@scope/pnpm-scoped");
  assert.strictEqual(scoped?.skipReason, undefined, "scoped pnpm transitive dep should resolve via the .pnpm store");
  assert.deepStrictEqual(scoped.findings.map((f) => f.name), ["net"], "@scope/pnpm-scoped should be scanned and flag net");

  const phantom = pnpmScan.results.find((r) => r.dep === "phantom-pkg");
  assert.strictEqual(phantom?.skipReason, "unresolvedLayout", "a lockfile-known name with no matching layout should be unresolvedLayout, not notInstalled");

  // A quoted scoped-package line (e.g. '@scope/pnpm-scoped@3.0.0':) must not
  // also produce a bogus extra match capturing just the leading quote.
  assert.strictEqual(pnpmScan.results.length, 4, "quoted scoped package lines should not produce a bogus extra dependency entry");
  assert.ok(!pnpmScan.results.some((r) => r.dep === "'"), "no dependency name should be a stray quote character");
} finally {
  await rm(pnpmDir, { recursive: true, force: true });
}

// 19. workspace/npm-link symlinks whose real path stays inside the detected
// workspace root are followed and scanned (M-1 fix), rather than always
// being reported as skipped/not-installed.
const wsDir = await mkdtemp(join(tmpdir(), "edge-compat-workspace-"));
try {
  const root = join(wsDir, "root");
  const shared = join(root, "packages", "shared");
  const app = join(root, "app");
  await mkdir(shared, { recursive: true });
  await mkdir(join(app, "node_modules"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({
    name: "workspace-root",
    private: true,
    workspaces: ["packages/*", "app"]
  }));
  await writeFile(join(shared, "package.json"), JSON.stringify({ name: "shared", version: "1.0.0" }));
  await writeFile(join(shared, "index.js"), "import dgram from 'node:dgram';\nexport const x = dgram;\n");
  await writeFile(join(app, "package.json"), JSON.stringify({
    name: "app",
    dependencies: { shared: "workspace:*" }
  }));
  await symlink(shared, join(app, "node_modules", "shared"), "dir");

  const wsScan = await scanProject(app, { profile: "vercel-edge" });
  const sharedResult = wsScan.results.find((r) => r.dep === "shared");
  assert.strictEqual(sharedResult?.skipReason, undefined, "workspace symlink inside the workspace root should be followed, not skipped");
  assert.deepStrictEqual(sharedResult.findings.map((f) => f.name), ["dgram"], "followed workspace package should be scanned for real findings");
} finally {
  await rm(wsDir, { recursive: true, force: true });
}

// 20. an npm lockfile "link": true entry (workspace reference) that isn't
// actually present on disk is reported as workspaceSkipped, distinct from
// a generically missing package.
const wsSkipDir = await mkdtemp(join(tmpdir(), "edge-compat-wsskip-"));
try {
  await mkdir(join(wsSkipDir, "node_modules"), { recursive: true });
  await writeFile(join(wsSkipDir, "package.json"), JSON.stringify({
    name: "wsskip-fixture",
    dependencies: { "linked-pkg": "1.0.0" }
  }));
  await writeFile(join(wsSkipDir, "package-lock.json"), JSON.stringify({
    name: "wsskip-fixture",
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { "linked-pkg": "1.0.0" } },
      "node_modules/linked-pkg": { resolved: "packages/linked-pkg", link: true }
    }
  }));
  const wsSkipScan = await scanProject(wsSkipDir, { profile: "vercel-edge", deep: true });
  const linked = wsSkipScan.results.find((r) => r.dep === "linked-pkg");
  assert.strictEqual(linked?.skipReason, "workspaceSkipped", "a missing lockfile-tagged workspace link should be workspaceSkipped, not notInstalled");
} finally {
  await rm(wsSkipDir, { recursive: true, force: true });
}

// 21. bun.lockb is an unsupported lockfile format: --deep should surface a
// clear warning before falling back to direct-no-lockfile mode.
const bunDir = await mkdtemp(join(tmpdir(), "edge-compat-bun-"));
try {
  await mkdir(join(bunDir, "node_modules", "foo"), { recursive: true });
  await writeFile(join(bunDir, "package.json"), JSON.stringify({
    name: "bun-fixture",
    dependencies: { foo: "1.0.0" }
  }));
  await writeFile(join(bunDir, "bun.lockb"), "");
  await writeFile(join(bunDir, "node_modules", "foo", "index.js"), "export const x = 1;\n");

  const bunScan = await scanProject(bunDir, { profile: "vercel-edge", deep: true });
  assert.strictEqual(bunScan.mode, "direct-no-lockfile", "bun.lockb should fall back to direct-no-lockfile mode");
  assert.ok(bunScan.warnings.some((w) => /bun\.lockb/.test(w)), "a clear warning should mention bun.lockb before falling back");

  const parsed = JSON.parse(toJSON(bunScan));
  assert.ok(Array.isArray(parsed.warnings) && parsed.warnings.length > 0, "toJSON should surface warnings");
  const rendered = formatReport(bunScan, { color: false });
  assert.ok(rendered.includes("bun.lockb"), "formatReport should print the bun.lockb warning");
} finally {
  await rm(bunDir, { recursive: true, force: true });
}

// 22. Vercel's documented compatibility modules pass as ESM imports, while
// unsupported modules and CommonJS require() remain findings.
const vercelContractDir = await mkdtemp(join(tmpdir(), "edge-compat-vercel-contract-"));
try {
  await mkdir(join(vercelContractDir, "node_modules", "supported"), { recursive: true });
  await mkdir(join(vercelContractDir, "node_modules", "unsupported"), { recursive: true });
  await writeFile(join(vercelContractDir, "package.json"), JSON.stringify({
    dependencies: { supported: "1.0.0", unsupported: "1.0.0" }
  }));
  await writeFile(join(vercelContractDir, "node_modules", "supported", "index.js"), [
    "import assert from 'node:assert';",
    "import { AsyncLocalStorage } from 'node:async_hooks';",
    "import { Buffer } from 'node:buffer';",
    "import { EventEmitter } from 'node:events';",
    "import { promisify } from 'node:util';",
    "export { assert, AsyncLocalStorage, Buffer, EventEmitter, promisify };"
  ].join("\n"));
  await writeFile(join(vercelContractDir, "node_modules", "unsupported", "index.js"), [
    "import fs from 'node:fs';",
    "const events = require('events');",
    "export { fs, events };"
  ].join("\n"));
  const contract = await scanProject(vercelContractDir, { profile: "vercel-edge" });
  assert.deepStrictEqual(contract.results.find((r) => r.dep === "supported").findings, [],
    "Vercel-compatible ESM modules should not be flagged");
  assert.deepStrictEqual(
    contract.results.find((r) => r.dep === "unsupported").findings.map((f) => f.name).sort(),
    ["events", "fs"],
    "Vercel should flag unsupported fs and require() even for an import-compatible module"
  );
} finally {
  await rm(vercelContractDir, { recursive: true, force: true });
}

// 23. Netlify preserves the raw specifier prefix: node:crypto passes while a
// bare crypto built-in fails.
const netlifyContractDir = await mkdtemp(join(tmpdir(), "edge-compat-netlify-contract-"));
try {
  await mkdir(join(netlifyContractDir, "node_modules", "prefixed"), { recursive: true });
  await mkdir(join(netlifyContractDir, "node_modules", "bare"), { recursive: true });
  await writeFile(join(netlifyContractDir, "package.json"), JSON.stringify({
    dependencies: { prefixed: "1.0.0", bare: "1.0.0" }
  }));
  await writeFile(join(netlifyContractDir, "node_modules", "prefixed", "index.js"),
    "import { randomBytes } from 'node:crypto';\nexport { randomBytes };\n");
  await writeFile(join(netlifyContractDir, "node_modules", "bare", "index.js"),
    "import { randomBytes } from 'crypto';\nexport { randomBytes };\n");
  const contract = await scanProject(netlifyContractDir, { profile: "netlify-edge" });
  assert.deepStrictEqual(contract.results.find((r) => r.dep === "prefixed").findings, [],
    "Netlify node:crypto import should pass");
  const bareFinding = contract.results.find((r) => r.dep === "bare").findings[0];
  assert.strictEqual(bareFinding?.name, "crypto", "Netlify bare crypto import should fail");
  assert.match(bareFinding?.reason || "", /node:.*prefix/, "Netlify bare import reason should explain the prefix requirement");
} finally {
  await rm(netlifyContractDir, { recursive: true, force: true });
}

// 24. Every physical pnpm store version is scanned and retains identity.
const pnpmDuplicateDir = await mkdtemp(join(tmpdir(), "edge-compat-pnpm-duplicates-"));
try {
  const nm = join(pnpmDuplicateDir, "node_modules", ".pnpm");
  await mkdir(join(nm, "same@1.0.0", "node_modules", "same"), { recursive: true });
  await mkdir(join(nm, "same@2.0.0", "node_modules", "same"), { recursive: true });
  await writeFile(join(pnpmDuplicateDir, "package.json"), JSON.stringify({ name: "pnpm-duplicates" }));
  await writeFile(join(pnpmDuplicateDir, "pnpm-lock.yaml"), [
    "lockfileVersion: '9.0'",
    "packages:",
    "  same@1.0.0:",
    "    resolution: {integrity: one}",
    "  same@2.0.0:",
    "    resolution: {integrity: two}",
    ""
  ].join("\n"));
  await writeFile(join(nm, "same@1.0.0", "node_modules", "same", "package.json"), JSON.stringify({ name: "same", version: "1.0.0" }));
  await writeFile(join(nm, "same@1.0.0", "node_modules", "same", "index.js"), "export const clean = true;\n");
  await writeFile(join(nm, "same@2.0.0", "node_modules", "same", "package.json"), JSON.stringify({ name: "same", version: "2.0.0" }));
  await writeFile(join(nm, "same@2.0.0", "node_modules", "same", "index.js"), "import fs from 'node:fs';\nexport { fs };\n");
  const scan = await scanProject(pnpmDuplicateDir, { profile: "vercel-edge", deep: true });
  const copies = scan.results.filter((r) => r.dep === "same");
  assert.strictEqual(copies.length, 2, "pnpm duplicate versions should produce two physical scan results");
  assert.deepStrictEqual(copies.map((r) => r.version).sort(), ["1.0.0", "2.0.0"], "pnpm results should retain versions");
  assert.ok(copies.every((r) => r.location?.includes("node_modules/.pnpm/")), "pnpm results should retain physical locations");
  assert.deepStrictEqual(copies.find((r) => r.version === "1.0.0").findings, [], "clean pnpm version should remain clean");
  assert.deepStrictEqual(copies.find((r) => r.version === "2.0.0").findings.map((f) => f.name), ["fs"],
    "incompatible pnpm version should be found");
  const serialized = JSON.parse(toJSON(scan));
  assert.strictEqual(serialized.flagged[0]?.version, "2.0.0", "JSON should retain the flagged pnpm version identity");
  assert.ok(serialized.flagged[0]?.location?.includes("same@2.0.0"), "JSON should retain the flagged pnpm physical location");
} finally {
  await rm(pnpmDuplicateDir, { recursive: true, force: true });
}

// 25. Yarn Classic scans root and nested physical copies, including duplicate
// versions of the same lockfile package.
const yarnDuplicateDir = await mkdtemp(join(tmpdir(), "edge-compat-yarn-duplicates-"));
try {
  await mkdir(join(yarnDuplicateDir, "node_modules", "same"), { recursive: true });
  await mkdir(join(yarnDuplicateDir, "node_modules", "parent", "node_modules", "same"), { recursive: true });
  await writeFile(join(yarnDuplicateDir, "package.json"), JSON.stringify({ dependencies: { same: "1.0.0", parent: "1.0.0" } }));
  await writeFile(join(yarnDuplicateDir, "yarn.lock"), [
    "same@1.0.0:",
    "  version \"1.0.0\"",
    "same@2.0.0:",
    "  version \"2.0.0\"",
    "parent@1.0.0:",
    "  version \"1.0.0\"",
    ""
  ].join("\n"));
  await writeFile(join(yarnDuplicateDir, "node_modules", "same", "package.json"), JSON.stringify({ name: "same", version: "1.0.0" }));
  await writeFile(join(yarnDuplicateDir, "node_modules", "same", "index.js"), "export const clean = true;\n");
  await writeFile(join(yarnDuplicateDir, "node_modules", "parent", "package.json"), JSON.stringify({ name: "parent", version: "1.0.0" }));
  await writeFile(join(yarnDuplicateDir, "node_modules", "parent", "index.js"), "export const parent = true;\n");
  await writeFile(join(yarnDuplicateDir, "node_modules", "parent", "node_modules", "same", "package.json"), JSON.stringify({ name: "same", version: "2.0.0" }));
  await writeFile(join(yarnDuplicateDir, "node_modules", "parent", "node_modules", "same", "index.js"), "import fs from 'node:fs';\nexport { fs };\n");
  const scan = await scanProject(yarnDuplicateDir, { profile: "vercel-edge", deep: true });
  const copies = scan.results.filter((r) => r.dep === "same");
  assert.strictEqual(copies.length, 2, "Yarn duplicate versions should produce two physical scan results");
  assert.deepStrictEqual(copies.map((r) => r.version).sort(), ["1.0.0", "2.0.0"], "Yarn results should retain installed versions");
  assert.ok(copies.find((r) => r.version === "2.0.0").location.includes("node_modules/parent/node_modules/same"),
    "Yarn nested result should retain its physical location");
  assert.deepStrictEqual(copies.find((r) => r.version === "2.0.0").findings.map((f) => f.name), ["fs"],
    "Yarn nested incompatible version should be scanned");
} finally {
  await rm(yarnDuplicateDir, { recursive: true, force: true });
}

// 26-29. JSX, type-only imports, commented require syntax, and exact-cap
// accounting have focused regressions.
const syntaxAccuracyDir = await mkdtemp(join(tmpdir(), "edge-compat-syntax-accuracy-"));
try {
  await mkdir(join(syntaxAccuracyDir, "node_modules", "syntax-pkg"), { recursive: true });
  await writeFile(join(syntaxAccuracyDir, "package.json"), JSON.stringify({ dependencies: { "syntax-pkg": "1.0.0" } }));
  await writeFile(join(syntaxAccuracyDir, "node_modules", "syntax-pkg", "component.jsx"), "import fs from 'node:fs';\nexport { fs };\n");
  await writeFile(join(syntaxAccuracyDir, "node_modules", "syntax-pkg", "types.ts"), [
    "import type { Stats } from 'node:fs';",
    "export type { Stats } from 'node:fs';"
  ].join("\n"));
  await writeFile(join(syntaxAccuracyDir, "node_modules", "syntax-pkg", "require.js"), "const os = require /* comment */ ('node:os');\nexport { os };\n");
  const syntaxScan = await scanProject(syntaxAccuracyDir, { profile: "vercel-edge" });
  assert.deepStrictEqual(syntaxScan.results[0].findings.map((f) => f.name).sort(), ["fs", "os"],
    "JSX and commented require should be detected while type-only imports are ignored");

  const capScan = await scanProject(syntaxAccuracyDir, { profile: "vercel-edge", filesPerDep: 3 });
  assert.strictEqual(capScan.results[0].hitLimit, false, "exactly-at-cap packages should not report hitLimit");
  await writeFile(join(syntaxAccuracyDir, "node_modules", "syntax-pkg", "extra.js"), "export const extra = true;\n");
  const overCapScan = await scanProject(syntaxAccuracyDir, { profile: "vercel-edge", filesPerDep: 3 });
  assert.strictEqual(overCapScan.results[0].hitLimit, true, "packages above the cap should still report hitLimit");
} finally {
  await rm(syntaxAccuracyDir, { recursive: true, force: true });
}

// 30. A generated bundle with a very long import-like span must not trigger
// catastrophic regex backtracking (the real react-slick stall regression).
const bundleStallDir = await mkdtemp(join(tmpdir(), "edge-compat-bundle-stall-"));
try {
  await mkdir(join(bundleStallDir, "node_modules", "bundle-pkg"), { recursive: true });
  await writeFile(join(bundleStallDir, "package.json"), JSON.stringify({ dependencies: { "bundle-pkg": "1.0.0" } }));
  await writeFile(
    join(bundleStallDir, "node_modules", "bundle-pkg", "bundle.js"),
    `import ${"identifier".repeat(20_000)};\nexport const ok = true;\n`
  );
  const started = performance.now();
  const bundleScan = await scanProject(bundleStallDir, { profile: "vercel-edge" });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3_000, `import-like generated bundle should complete promptly (took ${elapsed.toFixed(0)}ms)`);
  assert.deepStrictEqual(bundleScan.results[0].findings, [], "adversarial import-like text should not create findings");
} finally {
  await rm(bundleStallDir, { recursive: true, force: true });
}

// 31. A skipped scan is explicit and can never be rendered as PASS.
const incompleteReport = formatReport({
  profile: "test target",
  mode: "direct",
  warnings: ["Skipped stuck-pkg: readdir timed out"],
  results: [{ dep: "stuck-pkg", findings: [], skipReason: "scanTimeout", skipDetail: "readdir timed out" }]
}, { color: false });
assert.match(incompleteReport, /Skipped stuck-pkg/);
assert.match(incompleteReport, /Result: INCOMPLETE/);
assert.ok(!incompleteReport.includes("Result: PASS"), "a timed-out dependency must never silently report PASS");

console.log(`✓ all profile tests passed (${assertionCount} assertions)`);
