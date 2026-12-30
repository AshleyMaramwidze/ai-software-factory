// Type declarations for scripts/ci/test-evidence.mjs (job 116), so strict TypeScript tests
// can import the plain ESM script without changing tsconfig.json.

export interface AllowlistEntry {
  file: string;
  test: string;
  reason: string;
  approvedBy: string;
}

export interface EvidenceTest {
  file: string;
  test: string;
  status: string;
}

export interface Evidence {
  sha: string | null;
  ref: string | null;
  eventName: string | null;
  runId: string | null;
  runAttempt: string | null;
  prHeadSha: string | null;
  requireDatabaseTests: boolean;
  totals: { files: number; tests: number; passed: number; failed: number; skipped: number; todo: number };
  databaseSuites: { expected: number; ran: number; missing: string[] };
  skippedTests: EvidenceTest[];
  allowlistedSkips: EvidenceTest[];
  result: "PASS" | "FAIL";
  reasons: string[];
}

export interface EvaluateEvidenceInput {
  /** Parsed Vitest JSON report, its raw text, or null/undefined when the file is missing. */
  report: unknown;
  env?: Readonly<Record<string, string | undefined>>;
  headSha: string | null | undefined;
  integrationFiles?: readonly string[];
  allowlist?: unknown;
  /** Parsed GitHub event payload (GITHUB_EVENT_PATH), used for prHeadSha. */
  event?: unknown;
  /** Repository root, stripped from the report's absolute file names. */
  rootDir?: string | null;
}

export const INTEGRATION_PATHSPEC: string;
export function listIntegrationFiles(cwd?: string): string[];
export function evaluateEvidence(input: EvaluateEvidenceInput): Evidence;
