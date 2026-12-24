# HANDOVER — hardware telemetry integration (updated 2026-12-24 ~01:30, post hot-path rework)

## What this is

The estate hardware monitor feeds copilot's proactive loop. The machine
narrates its own pressure into the same cognition layer as everything else:
findings surface in the proactive feed, the journal carries the history,
dispatch can reason about machine state. VERIFIED LIVE end-to-end
2026-12-23: hw-ram-crit fired in a real proactive run.

## The security boundary (HARD REQUIREMENT, operator-set)

- **Hardware telemetry is ADMIN-SCOPE ONLY.** Process lists, utilisation and
  idle patterns are operational intelligence: they reveal what runs, when the
  machine is busy, and by implication when the operator is home.
- **Read-only, like the other admin/staff console layers.** Observation only,
  no control surface. No gateway, no actuation path, ever.
- **Never publicly parseable.** Nothing hw-related renders on any public
  surface. The VPS mirror (when built) carries it only behind the admin gate —
  or not at all if the marginal value is low.

## Architecture (current, canonical)

```
LHM + pawnio (sensor spine)          <- win11 driver-blocklist workaround:
  nightly build mandatory, pawnio       release predates pawnio support
  signed kernel driver
       |
       v  http 127.0.0.1:8085/data.json
hw_agent.py  (CANONICAL: sentinal-ops/telemetry/hw_agent.py)
       |    publishes latest.json every 2s + jsonl shards + events
       v
sentinal-ops/telemetry/latest.json   <- the contract. _ts_ms freshness stamp
       |
       +--> copilot proactive loop (hw-ram-crit / hw-thermal / hw-disk-low)
       +--> browser dashboard http://127.0.0.1:8899 (debugging view)
       +--> future: ops/atlas render surfaces, vps mirror (admin-gated)
```

## THE HOT PATH (wired by default, no split-level work)

- `hw_agent.py` is THE ONLY canonical copy. Legacy copies in cesium-eval
  and XRFlightSim are retired legacy — do not edit them.
- `hw_watchdog.py` supervises the agent: hot-reloads within 5s of ANY file
  change and restarts it if it dies. Updates flow through git pulls —
  enrich once, every running node picks it up automatically.
- ONE scheduled task per node pointing at hw_watchdog.py is the entire
  install. Nothing else needs maintaining, ever.

## Operator manual steps (the only ones, ever)

1. **LHM one-time**: run `C:/Users/htsou/lhm-nightly/LibreHardwareMonitor.Windows.Forms.exe`
   elevated; Options → Web Server → Run (port 8085); tick start-minimized.
   The web toggle doesn't survive unclean kills in the nightly — the one
   owed tick after unclean shutdowns.
2. **Scheduled tasks** (once per node): hw_watchdog.py at logon; LHM at
   logon (elevated).
3. **Verify** (30s): `curl http://127.0.0.1:8085/data.json` (lhm),
   `curl http://127.0.0.1:8899/state.json` (agent feed), browser :8899.

## Per-node replication (mac / pc2 / micro, when they land)

1. install python + psutil (stdlib-plus-one, no other deps)
2. git pull the repo, run hw_watchdog.py — done. sensor-richness degrades
   gracefully: no LHM on linux/mac = psutil-only channels, same schema
3. telemetry lands in the same jsonl shape; copilot ingests per-node files
   (latest-<node>.json — federation naming, when needed)

## Enrichment roadmap (next session, schema crystallizes HERE first)

ordered by value-per-cost, operator-approved direction = maximal capture:
- memory breakdown (in-use/standby/compressed/committed) — explains the
  windows slow-fall ram behavior instead of showing a scary red bar
- per-drive io rates + write-stall — the smr wedge detector, job liveness
- net io per-interface + top talkers — the sovereign glasswire seed
- ring-buffer history in agent — sustained-evidence maturity gates need it
- FULL per-core coverage: 12 logical lanes (p-core threads + e-cores),
  current feed truncates at 4 - CONVICTED BUG 2026-12-23
- LHM full sensor tree (19 temps, 9 clocks, powers, voltages) - the sensor
  layer exposes far more than we read; capture maximally once
- fast/slow loop split: cpu/ram/per-core kernel-direct at ~250ms (task-
  manager-grade trust), expensive channels stay slow

## Known open items

- LHM web-server autostart after boot: manual tick currently owed
- VPS readonly mirror: not built. push-not-pull channel, admin-gated
- federation view: single-node schema today; multi-node iteration owed

## Verify the integration itself

- copilot proactive run shows hw findings when thresholds crossed
- `py -c "import json; d=json.load(open('C:/Users/htsou/CascadeProjects/sentinal-ops/telemetry/latest.json')); print(d['ram_pct'], '_ts_ms' in d)"`
- doctrine-harness (sibling system) passes 35/35 - the doctrine layer
  backing all of this is verifiably armed
