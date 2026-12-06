import { expect, it } from "vitest";
import { makeNode, withConvertedEdge, type Graph } from "./node-graph";
import { NodeProjection } from "./node-projection";
import { compileLiveGraph, NodePreviews } from "./node-runtime";
import { NodeTime } from "./node-transport";
import { initRegistry } from "./pattern-registry";
import { createMetrics } from "./frame-metrics";
import { FrameRenderer } from "./renderer";
import { createVideoPoolManager } from "./video-pool-manager";
import { readPixel, withRenderer } from "./webgl-test-helpers";
import "./nodesdevil.css";

it("shows the selected node's name in the preview title", () => {
  const projection = new NodeProjection(() => {});
  const panel = document.querySelector("#nd-projection")!;
  const title = panel.querySelector("header strong")!;
  try {
    expect(title.textContent).toBe("Preview");
    projection.selectedPreview({ id: "opacity", label: "Opacity", type: "visual" }, 2);
    expect(title.textContent).toBe("Preview: Opacity");
    projection.selectedPreview({ id: "cable", label: "Loose cable end" }, 2);
    expect(title.textContent).toBe("Preview: Loose cable end");
    projection.selectedPreview(undefined, 2);
    expect(title.textContent).toBe("Preview");
  } finally {
    panel.remove();
  }
});

it("uses a fixed output texture in node and Projection previews while still applying draft edits", async () => {
  initRegistry();
  const projection = new NodeProjection(() => {});
  const previews = new NodePreviews();
  const panel = document.querySelector("#nd-projection")!;
  const source = document.createElement("canvas");
  source.width = 800;
  source.height = 400;
  const ctx = source.getContext("2d")!;
  const paint = (color: string) => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, source.width, source.height);
  };
  const previous = makeNode("previousFrame", 0, 0);
  const effect = makeNode("alpha", 200, 0, { value: 1 });
  const output = makeNode("output", 400, 0);
  const selected = { id: effect.id, label: "Opacity", type: "visual" as const };
  const inline = { id: effect.id, element: document.createElement("div"), status: document.createElement("span"),
    canvas: document.createElement("canvas"), samples: [] };
  inline.element.className = "nd-preview";
  inline.element.dataset.type = "visual";
  inline.element.style.width = "200px";
  inline.canvas.className = "nd-thumbnail";
  inline.status.className = "nd-preview-status";
  inline.element.append(inline.canvas, inline.status);
  document.body.append(inline.element);
  const graph: Graph = { nodes: [previous, effect], variables: [], edges: [{ from: previous.id, to: effect.id, input: "image" }] };
  const live = compileLiveGraph({ ...graph, nodes: [...graph.nodes, output],
    edges: [...graph.edges, { from: effect.id, to: output.id, input: "image" }] });
  expect(live.screens.at(-1)!.queryArc(0, 0)[0].value).toMatchObject({ _type: "pattern", src: "prev" });
  const time = new NodeTime();
  try {
    projection.setWorkspace(true);
    const target = projection.selectedPreview(selected, 2)!;
    const image = target.canvas!;
    const pixel = (canvas: HTMLCanvasElement) => Array.from(canvas.getContext("2d")!
      .getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data);
    let now = 0;
    const draw = (patch = graph) => previews.draw(patch, () => [inline], now += 100, 0, 0.5, time, 2, undefined, target, undefined, source);

    paint("red");
    await expect.poll(() => { draw(); return pixel(image); }).toEqual([255, 0, 0, 255]);
    expect(image.hidden).toBe(false);
    expect(pixel(inline.canvas)).toEqual([255, 0, 0, 255]);
    expect(target.status.textContent).toContain("Still from Output.");
    expect(inline.status.textContent).toBe(target.status.textContent);
    for (const { canvas, status } of [target, inline]) {
      expect(status.getBoundingClientRect().height).toBeGreaterThan(0);
      expect(status.getBoundingClientRect().top).toBeGreaterThanOrEqual(canvas!.getBoundingClientRect().bottom);
    }

    paint("blue");
    const edited = { ...graph, nodes: [previous, { ...effect, data: { value: 0.5 } }] };
    const halfOpacity = (canvas: HTMLCanvasElement, color: 0 | 2) => {
      const rgba = pixel(canvas);
      return rgba[color] > 0 && rgba[2 - color] === 0 && Math.abs(rgba[3] - 128) <= 1;
    };
    await expect.poll(() => { draw(edited); return halfOpacity(image, 0); }).toBe(true);
    expect(halfOpacity(inline.canvas, 0)).toBe(true);
    previews.refreshSceneSnapshot();
    await expect.poll(() => { draw(edited); return halfOpacity(image, 2); }).toBe(true);

    draw({ ...graph, edges: [] });
    expect(image.hidden).toBe(true);
    expect(target.status.textContent).toBe("Image needs a connection.");
  } finally {
    previews.dispose();
    inline.element.remove();
    panel.remove();
  }
});

