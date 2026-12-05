---
name: verify
title: 独立验收
description: Independently verify a completed change against requirements, actual git diffs, tests, builds, and real runtime behavior, strictly separating passed, failed, not-verified, and environment-limited checks.
metadata:
  short-description: Independently verify diffs, tests, builds, and runtime flows
---

# Verify

Perform an independent, evidence-driven acceptance check before declaring work complete.
Never accept an implementing agent's self-report as final proof. Never claim a check passed
unless you executed it directly and observed a zero exit code and passing output.

## Verification Checklist

Work through each applicable layer in order:

1. **Requirements & Scope Audit**
   - Re-read the original task requirements, constraints, and file boundaries.
   - Inspect `git status -sb` and the exact diff (`git diff` / `git diff <base>..HEAD`).
   - Confirm no unintended files, destructive deletions, placeholder stubs, or debug artifacts slipped in.
2. **Real Call-Chain & Boundary Inspection**
   - Trace each claimed fix end-to-end (entrypoint -> implementation -> consumer/caller -> error path).
   - Check cross-layer contracts (HTTP routes, status codes, query/body schemas, IPC/WS payloads, parameter bounds, null/empty states, offline/fallback behavior).
3. **Static Checks & Compilation**
   - Run the project's type checks, linters, schema validators, and production builds (for example `tsc --noEmit`, `npm run build`, `ruff`, bundle/UI budgets).
4. **Automated Tests & Regression Coverage**
   - Run targeted unit/integration test suites covering every changed module and its callers.
   - Verify that new regression tests genuinely fail without the fix and assert real behavior rather than mocked tautologies.
5. **Real Runtime Probes**
   - Execute representative CLI commands, scripts, API handlers, or UI flows against realistic inputs (including boundary and failure inputs) in an isolated temporary directory when appropriate.

## Evidence Standard

For every check, record:

- **Exact command executed** (single reproducible command line)
- **Exit code** and **concrete summary** (pass/fail counts, key metrics, or error output)
- **Classification** using strictly one of four labels:
  - `PASSED`: Executed directly after the final edit and succeeded cleanly.
  - `FAILED`: Executed directly and failed (include exact `file:line`, error message, and minimal repro).
  - `NOT VERIFIED`: Not executed; state why and what risk remains.
  - `ENVIRONMENT LIMITATION`: Blocked by missing credentials, network isolation, hardware/OS constraints, or unavailable external services; never relabel this as `PASSED`.

## Output Format

1. **Verdict**: `PASS`, `FAIL`, or `PARTIAL (with explicit unverified items)`.
2. **Executed Checks**: Compact list/table with check name, command, status, and observed result.
3. **Blocking Findings** (if any): Ordered by severity with `file:line`, reproduction, and expected vs actual behavior.
4. **Unverified / Environment Limitations**: Explicit list of anything not run and residual risk.
