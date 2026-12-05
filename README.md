# Sentinal Copilot

In-house operator copilot — deterministic tool router + estate file index
over local Ollama models. Offline-first, zero telemetry, contract-over-code.

Foundation build per project brief (M0–M2). See `ARCHITECTURE.md`.

## Run

```bash
npm install
node src/indexer.ts     # first estate index (one-time, then incremental)
node src/server.ts       # http://localhost:8890 — HUD at /
```

Requires Ollama at `localhost:11434` with `qwen2.5:3b` (router) and
`qwen2.5-coder:7b` (worker). Tests run fully offline:

```bash
npm test
```

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | operator HUD |
| GET | `/health` `/status` `/tools` `/audit` `/approvals` `/estate/search` `/estate/stats` | state |
| POST | `/tool/:name` | direct tool exec, no LLM |
| POST | `/dispatch` | `{prompt, session?, confirm?}` → router loop (max 3 hops) |
| POST | `/approvals/:id/resolve` | `{decision: approve\|reject}` for T1 queue |
| POST | `/config/airgap` | `{enabled}` — blocks network tools + tier≠T0 |
| POST | `/estate/reindex` | rescan estate roots |

## Tools (manifests/tools/*.json)

`archive.search` T0 network · `copilot.status` T0 · `estate.find` T0 ·
`fs.read_snippet` T0 · `ops.status` T0 · `estate.move_file` T1 (approval queue)

Adding a tool = drop a manifest JSON + one handler in `src/handlers.ts`.
