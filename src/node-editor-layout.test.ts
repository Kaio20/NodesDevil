import { page, userEvent } from "vitest/browser";
import { expect, it } from "vitest";
import { addMedia, removeMedia } from "./media-registry";
import { NodeEditor } from "./node-editor";
import { cableInput, listInputId, makeNode, type Graph, type GraphNode } from "./node-graph";
import "./nodesdevil.css";

function mountEditor(initial: Graph) {
  let graph = initial;
  const host = document.createElement("div");
  host.id = "node-editor";
  document.body.append(host);
  const editor = new NodeEditor(host, {
    graph,
    view: { x: 65, y: 30, zoom: 0.75, previews: [] },
    save: draft => { graph = draft; },
    run: () => null,
    setMotionFactor: () => false,
    openReference: () => {},
    openOutput: () => {},
    bindProjectionToggle: () => {},
  });
  const card = (node: GraphNode) => host.querySelector<HTMLElement>(`[data-node-id="${node.id}"]`)!;
  const port = (node: GraphNode, input = "") => {
    const rect = card(node).querySelector(`[data-port][data-input="${input}"]`)!.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const select = (node: GraphNode, shift = false) => page.elementLocator(card(node).querySelector("header")!)
    .click({ position: { x: 4, y: 10 }, modifiers: shift ? ["Shift"] : [] });
  return { host, editor, card, port, select, get graph() { return graph; } };
}

it("truncates long media names within their cards and keeps the full name in the tooltip", () => {
  const clip = addMedia("/long-clip.mp4", "LongEventRecording".repeat(12) + ".mp4", "video", "videos", "/thumbnail.png");
  const image = addMedia("/long-texture.png", "LongTextureFilename".repeat(12) + ".png", "image", "textures", "/thumbnail.png");
  const video = makeNode("video", 40, 40, { [listInputId("video", 0)]: clip.id });
  const media = makeNode("media", 280, 40, { media: clip.id });
  const texture = makeNode("texture", 520, 40, { media: image.id });
  const { host, card } = mountEditor({ nodes: [video, media, texture], edges: [], variables: [] });
  try {
    for (const [node, name] of [[video, clip.name], [media, clip.name], [texture, image.name]] as const) {
      const bounds = card(node).getBoundingClientRect();
      const trigger = card(node).querySelector<HTMLElement>(".nd-choice-trigger")!;
      const selection = trigger.querySelector<HTMLElement>(".nd-choice-selection")!;
      const triggerBounds = trigger.getBoundingClientRect();
      expect(triggerBounds.left).toBeGreaterThan(bounds.left);
      expect(triggerBounds.right).toBeLessThan(bounds.right);
      expect(selection.clientWidth).toBeGreaterThan(0);
      expect(selection.scrollWidth).toBeGreaterThan(selection.clientWidth);
      expect(getComputedStyle(selection).textOverflow).toBe("ellipsis");
      expect(trigger.dataset.tooltip?.split("\n")[0]).toBe(name);
    }
  } finally {
    host.remove();
    removeMedia(clip.name);
    removeMedia(image.name);
  }
});

it("lays out branches from left to right with a straight main path and one undo step", async () => {
  const source = makeNode("testCard", 440, 290);
  const fork = makeNode("junction", 620, 280, { type: "visual" });
  const upper = makeNode("brightness", 320, 420);
  const lower = makeNode("brightness", 260, 100);
  const blend = makeNode("blend", 180, 260);
  const output = makeNode("output", 30, 180);
  const initial: Graph = {
    nodes: [lower, output, source, blend, fork, upper],
    edges: [
      { from: source.id, to: fork.id, input: cableInput },
      { from: fork.id, to: lower.id, input: "image" },
      { from: fork.id, to: upper.id, input: "image" },
      { from: lower.id, to: blend.id, input: "second" },
      { from: upper.id, to: blend.id, input: "image" },
      { from: blend.id, to: output.id, input: "image" },
    ],
    variables: [],
  };
  const mounted = mountEditor(initial);
  const { host, editor, card, port } = mounted;
  try {
    editor.run();
    host.querySelector<HTMLElement>(".nd-viewport")!.focus();
    await userEvent.keyboard("l");

    const arranged = mounted.graph;
    expect(arranged.edges).toBe(initial.edges);
    expect(arranged.nodes.map(node => node.id)).toEqual(initial.nodes.map(node => node.id));
    for (const edge of initial.edges) {
      const from = initial.nodes.find(node => node.id === edge.from)!;
      const to = initial.nodes.find(node => node.id === edge.to)!;
      expect(port(to, edge.input).x).toBeGreaterThan(port(from).x);
    }
    for (const [from, to, input] of [
      [source, fork, cableInput], [fork, upper, "image"], [upper, blend, "image"], [blend, output, "image"],
    ] as const) {
      expect(Math.abs(port(to, input).y - port(from).y)).toBeLessThan(0.25);
    }
    expect(card(lower).getBoundingClientRect().top).toBeGreaterThan(card(upper).getBoundingClientRect().bottom);
    expect(host.querySelector(".nd-run")!.classList.contains("pending")).toBe(false);
    await userEvent.keyboard("l");
    expect(mounted.graph).toBe(arranged);
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(mounted.graph).toBe(initial);
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    expect(mounted.graph).toBe(arranged);
  } finally {
    host.remove();
  }
});

it("keeps Q's row alignment and lets L lay out a selection or the selected node's connected group", async () => {
  const source = makeNode("testCard", 480, 200);
  const effect = makeNode("brightness", 40, 100);
  const output = makeNode("output", 740, 200);
  const obstacle = makeNode("constant", 270, 100, { mode: "text" });
  const initial: Graph = {
    nodes: [source, effect, output, obstacle],
    edges: [
      { from: source.id, to: effect.id, input: "image" },
      { from: effect.id, to: output.id, input: "image" },
    ],
    variables: [],
  };
  const mounted = mountEditor(initial);
  const { host, card, select } = mounted;
  try {
    await select(source);
    await select(effect, true);
    await userEvent.keyboard("q");
    expect(mounted.graph.nodes.slice(0, 2).map(({ x, y }) => [x, y])).toEqual([[480, 100], [40, 100]]);
    await userEvent.keyboard("{Control>}z{/Control}");

    await userEvent.keyboard("l");
    const [laidOutSource, laidOutEffect, fixedOutput, fixedObstacle] = mounted.graph.nodes;
    expect(laidOutSource.x).toBeLessThan(laidOutEffect.x);
    expect(fixedOutput).toBe(output);
    expect(fixedObstacle).toBe(obstacle);
    expect(card(effect).getBoundingClientRect().top).toBeGreaterThan(card(obstacle).getBoundingClientRect().bottom);
    await userEvent.keyboard("{Control>}z{/Control}");

    await select(effect, true);
    await userEvent.keyboard("l");
    expect(mounted.graph.nodes[2].x).not.toBe(output.x);
    expect(mounted.graph.nodes[3]).toBe(obstacle);

    const arranged = mounted.graph;
    const input = card(obstacle).querySelector<HTMLInputElement>("input")!;
    input.focus();
    await userEvent.keyboard("l");
    expect(input.value).toBe("l");
    expect(mounted.graph.nodes[0]).toBe(arranged.nodes[0]);
  } finally {
    host.remove();
  }
});
