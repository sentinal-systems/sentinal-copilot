# HANDOVER — VPS telemetry mirror (physical setup, staged 2026-12-24)

## What this is

The readonly mirror: estate hardware telemetry visible on the VPS admin
surface, behind the existing admin gate, exactly like the Traffic/Downloads/
Security tabs. Plus the VPS's OWN vitals in the same panel. One panel,
all machines, admin-only.

## HARD BOUNDARIES (operator-set, non-negotiable)

- ONE-DIRECTIONAL: the estate pushes OUT to the vps. the vps NEVER queries
  inward. NAT-friendly by design, bulkhead-preserving: compromise or error
  on either side cannot traverse the channel backward
- READONLY: no control surface, no actuation, no gateway. observation only
- ADMIN-GATED: nothing renders publicly. telemetry is operational
  intelligence - it reveals what runs, when machines are busy, when the
  operator is home. admin auth same as existing console tabs
- NO SSH-CONTROL-FROM-SESSIONS: deploys are deliberate manual acts. this
  document describes files and endpoints, not an agent reaching in

## The pieces

### 1. VPS-side ingestion endpoint (new, small)
- one route on the existing sentinal-systems.uk backend, e.g.
  `POST /admin/telemetry/ingest`
- auth: long-lived bearer token in server env/config, NOT in any repo.
  rotate if ever exposed. treat as admin credential
- payload: json snapshot `{node, ts_ms, ram_pct, cpu, gpu, lhm, ...}`
  plus optional `{vps_vitals}` self-report
- storage: flat jsonl per node at e.g. `~/telemetry/<node>-YYYY-MM-DD.jsonl`
  + `latest-<node>.json` overwritten each post. no database needed,
  flat files forever, rotated by date naturally
- size discipline: accept max ~64kb per post, snapshot cadence 60s+ —
  the vps is £5.79/mo, act like it. bandwidth is a rounding error at
  this rate (~4mb/day/node worst case)

### 2. Estate-side publisher (new, small - lives in sentinal-ops/telemetry/)
- `hw_publisher.py` — stdlib python, runs beside hw_watchdog.py
- every N seconds (default 60): reads latest.json, POSTs to the vps
  endpoint with the token. on failure: queue to disk, retry next cycle,
  never crash, never block the agent. offline tolerance is mandatory -
  the estate must not care if the vps is down
- token config: `sentinal-ops/telemetry/publisher.token` LOCAL ONLY,
  gitignored, never committed. per-node file
- supervised by the same watchdog pattern (hot path canon)

### 3. VPS self-vitals (tiny)
- the vps reports its own ram/cpu/disk in the same panel. cheapest impl:
  cron every minute writing `~/telemetry/latest-vps.json` with a 5-line
  shell/python probe. no agents, no daemons, cron is already there

### 4. Admin render (the console tab)
- new tab in the existing admin dashboard: "Machines"
- read-only render of latest-<node>.json for each node incl. vps itself:
  ram bar, cpu util/temp, gpu, uptime, last-seen age. stale data shown
  greyed with age - NEVER hidden silently (staleness is information)
- NO sparkline/history needed for v1 - latest-state panel first.
  history render is v2 and reads the jsonl files already being written

## Physical hookup steps (in order)

```
1. VPS: add the ingest route + token env var. deploy manually as always
2. VPS: verify with curl -X POST test payload, check flat files land
3. VPS: cron line for self-vitals probe
4. LOCAL: create publisher.token (gitignored), test POST by hand once
5. LOCAL: run hw_publisher.py beside the watchdog, verify latest-hazacer.json
   (or machine name) appears on the vps
6. VPS: admin tab render. check it reads the files. gate check: logged-out
   view must show NOTHING
7. DONE - nodes joining later only need steps 4-5 locally
```

## What this is NOT

- not a control channel. not a deploy pipeline. not ssh-from-chat
- not public. not real-time-critical (60s cadence is plenty for vitals)
- not dependent on the vps being up - the estate queues and shrugs

## Failure modes and correct behavior

- vps down: publisher queues locally, catches up on recovery, zero loss
- bad token: 401, publisher logs and keeps queueing. rotate token, resume
- stale data: the render must show age honestly. stale-visible, never hidden
- jsonl growth: date-sharded, gzip anything older than 30 days whenever
  anyone remembers. it is tiny, do not over-engineer
