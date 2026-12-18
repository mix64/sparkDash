import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchCpuClock, fetchSparks, resetFleetCpuClock, setFleetCpuClock } from "../api/client";
import type { CpuClockStatus, FleetCpuClockResult } from "../api/types";

/** Fleet-wide CPU clock options after Full capacity: 1600–3400 MHz in 200 MHz steps (GB10 tops out at 3900). */
const CAP_PRESETS = [1600, 1800, 2000, 2200, 2400, 2600, 2800, 3000, 3200, 3400] as const;

/** How long one unit's status read may take before the row gives up on it. */
const READ_TIMEOUT_MS = 6000;

/** Resolves null after `ms`, so a stalled read can be raced and counted. */
const afterNull = (ms: number) => new Promise<null>((resolve) => window.setTimeout(() => resolve(null), ms));

/** What the row hands the dialog: Save owns when a pick is applied. */
export interface FleetCpuClockApi {
  /**
   * True while a pick waits for Save: it differs from what the fleet reports (the
   * cap, or the boot service installed against "Keep after reboot"), or the last
   * Save of it did not take everywhere.
   */
  pending(): boolean;
  /** Apply the picked state. Resolves false unless at least one unit took it and none refused, so Save can stay open. */
  apply(): Promise<boolean>;
}

interface FleetCpuClockProps {
  /** Filled with the row's actions: Save runs them, a pick on its own changes nothing. */
  apiRef?: { current: FleetCpuClockApi | null };
  /** Told when a pick starts or stops waiting for Save, to gate the Save button. */
  onPendingChange?: (pending: boolean) => void;
  /** Test seam: shorten the per-unit read deadline. */
  readTimeoutMs?: number;
}

type ReadyStatus = Extract<CpuClockStatus, { supported: true }>;

/** The cap a unit's boot service brings back: null with no service, false where it would bring none back. */
type BootCap = number | null | false;

/** What the Sparks report right now: one shared cap, a mix, or nothing readable. */
type FleetNow =
  | { kind: "same"; capMHz: number | null; units: number; unreadable: number; boots: BootCap[] }
  | { kind: "mixed"; caps: (number | null)[]; unreadable: number }
  | { kind: "unknown" };

// Result facts, not translated strings, so a language switch updates the feedback.
type ClockMessage =
  | { kind: "error"; ok: false; diagnostic: string | null }
  | {
      kind: "result";
      ok: boolean;
      capMHz: number | null;
      applied: number;
      total: number;
      skipped: Extract<FleetCpuClockResult, { supported: false }>[];
      reasons: string[];
      kept: boolean;
    };

function bootCap({ service }: ReadyStatus): BootCap {
  if (!service.installed) return null;
  return service.enabled === "enabled" && service.capMHz !== null ? service.capMHz : false;
}

/**
 * Fleet-wide CPU clock cap in Settings, the CPU counterpart of FleetGpuClock: the
 * state every Spark is on is marked, picking another only selects it, and the
 * dialog's **Save** applies it to each unit in turn. Same manager and sudo rules
 * as the per-unit CPU clock cap in Edit unit.
 */
