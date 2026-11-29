import { expect, it } from "vitest";
import { makeNode, type Graph } from "./node-graph";
import { NodeProjection } from "./node-projection";
import { compileLiveGraph, NodePreviews } from "./node-runtime";
import { NodeTime } from "./node-transport";
import { initRegistry } from "./pattern-registry";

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
    panel.remove();
  }
});
