# Build and validation status

Date: 2026-12-25

## Fresh package composition

This package was rebuilt from the original `ple-engineering-harness.zip`, then overlaid with every project file from `ple-snapshot-compliance-overlay.zip`. The overlay intentionally leaves the original `package.json`, `submission.yaml`, `.env.example`, and `.gitignore` in place.

The fresh merge also fixes a timestamp compatibility defect in `src/workspace/discovery.js`: the compliance snapshot stores GNU `stat` modification times as strings to preserve nanosecond changes, while discovery now parses those strings safely for revision sorting and display. Numeric Unix-second timestamps remain supported for backwards compatibility.

The complete original test files are preserved. Three new regression tests cover GNU timestamp parsing, numeric timestamp compatibility, and revision sorting using the string timestamp format.

## Checks run in the packaging environment

Environment: Node.js 22.16.0, npm 10.9.2.

- JavaScript syntax: passed for all 26 JavaScript files.
- JavaScript syntax: passed for all 26 JavaScript files.
- Full included unit suite: 32 passed, 0 failed.
- Local smoke test: passed. It verifies local modules only; it does not connect to PLE or generate benchmark artifacts.
- Live workspace snapshot check: passed for a regular file, symlink, filename containing tabs/newlines, timestamp-only modification detection, and repeated scans without creating a workspace backup.

The dependency manifest is unchanged from the original ZIP. The packaging environment could not resolve npm/CDN hosts, so a fresh dependency installation and full server startup were not verified here. In this conversation, `npm install --allow-remote=root` succeeded in the user's Termux environment for this same manifest, adding 48 packages. The original ZIP did not contain a `package-lock.json`; this fresh ZIP does not invent one. Run `npm install --allow-remote=root` after extraction, then retain and commit the generated `package-lock.json` for reproducible builds.

## Not yet verified

- Full parser-dependent test suite and local smoke test in this packaging environment.
- Official PLE `kit validate` / `kit check`, Docker image build, model connectivity, evaluator smoke/MCP/cancel checks.
- Public development-set execution and generated `artifacts/`.

No `artifacts/` folder is fabricated or included. The official PLE runner must generate real artifacts from the permitted public development set. A local syntax or unit-test pass is not evidence of benchmark performance or submission readiness.


## Current repository validation (2026-12-25)

The earlier packaging-environment results above are retained as historical records. The repository has since been updated and validated in the user's Termux environment.

- Production dependencies: `npm ls --omit=dev --depth=0` resolved all 10 dependencies.
- Lockfile: `package-lock.json` is present (version 3); `submission.yaml` uses `npm ci --omit=dev --no-audit --no-fund`.
- Full local test suite: 148 passed, 0 failed.
- Syntax check: passed for 34 JavaScript files.
- Local smoke test: passed; it does not connect to PLE or generate benchmark artifacts.
- Parser checks: IFC package-root import/WASM initialization and OCCT WASM initialization passed in Termux. A regression test covers the IFC package export-path fix.
- Folder audit: no source files larger than 5 MB; no project symlinks outside `node_modules/`; no CRLF line endings found by a Node.js byte scan.

## Still unverified

- Clean install and startup under the official Linux/amd64 Node.js 22 environment.
- Official PLE `kit validate`, `kit check`, Docker build, Google model connectivity, evaluator smoke/MCP/cancellation checks.
- Public development-set execution and genuine `artifacts/` generation.

These local results do not establish official evaluator compatibility or benchmark performance. Run the official PLE kit and public evaluator before claiming submission readiness.
