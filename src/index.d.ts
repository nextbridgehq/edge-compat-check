export interface Finding {
  type: "module" | "syntax";
  name: string;
  reason: string;
  suggest: string;
}

export interface DependencyResult {
  dep: string;
  version?: string;
  location?: string;
  findings: Finding[];
  hitLimit?: boolean;
  skipReason?: "notInstalled" | "unresolvedLayout" | "workspaceSkipped" | "boundaryViolation" | "scanTimeout" | "scanError";
  skipDetail?: string;
}

export interface ScanResult {
  profile: string;
  mode: "direct" | "deep" | "direct-no-lockfile";
  results: DependencyResult[];
  warnings: string[];
}

export interface ScanProjectOptions {
  profile?: string;
  deep?: boolean;
  includeDev?: boolean;
  filesPerDep?: number;
  ignore?: Set<string>;
  boundary?: string;
  fsTimeoutMs?: number;
  onProgress?: (depName: string, done: number, total: number) => void;
}

export interface Profile {
  label: string;
  unsafeModules: Set<string>;
  requireNodePrefix?: boolean;
  flagRequire: boolean;
  flagEval: boolean;
}

export function scanProject(projectDir: string, opts?: ScanProjectOptions): Promise<ScanResult>;
export function formatReport(scan: ScanResult, opts?: { showSuggestions?: boolean; color?: boolean }): string;
export function toJSON(scan: ScanResult): string;

export const PROFILES: Record<string, Profile>;
export const NODE_CORE_MODULES: string[];
