import { page } from "vitest/browser";
import { expect, it, vi } from "vitest";
import { hydraExample, importHydra } from "./hydra-import";
import { keepCompatibleEdges, starterGraph } from "./node-graph";
import { exportNodeCode } from "./node-code";
import { NodeEditor } from "./node-editor";
import "./nodesdevil.css";

it("preserves the example's scales, nested modulator, animated RGB and previous frame", () => {
  const graph = importHydra(hydraExample);
  expect(keepCompatibleEdges(graph).edges).toEqual(graph.edges);
  expect(graph.nodes.filter(node => node.kind === "textureScale").map(node => node.data)).toEqual([
    { x: 0.25, y: 0.5 }, { x: 0.9, y: 0.9 },
  ]);
  const node = (kind: string) => graph.nodes.find(item => item.kind === kind)!;
  expect(node("modulate").data).toEqual({ mode: "hydraScale", value: -0.6, offset: 1 });
  expect(node("numberPattern").data.pattern).toBe("<0.5 2>");
  expect(graph.edges).toContainEqual({ from: node("lerp").id, to: node("rgbaGain").id, input: "red" });
  expect(graph.edges).toContainEqual({ from: node("previousFrame").id, to: node("alpha").id, input: "image" });
  expect(node("alpha").data.value).toBe(0.5);
  expect(exportNodeCode(graph, [])).toContain(".rgbaGain(");
  expect(exportNodeCode(graph, [])).toContain("'hydraScale'");
});

it("accepts fenced snippets, constants, and nested image chains", () => {
  const graph = importHydra("```js\nconst rate = [0.25, 0.5].fast(2);\nconst waves = osc(2 * Math.PI, rate);\nshape().add(waves).out(o0);\n```");
  expect(keepCompatibleEdges(graph).edges).toEqual(graph.edges);
  expect(graph.nodes.some(node => node.kind === "signalRate")).toBe(true);
  expect(graph.nodes.some(node => node.kind === "oscillator" && node.data.frequency === 1)).toBe(true);
});

it("rejects unsupported syntax and points to its location", () => {
  expect(() => importHydra("osc()\n.customEffect().out()")).toThrow("Line 2, column 2: Effect .customEffect()");
  expect(() => importHydra("osc().out(o1)")).toThrow("Only output o0");
  expect(() => importHydra("globalThis.fetch('https://example.com')")).toThrow();
  expect(() => importHydra("const a = [a]; osc(a).out()")).toThrow("too deeply nested");
});

it("keeps the import dialog open on invalid code and imports its built-in example", async () => {
  const host = document.createElement("div");
  host.id = "node-editor";
  document.body.append(host);
  const receive = vi.fn();
  const noop = () => {};
  try {
    new NodeEditor(host, {
      graph: starterGraph(), view: { x: 0, y: 0, zoom: 1, previews: [] },
      save: noop, run: () => null, setMotionFactor: () => false,
      openReference: noop, openOutput: noop, bindProjectionToggle: noop,
      projects: {
        select: noop, close: noop, create: noop, save: noop, load: noop, importHydra: receive,
        getCycle: () => undefined, setCycle: noop,
      },
    });
    await page.elementLocator(host.querySelector(".nd-brand summary")!).click();
    await page.getByRole("button", { name: "Import Hydra Code" }).click();
    const dialog = page.getByRole("dialog", { name: "Import Hydra Code" });
    const field = dialog.getByRole("textbox", { name: "Hydra code" });
    await field.fill("osc().out(o2)");
    await dialog.getByRole("button", { name: "Import as Nodes" }).click();
    await expect.element(dialog.getByRole("alert")).toHaveTextContent("Only output o0");
    expect(receive).not.toHaveBeenCalled();
    await dialog.getByRole("button", { name: "Load Example" }).click();
    await expect.element(field).toHaveValue(hydraExample);
    await dialog.getByRole("button", { name: "Import as Nodes" }).click();
    expect(receive).toHaveBeenCalledOnce();
    await expect.element(dialog).not.toBeInTheDocument();
  } finally {
    host.remove();
  }
});
