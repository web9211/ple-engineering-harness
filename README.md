# PLE Engineering Harness

A Node.js 22+ harness for Physical-Engineering's Last Exam (PLE), built from the architecture notes supplied for this project. It is designed to turn the evaluator's task workspace into a controlled engineering workflow: discover first, protect the baseline, plan exact deliverables, use task-local tools, independently check what can be checked, and release the final WebSocket message only after the bounded exit gate.

## Architecture included

- **Workspace discovery:** inventories files, extracts supported formats, records obvious revision candidates, without reusing cross-task memory.
- **Baseline protection:** records a SHA-256/size/mtime/symlink metadata map in memory before agent edits. It does not archive or retain copies of task files. The guard detects unauthorized creates, edits, and deletions; because it keeps no content backup, it reports them and requires correction rather than claiming automatic rollback.
- **One unified agent:** OpenRouter primary and Groq fallback for local development, with evaluator-injected model endpoint only in official mode. Provider fallback does not split tasks into different agents.
- **Task-local MCP:** performs Streamable HTTP initialization, session/version reuse, paginated tool discovery, schema-budgeted tool selection, and `tools/call` through the evaluator's allowed HTTP bridge.
- **Readable engineering inputs:** PDF, XLS/XLSX, DOCX, DXF, IFC, STEP/IGES, text/JSON/YAML/CSV/TSV, and optional image OCR. OCR is off by default.
- **Five-pass exit gate:** file/schema integrity; syntax/formula/error scan plus revision refresh; supported physics back-calculation; on-disk deliverable and revision review; final hard-check sign-off.
- **Fail-honest completion:** `VERIFICATION_PASSED: ALL_CHECKS_CLEAR` is reserved for clear hard checks and a PASS review. An unresolved check never becomes a pass because the pass limit was reached.

## What this ZIP contains—and what it does not

