/**
 * GET/PUT/DELETE /api/sparks/:id/cpu-clock and POST /api/sparks/cpu-clock-all,
 * the CPU counterparts of /gpu-clock and /gpu-clock-all with the same auth,
 * limiters and sudo password rules.
 */
import { FLEET_DEADLINE_MS, isSecureRequest } from "../gpuclock/routes.js";
import { cpuClockUnsupportedReason } from "./CpuClockManager.js";
import { parseCapRequest } from "./commands.js";

export function registerCpuClockRoutes(app, { manager, registry, recordEvent, allowRead, allowChange, rejectLimited }) {
  const handle = (fn) => async (req, res) => {
    try {
      const spark = registry.getSpark(req.params.id);
      if (!spark) return res.status(404).json({ error: "Spark not found" });
      await fn(spark, req, res);
    } catch (err) {
      // Errors from the manager carry a status and a curated message; anything else stays generic.
      const known = Number.isInteger(err?.status);
      res.status(known ? err.status : 500).json({ error: known ? err.message : "CPU clock action failed", code: err?.code });
    }
  };

  app.get(
    "/api/sparks/:id/cpu-clock",
    handle(async (spark, req, res) => {
      if (!allowRead(req)) return rejectLimited(res, "Too many requests");
      res.json({ ...(await manager.status(spark)), passwordAllowed: isSecureRequest(req) });
    })
  );

  app.get(
    "/api/sparks/:id/cpu-clock/command",
    handle(async (spark, req, res) => {
      if (!allowRead(req)) return rejectLimited(res, "Too many requests");
      res.json(manager.command(spark, req.query));
    })
  );

  const refuseInsecurePassword = (req, res) => {
    if (!req.body?.sudoPassword || isSecureRequest(req)) return false;
    res.status(400).json({
      error: "Open the dashboard over https or from the Spark itself to type a sudo password here, or use the command to run on the Spark.",
      code: "insecure-transport",
    });
    return true;
  };

  app.put(
    "/api/sparks/:id/cpu-clock",
    handle(async (spark, req, res) => {
      if (!allowChange(req)) return rejectLimited(res, "Too many CPU clock changes, try again in a minute");
      if (refuseInsecurePassword(req, res)) return;
      const out = await manager.apply(spark, req.body);
      recordEvent({
        type: "cpu.clock.set",
        severity: "info",
        sparkId: spark.id,
        message: `CPU clock capped at ${out.capMHz} MHz${out.persist ? " (kept after reboot)" : ""}`,
      });
      res.json({ success: true, ...out });
    })
  );

  app.delete(
    "/api/sparks/:id/cpu-clock",
    handle(async (spark, req, res) => {
      if (!allowChange(req)) return rejectLimited(res, "Too many CPU clock changes, try again in a minute");
      if (refuseInsecurePassword(req, res)) return;
      await manager.reset(spark, req.body);
      recordEvent({ type: "cpu.clock.reset", severity: "info", sparkId: spark.id, message: "CPU clock cap removed" });
      res.json({ success: true });
    })
  );
}

/**
 * POST /api/sparks/cpu-clock-all: the cap on every Spark, one unit after another.
 * Body is `{ maxMHz, persist? }` or `{ reset: true }`, exactly one of maxMHz/reset.
 * One limiter hit per batch; every unit still gets its own Activity event.
 */
export function registerCpuClockFleetRoute(
  app,
  { manager, registry, recordEvent, allowChange, rejectLimited, fleetDeadlineMs = FLEET_DEADLINE_MS }
) {
  app.post("/api/sparks/cpu-clock-all", async (req, res) => {
    const { maxMHz, persist, reset } = req.body ?? {};
    const wantsReset = reset === true;
    if (wantsReset === (maxMHz !== undefined)) {
      return res.status(400).json({ error: "Send either { maxMHz } or { reset: true }, not both" });
    }
    let cap = null;
    if (!wantsReset) {
      try {
        cap = parseCapRequest({ maxMHz, persist });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    }
    if (!allowChange(req)) return rejectLimited(res, "Too many CPU clock changes, try again in a minute");
    const results = [];
    // Past the deadline the remaining units are reported as not attempted, so a
    // slow unit cannot hold back the answer for the whole batch.
    const deadline = Date.now() + fleetDeadlineMs;
    for (const spark of registry.sparks) {
      if (Date.now() > deadline) {
        results.push({ id: spark.id, ok: false, error: "Not attempted: the fleet change ran out of time before this unit" });
        continue;
      }
      const unsupported = cpuClockUnsupportedReason(spark);
      if (unsupported) {
        results.push({ id: spark.id, ok: true, supported: false, reason: unsupported });
        continue;
      }
      try {
        if (cap === null) {
          await manager.reset(spark);
          recordEvent({ type: "cpu.clock.reset", severity: "info", sparkId: spark.id, message: "Fleet reset: CPU clock cap removed" });
          results.push({ id: spark.id, ok: true, capMHz: null, persist: false });
        } else {
          const out = await manager.apply(spark, cap);
          recordEvent({
            type: "cpu.clock.set",
            severity: "info",
            sparkId: spark.id,
            message: `Fleet cap: CPU clock capped at ${out.capMHz} MHz${out.persist ? " (kept after reboot)" : ""}`,
          });
          results.push({ id: spark.id, ok: true, capMHz: out.capMHz, persist: out.persist });
        }
      } catch (err) {
        // A CPU without a cppc_cpufreq limit has nothing to cap; anything else is a failure.
        if (err?.code === "no-cppc") {
          results.push({ id: spark.id, ok: true, supported: false, reason: err.message });
        } else {
          results.push({ id: spark.id, ok: false, error: err?.message || String(err) });
        }
      }
    }
    // Skipped units are ok results that changed nothing: a batch that changed no unit is not a success.
    const applied = results.filter((r) => r.ok && r.supported !== false).length;
    res.json({ success: results.every((r) => r.ok) && applied > 0, applied, results });
  });
}
