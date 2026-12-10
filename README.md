# Sentinal Copilot

In-house operator copilot — deterministic tool router + estate file index
over local Ollama models. Offline-first, zero telemetry, contract-over-code.

Natural-language tasking and synthesis across the Sentinal estate: file
index (FTS5 + embeddings), sentinal-ops registry/atlas, GitHub repos,
proposals, approvals, conversation memory, and the shared work journal.
See `ARCHITECTURE.md` for the layer model.

## Run

```powershell
scripts\Start-Copilot.ps1   # daemon (if down) + Electron console, env-safe
# or manually:
node src/server.ts          # http://localhost:8890 — HUD at /
cd console; npm start       # Electron shell (auto-spawns daemon if down)
```

Requires Ollama at `localhost:11434` with `qwen2.5:3b` (router),
`qwen2.5-coder:7b` (worker/prose), `nomic-embed-text` (embeddings).

Background watchers (no daemon needed):
- Task Scheduler `SentinalCopilot-Proactive` — hourly `src/proactive_once.ts`
  (drift/github/ops findings → copilot.db, hygiene staging, journal ingest,
  auto reindex when stale). Register via `scripts\Register-ProactiveTask.ps1`.

Tests run fully offline:

```bash
npm test
```

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/` | operator HUD |
| GET | `/health` `/status` `/tools` `/audit` `/approvals` | state |
| GET | `/conversations` `/conversations/:id/messages` | session memory |
| GET | `/ops/summary` `/ops/entities` `/ops/lens` | sentinal-ops views |
| GET | `/ops/journal?limit=N` | shared work journal (harry/devin/copilot) |
| GET | `/ops/proactive` | findings feed |
| POST | `/ops/proactive/run` | force a proactive check |
| POST | `/tool/:name` | direct tool exec, no LLM |
| POST | `/dispatch` | `{prompt, session?, confirm?, task?}` → router loop (max 3 hops) |

**Task mode** — prefix a prompt with `/task ` (or pass `task:true`): the
7B worker becomes the router, hop budget rises to `task_hops` (8), the
tool manifest is keyword-filtered to the goal, and a loop guard blocks
repeated identical calls. Same T1/T2 approval gates per hop — planning
adds reach, not privilege. Example: `/task find old logs under
CascadeProjects and summarize sizes by folder`.
| POST | `/stt` | Whisper transcription (16kHz mono WAV) |
| POST | `/approvals/:id/resolve` | `{decision: approve\|reject}` for T1 queue |
| POST | `/config/airgap` | `{enabled}` — blocks network tools + tier≠T0 |
| POST | `/estate/reindex` | rescan estate roots |

## Tools (manifests/tools/*.json)

`archive.search` T0 net · `atlas.stats` T0 · `copilot.status` T0 ·
`estate.coverage` T0 · `estate.drift` T0 · `estate.find` T0 ·
`estate.move_file` T1 (approval queue) · `estate.semantic` T0 ·
`fs.read_snippet` T0 · `github.repos` T0 · `memory.recall` T0 ·
`ops.digest` T0 · `ops.entities` T0 · `ops.status` T0 ·
`copilot.usage` T0 · `ops/usage` stats endpoint

Adding a tool = drop a manifest JSON + one handler in `src/handlers.ts`.

## Memory layers

- **Session memory** — `messages` table, last 8 turns replayed to router.
- **Journal** — `sentinal-ops/journal/` append-only JSONL (contract in
  `journal/SCHEMA.md`); ingested into `journal_entries` + FTS5 +
  embeddings each proactive run. `memory.recall` does RRF fusion over it.
- **Findings** — `proactive_findings`, deduped by signature.