export function FleetCpuClock({ apiRef, onPendingChange, readTimeoutMs = READ_TIMEOUT_MS }: FleetCpuClockProps) {
  const { t } = useTranslation("settings");
  const [now, setNow] = useState<FleetNow | null>(null);
  /** The state the user picked. `undefined` = nothing picked, the fleet's own state stands. */
  const [picked, setPicked] = useState<number | null | undefined>(undefined);
  /**
   * The last Save of `picked` did not take everywhere. A cap can land while its
   * boot service is refused, so a later read that matches does not settle it.
   */
  const [unsettled, setUnsettled] = useState(false);
  const [persist, setPersist] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<ClockMessage | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  /** Only the newest read may write state: a slow pre-apply read must not overwrite a fresh one. */
  const latest = useRef(0);
  useEffect(
    () => () => {
      latest.current += 1;
    },
    [],
  );

  const readUnit = useCallback(
    (id: string) => Promise.race([fetchCpuClock(id).catch(() => null), afterNull(readTimeoutMs)]),
    [readTimeoutMs],
  );

  const read = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const res = await Promise.race([fetchSparks(), afterNull(readTimeoutMs)]);
      if (mine !== latest.current) return;
      if (!res) {
        setNow({ kind: "unknown" });
        return;
      }
      // Only the units the cap route acts on are asked.
      const ids = res.sparks
        .filter((spark) => spark.kind !== "host" && spark.kind !== "nas" && spark.platform !== "darwin" && spark.platform !== "windows")
        .map((spark) => spark.id);
      // Each unit has its own deadline and one retry: an unreachable Spark must not
      // hide what the others report, and a unit is busy for a moment after an apply.
      const statuses = await Promise.all(ids.map(async (id) => (await readUnit(id)) ?? (await readUnit(id))));
      if (mine !== latest.current) return;

      const ready = statuses.filter((status): status is ReadyStatus => Boolean(status?.supported));
      if (ready.length === 0) {
        setNow({ kind: "unknown" });
        return;
      }
      const unreadable = statuses.filter((status) => !status).length;
      const caps = ready.map((status) => status.capMHz);
      const first = caps[0];
      setNow(
        caps.every((cap) => cap === first)
          ? { kind: "same", capMHz: first, units: caps.length, unreadable, boots: ready.map(bootCap) }
          : { kind: "mixed", caps, unreadable },
      );
    } catch {
      if (mine !== latest.current) return;
      setNow({ kind: "unknown" });
    }
  }, [readUnit, readTimeoutMs]);

  useEffect(() => {
    void read();
  }, [read]);

  const shared = now?.kind === "same" ? now.capMHz : undefined;
  // What every unit's boot service should hold: the picked cap with the tick on, none otherwise.
  const wantBoot = picked !== undefined && picked !== null && persist ? picked : null;
  // Any pick on a mixed or partly unreadable fleet is a change: it asks to unify it.
  const pending = picked !== undefined && (
    unsettled || now?.kind !== "same" || now.unreadable > 0 || picked !== shared ||
    now.boots.some((boot) => boot !== wantBoot)
  );

  useEffect(() => {
    onPendingChange?.(pending);
  }, [onPendingChange, pending]);

  const apply = useCallback(async () => {
    if (picked === undefined) return true;
    const capMHz = picked;
    setBusy(true);
    setMsg(null);
    try {
      const res = capMHz === null ? await resetFleetCpuClock() : await setFleetCpuClock(capMHz, persist);
      const applied = res.results.filter((r) => r.ok && !("supported" in r)).length;
      const skipped = res.results.filter(
        (r): r is Extract<FleetCpuClockResult, { supported: false }> => "supported" in r && r.supported === false,
      );
      // One line per distinct reason, not per unit: a fleet-wide refusal is the same sentence repeated.
      const byReason = new Map<string, string[]>();
      for (const r of res.results) {
        if (!r.ok) byReason.set(r.error, [...(byReason.get(r.error) ?? []), r.id]);
      }
      const reasons = [...byReason].map(([error, ids]) => `${ids.join(", ")}: ${error}`);
      // Skips are not failures, but a fleet where nothing changed is not a success either.
      const took = reasons.length === 0 && applied > 0;
      setMsg({
        kind: "result",
        ok: took,
        capMHz,
        applied,
        total: res.results.length,
        skipped,
        reasons,
        kept: res.results.some((r) => r.ok && "persist" in r && r.persist),
      });
      if (took) setPicked(undefined);
      setUnsettled(!took);
      void read();
      return took;
    } catch (err: unknown) {
      setMsg({ kind: "error", ok: false, diagnostic: err instanceof Error ? err.message : null });
      setUnsettled(true);
      return false;
    } finally {
      setBusy(false);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setMsg(null), 12_000);
    }
  }, [picked, persist, read]);

  /** A new pick starts over; picking the failed state again keeps its retry. */
  const pick = (state: number | null) => {
    if (state !== picked) setUnsettled(false);
    setPicked(state);
  };

  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = { pending: () => pending, apply };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef, pending, apply]);

  const unreadable = now && now.kind !== "unknown" && now.unreadable
    ? t("cpuClock.unreadable", { count: now.unreadable }) : "";
  let messageText = "";
  let messageDetail = "";
  if (msg?.kind === "error") {
    messageText = msg.diagnostic ?? t("cpuClock.requestFailed");
  } else if (msg?.kind === "result") {
    const skipped = msg.skipped.length ? t("cpuClock.skipped", { count: msg.skipped.length }) : "";
    const persistence = msg.kept ? t("cpuClock.kept") : "";
    messageText = msg.applied === 0
      ? msg.reasons.length
        ? t("cpuClock.incomplete", { skipped })
        : t("cpuClock.nothingChanged", { total: msg.total, skipped })
      : msg.capMHz === null
        ? t("cpuClock.resultFull", { count: msg.applied, total: msg.total, skipped })
        : t("cpuClock.resultCapped", { mhz: msg.capMHz, count: msg.applied, total: msg.total, skipped, persistence });
    messageDetail = [
      ...msg.reasons,
      ...msg.skipped.map((r) => t("cpuClock.skippedReason", { id: r.id, reason: r.reason })),
    ].join("; ");
  }

  const stateClass = (state: number | null) =>
    `btn btn--sm${shared === state ? " is-current" : ""}${picked === state ? " is-picked" : ""}`;

  return (
    <div className="set-fleetcap">
      <p className="gpu-clock__now" data-testid="fleet-cpu-now">
        {now === null ? (
          t("cpuClock.reading")
        ) : now.kind === "unknown" ? (
          t("cpuClock.unknown")
        ) : now.kind === "mixed" ? (
          t("cpuClock.nowMixed", {
            caps: now.caps.map((cap) => cap === null ? t("cpuClock.fullCapacityState") : t("cpuClock.frequency", { mhz: cap })).join(", "),
            unreadable,
          })
        ) : now.capMHz === null ? (
          t("cpuClock.nowFull", { count: now.units, unreadable })
        ) : (
          t("cpuClock.nowCapped", { mhz: now.capMHz, count: now.units, unreadable })
        )}
      </p>
      <div className="set-fleetcap__presets" role="group" aria-label={t("cpuClock.states")}>
        <button type="button" className={stateClass(null)} onClick={() => pick(null)} disabled={busy}>
          {t("cpuClock.fullCapacity")}
        </button>
        {CAP_PRESETS.map((mhz) => (
          <button key={mhz} type="button" className={stateClass(mhz)} onClick={() => pick(mhz)} disabled={busy}>
            {t("cpuClock.frequency", { mhz })}
          </button>
        ))}
      </div>
      <label className="gpu-clock__check">
        <input
          type="checkbox"
          checked={persist}
          onChange={(e) => {
            setPersist(e.target.checked);
            // A persistence-only change keeps the known shared cap; never invent
            // a frequency when the fleet is mixed or unreadable.
            if (picked === undefined && typeof shared === "number") setPicked(shared);
          }}
          disabled={busy}
        />
        {t("cpuClock.keepAfterReboot")}
      </label>
      {pending ? <p className="set-fleetcap__hint">{t("cpuClock.pending")}</p> : null}
      {busy ? <p className="set-fleetcap__hint">{t("cpuClock.applying")}</p> : null}
      {msg ? (
        <p className={`set-fleetcap__msg${msg.ok ? "" : " is-err"}`} role="status" aria-live="polite">
          {messageText}
          {messageDetail ? <span className="set-fleetcap__detail">{messageDetail}</span> : null}
        </p>
      ) : null}
    </div>
  );
}
