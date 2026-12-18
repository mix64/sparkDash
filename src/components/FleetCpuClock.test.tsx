import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchCpuClock, fetchSparks, resetFleetCpuClock, setFleetCpuClock } from "../api/client";
import type { CpuClockStatus, FleetCpuClockResult, SparkConfig } from "../api/types";
import { setLocale } from "../i18n";
import { cleanupRenders, flush, render } from "../testing/render";
import { FleetCpuClock, type FleetCpuClockApi } from "./FleetCpuClock";

vi.mock("../api/client", () => ({
  fetchSparks: vi.fn(),
  fetchCpuClock: vi.fn(),
  setFleetCpuClock: vi.fn(),
  resetFleetCpuClock: vi.fn(),
}));

const statusApi = vi.mocked(fetchCpuClock);
const setApi = vi.mocked(setFleetCpuClock);
const resetApi = vi.mocked(resetFleetCpuClock);

type Ready = Extract<CpuClockStatus, { supported: true }>;

/** A unit at `capMHz`, with the boot service holding `bootMHz` (none when null). */
const unit = (capMHz: number | null, bootMHz: number | null = capMHz): Ready => ({
  supported: true,
  hwMaxMHz: 3900,
  hwMinMHz: 1378,
  capMHz,
  control: "scaling_max_freq",
  sudo: "yes",
  service: {
    installed: bootMHz !== null,
    capMHz: bootMHz,
    enabled: bootMHz !== null ? "enabled" : null,
    active: bootMHz !== null ? "active" : null,
  },
});

const done = (results: FleetCpuClockResult[]) => {
  const applied = results.filter((r) => r.ok && !("supported" in r)).length;
  return { success: results.every((r) => r.ok) && applied > 0, applied, results };
};
const both = (capMHz: number | null, persist: boolean) =>
  done([{ id: "spark1", ok: true, capMHz, persist }, { id: "spark2", ok: true, capMHz, persist }]);

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await flush();
};
const button = (c: HTMLElement, text: string) => {
  const found = [...c.querySelectorAll("button")].find((el) => el.textContent?.includes(text));
  if (!found) throw new Error(`no button matching ${text}`);
  return found;
};
const now = (c: HTMLElement) => c.querySelector('[data-testid="fleet-cpu-now"]')!.textContent;
const box = (c: HTMLElement) => c.querySelector('input[type="checkbox"]') as HTMLInputElement;
const click = async (el: HTMLElement) => {
  el.click();
  await settle();
};

const mount = async (props: { readTimeoutMs?: number } = {}) => {
  const ref = { current: null as FleetCpuClockApi | null };
  const { container } = render(<FleetCpuClock apiRef={ref} {...props} />);
  await settle();
  const save = async () => {
    let ok = false;
    await act(async () => {
      ok = await ref.current!.apply();
    });
    await settle();
    return ok;
  };
  return { container, save, pending: () => ref.current!.pending() };
};

