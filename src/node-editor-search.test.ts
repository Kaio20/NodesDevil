import { page, userEvent } from "vitest/browser";
import { expect, it } from "vitest";
import { NodeEditor } from "./node-editor";
import { makeNode, type Graph } from "./node-graph";
import { compileLiveGraph } from "./node-runtime";
import { initRegistry } from "./pattern-registry";
import "./nodesdevil.css";

function mountEditor(initial: Graph) {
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
    openReference: () => {},
    openOutput: () => {},
    bindProjectionToggle: () => {},
  });
  return { host, get graph() { return graph; } };
}

it("numbers Output layers from front to back and moves a layer to the front", async () => {
  initRegistry();
  const red = makeNode("screen", 40, 40, { pattern: "red" });
  const green = makeNode("screen", 40, 210, { pattern: "lime" });
  const blue = makeNode("screen", 40, 380, { pattern: "blue" });
  const back = makeNode("output", 290, 40);
  const middle = makeNode("output", 290, 210);
  const front = makeNode("output", 290, 380);
  const editor = mountEditor({
    nodes: [red, back, green, middle, blue, front],
    edges: [
      { from: red.id, to: back.id, input: "image" },
      { from: green.id, to: middle.id, input: "image" },
      { from: blue.id, to: front.id, input: "image" },
    ],
    variables: [],
  });
  const layer = (id: string) => page.elementLocator(editor.host.querySelector(`[data-node-id="${id}"]`)!)
    .getByRole("combobox", { name: "Layer order" });
  const drawColors = () => compileLiveGraph(editor.graph).screens.map(screen => screen.queryArc(0, 0)[0].value.color);
  try {
    await expect.element(layer(front.id)).toHaveTextContent("Layer 1");
    await expect.element(layer(middle.id)).toHaveTextContent("Layer 2");
    await expect.element(layer(back.id)).toHaveTextContent("Layer 3");
    expect(drawColors()).toEqual(["red", "lime", "blue"]);

    await layer(back.id).click();
    await page.getByRole("option", { name: "Layer 1", exact: true }).click();
    await expect.element(layer(back.id)).toHaveTextContent("Layer 1");
    await expect.element(layer(front.id)).toHaveTextContent("Layer 2");
    await expect.element(layer(middle.id)).toHaveTextContent("Layer 3");
    expect(drawColors()).toEqual(["lime", "blue", "red"]);
  } finally {
    editor.host.remove();
  }
});

it("replaces Float and String values on the first click and places the caret on the next click", async () => {
  const float = makeNode("constant", 40, 40, { mode: "number", value: 12345 });
  const string = makeNode("constant", 290, 40, { mode: "text", value: "original" });
  const editor = mountEditor({ nodes: [float, string], edges: [], variables: [] });
  const numberField = page.getByRole("spinbutton", { name: "Value" });
  const textField = page.getByRole("textbox", { name: "Value" });
  const atStart = { position: { x: 6, y: 10 } };
  try {
    await numberField.click(atStart);
    await userEvent.keyboard("42");
    await expect.element(numberField).toHaveValue(42);

    await textField.click(atStart);
    await userEvent.keyboard("new");
    await expect.element(textField).toHaveValue("new");

    await numberField.click();
    await numberField.click(atStart);
    await userEvent.keyboard("9");
    await expect.element(numberField).toHaveValue(942);

    await textField.click();
    await textField.click(atStart);
    await userEvent.keyboard("re");
    await expect.element(textField).toHaveValue("renew");
    expect(editor.graph.nodes.map(node => node.data.value)).toEqual([942, "renew"]);
  } finally {
    editor.host.remove();
  }
});

