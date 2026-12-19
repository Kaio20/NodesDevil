import { describe, it, expect, afterEach, vi } from "vitest";
import { setupExamples, examples, autostartExamples, pickAutostartCode, type ExampleName } from "./examples";
import { createExampleGraph } from "./node-examples";
import { keepCompatibleEdges } from "./node-graph";
import { compileLiveGraph } from "./node-runtime";
import { initRegistry, restoreRegistry, snapshotRegistry } from "./pattern-registry";
import { parseProject, serializeProject } from "./node-session";
import { FrameRenderer } from "./renderer";
import { createMetrics } from "./frame-metrics";
import { createVideoPoolManager } from "./video-pool-manager";
import { makeTile, readPixel, renderTile, withRenderer } from "./webgl-test-helpers";

describe("autostart example selection", () => {
  it("includes only examples opted in with autostart:true, never the flashing colour grids", () => {
    const eligible = autostartExamples();
    expect(eligible.length).toBeGreaterThan(0);
    expect(eligible.every(e => e.autostart === true)).toBe(true);
    expect(eligible.some(e => e.name === "colour grids (flashing)")).toBe(false);
  });

  it("picks code only from the eligible subset", () => {
    const eligible = autostartExamples();
    // Deterministic selector → last eligible example's code.
    const code = pickAutostartCode(() => eligible.length - 1);
    expect(code).toBe(eligible[eligible.length - 1].code);
    expect(eligible.some(e => e.code === code)).toBe(true);
  });
});

describe("examples list", () => {
  it("passes each clicked example to the graph loader", () => {
    const container = document.createElement("div");
    const onSelect = vi.fn();
    setupExamples(container, onSelect);
    container.querySelectorAll("button").forEach(button => button.click());
    expect(onSelect.mock.calls).toEqual(examples.map(example => [example]));
  });
});

describe("example graphs", () => {
  const previous = snapshotRegistry();
  afterEach(() => restoreRegistry(previous));

  const layerCounts: Record<ExampleName, number> = {
    rgb: 2, space_tv: 3, canalslices: 1, ducks: 1, picodevil: 3, "colour grids (flashing)": 2, "Procedural Feedback": 5, "Hydra Feedback": 4,
  };
  for (const example of examples) {
    it(`builds and queries ${example.name}`, () => {
      initRegistry();
      const graph = createExampleGraph(example.name);
      expect(keepCompatibleEdges(graph).edges).toEqual(graph.edges);
      const result = compileLiveGraph(graph);
      restoreRegistry(result.registry);
      expect(result.screens).toHaveLength(layerCounts[example.name]);
      expect(result.screens.every(screen => [0, 0.125, 1.375, 3.25].some(cycle => screen.queryArc(cycle, cycle).length))).toBe(true);
    });
  }

  it("reopens the procedural patch and renders changing, nonempty feedback frames", () => {
    initRegistry();
    const draft = createExampleGraph("Procedural Feedback");
    const saved = serializeProject({ id: "example", name: "Procedural Feedback", dirty: false,
      draft, view: { x: 0, y: 0, zoom: 1, previews: [] } }, []);
    const reopened = parseProject(saved)!;
    expect(reopened.draft.edges).toEqual(draft.edges);
    expect(reopened.draft.nodes.find(node => node.data.mode === "scale")).toMatchObject({ kind: "modulate" });
    const result = compileLiveGraph(reopened.draft);
    restoreRegistry(result.registry);
    withRenderer((renderer, canvas) => {
      const player = new FrameRenderer(renderer, createVideoPoolManager({ resolveMediaUrl: name => name }), createMetrics());
      const frame = (cycle: number) => {
        player.render(result.screens, result.namedScreens, cycle, 0.5, cycle);
        return [15, 25, 50, 75, 85].flatMap(x => [15, 25, 50, 75, 85].map(y => readPixel(canvas, x, y)));
      };
      const first = frame(0.125);
      expect(first.some(([r, g]) => r > 100 && r > g)).toBe(true);
      expect(first.some(([r]) => r < 30)).toBe(true);
      expect(frame(0.6)).not.toEqual(first);
    });
  });

  it("renders the imported Hydra patch with animated red gain and feedback", () => {
    initRegistry();
    const draft = createExampleGraph("Hydra Feedback");
    const saved = serializeProject({ id: "hydra-example", name: "Hydra Feedback", dirty: false,
      draft, view: { x: 0, y: 0, zoom: 1, previews: [] } }, []);
    const reopened = parseProject(saved)!;
    expect(reopened.draft).toEqual(draft);
    const result = compileLiveGraph(reopened.draft);
    restoreRegistry(result.registry);
    withRenderer((renderer, canvas) => {
      const player = new FrameRenderer(renderer, createVideoPoolManager({ resolveMediaUrl: name => name }), createMetrics());
      const frame = (time: number, cycle: number) => {
        player.render(result.screens, result.namedScreens, time, 0.5, cycle);
        return [15, 25, 50, 75, 85].flatMap(x => [15, 25, 50, 75, 85].map(y => readPixel(canvas, x, y)));
      };
      const first = frame(0.25, 0.125);
      expect(first.some(([r, g, b]) => r > 90 && r > g && b < 10)).toBe(true);
      expect(frame(0.25, 0.125).some(([r], index) => r > first[index][0])).toBe(true);
      expect(frame(1.6, 0.8)).not.toEqual(first);
    });
  });

  it("renders procedural symmetry and the threshold and channel effects", () => {
    const canvas = renderTile(makeTile({
      generator: { kind: "gradient", parameters: [0, 0, 0], time: 0 },
      kaleidoscope: 6,
      tones: { mode: "channel", value: 0, secondary: 0 },
    }));
    const [left, , , alpha] = readPixel(canvas, 20, 50);
    const [right, green, blue] = readPixel(canvas, 79, 50);
    expect(alpha).toBe(255);
    expect(left).toBe(right);
    expect([green, blue]).toEqual([right, right]);
    const threshold = renderTile(makeTile({
      generator: { kind: "gradient", parameters: [0, 0, 0], time: 0 },
      tones: { mode: "threshold", value: 0.5, secondary: 0 },
    }));
    expect(readPixel(threshold, 25, 10)[0]).toBe(0);
    expect(readPixel(threshold, 75, 90)[0]).toBe(255);
  });

  it("connects different signals to the two axes of Scroll and Position", () => {
    for (const [example, kind] of [["rgb", "scroll"], ["picodevil", "position"]] as const) {
      const graph = createExampleGraph(example);
      const node = graph.nodes.find(item => item.kind === kind)!;
      const { x, y } = Object.fromEntries(graph.edges.filter(edge => edge.to === node.id).map(edge => [edge.input, edge.from]));
      expect(x).toBeTruthy();
      expect(y).toBeTruthy();
      expect(x).not.toBe(y);
    }
  });
});
