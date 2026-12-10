# Sentinal Copilot — Architecture

In-house operator copilot for the Sentinal estate. Natural-language
tasking and synthesis over existing deterministic tools, running entirely
on local open-weight models. **No custom training — models are swappable
runtime components; the value lives in the contracts and seams.**

Reference architecture: `Ambidiosidad/jarvis` (Apache-2.0) — service
decomposition and memory concepts adopted, code not. Built in-house to
the project brief.

## Doctrine

1. **Models are stateless, interchangeable nodes.** Model choice per role
   is config (`config.json`), never code. Designed around
   `OLLAMA_MAX_LOADED_MODELS=1` on the RTX 5060 8GB — router (3B) and
   worker (7B) hot-swap.
2. **Contract-over-code tooling.** Every capability is a versioned JSON
   manifest in `manifests/tools/*.json`:
   `{name, description, safety_tier, network, input_schema, handler}`.
   The LLM emits JSON validated by Ajv (`additionalProperties:false`).
   Malformed output fails closed before touching state.
3. **Human-in-the-loop tiers.** T0 read/query auto-executes; T1 queues in
   `pending_approvals` until operator resolves; T2 requires explicit
   `confirm:true` and is logged loudly.
4. **Offline-first.** All state in `data/copilot.db` (node:sqlite, WAL,
   FTS5). Zero outbound calls except tools flagged `network:true`, which
   the air-gap toggle severs entirely.
5. **Audit everything.** Append-only `audit_log`: request_id, prompt,
   model, raw LLM JSON, tool, tier, status, result, latency.
6. **Bounded autonomy.** Hard cap `max_hops: 3` per dispatch.

## Layers

```
L4  Surfaces   public/index.html HUD (served by daemon) · future sentinal-shell
L3  Core       src/dispatch.ts — route → validate → gate → execute → answer
L2  Memory     data/copilot.db — audit_log, pending_approvals, estate_files+FTS5,
               conversations/messages, proactive_findings, journal_entries
               +journal_fts+journal_embeddings, auto_staged, estate_embeddings
L1  Tool bus   manifests/tools/*.json + src/tools.ts (Ajv) + src/handlers.ts
L0  Inference  src/ollama.ts — router/worker/embed roles from config.json
L-1 Index      src/indexer.ts — estate file catalog (mtime-incremental, FTS5)
```

## Milestones (per brief)

- **M0** — manifest contract + 4 deterministic tools: `archive.search`,
  `ops.status`, `estate.find`, `fs.read_snippet` (+ `copilot.status`,
  `estate.move_file` T1 for the approval queue).
- **M1** — daemon: `/tool/:name` direct exec, `/dispatch` router loop,
  `/approvals/:id/resolve`, `/config/airgap`, `/estate/reindex`,
  SQLite schema per brief.
- **M2** — single-page HUD: VRAM bar (live `/api/ps`), air-gap kill
  switch, estate search, dispatch box, approvals queue, audit feed.
- **M3 (shipped)** — the conversation layer: session memory
  (`messages` replayed to router), approval-resolution writeback,
  entity-aware context injection, latency split (3B routes, 7B writes
  prose via `answer_model`), Sentinal Systems identity.
- **M3.5 (shipped)** — initiative loop: proposal auto-generation into
  sentinal-ops inbox, local-dir auto-propagation, proposal ignore list,
  hygiene auto-staging (approvals, never auto-executes), proactive
  findings that speak into a standing `proactive` conversation,
  Task Scheduler persistence (`proactive_once.ts`), scheduled reindex.
- **M4 (shipped)** — shared cognition: `sentinal-ops/journal/` append-only
  JSONL (per-author monthly streams, contract `journal/SCHEMA.md`),
  `journal_entries` ingest + FTS5 + embeddings, `memory.recall` tool
  (RRF fusion, supersede filter, recency decay), HUD Work journal panel,
  doctrine enforcement via sentinal-ops `Invoke-DoctrineCheck`.

## Explicit non-goals

Open WebUI, n8n, LangChain, Qdrant/LanceDB, multi-node LAN routing,
wiring unbuilt placeholders (sentinal-shell, patch-bay,
Sovereign Monitoring), open-ended agent loops beyond 3 hops.
*(Voice/STT shipped post-brief via `src/stt.ts` + HUD mic — Whisper
running local; it was a non-goal that earned its way in.)*

## Extension seams

- New tool = manifest JSON + handler function. No core changes.
- New model = `config.json` role entry; provider interface is tiny.
- Vector memory: shipped for journal recall (RRF); file-side ANN still
  deferred — see "Deferred: ANN index" below.
- Event triggers (ops digest → dispatch) = any HTTP client can POST.
- Multi-node = `OLLAMA_HOST` already env-overridable.

## Retrieval layers (three different quantifications, fail differently)

| Layer | Quantifies | Answers | Failure mode |
|---|---|---|---|
| `estate_files` + FTS5 | Existence — path/size/mtime/tokens | "what exists / contains word X" | misses synonyms, semantics |
| sentinal-ops/atlas registry | Ownership — entity/state/lane | "what is this, what status" | misses anything unregistered |
| `estate_embeddings` (nomic-embed-text, q8) | Meaning — 768-d semantic position | "what file is *about* X" | fuzzy, never proves existence |
| `journal_entries` + `journal_fts` + `journal_embeddings` | Work history — decisions/handoffs/events by harry/devin/copilot | "what did we decide / who approved X" | only as good as what authors wrote |

Dispatch should reach for FTS (exact) and embeddings (fuzzy) together;
each layer's blind spot is covered by another's strength. Journal recall
(`memory.recall`) fuses vector + bm25 via reciprocal rank fusion with
supersede filtering and bounded recency decay — the same pattern the
file index uses, applied to the shared cognition layer.

## Deferred: ANN index for semantic search

Current: brute-force cosine over in-memory Float32Array (~1.2GB RAM at
full corpus, O(n) scan ~100-300ms). Vectors on disk are already q8
int8+scale (~4x smaller than f32). The RAM cache is derived/repullable —
`buildCache()` rebuilds from `estate_embeddings` on first query.

Upgrade triggers (either one):
- query latency matters (voice/dispatch loops, not console use)
- RAM pressure with Ollama + desktop apps on 16GB

Options ranked: `sqlite-vec` (vec0 in copilot.db, kills the cache,
exact KNN in C) > `hnswlib-node` (true HNSW graph, ~300MB int8 resident,
serializes to disk) > DIY IVF in SQLite (no deps, most code).