This is the complete harness source package, setup documentation, and local test suite. It deliberately does **not** include a fabricated `artifacts/` folder. PLE's official `eval/run.py` must run the harness on the 29 public development tasks to produce genuine artifacts. PLE's kit separately validates the harness, model connectivity, smoke task, MCP task, and artifact layout. See the official [PLE repository](https://github.com/google-research/ple), [Node.js protocol sample](https://github.com/google-research/ple/tree/main/sample_submissions/node-protocol), [protocol specification](https://github.com/google-research/ple/blob/main/docs/protocol.md), [submission kit](https://github.com/google-research/ple/blob/main/kit/README.md), and [dev-set evaluation guide](https://github.com/google-research/ple/blob/main/eval/README.md).

## Runtime and submission configuration

- Node.js 22 or newer.
- `submission.yaml` declares `google-cloud/gpt-oss-120b`, which is in the current Google-sponsored model list. Check the [live PLE model list](https://github.com/google-research/ple/blob/main/docs/models.md) again immediately before submitting because the list can change.
- Official mode reads `MODEL_BASE_URL` and `MODEL_API_KEY` (or their `OPENAI_*` aliases) injected by PLE. If either official variable is supplied without its pair, the harness fails closed instead of silently falling back to a personal key.
- Local mode uses `OPENROUTER_API_KEY` as primary and `GROQ_API_KEY` as fallback. The OpenRouter free route can be rate-limited or unavailable; Groq usage may have account limits or costs. Provider availability is not guaranteed.
- No real API key belongs in this repository or the ZIP. Use `.env` locally; it is ignored by Git.

## Install and local checks

```bash
npm install
npm run check
npm test
npm run test:smoke
```

For local model experiments, create `.env` from `.env.example`, add a key, and start the server:

```bash
cp .env.example .env
# Edit .env and add a local-only provider key.
node --env-file-if-exists=.env serve.mjs
```

Running `node --env-file-if-exists=.env serve.mjs` starts the WebSocket server. It does not run PLE's 29-task benchmark.

## Official PLE development workflow

From a separate clone of the official `google-research/ple` repository, follow its current setup and data access instructions. The published dev set is gated; accept its dataset terms and obtain the permitted Hugging Face read access. The official runner currently documents Docker, `uv`, and Harbor 0.20.0 with `websockets` as prerequisites.

Typical commands, run from the PLE repository root:

```bash
uv tool install harbor==0.20.0 --with websockets
uv run python -m kit validate ../ple-engineering-harness
uv run python -m kit check ../ple-engineering-harness
uv run python eval/run.py ../ple-engineering-harness
uv run python -m kit artifacts ../ple-engineering-harness
uv run python -m kit check ../ple-engineering-harness
```

`eval/run.py` exports `artifacts/` from actual runs. `kit check` needs a local Docker daemon; the current kit docs state that a remote `DOCKER_HOST` is not supported. A working `npm test` is not proof that the 29 PLE tasks pass.

## Five-pass exit gate semantics

1. **Snapshot & file/schema integrity:** verifies the baseline guard, planned change allowlist, required outputs, and non-empty deliverables.
2. **Syntax, formula & revision scan:** inspects error tokens and workbook error cells, and re-reads likely revision/errata files from disk.
3. **Physics & design gate:** recomputes supported calculations from source and output file values read from disk. Limits are enforced only when the supporting quote appears in the task or extracted source. An engineering task with explicit numeric constraints but no independent check plan cannot receive a fully verified sign-off.
4. **Latest revision & completeness audit:** a contextual reviewer checks actual deliverables read back from disk against the task and re-read revision evidence. A review dispute is bounded; it is never promoted to a PASS automatically.
5. **Final sign-off:** repeats deterministic checks and releases the success token only if hard checks are clear and the contextual review says PASS. Otherwise the final message is explicit about unresolved verification.

## Independent engineering check plan

When the task supports a numerical check, the agent may submit the engineering-check plan through the harness’s in-memory plan channel. Each check declares its equation, source input selectors, final reported-value selector, units, and task-evidence quote for any limit. Supported equations are:

- `axial_stress`: force divided by area;
- `factor_of_safety`: capacity divided by demand;
- `dc_voltage_drop`: resistive two-wire approximation;
- `three_phase_voltage_drop`: simplified resistive approximation (not a substitute for an impedance/power-factor calculation);
- `flow_rate`: cross-sectional area multiplied by velocity.

CSV/TSV selectors use 1-based row/column numbers or spreadsheet-style column letters. XLS/XLSX selectors use sheet and cell; JSON selectors use JSON Pointer. The reported result must be read from an approved deliverable. The harness does not infer missing inputs or claim unsupported calculations passed.

This independent checker is deliberately narrow. It is not a qualified engineering review, code-compliance certification, finite-element analysis, circuit simulation, or CFD solver.

## Workspace protection policy

The in-memory baseline contains hashes, byte sizes, modification times, and file-vs-symlink type for regular files and symlinks other than `.git` and `node_modules`. The metadata stream is compressed and returned through the protocol; no task-file contents or workspace archive are written to `/tmp`. Symlink destinations and parent paths are rejected for planned file writes. No task-scoped scratch files are written to `/tmp`; the engineering-check plan uses a virtual `write_file` path that stores the parsed plan only in process memory. A filesystem write is allowed only after a path-specific task plan is accepted. Existing reference files stay protected unless the task explicitly authorizes the exact path. The guard is re-run after shell, write, and MCP operations. The dedicated `write_file` tool enforces the plan allowlist. Raw shell execution shares the task workspace, so the guard detects but cannot prevent every shell-side edit; unauthorized changes become hard verification issues. Tool logs contain status/metadata only, never tool-result payloads or task-file excerpts.

## Parser notes

PDF uses `pdf-parse`; spreadsheets use SheetJS; DOCX uses Mammoth; DXF uses `dxf-parser`; IFC uses `web-ifc`; STEP/IGES uses `occt-import-js`; image OCR uses Tesseract.js only when `ENABLE_OCR=1`. Parser failures remain visible to the agent as warnings/previews rather than being silently treated as successful extraction. Large files beyond the evaluator's 10 MB single-read limit need to be inspected through task shell or task MCP tools.

## Known limits

- The LLM reviewer is contextual and may be wrong; it never overrides deterministic hard checks.
- A valid XLSX/IFC/CAD file can still be technically incorrect.
- Spreadsheet formulas are not universally recalculated by this harness; cached values and formula error cells are inspected.
- Only the listed engineering equations are independently recomputed. Other analyses are marked unverified rather than guessed.
- The PLE evaluation environment runs on Linux amd64 with per-task CPU/memory/disk limits. A successful run on an Android phone does not reproduce that container environment.

## Reproducible dependency setup

The repository includes `package-lock.json` (lockfile version 3), while `node_modules/` is excluded. Use the lockfile for clean installs:

```bash
npm ci
```

The official `submission.yaml` install step uses `npm ci --omit=dev --no-audit --no-fund` in the PLE builder container. The lockfile includes the SheetJS CDN tarball dependency; build-time network access is provided by the official kit. The kit build is the authoritative check for the Linux/amd64 packaging environment. Termux-specific npm remote-package settings are local setup details and should not be copied into the submission manifest.
