import { readFileSync } from "node:fs";

const C = {
  reset: "\x1b[0m", red: "\x1b[31m", yellow: "\x1b[33m", green: "\x1b[32m",
  gray: "\x1b[90m", bold: "\x1b[1m", cyan: "\x1b[36m",
};
function paint(s, color, useColor) { return useColor ? color + s + C.reset : s; }
function dependencyLabel(result) {
  const version = result.version ? `@${result.version}` : "";
  const location = result.location ? ` (${result.location})` : "";
  return `${result.dep}${version}${location}`;
}

let _version;
export function getVersion() {
  if (!_version) {
    try {
      const pkgStr = readFileSync(new URL("../package.json", import.meta.url), "utf8");
      _version = JSON.parse(pkgStr).version;
    } catch {
      _version = "unknown";
    }
  }
  return _version;
}

const SKIP_REASON_LABELS = {
  notInstalled: "not in node_modules",
  unresolvedLayout: "layout not recognized (deep scan)",
  workspaceSkipped: "workspace/link reference not found",
  boundaryViolation: "symlink escapes project/workspace boundary",
  scanTimeout: "filesystem operation timed out",
  scanError: "scan failed",
};

export function formatReport(scan, opts = {}) {
  const { profile, mode, results, warnings } = scan;
  const showSuggestions = opts.showSuggestions ?? true;
  const useColor = opts.color ?? true;
  const lines = [];

  const flagged = results.filter((r) => r.findings.length > 0 || r.hitLimit);
  const flaggedErrors = results.filter((r) => r.findings.length > 0);
  const skipped = results.filter((r) => r.skipReason);
  const installedCount = results.length - skipped.length;

  const modeLabel = mode === "deep" ? "deep (transitive)"
    : mode === "direct-no-lockfile" ? "direct (no lockfile found)"
    : "direct";

  lines.push("");
  lines.push(paint(`edge-compat-check v${getVersion()}`, C.bold, useColor) +
    paint(`  ·  ${installedCount} deps  ·  ${modeLabel}`, C.gray, useColor));
  lines.push(paint(`target: ${profile}`, C.gray, useColor));
  lines.push("");

  if (warnings && warnings.length > 0) {
    for (const w of warnings) {
      lines.push(paint(`⚠ ${w}`, C.yellow, useColor));
    }
    lines.push("");
  }

  if (flagged.length === 0) {
    lines.push(paint("✓ No incompatible APIs found for this target.", C.green, useColor));
  } else {
    for (const r of flagged) {
      const icon = r.findings.length > 0 ? "✗" : "⚠️";
      const color = r.findings.length > 0 ? C.red : C.yellow;
      lines.push(paint(`${icon} ${dependencyLabel(r)}`, color, useColor));
      if (r.hitLimit) {
        lines.push("    " + paint("[Warning] Exceeded the 80 file limit. Some files were not scanned.", C.yellow, useColor));
      }
      for (const f of r.findings) {
        const label = f.type === "module" ? `imports "${f.name}"`
          : f.type === "syntax" ? `uses ${f.name}` : `uses ${f.name}`;
        lines.push("    " + paint(label, C.yellow, useColor));
        lines.push("      " + paint(f.reason, C.gray, useColor));
        if (showSuggestions) lines.push("      " + paint("→ " + f.suggest, C.cyan, useColor));
      }
      lines.push("");
    }
  }

  if (skipped.length > 0) {
    const byReason = new Map();
    for (const r of skipped) byReason.set(r.skipReason, (byReason.get(r.skipReason) || 0) + 1);
    lines.push(paint(`! ${skipped.length} dep(s) skipped:`, C.gray, useColor));
    for (const [reason, count] of byReason) {
      lines.push(paint(`    ${count} ${SKIP_REASON_LABELS[reason] || reason}`, C.gray, useColor));
    }
    for (const r of skipped.filter((item) => item.skipDetail)) {
      lines.push(paint(`    - ${dependencyLabel(r)}: ${r.skipDetail}`, C.gray, useColor));
    }
    lines.push("");
  }

  const hitLimitOnly = flagged.filter(r => r.hitLimit && r.findings.length === 0);
  if (hitLimitOnly.length > 0) {
    lines.push(paint(`⚠ ${hitLimitOnly.length} dep(s) hit the file scan limit (results may be incomplete)`, C.yellow, useColor));
  }

  const summary = flaggedErrors.length === 0
    ? skipped.length > 0
      ? paint(`Result: INCOMPLETE (${skipped.length} dep(s) skipped)`, C.yellow, useColor)
      : paint("Result: PASS", C.green, useColor)
    : paint(`Result: ${flaggedErrors.length} dep(s) may break on ${profile}`, C.red, useColor);
  lines.push(summary);
  lines.push("");
  return lines.join("\n");
}

export function toJSON(scan) {
  const { profile, mode, results, warnings } = scan;
  return JSON.stringify({
    version: getVersion(),
    timestamp: new Date().toISOString(),
    target: profile,
    mode,
    warnings: warnings || [],
    totalDeps: results.length,
    scanned: results.length - results.filter((r) => r.skipReason).length,
    flagged: results.filter((r) => r.findings.length > 0 || r.hitLimit).map((r) => ({
      dependency: r.dep,
      ...(r.version ? { version: r.version } : {}),
      ...(r.location ? { location: r.location } : {}),
      hitLimit: r.hitLimit,
      findings: r.findings.map((f) => ({
        type: f.type, name: f.name, reason: f.reason, suggestion: f.suggest,
      })),
    })),
    skipped: results.filter((r) => r.skipReason).map((r) => ({
      dependency: r.dep,
      ...(r.version ? { version: r.version } : {}),
      ...(r.location ? { location: r.location } : {}),
      reason: r.skipReason,
      ...(r.skipDetail ? { detail: r.skipDetail } : {})
    })),
  }, null, 2);
}