it("lists Color directly above Constant and keeps the test card inside Texture", async () => {
  const editor = mountEditor({ nodes: [], edges: [], variables: [] });
  try {
    await page.getByRole("button", { name: "Add Node" }).click();
    await page.getByRole("button", { name: "Sources", exact: true }).click();
    const results = page.getByRole("region", { name: "Sources" });
    await expect.element(results.getByRole("button", { name: "Color", exact: true })).toBeVisible();
    const names = [...editor.host.querySelectorAll<HTMLElement>(".nd-menu-item")].map(row => row.dataset.tooltip);
    expect(names[names.indexOf("Color") + 1]).toBe("Constant");
    expect(names).not.toContain("Test Card");
    expect(names).not.toContain("Media Pattern");
    await results.getByRole("button", { name: "Texture", exact: true }).click();
    const defaultTexture = editor.host.querySelector('[data-kind="texture"] .nd-choice-trigger');
    expect(defaultTexture?.textContent).toContain("Test Card");
  } finally {
    editor.host.remove();
  }
});

it("inserts the chosen fixed dropdown option from the node search", async () => {
  const video = makeNode("video", 300, 100);
  const text = makeNode("constant", 300, 300, { mode: "text", value: "cover" });
  const editor = mountEditor({ nodes: [video, text], edges: [], variables: [] });
  const { host } = editor;
  try {
    const addNode = page.getByRole("button", { name: "Add Node" });
    const search = page.getByRole("searchbox", { name: "Search nodes" });
    const result = (name: string) => page.getByRole("button", { name, exact: true });
    const lastNode = () => editor.graph.nodes.at(-1)!;
    await addNode.click();
    await search.fill("Image Fit");
    await expect.element(result("Image Fit")).toBeVisible();
    expect(host.querySelectorAll('.nd-menu-item[data-tooltip^="Image Fit"]')).toHaveLength(1);
    await search.fill("cover");
    await result("Image Fit · Cover").click();
    expect(lastNode()).toMatchObject({ kind: "fit", data: { mode: "cover" } });

    await addNode.click();
    await search.fill("tile");
    expect([...host.querySelectorAll<HTMLElement>('.nd-menu-item[data-tooltip^="Image Fit"]')]
      .map(row => row.dataset.tooltip)).toEqual(["Image Fit · Tile", "Image Fit · Tile Center"]);
    await userEvent.keyboard("{Enter}");
    expect(lastNode()).toMatchObject({ kind: "fit", data: { mode: "tile" } });

    await addNode.click();
    await search.fill("tile");
    await result("Image Fit · Tile Center").click();
    expect(lastNode()).toMatchObject({ kind: "fit", data: { mode: "tilecenter" } });

    await addNode.click();
    await search.fill("stretch");
    await result("Image Fit · Fill").click();
    expect(lastNode()).toMatchObject({ kind: "fit", data: { mode: "fill" } });

    await addNode.click();
    await search.fill("treble");
    await result("Audio FFT · Treble").click();
    expect(lastNode()).toMatchObject({ kind: "fft", data: { band: "treble" } });

    await addNode.click();
    await search.fill("multiply");
    await expect.element(result("Multiply")).toBeVisible();
    await result("Blend · Multiply").click();
    expect(lastNode()).toMatchObject({ kind: "blend", data: { mode: "multiply" } });

    const openFromOutput = async (node: string) => {
      host.querySelector<HTMLButtonElement>(`[data-port="${node}"][data-input=""]`)!.focus();
      await userEvent.keyboard("{Enter}");
    };
    await openFromOutput(video.id);
    await search.fill("conatin");
    await result("Image Fit · Contain").click();
    expect(lastNode()).toMatchObject({ kind: "fit", data: { mode: "contain" } });
    expect(editor.graph.edges).toContainEqual({ from: video.id, to: lastNode().id, input: "image" });

    await openFromOutput(text.id);
    await search.fill("cover");
    await expect.element(result("Image Fit · Cover")).not.toBeInTheDocument();
    await search.fill("Image Fit");
    await result("Image Fit").click();
    expect(editor.graph.edges).toContainEqual({ from: text.id, to: lastNode().id, input: "mode" });
  } finally {
    host.remove();
  }
});

