# AGENTS.md — working agreements for agents in this repo

## Shared work journal (sentinal-ops/journal/)

The estate's shared cognition layer. Contract: `../sentinal-ops/journal/SCHEMA.md`.
Canon law: `~/CascadeProjects/Sentinal-Doctrine/AGENT-CHARTER.md` ("leave a breadcrumb,
not a transcript").

- **End every work session with ONE `handoff` entry** — composed summary of
  what changed, what's pending, what was deliberately not touched:
  `node ../sentinal-ops/tools/journal-append.mjs --author devin --kind handoff --summary "…" --refs "…"`
- `decision` for choices worth remembering; `note` for misc context.
- Machine-enforced by `sentinal-ops/checks/Invoke-DoctrineCheck.ps1`
  (`journal-schema` findings land in ops digest → copilot proactive feed).
- Copilot ingests all streams into `copilot.db.journal_entries` each
  proactive run; dispatch sees the last ~12 entries as context.

## Verify

- `npm test` — node:test suite (tools/contracts/regressions). 12 tests.
- Daemon: `node src/server.ts` → http://127.0.0.1:8890 (`/status`, `/ops/journal`).
- HUD: `console/` Electron shell; it auto-spawns the daemon if down.
  Kill stray env first: `ELECTRON_RUN_AS_NODE` must be unset or electron
  exits silently.
- Proactivation without daemon: Task Scheduler `SentinalCopilot-Proactive`
  runs `src/proactive_once.ts` hourly (findings → copilot.db).

## Conventions

- Type-stripped TS runs directly on Node 24 — no build step.
- `data/copilot.db` is local truth (WAL); never commit it.
- sentinal-ops registry/atlas are read via `loadEntityPaths()` /
  `latest.json` — ingest, don't couple.
