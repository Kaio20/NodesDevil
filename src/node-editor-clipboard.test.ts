import { page, userEvent } from "vitest/browser";
import { expect, it } from "vitest";
import { NodeEditor } from "./node-editor";
import { isVariableSetter, makeNode, type Graph } from "./node-graph";
import "./nodesdevil.css";

function mountEditor(initial: Graph, openReference = () => {}) {
  let graph = initial;
  const host = document.createElement("div");
  host.id = "node-editor";
  document.body.append(host);
  new NodeEditor(host, {
    graph,
    view: { x: 0, y: 0, zoom: 1, previews: [] },
    save: draft => { graph = draft; },
    run: () => null,
    setMotionFactor: () => false,
    showCode: () => {},
    exportCode: () => {},
    openReference,
    openOutput: () => {},
    bindProjectionToggle: () => {},
  });
  return { host, graph: () => graph };
}

function selectGroup(host: HTMLElement, right: number, bottom: number) {
  const viewport = host.querySelector(".nd-viewport")!;
  const { left, top } = viewport.getBoundingClientRect();
  const pointer = (type: string, x: number, y: number) => viewport.dispatchEvent(new PointerEvent(type, {
    bubbles: true, pointerId: 1, pointerType: "mouse", isPrimary: true, clientX: left + x, clientY: top + y,
  }));
  pointer("pointerdown", 10, 10);
  pointer("pointermove", right, bottom);
  pointer("pointerup", right, bottom);
}

const copy = () => userEvent.keyboard("{Control>}c{/Control}");
const paste = () => userEvent.keyboard("{Control>}v{/Control}");

it("uses Shift-click to add and remove nodes from the current selection", async () => {
  const source = makeNode("testCard", 25, 40);
  const effect = makeNode("brightness", 190, 40);
  const junction = makeNode("junction", 390, 60, { type: "visual" });
  const initial = { nodes: [source, effect, junction], edges: [], variables: [] };
  let referencesOpened = 0;
  const { host, graph } = mountEditor(initial, () => { referencesOpened++; });
  const selected = () => Array.from(host.querySelectorAll<HTMLElement>(".nd-node.is-selected"), card => card.dataset.nodeId);
  const cards = page.getByRole("article");
  const shift: { modifiers: ["Shift"] } = { modifiers: ["Shift"] };
  try {
    await cards.nth(0).locator("header").click({ position: { x: 4, y: 12 } });
    expect(selected()).toEqual([source.id]);

    const effectTitle = cards.nth(1).getByRole("button", { name: "Brightness reference" });
    await effectTitle.click(shift);
    expect(selected()).toEqual([source.id, effect.id]);
    expect(referencesOpened).toBe(0);

    await cards.nth(2).locator(".nd-cable-handle").click(shift);
    expect(selected()).toEqual([source.id, effect.id, junction.id]);
    await effectTitle.click(shift);
    expect(selected()).toEqual([source.id, junction.id]);
    expect(graph()).toBe(initial);
  } finally {
    host.remove();
  }
});

it("copies a selected group with its internal cables and pastes each copy as one undo step", async () => {
  const source = makeNode("testCard", 40, 40);
  const effect = makeNode("brightness", 275, 60, { value: 0.25 });
  const output = makeNode("output", 580, 60);
  const initial = {
    nodes: [source, effect, output],
    edges: [{ from: source.id, to: effect.id, input: "image" }, { from: effect.id, to: output.id, input: "image" }],
    variables: [],
  };
  const { host, graph } = mountEditor(initial);
  try {
    selectGroup(host, 510, 285);
    expect(host.querySelectorAll(".is-selected")).toHaveLength(2);
    await copy();
    expect(graph()).toBe(initial);
    await paste();

    const first = graph();
    expect(first.nodes).toHaveLength(5);
    const [sourceCopy, effectCopy] = first.nodes.slice(3);
    expect(effectCopy.data).toEqual(effect.data);
    expect(effectCopy.x - sourceCopy.x).toBe(effect.x - source.x);
    expect(effectCopy.y - sourceCopy.y).toBe(effect.y - source.y);
    expect(sourceCopy.x).not.toBe(source.x);
    expect(first.edges).toEqual([...initial.edges, { from: sourceCopy.id, to: effectCopy.id, input: "image" }]);
    expect(Array.from(host.querySelectorAll(".is-selected"), card => (card as HTMLElement).dataset.nodeId))
      .toEqual([sourceCopy.id, effectCopy.id]);

    await paste();
    const second = graph();
    expect(new Set(second.nodes.map(node => node.id)).size).toBe(7);
    expect(second.nodes[5].x).not.toBe(sourceCopy.x);
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(graph()).toBe(first);
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(graph()).toBe(initial);
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    expect(graph()).toBe(first);

    const input = host.querySelector<HTMLInputElement>(`[data-node-id="${effectCopy.id}"] input`)!;
    input.focus();
    expect(document.activeElement).toBe(input);
    await copy();
    await paste();
    expect(graph()).toBe(first);
  } finally {
    host.remove();
  }
});

it("copies a connected variable setter with its selected getters without changing the original variable", async () => {
  const variable = { id: "level", name: "Level", type: "number" as const };
  const source = makeNode("constant", 40, 40);
  const setter = makeNode("variable", 185, 40, { mode: "set", variable: variable.id });
  const getter = makeNode("variable", 330, 40, { mode: "get", variable: variable.id });
  const { host, graph } = mountEditor({
    nodes: [source, setter, getter],
    edges: [{ from: source.id, to: setter.id, input: "value" }],
    variables: [variable],
  });
  try {
    selectGroup(host, 490, 270);
    expect(host.querySelectorAll(".is-selected")).toHaveLength(3);
    await copy();
    await paste();

    const draft = graph();
    const [, setterCopy, getterCopy] = draft.nodes.slice(3);
    expect(draft.variables).toHaveLength(2);
    expect(draft.variables[0]).toEqual(variable);
    expect(setterCopy.data.variable).not.toBe(variable.id);
    expect(getterCopy.data.variable).toBe(setterCopy.data.variable);
    expect(isVariableSetter(draft, setter)).toBe(true);
    expect(isVariableSetter(draft, setterCopy)).toBe(true);
  } finally {
    host.remove();
  }
});

it("can paste one copied node after the original has been deleted", async () => {
  const node = makeNode("constant", 40, 40, { mode: "text", value: "original" });
  const output = makeNode("output", 300, 40);
  const { host, graph } = mountEditor({ nodes: [node, output], edges: [], variables: [] });
  try {
    selectGroup(host, 230, 270);
    expect(host.querySelectorAll(".is-selected")).toHaveLength(1);
    await copy();
    await userEvent.keyboard("{Delete}");
    expect(graph().nodes).toEqual([output]);
    await paste();
    expect(graph().nodes).toHaveLength(2);
    const pasted = graph().nodes[1];
    expect(pasted.id).not.toBe(node.id);
    expect(pasted.kind).toBe(node.kind);
    expect(pasted.data).toEqual(node.data);
  } finally {
    host.remove();
  }
});
