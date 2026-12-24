# HANDOVER — hardware telemetry integration (staged 2026-12-23)

## What this is

The estate hardware monitor now feeds
copilot's proactive loop. The machine narrates its own pressure into the same
cognition layer as everything else: findings surface in the proactive feed,
the journal carries the history, dispatch can reason about machine state.

## The security boundary (HARD REQUIREMENT, operator-set)

- **Hardware telemetry is ADMIN-SCOPE ONLY.** Process lists, utilisation and
  idle patterns are operational intelligence: they reveal what runs, when the
  machine is busy, and by implication when the operator is home.
- **Read-only, like the other admin/staff console layers.** Observation only,
  no control surface. No gateway, no actuation path, ever.
- **Never publicly parseable.** Nothing hw-related renders on any public
  surface. The VPS mirror (when built) carries it only behind the admin gate —
  or not at all if the marginal value is low.

## What's actually wired

1. **hw_agent.py** (CANONICAL: sentinal-ops/telemetry/hw_agent.py — run via
   hw_watchdog.py, which hot-reloads the agent on any file change. updates
   flow through git pulls, zero manual sync, no split-level work. the
   cesium-eval copy is retired legacy) — publishes `sentinal-ops/telemetry/latest.json` every 2s +
   decimated jsonl shards + threshold events. `_ts_ms` is the freshness stamp.
2. **copilot proactive.ts** — the `0.5 hardware telemetry` check in collect():
   reads latest.json, ignores data older than 5min, emits findings:
   - `hw-ram-crit`  ram > 90% (lockup territory, names top offender)
   - `hw-thermal`   cpu core max > 85C (stock-block throttle territory)
   - `hw-disk-low`  C: under 20GB free
   No telemetry file = no finding, no noise. Maturity discipline per §9.6:
   findings need sustained presence across runs, single samples don't cry wolf.
3. **LHM + pawnio** — the sensor spine underneath (win11 driver-blocklist
   workaround: signed pawnio driver + LHM NIGHTLY build, release predates
   support). Runs as a local daemon, dash polls its web feed.

## How to hook it all up (per machine, any node)

```
1. install LibreHardwareMonitor NIGHTLY (not release) + pawnio driver setup
   - lhm must run elevated, enable Options -> Web Server -> Run (port 8085)
   - autostart it (scheduled task, admin) — the one manual step owing
2. run hw_watchdog.py (stdlib+psutil python) — it supervises and
   hot-reloads hw_agent.py. ONE scheduled task pointing at the watchdog
   means the node self-updates on every git pull forever
3. copilot picks it up on the next proactive run — no copilot config needed
```

## What remains (deliberately not done)

- **VPS mirror of telemetry**: push-not-pull channel (NAT). When built: same
  jsonl shape, admin-gated render on the ops surface, readonly. Includes the
  operator-requested addition: VPS-side ram/cpu readout in the same panel.
- **Agent extraction**: dash.py splits into collector-agent (stdlib-only,
  ships to mac/pc2/micro) vs renderer. The mac node spike carries this.
- **LHM autostart**: currently needs one manual tick after boot. Either
  config-injection (runWebServerMenuItem persists but bind doesn't autostart
  in current nightly) or a tiny launcher wrapper. Small, annoying, owed.
- **Federation view**: when multiple nodes publish, latest.json becomes
  latest-<node>.json and the proactive check iterates nodes.

## Verify

- `curl http://127.0.0.1:8899/state.json` — the dash feed (has lhm section)
- copilot proactive run: findings appear in copilot.db proactive_findings
  when thresholds crossed; nothing when healthy or telemetry absent.
