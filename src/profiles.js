// Edge-runtime compatibility profiles.
//
// Different "edge" targets support very different subsets of Node.js APIs, so a
// single global unsafe-list produces false positives. This module models each
// target as a profile.
//
// Sources (verified June 2026):
//  - Vercel Edge Runtime available APIs: https://vercel.com/docs/functions/runtimes/edge
//    => Supports a small documented set of Node.js compatibility modules.
//  - Cloudflare Workers Node.js compatibility:
//    https://developers.cloudflare.com/workers/runtime-apis/nodejs/
//    => With `nodejs_compat`, many node: modules are supported (crypto, buffer,
//       stream, process, fs (virtual), http/https, child_process (stub), etc.),
//       several gated behind a compatibility date.
//
// NOTE: This list will drift as runtimes evolve. Treat it as a fast pre-flight
// signal, and keep it updated against the linked docs.

// Full set of Node.js core modules we recognize (bare names; `node:` stripped).
export const NODE_CORE_MODULES = [
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console",
  "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain",
  "events", "fs", "fs/promises", "http", "http2", "https", "inspector",
  "module", "net", "os", "path", "perf_hooks", "process", "punycode",
  "querystring", "readline", "repl", "stream", "string_decoder", "sys",
  "timers", "tls", "trace_events", "tty", "url", "util", "v8", "vm",
  "wasi", "worker_threads", "zlib",
];

const VERCEL_SUPPORTED_MODULES = new Set([
  "assert", "async_hooks", "buffer", "events", "util",
]);

// Generic suggestions per module (used when a profile flags it).
const SUGGEST = {
  fs: "Read data at build time, or fetch from object storage (S3/R2) via fetch().",
  "fs/promises": "Read data at build time, or fetch from object storage via fetch().",
  child_process: "Move process-spawning work to a Node serverless function.",
  net: "Use fetch() against an HTTP endpoint instead of raw TCP sockets.",
  tls: "Use fetch() (HTTPS) instead of raw TLS sockets.",
  dgram: "UDP is unavailable; move to a Node runtime.",
  dns: "Resolve via fetch() to an HTTP DNS API, or move to Node.",
  http: "Use the global fetch() / Request / Response Web APIs.",
  https: "Use the global fetch() / Request / Response Web APIs.",
  http2: "Use the global fetch() Web API.",
  crypto: "Use the Web Crypto API (globalThis.crypto / crypto.subtle).",
  worker_threads: "Move CPU-heavy work to a Node serverless function.",
  cluster: "Not applicable at the edge; remove or guard behind a runtime check.",
  vm: "Avoid dynamic code execution at the edge.",
  perf_hooks: "Use the Web Performance API (performance.now()).",
  os: "OS-level info is unavailable; remove or guard.",
  default: "Not supported on this target; move to a Node runtime or find a Web-API equivalent.",
};

function suggestionFor(mod) {
  return SUGGEST[mod] || SUGGEST.default;
}

