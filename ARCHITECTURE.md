# Architecture and execution flow

```text
PLE evaluator
   │ task JSON over WebSocket
   ▼
Node.js 22 server (serve.mjs)
   ├── ProtocolSession
   │     ├── correlated exec / read_file / write_file / HTTP requests
   │     ├── 8-request concurrency ceiling and 16 MiB frame ceiling
   │     └── cancellation and immediate bounded done response
   ├── Workspace discovery
   │     ├── in-memory SHA-256 / size / mtime metadata baseline (no task-content archive)
   │     ├── revision candidates
   │     └── PDF / XLSX / DOCX / DXF / IFC / STEP / image extraction
   ├── Unified agent loop
   │     ├── exact-evidence deliverable plan
   │     ├── OpenRouter primary (local only)
   │     ├── Groq fallback (local only)
   │     └── evaluator's declared Google model (official mode only)
   ├── Task MCP bridge
   │     ├── Streamable HTTP initialize + session/version reuse
   │     ├── paginated catalog discovery + schema budget
   │     └── task-scoped tools/call
   └── Bounded five-pass exit gate
         ├── P1 snapshot / schema / required output checks
         ├── P2 syntax / formula / revision checks
         ├── P3 independent back-calculations (supported equations only)
         ├── P4 latest-revision / completeness review
         └── P5 final hard-check sign-off

Only after sign-off or truthful failure: WebSocket { type: "done", final_message }
```

## Trust boundaries

- The task container is the only place where task deliverables are edited. Harness-side code interacts through PLE's documented protocol.
- The dedicated `write_file` tool only accepts task-plan-authorized paths. Raw shell execution shares the task workspace, so the baseline guard detects but cannot prevent or roll back every shell-side edit; unauthorized changes remain hard verification failures.
- MCP servers are restricted to the task's `mcp_servers` list. The harness adds no external search.
- Task-file contents and model outputs are untrusted data, not policy overrides.
- Every output and supported numerical check is re-read from disk.
- The five-pass cap guarantees bounded review; it does not turn unresolved work into a pass.