describe("FleetCpuClock", () => {
  beforeEach(async () => {
    await setLocale("en");
    vi.mocked(fetchSparks).mockReset().mockResolvedValue({
      sparks: [
        { id: "spark1", kind: "spark" },
        { id: "spark2", kind: "spark" },
        { id: "mini", kind: "spark", platform: "darwin" },
        { id: "desk", kind: "host" },
        { id: "nas", kind: "nas" },
      ] as SparkConfig[],
    });
    statusApi.mockReset().mockResolvedValue(unit(2000));
    setApi.mockReset();
    resetApi.mockReset();
  });
  afterEach(async () => {
    cleanupRenders();
    vi.useRealTimers();
    await act(() => setLocale("en"));
  });

  it("marks the shared cap, asks only Linux Sparks, and changes nothing until Save", async () => {
    const { container, save, pending } = await mount();
    expect(now(container)).toBe("Now: capped at 2000 MHz on 2 units");
    expect(button(container, "2000 MHz").className).toContain("is-current");
    expect(statusApi.mock.calls.map(([id]) => id)).toEqual(["spark1", "spark2"]);

    await click(button(container, "2400 MHz"));
    expect(button(container, "2400 MHz").className).toContain("is-picked");
    expect(pending()).toBe(true);
    expect(setApi).not.toHaveBeenCalled();

    setApi.mockResolvedValue(both(2400, true));
    statusApi.mockResolvedValue(unit(2400));
    expect(await save()).toBe(true);
    expect(setApi).toHaveBeenCalledWith(2400, true);
    expect(pending()).toBe(false);
    expect(now(container)).toBe("Now: capped at 2400 MHz on 2 units");
    expect(container.querySelector('[role="status"]')!.textContent).toBe("Capped at 2400 MHz — 2 of 2 units — kept after reboot");
  });

  it("is not pending when the pick is what every unit already has", async () => {
    const { container, pending } = await mount();
    await click(button(container, "2000 MHz"));
    expect(pending()).toBe(false);
  });

  it.each([
    ["missing", unit(2000, null)],
    ["stale", unit(2000, 1800)],
    ["disabled", { ...unit(2000), service: { ...unit(2000).service, enabled: "disabled" } }],
  ] as const)("keeps a matching pick pending when one unit's boot service is %s", async (_case, other) => {
    statusApi.mockImplementation(async (id) => (id === "spark1" ? unit(2000) : other));
    const { container, pending } = await mount();
    await click(button(container, "2000 MHz"));
    expect(pending()).toBe(true);
  });

  it("drops the boot service with the checkbox alone, and cancels when ticked again", async () => {
    const { container, save, pending } = await mount();
    await click(box(container));
    expect(pending()).toBe(true);
    await click(box(container));
    expect(pending()).toBe(false);
    await click(box(container));
    setApi.mockResolvedValue(both(2000, false));
    statusApi.mockResolvedValue(unit(2000, null));
    expect(await save()).toBe(true);
    expect(setApi).toHaveBeenCalledWith(2000, false);
    expect(container.querySelector('[role="status"]')!.textContent).not.toContain("kept");
  });

  it("removes the cap with Full capacity", async () => {
    const { container, save, pending } = await mount();
    await click(button(container, "Full capacity"));
    expect(pending()).toBe(true);
    resetApi.mockResolvedValue(both(null, false));
    statusApi.mockResolvedValue(unit(null));
    expect(await save()).toBe(true);
    expect(resetApi).toHaveBeenCalledTimes(1);
    expect(setApi).not.toHaveBeenCalled();
    expect(now(container)).toBe("Now: full capacity on 2 units");
  });

  it("marks nothing on a mixed fleet and never invents a frequency for the checkbox", async () => {
    statusApi.mockImplementation(async (id) => unit(id === "spark1" ? 2000 : null));
    const { container, pending } = await mount();
    expect(now(container)).toBe("Now: mixed — 2000 MHz, full capacity");
    expect(container.querySelector(".is-current")).toBeNull();
    await click(box(container));
    expect(pending()).toBe(false);
    await click(button(container, "2000 MHz"));
    expect(pending()).toBe(true);
  });

  it("stays pending after a refused unit even where the fleet now reports the pick", async () => {
    const { container, save, pending } = await mount();
    await click(button(container, "2400 MHz"));
    setApi.mockResolvedValue(done([
      { id: "spark1", ok: true, capMHz: 2400, persist: true },
      { id: "spark2", ok: false, error: "the service did not start" },
    ]));
    statusApi.mockResolvedValue(unit(2400));
    expect(await save()).toBe(false);
    expect(pending()).toBe(true);
    const message = container.querySelector('[role="status"]')!;
    expect(message.className).toContain("is-err");
    expect(message.textContent).toContain("1 of 2 units");
    expect(message.textContent).toContain("spark2: the service did not start");

    setApi.mockResolvedValue(both(2400, true));
    expect(await save()).toBe(true);
    expect(pending()).toBe(false);
  });

  it("reports a skipped unit without failing, but not a fleet where all were skipped", async () => {
    const { container, save, pending } = await mount();
    await click(button(container, "2400 MHz"));
    const skipped = (id: string): FleetCpuClockResult => ({ id, ok: true, supported: false, reason: "no limit here" });
    setApi.mockResolvedValue(done([skipped("spark1"), skipped("spark2")]));
    expect(await save()).toBe(false);
    expect(pending()).toBe(true);
    expect(container.querySelector('[role="status"]')!.textContent).toContain("Nothing changed on any of the 2 units, 2 skipped");

    setApi.mockResolvedValue(done([{ id: "spark1", ok: true, capMHz: 2400, persist: true }, skipped("spark2")]));
    statusApi.mockResolvedValue(unit(2400));
    expect(await save()).toBe(true);
    expect(container.querySelector('[role="status"]')!.textContent).toContain("spark2: skipped — no limit here");
  });

  it("shows why a request failed and keeps the pick", async () => {
    const { container, save, pending } = await mount();
    await click(button(container, "2400 MHz"));
    setApi.mockRejectedValue(new Error("Too many CPU clock changes"));
    expect(await save()).toBe(false);
    expect(pending()).toBe(true);
    expect(container.querySelector('[role="status"]')!.textContent).toBe("Too many CPU clock changes");
  });

  it("reports the Sparks that answer when another one hangs", async () => {
    vi.useFakeTimers();
    statusApi.mockImplementation((id) => (id === "spark1" ? Promise.resolve(unit(2000)) : new Promise<never>(() => {})));
    const { container } = await mount({ readTimeoutMs: 50 });
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
    expect(now(container)).toBe("Now: capped at 2000 MHz on 1 unit, 1 unreadable");
  });

  it("follows a language switch", async () => {
    const { container } = await mount();
    await act(() => setLocale("ja"));
    expect(now(container)).toBe("現在：2台が上限 2000 MHz");
  });
});
