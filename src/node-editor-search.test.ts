import { page, userEvent } from "vitest/browser";
import { expect, it } from "vitest";
import { NodeEditor, type GraphView } from "./node-editor";
import { makeNode, type Graph } from "./node-graph";
import { compileLiveGraph, readLiveGraph } from "./node-runtime";
import { initRegistry } from "./pattern-registry";
import { sidebarDrop } from "./node-sidebar-drag";
import { setupReference } from "./reference";
import "./nodesdevil.css";

function mountEditor(initial: Graph, view: GraphView = { x: 0, y: 0, zoom: 1, previews: [] }) {
  let graph = initial;
  const host = document.createElement("div");
  host.id = "node-editor";
  document.body.append(host);
  new NodeEditor(host, {
    graph,
    view,
    save: draft => { graph = draft; },
    run: () => null,
    setMotionFactor: () => false,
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

it("selects a Text Style font and can restore the inherited font", async () => {
  const style = makeNode("textStyle", 40, 40, { family: "Saved custom font" });
  const source = makeNode("constant", 260, 40, { mode: "text", value: "serif" });
  const wired = makeNode("textStyle", 40, 230);
  const cable = { from: source.id, to: wired.id, input: "family" };
  const editor = mountEditor({ nodes: [style, source, wired], edges: [cable], variables: [] });
  const font = page.getByRole("combobox", { name: "Font", exact: true });
  try {
    await expect.element(font).toHaveTextContent("Saved custom font");
    await font.click();
    await page.getByRole("option", { name: "Nunito", exact: true }).click();
    expect(editor.graph.nodes[0].data.family).toBe("Nunito");

    await font.click();
    await page.getByRole("option", { name: "Inherit", exact: true }).click();
    await expect.element(font).toHaveTextContent("Inherit");
    expect(editor.graph.nodes[0].data).not.toHaveProperty("family");
    expect(editor.graph.edges).toEqual([cable]);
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

it("lists Playback, Layout, and Signals alphabetically in Add Node and the Reference", async () => {
  const { host } = mountEditor({ nodes: [], edges: [], variables: [] });
  const reference = document.createElement("div");
  setupReference(reference);
  const expectAlphabetical = (names: string[]) => {
    expect(names.length).toBeGreaterThan(1);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en")));
  };
  try {
    await page.getByRole("button", { name: "Add Node" }).click();
    for (const category of ["Playback", "Layout", "Signals"]) {
      await page.getByRole("button", { name: category, exact: true }).click();
      expectAlphabetical([...host.querySelectorAll(".nd-menu-item")].map(row => row.textContent!));

      const links = [...reference.querySelectorAll<HTMLAnchorElement>(`#ref-nav-${category.toLowerCase()} a`)];
      expectAlphabetical(links.map(link => link.textContent!.replace(/\(\)$/, "")));
      const section = reference.querySelector(`#ref-cat-${category}`)!.closest("section")!;
      expect([...section.querySelectorAll(".ref-entry")].map(entry => `#${entry.id}`)).toEqual(links.map(link => link.hash));
    }
  } finally {
    host.remove();
  }
});

it("adds Transform alongside Position, Rotate, and Scale under Layout", async () => {
  const editor = mountEditor({ nodes: [], edges: [], variables: [] });
  try {
    await page.getByRole("button", { name: "Add Node" }).click();
    await page.getByRole("button", { name: "Layout", exact: true }).click();
    const layout = page.getByRole("region", { name: "Layout" });
    for (const name of ["Position", "Rotate", "Scale"]) {
      await expect.element(layout.getByRole("button", { name, exact: true })).toBeVisible();
    }
    await layout.getByRole("button", { name: "Transform", exact: true }).click();
    expect(editor.graph.nodes).toMatchObject([{ kind: "transform" }]);
    await expect.element(page.getByRole("spinbutton", { name: "Position X", exact: true })).toHaveValue(0.5);
    await expect.element(page.getByRole("spinbutton", { name: "Scale X", exact: true })).toHaveAttribute("placeholder", "Uniform");
    const rotation = page.getByRole("spinbutton", { name: "Rotate Z", exact: true });
    await rotation.fill("0.25");
    expect(editor.graph.nodes[0].data.rotateZ).toBe(0.25);
  } finally {
    editor.host.remove();
  }
});

it("finds Crossfade and Remap Range under Expressions", async () => {
  const source = makeNode("constant", 300, 100, { mode: "number", value: 0.5 });
  const editor = mountEditor({ nodes: [source], edges: [], variables: [] });
  const { host } = editor;
  const menuButton = (name: string) => page.getByRole("button", { name, exact: true });
  const search = page.getByRole("searchbox", { name: "Search nodes" });
  try {
    await menuButton("Add Node").click();
    await menuButton("Signals").click();
    await expect.element(menuButton("Keyboard Button")).toBeVisible();
    await expect.element(menuButton("Crossfade")).not.toBeInTheDocument();
    await expect.element(menuButton("Remap Range")).not.toBeInTheDocument();

    await menuButton("Expressions").click();
    await expect.element(menuButton("Crossfade")).toBeVisible();
    await expect.element(menuButton("Remap Range")).toBeVisible();
    await search.fill("Crossfade");
    await expect.element(menuButton("Crossfade")).toBeVisible();
    await search.fill("A/B Lerp");
    await menuButton("Crossfade").click();
    const crossfade = editor.graph.nodes.at(-1)!;
    expect(crossfade.kind).toBe("mixAB");
    const crossfadeCard = host.querySelector(`[data-node-id="${crossfade.id}"]`)!;
    expect(crossfadeCard.querySelector('.nd-port[data-input="a"]')?.hasAttribute("data-type")).toBe(false);
    expect(crossfadeCard.querySelector('.nd-port[data-input=""]')?.hasAttribute("data-type")).toBe(false);
    expect(crossfadeCard.querySelector('.nd-port[data-input="mix"]')?.getAttribute("data-type")).toBe("number");

    host.querySelector<HTMLButtonElement>(`[data-port="${source.id}"][data-input=""]`)!.focus();
    await userEvent.keyboard("{Enter}");
    await search.fill("Remap Range");
    await expect.element(menuButton("Remap Range")).toHaveAttribute("data-category", "Expressions");
    await menuButton("Remap Range").click();
    const remap = editor.graph.nodes.at(-1)!;
    expect(remap.kind).toBe("range");
    expect(editor.graph.edges).toContainEqual({ from: source.id, to: remap.id, input: "signal" });
  } finally {
    host.remove();
  }
});

it("adds the Rounding node from Expressions", async () => {
  const editor = mountEditor({ nodes: [], edges: [], variables: [] });
  try {
    await page.getByRole("button", { name: "Add Node" }).click();
    await page.getByRole("button", { name: "Expressions", exact: true }).click();
    await page.getByRole("region", { name: "Expressions" }).getByRole("button", { name: "Rounding", exact: true }).click();
    expect(editor.graph.nodes).toMatchObject([{ kind: "rounding" }]);
    await expect.element(page.getByRole("spinbutton", { name: "Value" })).toHaveValue(0);
  } finally {
    editor.host.remove();
  }
});

it("shows the operand types of Expressions in the menu and on the graph", async () => {
  const add = makeNode("expression", 40, 100, { mode: "add" });
  const multiply = makeNode("expression", 280, 100, { mode: "multiply" });
  const imageAdd = makeNode("expression", 280, 300, { mode: "add" });
  const source = makeNode("texture", 40, 300);
  const conversion = makeNode("convert", 510, 100);
  const { host } = mountEditor({
    nodes: [add, multiply, imageAdd, source, conversion],
    edges: [{ from: source.id, to: imageAdd.id, input: "a" }],
    variables: [],
  });
  const node = (id: string) => host.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
  const port = (id: string, input: string) => node(id).querySelector<HTMLElement>(`.nd-port[data-input="${input}"]`)!;
  try {
    expect(port(multiply.id, "a").dataset.type).toBe("number");
    expect(port(multiply.id, "").dataset.type).toBe("number");
    expect(port(multiply.id, "a").dataset.tooltip).toMatch(/Float.*Image to Float/s);
    expect(port(add.id, "a").dataset.type).toBeUndefined();
    expect(port(add.id, "a").dataset.tooltip).toContain("Float, Color, Image, Text");
    expect(port(imageAdd.id, "a").dataset.type).toBe("visual");
    const color = (element: Element) => getComputedStyle(element).backgroundColor;
    const categoryGreen = "rgb(88, 211, 50)";
    for (const expression of [add, multiply, imageAdd]) {
      expect(color(node(expression.id).querySelector("header")!)).toBe(categoryGreen);
    }
    expect(getComputedStyle(node(conversion.id).querySelector(".nd-cable-handle")!).boxShadow).toContain(categoryGreen);
    expect(color(port(imageAdd.id, "a"))).toBe(color(port(source.id, "")));

    await page.getByRole("button", { name: "Add Node" }).click();
    const category = page.getByRole("button", { name: "Expressions", exact: true });
    expect(color(category.element())).toBe(categoryGreen);
    await category.click();
    const results = page.getByRole("region", { name: "Expressions" });
    expect(color(results.getByRole("heading").element())).toBe(categoryGreen);
    const addChoice = results.getByRole("button", { name: "Add", exact: true });
    const multiplyChoice = results.getByRole("button", { name: "Multiply", exact: true });
    await expect.element(multiplyChoice).toHaveAttribute("data-type", "number");
    await expect.element(addChoice).not.toHaveAttribute("data-type");
    expect(getComputedStyle(multiplyChoice.element(), "::before").backgroundColor).toBe(color(port(multiply.id, "a")));
    expect(getComputedStyle(addChoice.element(), "::before").backgroundColor).toBe("rgb(123, 123, 123)");
    await multiplyChoice.hover();
    await expect.element(page.getByRole("tooltip")).toHaveTextContent(/Float.*Image to Float/s);
  } finally {
    host.remove();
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

it("finds Solid, procedural sources, and the Scale mode of Modulate", async () => {
  const editor = mountEditor({ nodes: [], edges: [], variables: [] });
  try {
    const add = page.getByRole("button", { name: "Add Node" });
    const search = page.getByRole("searchbox", { name: "Search nodes" });
    for (const [query, label, expected] of [
      ["solid", "Color · Solid", { kind: "color", data: { mode: "solid" } }],
      ["noise", "Noise", { kind: "noise" }],
      ["modulate scale", "Modulate · Scale", { kind: "modulate", data: { mode: "scale" } }],
    ] as const) {
      await add.click();
      await search.fill(query);
      await page.getByRole("button", { name: label, exact: true }).click();
      expect(editor.graph.nodes.at(-1)).toMatchObject(expected);
    }
  } finally {
    editor.host.remove();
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

it("defaults a new Create Variable node to String", async () => {
  const editor = mountEditor({ nodes: [], edges: [], variables: [] });
  try {
    await page.getByRole("button", { name: "Add Node" }).click();
    await page.getByRole("searchbox", { name: "Search nodes" }).fill("Create Variable");
    await page.getByRole("button", { name: "Create Variable", exact: true }).click();
    await expect.element(page.getByRole("combobox", { name: "Variable type" })).toHaveAttribute("data-value", "text");
    await page.getByRole("textbox", { name: "Variable name" }).fill("Caption");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    expect(editor.graph.variables[0]).toMatchObject({ name: "Caption", type: "text" });
    expect(editor.host.querySelector('[data-kind="variable"] .nd-node-title')?.textContent).toBe("Set Caption");
  } finally {
    editor.host.remove();
  }
});

it("keeps unwired Set Value fields in sync and restores the default after unplugging a setter", async () => {
  const source = makeNode("constant", 40, 40, { mode: "boolean", value: false });
  const wired = makeNode("variable", 290, 40, { mode: "set", variable: "enabled" });
  const manual = makeNode("variable", 40, 190, { mode: "set", variable: "enabled" });
  const combined = makeNode("variable", 290, 190, { variable: "enabled" });
  const getter = makeNode("variable", 540, 40, { mode: "get", variable: "enabled" });
  const editor = mountEditor({
    nodes: [source, wired, manual, combined, getter],
    edges: [{ from: source.id, to: wired.id, input: "value" }],
    variables: [{ id: "enabled", name: "Enabled", type: "boolean" }],
  });
  const field = (id: string) => page.elementLocator(editor.host.querySelector(`[data-node-id="${id}"]`)!)
    .getByRole("checkbox", { name: "Set Value" });
  const title = (id: string) => editor.host.querySelector(`[data-node-id="${id}"] .nd-node-title`)?.textContent;
  try {
    expect(title(manual.id)).toBe("Set Enabled");
    expect(title(getter.id)).toBe("Enabled");
    for (const setter of [wired, manual]) {
      const card = page.elementLocator(editor.host.querySelector(`[data-node-id="${setter.id}"]`)!);
      await expect.element(card.getByRole("button", { name: "Variable Get Value output (boolean)", exact: true })).toBeVisible();
    }
    await expect.element(field(wired.id)).not.toBeInTheDocument();
    await field(manual.id).click();
    await expect.element(field(combined.id)).toBeChecked();
    expect(readLiveGraph(editor.graph)(combined.id)).toBe(false);

    editor.host.querySelector(`[data-port="${wired.id}"][data-input="value"]`)!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    await expect.element(field(wired.id)).toBeChecked();
    expect(readLiveGraph(editor.graph)(combined.id)).toBe(true);

    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await undo.click();
    await expect.element(field(wired.id)).not.toBeInTheDocument();
    await undo.click();
    await expect.element(field(combined.id)).not.toBeChecked();
  } finally {
    editor.host.remove();
  }
});

it("places a new node in nearby free space and leaves existing cards in place", async () => {
  const below = makeNode("brightness", 109, 197);
  const right = makeNode("brightness", 256, 118);
  const distant = makeNode("testCard", 640, 420);
  const original: Graph = { nodes: [below, right, distant], edges: [], variables: [] };
  const editor = mountEditor(original);
  const viewport = editor.host.querySelector(".nd-viewport")!;
  try {
    const { left, top } = viewport.getBoundingClientRect();
    viewport.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: left + 105, clientY: top + 120 }));
    await page.getByRole("searchbox", { name: "Search nodes" }).fill("Brightness");
    await page.getByRole("button", { name: "Brightness", exact: true }).click();
    const inserted = editor.graph.nodes.at(-1)!;
    expect(editor.graph.nodes.slice(0, -1)).toEqual(original.nodes);
    const card = (id: string) => editor.host.querySelector<HTMLElement>(`[data-node-id="${id}"]`)!;
    const distance = Math.hypot(inserted.x - 105, inserted.y - 120);
    expect(distance).toBeGreaterThan(0);
    expect(distance).toBeLessThanOrEqual(card(inserted.id).offsetWidth + 24);
    const rect = card(inserted.id).getBoundingClientRect();
    for (const node of original.nodes) {
      const other = card(node.id).getBoundingClientRect();
      expect(Math.max(rect.left - other.right, other.left - rect.right, rect.top - other.bottom, other.top - rect.bottom))
        .toBeGreaterThanOrEqual(23.9);
    }
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    expect(editor.graph).toBe(original);
  } finally {
    editor.host.remove();
  }
});

it("puts the new node in front at the insertion point when nearby space is occupied", async () => {
  const nodes = [22, 86, 150, 214].flatMap(y => [26, 210, 394].map(x => makeNode("brightness", x, y)));
  const editor = mountEditor({ nodes, edges: [], variables: [] });
  try {
    const first = editor.host.querySelector(`[data-node-id="${nodes[0].id}"] .nd-node-title`)!;
    await page.elementLocator(first).click();
    await page.getByRole("button", { name: "Add Node" }).click();
    await page.getByRole("searchbox", { name: "Search nodes" }).fill("Brightness");
    await page.getByRole("button", { name: "Brightness", exact: true }).click();

    expect(editor.graph.nodes.slice(0, -1)).toEqual(nodes);
    const inserted = editor.graph.nodes.at(-1)!;
    expect(inserted).toMatchObject({ x: 26, y: 22 });
    const title = editor.host.querySelector(`[data-node-id="${inserted.id}"] .nd-node-title`)!;
    const { left, top, width, height } = title.getBoundingClientRect();
    expect(document.elementFromPoint(left + width / 2, top + height / 2)?.closest(".nd-node")).toBe(title.closest(".nd-node"));
  } finally {
    editor.host.remove();
  }
});

it("inserts near the clicked point on a cable without moving the destination chain", async () => {
  const source = makeNode("testCard", 20, 110);
  const destination = makeNode("scale", 410, 110);
  const output = makeNode("output", 690, 110);
  const original: Graph = { nodes: [source, destination, output], variables: [], edges: [
    { from: source.id, to: destination.id, input: "image" },
    { from: destination.id, to: output.id, input: "image" },
  ] };
  const view = { x: 75, y: 45, zoom: 0.75, previews: [] };
  const editor = mountEditor(original, view);
  try {
    const wire = editor.host.querySelector<SVGPathElement>(".nd-wire-hit")!;
    const point = wire.getPointAtLength(wire.getTotalLength() * 0.85).matrixTransform(wire.getScreenCTM()!);
    wire.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: point.x, clientY: point.y }));
    await page.elementLocator(editor.host.querySelector(".nd-menu")!).getByRole("button", { name: "Add Node" }).click();
    await page.getByRole("searchbox", { name: "Search nodes" }).fill("Brightness");
    await page.getByRole("button", { name: "Brightness", exact: true }).click();
    const inserted = editor.graph.nodes.at(-1)!;
    expect(editor.graph.nodes.slice(0, -1)).toEqual(original.nodes);
    const card = editor.host.querySelector<HTMLElement>(`[data-node-id="${inserted.id}"]`)!;
    const rect = card.getBoundingClientRect();
    const socket = card.querySelector(".nd-port[data-input='image']")!.getBoundingClientRect();
    expect(Math.hypot(rect.left + rect.width / 2 - point.x, socket.top + socket.height / 2 - point.y))
      .toBeLessThanOrEqual(rect.width + 24 * view.zoom + 0.1);
    const target = editor.host.querySelector(`[data-node-id="${destination.id}"]`)!.getBoundingClientRect();
    expect(Math.max(rect.left - target.right, target.left - rect.right, rect.top - target.bottom, target.top - rect.bottom))
      .toBeGreaterThanOrEqual(24 * view.zoom - 0.1);
    expect(editor.graph.edges).toEqual([
      original.edges[1], { from: source.id, to: inserted.id, input: "image" },
      { from: inserted.id, to: destination.id, input: "image" },
    ]);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    expect(editor.graph).toBe(original);
    await page.getByRole("button", { name: "Redo", exact: true }).click();
    expect(editor.graph.nodes.at(-1)).toBe(inserted);
    await page.getByRole("button", { name: "Undo", exact: true }).click();

    sidebarDrop({ kind: "brightness" }, point.x, point.y, true);
    const dropped = editor.graph.nodes.at(-1)!;
    expect(dropped.kind).toBe("brightness");
    expect(editor.graph.nodes.slice(0, -1)).toEqual(original.nodes);
    expect(editor.graph.edges).toContainEqual({ from: source.id, to: dropped.id, input: "image" });
    expect(editor.graph.edges).toContainEqual({ from: dropped.id, to: destination.id, input: "image" });
  } finally {
    editor.host.remove();
  }
});

it("keeps the Opacity cable when switching modes", async () => {
  const opacity = makeNode("alpha", 290, 40, { value: 0.4 });
  const amount = makeNode("constant", 40, 40, { value: 0.25 });
  const edges = [{ from: amount.id, to: opacity.id, input: "value" }];
  const editor = mountEditor({ nodes: [amount, opacity], edges, variables: [] });
  const mode = () => page.elementLocator(editor.host.querySelector(`[data-node-id="${opacity.id}"]`)!)
    .getByRole("combobox", { name: "Mode", exact: true });
  const valuePort = `[data-port="${opacity.id}"][data-input="value"]`;
  const recentKey = "nodesdevil-recent-colors";
  const recent = localStorage.getItem(recentKey);
  try {
    await expect.element(mode()).toHaveTextContent("Uniform");
    await mode().click();
    await expect.element(page.getByRole("option", { name: "Black to Transparent", exact: true })).not.toBeInTheDocument();
    await page.getByRole("option", { name: "Color Key", exact: true }).click();
    expect(editor.host.querySelector(valuePort)).toBeNull();
    expect(editor.graph.edges).toEqual(edges);
    await expect.element(page.getByRole("spinbutton", { name: "Tolerance" })).toHaveValue(0.35);
    const swatch = page.getByRole("button", { name: "Background Color", exact: true });
    await expect.element(swatch).toHaveAttribute("title", "#000000");
    await swatch.click();
    const picker = page.getByRole("dialog", { name: "Background Color picker" });
    await expect.element(picker.getByRole("slider", { name: "Alpha" })).not.toBeInTheDocument();
    await picker.getByRole("textbox", { name: "Hex" }).fill("#0080ff");
    await userEvent.keyboard("{Enter}{Escape}");
    expect(editor.graph.nodes[1].data.keyColor).toEqual({ hex: "#0080ff", alpha: 1 });
    await mode().click();
    await page.getByRole("option", { name: "Uniform", exact: true }).click();
    expect(editor.host.querySelector(valuePort)).not.toBeNull();
    expect(editor.graph.nodes[1].data.value).toBe(0.4);
    expect(editor.graph.edges).toEqual(edges);
  } finally {
    editor.host.remove();
    if (recent === null) localStorage.removeItem(recentKey);
    else localStorage.setItem(recentKey, recent);
  }
});

it("creates a typed variable from an input drag and preserves an existing source", async () => {
  const opacity = makeNode("alpha", 460, 90);
  const text = makeNode("text", 460, 180);
  const image = makeNode("testCard", 30, 270);
  const output = makeNode("output", 460, 270);
  const original = { from: image.id, to: output.id, input: "image" };
  const editor = mountEditor({ nodes: [opacity, text, image, output], edges: [original], variables: [] });
  const { host } = editor;
  try {
    for (const [node, input, x, y, name, type] of [
      [opacity, "value", 250, 110, "Fade", "number"],
      [text, "content", 120, 245, "Caption", "text"],
      [output, "image", 250, 430, "Screen", "visual"],
    ] as const) {
      const port = host.querySelector<HTMLButtonElement>(`[data-port="${node.id}"][data-input="${input}"]`)!;
      const bounds = port.getBoundingClientRect();
      const drag = { pointerId: 1, isPrimary: true, bubbles: true, button: 0 };
      port.dispatchEvent(new PointerEvent("pointerdown", {
        ...drag, clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2,
      }));
      document.dispatchEvent(new PointerEvent("pointerup", { ...drag, clientX: x, clientY: y }));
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
