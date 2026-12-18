import { test } from "node:test";
import { strict as assert } from "node:assert";
import express from "express";
import { registerCpuClockFleetRoute } from "../routes.js";
import { CpuClockManager } from "../CpuClockManager.js";

async function withApp({ run, allow = () => true, fleetDeadlineMs }, fn) {
  const events = [];
  const app = express();
  app.use(express.json());
  registerCpuClockFleetRoute(app, {
    manager: new CpuClockManager({ run }),
    registry: {
      sparks: [
        { id: "s1", name: "S1", kind: "spark" },
        { id: "s2", name: "S2", kind: "spark" },
        { id: "h1", name: "H1", kind: "host" },
        { id: "n1", name: "N1", kind: "nas" },
        { id: "m1", name: "M1", kind: "spark", platform: "darwin" },
      ],
    },
    recordEvent: (e) => events.push(e),
    allowChange: allow,
    rejectLimited: (res, message) => res.status(429).json({ error: message }),
    ...(fleetDeadlineMs === undefined ? {} : { fleetDeadlineMs }),
  });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}/api/sparks/cpu-clock-all`;
  const post = (body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    await fn(post, events);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const SKIPPED = [
  { id: "h1", ok: true, supported: false, reason: "CPU clock caps are only supported on Spark units" },
  { id: "n1", ok: true, supported: false, reason: "CPU clock caps are only supported on Spark units" },
  { id: "m1", ok: true, supported: false, reason: "CPU clock caps are only supported on Linux Spark units" },
];

test("fleet cap applies to every Linux Spark, skips the rest, and records one event per unit", async () => {
  const seen = [];
  await withApp({ run: async (spark) => { seen.push(spark.id); return "RESULT=ok\nCAP=2000\nPERSIST=1"; } }, async (post, events) => {
    const res = await post({ maxMHz: 2000, persist: true });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      success: true,
      applied: 2,
      results: [
        { id: "s1", ok: true, capMHz: 2000, persist: true },
        { id: "s2", ok: true, capMHz: 2000, persist: true },
        ...SKIPPED,
      ],
    });
    assert.deepEqual(seen, ["s1", "s2"]);
    assert.deepEqual(events.map((e) => [e.type, e.sparkId, e.message]), [
      ["cpu.clock.set", "s1", "Fleet cap: CPU clock capped at 2000 MHz (kept after reboot)"],
      ["cpu.clock.set", "s2", "Fleet cap: CPU clock capped at 2000 MHz (kept after reboot)"],
    ]);
  });
});

test("fleet reset removes every cap", async () => {
  await withApp({ run: async () => "RESULT=ok" }, async (post, events) => {
    const body = await (await post({ reset: true })).json();
    assert.deepEqual(body.results, [
      { id: "s1", ok: true, capMHz: null, persist: false },
      { id: "s2", ok: true, capMHz: null, persist: false },
      ...SKIPPED,
    ]);
    assert.ok(events.length === 2 && events.every((e) => e.type === "cpu.clock.reset"));
  });
});

test("body validation and the rate limit refuse a batch before anything runs", async () => {
  const run = async () => { throw new Error("must not run"); };
  await withApp({ run }, async (post) => {
    for (const body of [{ maxMHz: 2000, reset: true }, {}, { maxMHz: "2000" }, { maxMHz: 200 }, { maxMHz: 12000 }]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body));
    }
  });
  await withApp({ run, allow: () => false }, async (post) => {
    assert.equal((await post({ maxMHz: 2000 })).status, 429);
  });
});

test("a CPU without a clock limit is skipped; any other refusal is that unit's failure only", async () => {
  const run = async (spark) => spark.id === "s1"
    ? "RESULT=error\nCODE=no-cppc\nMSG=this unit has no cppc_cpufreq clock limit"
    : "RESULT=ok\nCAP=2000\nPERSIST=0";
  await withApp({ run }, async (post) => {
    const body = await (await post({ maxMHz: 2000 })).json();
    assert.equal(body.success, true);
    assert.equal(body.applied, 1);
    assert.deepEqual(body.results[0], { id: "s1", ok: true, supported: false, reason: "this unit has no cppc_cpufreq clock limit" });
  });
  const refuse = async (spark) => spark.id === "s1"
    ? "RESULT=error\nCODE=no-sudo\nMSG=passwordless sudo is required"
    : "RESULT=ok\nCAP=2000\nPERSIST=0";
  await withApp({ run: refuse }, async (post, events) => {
    const body = await (await post({ maxMHz: 2000 })).json();
    assert.equal(body.success, false);
    assert.equal(body.applied, 1);
    assert.deepEqual(body.results[0], { id: "s1", ok: false, error: "passwordless sudo is required" });
    assert.deepEqual(body.results[1], { id: "s2", ok: true, capMHz: 2000, persist: false });
    assert.deepEqual(events.map((e) => e.sparkId), ["s2"]);
  });
});

test("a fleet where every unit was skipped changed nothing, so it is not a success", async () => {
  await withApp({ run: async () => "RESULT=error\nCODE=no-cppc\nMSG=none" }, async (post) => {
    for (const request of [{ maxMHz: 2000 }, { reset: true }]) {
      const body = await (await post(request)).json();
      assert.equal(body.applied, 0);
      assert.equal(body.success, false);
    }
  });
});

test("past the fleet deadline the remaining units are reported as not attempted", async () => {
  const seen = [];
  const run = async (spark) => {
    seen.push(spark.id);
    await new Promise((r) => setTimeout(r, 40));
    return "RESULT=ok\nCAP=2000\nPERSIST=0";
  };
  await withApp({ run, fleetDeadlineMs: 10 }, async (post) => {
    const body = await (await post({ maxMHz: 2000 })).json();
    assert.deepEqual(seen, ["s1"]);
    assert.equal(body.results[1].ok, false);
    assert.match(body.results[1].error, /Not attempted/);
    assert.equal(body.success, false);
  });
});
