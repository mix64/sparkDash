import { describe, expect, it, vi } from "vitest";
import { flush, render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";

vi.mock("../SparkPage/LlmModelsPanel", () => ({
  LlmModelsPanel: ({ spark, title }: { spark: { id: string }; title?: string }) => (
    <section data-testid="models" data-spark={spark.id}>{title}</section>
  ),
}));

import { ModelsPage } from "./ModelsPage";

describe("ModelsPage", () => {
  it("shows one launcher panel per unit, in fleet order, titled with the unit's name", async () => {
    const head = makeSpark("spark-1");
    const worker = makeSpark("spark-2");
    const mac = { ...makeSpark("m6-mac-mini"), kind: "mac" as const, macTransport: "agent" as const };
    const { container } = render(<ModelsPage sparks={[head, worker, mac]} />);
    await flush();
    const panels = [...container.querySelectorAll<HTMLElement>('[data-testid="models"]')];
    expect(panels.map((p) => p.dataset.spark)).toEqual(["spark-1", "spark-2", "m6-mac-mini"]);
    expect(panels.map((p) => p.textContent)).toEqual([head.name, worker.name, mac.name]);
  });

  it("leaves out Windows PCs and NAS units, which have no launchers", async () => {
    const pc = { ...makeSpark("pc"), platform: "windows" as const };
    const nas = { ...makeSpark("ds423"), kind: "nas" as const };
    const { container } = render(<ModelsPage sparks={[pc, nas]} />);
    await flush();
    expect(container.querySelectorAll('[data-testid="models"]')).toHaveLength(0);
    expect(container.querySelector(".mp-empty")).not.toBeNull();
  });
});
