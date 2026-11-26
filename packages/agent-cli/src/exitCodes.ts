/**
 * Deterministic CLI exit codes.
 * Spec: local-agent-tool-architecture.md §3.2
 *
 * 0  — Verified
 * 2  — SoundnessLimited
 * 10 — IncompleteOrRefuted
 * 11 — InputOrExtractionError
 * 12 — SecurityOrPolicyViolation
 */

export { ExitCode, exitCodeForStatus } from "@lean-verify/core";