it("adds Previous Frame by its feedback alias and resizes an Arrange sequence", async () => {
  const editor = mountEditor({ nodes: [], edges: [], variables: [] });
  try {
    const addNode = page.getByRole("button", { name: "Add Node" });
    const search = page.getByRole("searchbox", { name: "Search nodes" });
    await addNode.click();
    await search.fill("feedback");
    await page.getByRole("button", { name: "Previous Frame", exact: true }).click();
    expect(editor.graph.nodes.at(-1)?.kind).toBe("previousFrame");
    const framesAgo = page.getByRole("spinbutton", { name: "Frames Ago" });
    await expect.element(framesAgo).toHaveValue(1);
    await framesAgo.fill("4");
    expect(editor.graph.nodes.at(-1)?.data.framesAgo).toBe(4);

    await addNode.click();
    await search.fill("arrange");
    await page.getByRole("button", { name: "Sequence · Arrange", exact: true }).click();
    expect(editor.graph.nodes.at(-1)).toMatchObject({ kind: "sequence", data: { mode: "arrange" } });
    await page.getByRole("button", { name: "Add image", exact: true }).click();
    await expect.element(page.getByRole("spinbutton", { name: "Cycles 2" })).toBeVisible();
    await page.getByRole("button", { name: "Remove last image", exact: true }).click();
    expect(editor.graph.nodes.at(-1)?.data.inputCount).toBe(1);
    await expect.element(page.getByRole("spinbutton", { name: "Cycles 2" })).not.toBeInTheDocument();
  } finally {
    editor.host.remove();
  }
});

it("creates a typed variable from an input drag and preserves an existing source", async () => {
  const opacity = makeNode("alpha", 460, 90);
  const image = makeNode("testCard", 30, 270);
  const output = makeNode("output", 460, 270);
  const original = { from: image.id, to: output.id, input: "image" };
  const editor = mountEditor({ nodes: [opacity, image, output], edges: [original], variables: [] });
  const { host } = editor;
  try {
    for (const [node, input, y, name, type] of [
      [opacity, "value", 110, "Fade", "number"],
      [output, "image", 430, "Screen", "visual"],
    ] as const) {
      const port = host.querySelector<HTMLButtonElement>(`[data-port="${node.id}"][data-input="${input}"]`)!;
      const bounds = port.getBoundingClientRect();
      const drag = { pointerId: 1, isPrimary: true, bubbles: true, button: 0 };
      port.dispatchEvent(new PointerEvent("pointerdown", {
        ...drag, clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2,
      }));
      document.dispatchEvent(new PointerEvent("pointerup", { ...drag, clientX: 250, clientY: y }));
      expect(host.querySelector<HTMLElement>(".nd-menu")?.hidden, name).toBe(false);
      await page.getByRole("group", { name: "Node categories" }).getByRole("button", { name: "Variables" }).click();
      await page.getByRole("button", { name: "Create Variable", exact: true }).click();
      await expect.element(page.getByRole("combobox", { name: "Variable type" })).toHaveAttribute("data-value", type);
      const draft = editor.graph.nodes.at(-1)!;
      const connected = { from: draft.id, to: node.id, input };
      expect(draft.kind).toBe("createVariable");
      expect(editor.graph.edges).toContainEqual(connected);
      expect(host.querySelector(`[data-port="${draft.id}"][data-input=""][data-type="${type}"]`)).not.toBeNull();
      if (node === output) {
        expect(editor.graph.edges).not.toContainEqual(original);
        expect(editor.graph.edges).toContainEqual({ from: image.id, to: draft.id, input: "value" });
      }
      await page.getByRole("textbox", { name: "Variable name" }).fill(name);
      await page.getByRole("button", { name: "Create", exact: true }).click();
      const variableNode = editor.graph.nodes.at(-1)!;
      expect(variableNode.id).toBe(draft.id);
      expect(variableNode.kind).toBe("variable");
      expect(editor.graph.variables[0]).toEqual({ id: variableNode.data.variable, name, type });
      expect(editor.graph.edges).toContainEqual(connected);
      await userEvent.keyboard("{Escape}");
    }
    expect(editor.graph.edges).not.toContainEqual(original);
    expect(editor.graph.edges).toContainEqual({ from: image.id, to: editor.graph.nodes.at(-1)!.id, input: "value" });
  } finally {
    host.remove();
  }
});
