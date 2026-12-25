# PLE compliance merge notes

This is a complete merged source tree, not an overlay that must be applied to another directory.

## Source archives used

- `ple-engineering-harness.zip` supplies the full project structure, original test suite, configuration, `submission.yaml`, and runtime source.
- `ple-snapshot-compliance-overlay.zip` replaces the workspace snapshot, discovery, agent, protocol, MCP, parser, verification, test, server, smoke-test, and documentation files with the compliance-oriented versions. The original `package.json`, `submission.yaml`, `.env.example`, and `.gitignore` are retained as intended by the overlay's own notes.

## Task-content handling

The old implementation created a task-workspace tar archive under `/tmp` and restored files from that archive. The merged implementation removes that disk archive and automatic rollback. It keeps a metadata baseline in process memory (paths, hashes, sizes, modification times, and file/symlink kind). It can detect unauthorized changes, but cannot reconstruct original bytes; such changes remain unverified unless an authoritative untouched source is available.

The engineering-check plan is accepted through a virtual `/tmp/ple-engineering-checks.json` path but stored only in process memory. It does not create a filesystem file. The agent prompt prohibits task-scoped scratch files and copying task contents into logs or other paths. Tool logs are limited to status, counts, names, and error types rather than tool-result content.

This follows the published PLE instruction not to log or retain copies of task content, including hidden test tasks. It is a design alignment, not a legal certification or a guarantee against arbitrary shell commands issued by an agent. Raw shell execution shares the task workspace; the post-operation guard detects unauthorized workspace changes but cannot prevent every possible shell-side action or restore original contents.

## Fresh-build correction

The overlay records `stat -c '%y'` modification times as strings to preserve sub-second changes. The previous discovery implementation treated those strings as Unix-second numbers, which could cause an invalid date conversion and incorrect revision ordering. The fresh merged project adds `mtimeToEpochMs()` and regression tests for the timestamp string and timestamp ordering.

## Verification limits

See `BUILD_STATUS.md` for checks actually run in the packaging environment. The full parser-dependent test suite, official PLE kit, Docker/Harbor run, model-backed task execution, and public dev-set artifact generation have not been verified here.

Official policy and kit guidance: https://ple-bench.com/competition/agents and https://github.com/google-research/ple/blob/main/kit/README.md