// Profiles: each defines which node core modules are UNSAFE on that target.
export const PROFILES = {
  // Vercel Edge Runtime (Middleware): V8 with a small Node compatibility set.
  "vercel-edge": {
    label: "Vercel Edge Runtime (Middleware)",
    unsafeModules: new Set(NODE_CORE_MODULES.filter((mod) => !VERCEL_SUPPORTED_MODULES.has(mod))),
    // Compatible modules still have to be loaded with ESM import syntax.
    flagRequire: true,
    flagEval: true,
  },

  // Cloudflare Workers with nodejs_compat (recent compatibility date).
  // Many node: modules are supported; only a few remain genuinely unsupported.
  "cloudflare-workers": {
    label: "Cloudflare Workers (nodejs_compat, recent compat date)",
    unsafeModules: new Set([
      // Still not meaningfully supported on Workers as of mid-2026:
      "dgram",          // UDP
      "cluster",        // process clustering
      "worker_threads", // OS threads
      "trace_events",
      "inspector",
      "wasi",
      "v8",
    ]),
    flagRequire: false, // ESM still required, but require shimmed in many setups
    flagEval: true,     // dynamic eval still disallowed
  },

  // Netlify Edge Functions run on Deno. Node built-in modules are supported
  // *when imported with the `node:` prefix* via Deno's Node-compat layer, and
  // npm support is in beta. The main genuine gaps are OS-level / threading
  // modules and a persistent filesystem. `requireNodePrefix` separately flags
  // bare built-in specifiers while allowing supported `node:` imports.
  // Verified: https://docs.netlify.com/build/edge-functions/api/
  "netlify-edge": {
    label: "Netlify Edge Functions (Deno runtime)",
    unsafeModules: new Set([
      "child_process", // no subprocess spawning on Deno Deploy
      "cluster",
      "worker_threads",
      "dgram",         // UDP
      "net",           // raw TCP
      "tls",           // raw TLS
      "v8",
      "inspector",
      "trace_events",
      "wasi",
      "repl",
    ]),
    requireNodePrefix: true,
    flagRequire: true, // Deno edge requires ES modules / node: prefix
    flagEval: true,
  },

  // Fastly Compute compiles JS to WebAssembly via @fastly/js-compute. The
  // runtime is WinterTC / Minimum Common Web APIs compliant and does NOT
  // provide Node.js built-in modules; only WinterTC-compatible npm modules
  // (those that don't rely on platform bindings) work. Effectively no Node core.
  // Verified: https://www.fastly.com/documentation/guides/compute/developer-guides/javascript/
  "fastly-compute": {
    label: "Fastly Compute (WASM / js-compute-runtime)",
    unsafeModules: new Set(NODE_CORE_MODULES),
    flagRequire: true,
    flagEval: true,
  },

  // Strictest interpretation: WinterCG-minimal, assume nothing Node.
  "strict": {
    label: "Strict / WinterCG-minimal (assume no Node APIs)",
    unsafeModules: new Set(NODE_CORE_MODULES),
    flagRequire: true,
    flagEval: true,
  },
};

// Platforms intentionally NOT modeled as Node-API-restriction profiles.
// AWS Lambda@Edge runs a FULL Node.js runtime (up to nodejs24.x), so Node core
// modules (fs, crypto, child_process, etc.) all work. Its real constraints are
// deployment-level: a 1 MB (viewer) / ~50 MB (origin) package size limit, no
// environment variables, no Lambda layers, and short timeouts. An import-based
// scanner cannot meaningfully validate those, so flagging Node imports here
// would produce false positives. A separate "deployment limits" checker would
// be the right tool. Documented so users aren't surprised by the omission.
export const OUT_OF_SCOPE = {
  "aws-lambda-edge":
    "AWS Lambda@Edge runs full Node.js — Node core APIs are supported. Its real limits (1MB package size, no env vars, no layers, short timeouts) aren't import-detectable, so this tool intentionally does not provide a profile for it.",
};

export const DEFAULT_PROFILE = "vercel-edge";

export function getProfile(name) {
  const p = PROFILES[name];
  if (!p) {
    if (OUT_OF_SCOPE[name]) {
      throw new Error(OUT_OF_SCOPE[name]);
    }
    const valid = Object.keys(PROFILES).join(", ");
    throw new Error(`Unknown profile "${name}". Valid profiles: ${valid}`);
  }
  return p;
}

export function moduleReason(profile, mod, opts = {}) {
  if (opts.requireCall && profile.flagRequire) {
    return `require() is not supported on ${profile.label}; use an ES module import.`;
  }
  if (profile.requireNodePrefix && !opts.nodePrefixed) {
    return `"${mod}" must use the "node:" prefix on ${profile.label}.`;
  }
  return `"${mod}" is not supported on ${profile.label}.`;
}

export function moduleSuggestion(mod) {
  return suggestionFor(mod);
}

export function normalizeModuleName(name) {
  // strip node: prefix, and reduce subpaths like "fs/promises" stays, but
  // "stream/web" -> "stream"
  let n = name.startsWith("node:") ? name.slice(5) : name;
  if (n === "fs/promises") return n; // keep this distinct
  const slash = n.indexOf("/");
  if (slash !== -1) n = n.slice(0, slash);
  return n;
}
