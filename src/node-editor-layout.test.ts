import { page, userEvent } from "vitest/browser";
import { expect, it } from "vitest";
import { NodeEditor } from "./node-editor";
import { cableInput, makeNode, type Graph, type GraphNode } from "./node-graph";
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