it("previews an Opacity mask before the node is connected to an Output", async () => {
  initRegistry();
  const projection = new NodeProjection(() => {});
  const previews = new NodePreviews();
  const source = makeNode("colorRamp", 0, 0, {
    interpolation: "Constant", stops: [{ id: "stop-start", position: 0 }, { id: "stop-end", position: 0.5 }],
  });
  const opacity = makeNode("alpha", 0, 0, { value: 1 });
  const graph: Graph = {
    nodes: [source, opacity], variables: [], edges: [{ from: source.id, to: opacity.id, input: "image" }],
  };
  const zero = { ...graph, nodes: [source, { ...opacity, data: { value: 0 } }] };
  const masked = withConvertedEdge(zero, { from: source.id, to: opacity.id, input: "value" })!;
  const inline = { id: opacity.id, element: document.createElement("div"), status: document.createElement("span"),
    canvas: document.createElement("canvas"), samples: [] };
  const time = new NodeTime();
  try {
    const target = projection.selectedPreview({ id: opacity.id, label: "Opacity", type: "visual" }, 2)!;
    const pixel = (canvas: HTMLCanvasElement, x: number) => Array.from(canvas.getContext("2d")!
      .getImageData(canvas.width * x, canvas.height / 2, 1, 1).data);
    let now = 0;
    const draw = (patch: Graph) => previews.draw(patch, () => [inline], now += 100, 0, 0.5, time, 2, undefined, target);

    await expect.poll(() => { draw(graph); return pixel(target.canvas!, 0.75); }).toEqual([255, 255, 255, 255]);
    draw(zero);
    for (const preview of [inline, target]) {
      expect(pixel(preview.canvas!, 0.75)).toEqual([0, 0, 0, 0]);
      expect(preview.status.textContent).toBe("Opacity is 0. The whole image is transparent.");
    }

    await expect.poll(() => { draw(masked); return pixel(target.canvas!, 0.75); }).toEqual([255, 255, 255, 255]);
    for (const preview of [inline, target]) {
      expect(pixel(preview.canvas!, 0.25)).toEqual([0, 0, 0, 0]);
      expect(pixel(preview.canvas!, 0.75)).toEqual([255, 255, 255, 255]);
      expect(preview.status.textContent).toBe("");
    }

    withRenderer((renderer, canvas) => {
      const output = makeNode("output", 0, 0);
      const { screens, namedScreens } = compileLiveGraph({
        ...masked, nodes: [...masked.nodes, output],
        edges: [...masked.edges, { from: opacity.id, to: output.id, input: "image" }],
      });
      const frames = new FrameRenderer(renderer, createVideoPoolManager({ resolveMediaUrl: name => name }), createMetrics());
      frames.render(screens, namedScreens, 0, 0.5, 0);
      expect(readPixel(canvas, 25, 50)).toEqual([0, 0, 0, 0]);
      expect(readPixel(canvas, 75, 50)).toEqual([255, 255, 255, 255]);
    });
  } finally {
    previews.dispose();
    document.querySelector("#nd-projection")?.remove();
  }
});
