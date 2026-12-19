import { describe, expect, it } from "vitest";
import { examples } from "./examples";
import { createExampleGraph } from "./node-examples";
import { exportNodeCode } from "./node-code";
import type { BakeSegment } from "./effect-fields";
import { makeNode, starterGraph, VIDEO_TEST_CARD, withEdge, type Graph } from "./node-graph";
import { compileLiveGraph, readLiveGraph } from "./node-runtime";
import { parseProject, serializeProject } from "./node-session";
import { collectScreens, initRegistry, resetRegistry } from "./pattern-registry";
import { runTranspiled } from "./eval-sandbox";
import { transpile } from "./transpiler";
import { loadVideo, removeMedia, updateEntry } from "./media-registry";

function runExport(code: string) {
  initRegistry();
  resetRegistry();
  runTranspiled(transpile(code).code, { setCpm: () => {}, nodeGraphValues: readLiveGraph });
  return collectScreens();
}

describe("PicoDevil node export", () => {
  it("preserves a variable's shared default in projects and gives the connected setter priority in exports", () => {
    const image = makeNode("screen", 0, 0, { pattern: "red" });
    const position = makeNode("position", 0, 0);
    const output = makeNode("output", 0, 0);
    const getter = makeNode("variable", 0, 0, { mode: "get", variable: "amount" });
    const setter = makeNode("variable", 0, 0, { mode: "set", variable: "amount" });
    const constant = makeNode("constant", 0, 0, { mode: "number", value: 0 });
    const draft: Graph = {
      nodes: [image, position, output, getter, setter, constant],
      edges: [
        { from: image.id, to: position.id, input: "image" },
        { from: getter.id, to: position.id, input: "x" },
        { from: position.id, to: output.id, input: "image" },
      ],
      variables: [{ id: "amount", name: "Amount", type: "number", value: 0.25 }],
    };
    const view = { x: 0, y: 0, zoom: 1, previews: [] };
    const connected = withEdge(draft, { from: setter.id, to: position.id, input: "y" });
    expect(connected).toBeDefined();
    const restored = parseProject(serializeProject({ id: "test", name: "Test", draft: connected!, view }, []))!.draft;
    const wired = withEdge(restored, { from: constant.id, to: setter.id, input: "value" })!;
    for (const [graph, expected] of [[restored, 0.25], [wired, 0]] as const) {
      expect(readLiveGraph(graph)(getter.id)).toBe(expected);
      const code = exportNodeCode(graph, []);
      for (const screen of [...runExport(code), ...compileLiveGraph(graph).screens]) {
        expect(screen.queryArc(0, 0)[0].value).toMatchObject({ x: expected, y: expected });
      }
    }
  });

  it("rounds fixed and patterned values to integers in the graph and exported code", () => {
    const image = makeNode("screen", 0, 0, { pattern: "red" });
    const rounding = makeNode("rounding", 0, 0, { value: 1.6 });
    const position = makeNode("position", 0, 0);
    const output = makeNode("output", 0, 0);
    const graph: Graph = { nodes: [image, rounding, position, output], variables: [], edges: [
      { from: rounding.id, to: position.id, input: "x" },
      { from: image.id, to: position.id, input: "image" },
      { from: position.id, to: output.id, input: "image" },
    ] };
    const screens = () => [...runExport(exportNodeCode(graph, [])), ...compileLiveGraph(graph).screens];
    for (const screen of screens()) {
      expect(screen.queryArc(0, 0)[0].value.x).toBe(2);
    }

    const signal = makeNode("numberPattern", 0, 0, { pattern: "1.4 1.5 -1.5 -1.6 -0.2" });
    graph.nodes.push(signal);
    graph.edges.push({ from: signal.id, to: rounding.id, input: "value" });
    for (const screen of screens()) {
      const positions = [0.1, 0.3, 0.5, 0.7, 0.9].map(cycle => screen.queryArc(cycle, cycle)[0].value.x);
      expect(positions).toEqual([1, 2, -1, -2, 0]);
    }
  });

  it("keeps the top-left sample when exporting a Mask wired to a Float input", () => {
    const graph = starterGraph();
    const [image, output] = graph.nodes;
    const factor = makeNode("constant", 0, 0, { mode: "number", value: 0.25 });
    const ramp = makeNode("colorRamp", 0, 0, {
      "stop-start": { hex: "#000000", alpha: 0 }, "stop-end": { hex: "#ffffff", alpha: 1 },
    });
    const position = makeNode("position", 0, 0);
    graph.nodes.push(factor, ramp, position);
    graph.edges = [
      { from: factor.id, to: ramp.id, input: "factor" },
      { from: ramp.id, output: "mask", to: position.id, input: "x" },
      { from: image.id, to: position.id, input: "image" },
      { from: position.id, to: output.id, input: "image" },
    ];
    const exported = runExport(exportNodeCode(graph, []));
    expect(exported.at(-1)!.queryArc(0, 0)[0].value.x).toBe(0.25);
  });

  it("exports the Texture test card as native code for the default and explicit selection", () => {
    const graph = starterGraph();
    const [texture, output] = graph.nodes;
    expect(texture.kind).toBe("texture");
    const code = exportNodeCode(graph, []);
    expect(code).toContain("$: stack(");
    expect(code).not.toContain("nodeGraph");
    expect(exportNodeCode({ ...graph, nodes: [{ ...texture, data: { media: VIDEO_TEST_CARD } }, output] }, [])).toBe(code);
    expect(runExport(code)[0].queryArc(0, 0).length).toBeGreaterThan(1);
  });

  it("uses the previous frame as a source and exports a separate effect pass", () => {
    const previous = makeNode("previousFrame", 0, 0);
    const barrel = makeNode("barrel", 0, 0, { value: 0.3 });
    const bake = makeNode("bakeEffects", 0, 0);
    const crop = makeNode("crop", 0, 0, { x: 0.25, width: 0.5 });
    const output = makeNode("output", 0, 0);
    const nodes = [previous, barrel, bake, crop, output];
    const graph: Graph = { nodes, variables: [], edges: nodes.slice(1).map((node, i) =>
      ({ from: nodes[i].id, to: node.id, input: "image" })) };
    const code = exportNodeCode(graph, []);
    expect(code).toContain('$: s("prev")\n  .barrel(0.3)\n  .render()\n  .crop(0.25, 0.5, 0.5, 1)');
    const exported = runExport(code);
    for (const screen of [...exported, ...compileLiveGraph(graph).screens]) {
      const [hap] = screen.queryArc(0, 0);
      expect(hap.value).toMatchObject({ _type: "pattern", src: "prev", cropx: 0.25, cropw: 0.5 });
      expect(hap.value._bakeSegments).toHaveLength(1);
    }
  });

  it("automatically bakes each repeated Barrel, even across a layout node", () => {
    const nodes = [
      makeNode("previousFrame", 0, 0),
      makeNode("barrel", 0, 0, { value: 0.2 }),
      makeNode("scale", 0, 0, { value: 0.5 }),
      makeNode("barrel", 0, 0, { value: 0.4 }),
      makeNode("barrel", 0, 0, { value: 0.6 }),
      makeNode("output", 0, 0),
    ];
    const graph: Graph = { nodes, variables: [], edges: nodes.slice(1).map((node, i) =>
      ({ from: nodes[i].id, to: node.id, input: "image" })) };
    const code = exportNodeCode(graph, []);
    expect(code.match(/\.renderBeforeEffect\('barrel'\)/g)).toHaveLength(2);
    for (const screen of [...runExport(code), ...compileLiveGraph(graph).screens]) {
      const { value } = screen.queryArc(0, 0)[0];
      expect(value).toMatchObject({ barrel: 0.6, scaleX: 0.5, scaleY: 0.5 });
      expect(value._bakeSegments.map(({ effects }: BakeSegment) => effects)).toEqual([{ barrel: 0.2 }, { barrel: 0.4 }]);
    }
  });

  it("keeps compatible effects in one pass and bakes only conflicting tiles in a stack", () => {
    const source = makeNode("previousFrame", 0, 0);
    const brightness = makeNode("brightness", 0, 0, { value: 0.2 });
    const stack = makeNode("stack", 0, 0, { mode: "overlay" });
    const barrel = makeNode("barrel", 0, 0, { value: 0.4 });
    const contrast = makeNode("contrast", 0, 0, { value: 1.5 });
    const output = makeNode("output", 0, 0);
    const graph: Graph = { nodes: [source, brightness, stack, barrel, contrast, output], variables: [], edges: [
      { from: source.id, to: brightness.id, input: "image" },
      { from: brightness.id, to: stack.id, input: "image" },
      { from: source.id, to: stack.id, input: "second" },
      { from: stack.id, to: barrel.id, input: "image" },
      { from: barrel.id, to: contrast.id, input: "image" },
      { from: contrast.id, to: output.id, input: "image" },
    ] };
    const code = exportNodeCode(graph, []);
    expect(code.match(/\.renderBeforeEffect\('barrel'\)/g)).toHaveLength(1);
    expect(code).not.toContain(".renderBeforeEffect('contrast')");
    for (const screen of [...runExport(code), ...compileLiveGraph(graph).screens]) {
      const tiles = screen.queryArc(0, 0).map(hap => hap.value);
      expect(tiles).toHaveLength(2);
      expect(tiles.every(tile => tile.barrel === 0.4 && tile.contrast === 1.5)).toBe(true);
      expect(tiles.map(tile => tile._bakeSegments?.map(({ effects }: BakeSegment) => effects))).toEqual([[{ brightness: 0.2 }], undefined]);
    }
  });

  it("reads a fixed or patterned frame offset in both the graph and exported code", () => {
    const previous = makeNode("previousFrame", 0, 0, { framesAgo: 4 });
    const output = makeNode("output", 0, 0);
    const graph: Graph = { nodes: [previous, output], variables: [],
      edges: [{ from: previous.id, to: output.id, input: "image" }] };
    const code = exportNodeCode(graph, []);
    expect(code).toContain('s("prev:4")');
    for (const screen of [...runExport(code), ...compileLiveGraph(graph).screens]) {
      expect(screen.queryArc(0, 0)[0].value.src).toBe("prev:4");
    }

    const offsets = makeNode("numberPattern", 0, 0, { pattern: "0 3 20" });
    graph.nodes.push(offsets);
    graph.edges.push({ from: offsets.id, to: previous.id, input: "framesAgo" });
    for (const screen of [...runExport(exportNodeCode(graph, [])), ...compileLiveGraph(graph).screens]) {
      const sources = [0.1, 0.5, 0.9].map(cycle => screen.queryArc(cycle, cycle)[0].value.src);
      expect(sources).toEqual(["prev", "prev:3", "prev:8"]);
    }
  });

  it("scrubs a trimmed video with a numeric pattern in the graph and exported code", () => {
    const video = makeNode("screen", 0, 0, { pattern: "clip.mp4" });
    const trim = makeNode("videoTrim", 0, 0, { mode: "duration", begin: 0.25, duration: 0.5 });
    const positions = makeNode("numberPattern", 0, 0, { pattern: "0 0.5 1" });
    const scrub = makeNode("scrub", 0, 0);
    const output = makeNode("output", 0, 0);
    const graph: Graph = { nodes: [video, trim, positions, scrub, output], variables: [], edges: [
      { from: video.id, to: trim.id, input: "image" },
      { from: trim.id, to: scrub.id, input: "image" },
      { from: positions.id, to: scrub.id, input: "value" },
      { from: scrub.id, to: output.id, input: "image" },
    ] };
    const exported = runExport(exportNodeCode(graph, []));
    for (const screen of [...exported, ...compileLiveGraph(graph).screens]) {
      const samples = [0.1, 0.5, 0.9].map(cycle => screen.queryArc(cycle, cycle)[0].value);
      expect(samples.map(({ begin, end }) => [begin, end])).toEqual([[0.25, 0.25], [0.5, 0.5], [0.75, 0.75]]);
    }
  });

  it("arranges connected images for different cycle lengths and preserves literal QR payloads", () => {
    const first = makeNode("qr", 0, 0, { payload: "https://example.com/a/b" });
    const second = makeNode("vignette", 0, 0, { value: 1.5 });
    const sequence = makeNode("sequence", 0, 0, { mode: "arrange", inputCount: 2, "cycles-1": 1.5, "cycles-2": 0.5 });
    const output = makeNode("output", 0, 0);
    const graph: Graph = { nodes: [first, second, sequence, output], variables: [], edges: [
      { from: first.id, to: sequence.id, input: "image" },
      { from: second.id, to: sequence.id, input: "image-2" },
      { from: sequence.id, to: output.id, input: "image" },
    ] };
    const code = exportNodeCode(graph, []);
    expect(code).toContain("arrange([1.5, qr('https://example.com/a/b')], [0.5, vignette(1.5)])");
    const exported = runExport(code);
    for (const screen of [...exported, ...compileLiveGraph(graph).screens]) {
      expect(screen.queryArc(1.25, 1.25)[0].value).toMatchObject({ _type: "qr", data: "https://example.com/a/b" });
      expect(screen.queryArc(1.75, 1.75)[0].value).toMatchObject({ _type: "vignette", vignette: 1.5 });
    }
  });

  it("exports time-shifted echo copies with the same opacity as the graph", () => {
    const color = makeNode("color", 0, 0);
    const echo = makeNode("echo", 0, 0, { copies: 3, delay: 0.125, decay: 0.5 });
    const output = makeNode("output", 0, 0);
    const graph: Graph = { nodes: [color, echo, output], variables: [], edges: [
      { from: color.id, to: echo.id, input: "image" },
      { from: echo.id, to: output.id, input: "image" },
    ] };
    const code = exportNodeCode(graph, []);
    expect(code).toContain(".echo(3, 0.125, 0.5)");
    const exported = runExport(code);
    for (const screen of [...exported, ...compileLiveGraph(graph).screens]) {
      const haps = screen.queryArc(0.5, 0.5);
      expect(haps.map(hap => Number(hap.whole?.begin))).toEqual([0, 0.125, 0.25]);
      expect(haps.map(hap => hap.value.alpha)).toEqual([1, 0.5, 0.25]);
    }
  });

  it("fits a clip with known duration to a fractional number of cycles", () => {
    const name = "fit-test-video";
    loadVideo(name, "/fit-test.mp4");
    updateEntry(name, { duration: 6 });
    try {
      const video = makeNode("screen", 0, 0, { pattern: name });
      const fit = makeNode("fitPlayback", 0, 0, { mode: "cycles", value: 1.5 });
      const output = makeNode("output", 0, 0);
      const graph: Graph = { nodes: [video, fit, output], variables: [], edges: [
        { from: video.id, to: fit.id, input: "image" },
        { from: fit.id, to: output.id, input: "image" },
      ] };
      const code = exportNodeCode(graph, []);
      expect(code).toContain(".loopAt(1.5)");
      const exported = runExport(code);
      for (const screen of [...exported, ...compileLiveGraph(graph).screens]) {
        const [hap] = screen.queryArc(0, 0);
        expect(Number(hap.whole?.end)).toBe(1.5);
        expect(hap.value.speed).toBe(2);
      }
    } finally { removeMedia(name); }
  });

  it("writes connected position signals and literal coordinates as PicoDevil controls", () => {
    const color = makeNode("color", 12, 18, { color: { hex: "#ff0000", alpha: 1 } });
    const wave = makeNode("waveform", 0, 0);
    const range = makeNode("range", 0, 0, { min: 0.2, max: 0.8 });
    const position = makeNode("position", 300, 400, { y: 0.75 });
    const output = makeNode("output", 0, 0);
    const graph: Graph = {
      nodes: [color, wave, range, position, output],
      edges: [
        { from: wave.id, to: range.id, input: "signal" },
        { from: color.id, to: position.id, input: "image" },
        { from: range.id, to: position.id, input: "x" },
        { from: position.id, to: output.id, input: "image" },
      ],
      variables: [],
    };
    const code = exportNodeCode(graph, []);
    expect(code).toContain("$: color('#ff0000')\n  .x(sine.range(0.2, 0.8))\n  .y(0.75)");
    expect(code).not.toContain("nodeGraph");
    const [screen] = runExport(code);
    const [reference] = compileLiveGraph(graph).screens;
    for (const cycle of [0, 0.25, 0.5, 0.75]) {
      const result = screen.queryArc(cycle, cycle)[0].value;
      expect({ colorAlpha: 1, ...result }).toEqual(reference.queryArc(cycle, cycle)[0].value);
    }
  });

  it("applies position, rotation, and scale together in live graphs and code exports", () => {
    const source = makeNode("color", 0, 0);
    const transform = makeNode("transform", 0, 0, {
      positionY: 0.75, rotateX: 0.125, rotateY: -0.125, rotateZ: 0.25, scale: 0.8, scaleY: 0,
    });
    const positions = makeNode("numberPattern", 0, 0, { pattern: "0.25 0.75" });
    const output = makeNode("output", 0, 0);
    const graph: Graph = {
      nodes: [source, transform, positions, output], variables: [],
      edges: [
        { from: source.id, to: transform.id, input: "image" },
        { from: positions.id, to: transform.id, input: "positionX" },
        { from: transform.id, to: output.id, input: "image" },
      ],
    };

    const saved = serializeProject({
      id: "transform-test", name: "Transform", draft: graph, dirty: false,
      view: { x: 0, y: 0, zoom: 1, previews: [] },
    }, []);
    const restored = parseProject(saved)!.draft;
    const code = exportNodeCode(restored, []);
    expect(code).not.toContain("nodeGraph");
    const [exported] = runExport(code);
    const [live] = compileLiveGraph(restored).screens;
    for (const screen of [exported, live]) {
      expect(screen.queryArc(0.25, 0.25)[0].value).toMatchObject({
        x: 0.25, y: 0.75, rotateX: 0.125, rotateY: -0.125, rotateZ: 0.25, scaleX: 0.8, scaleY: 0,
      });
      expect(screen.queryArc(0.75, 0.75)[0].value.x).toBe(0.75);
    }

    transform.data = {};
    graph.edges.splice(1, 1);
    const [defaultExport] = runExport(exportNodeCode(graph, []));
    const [defaultLive] = compileLiveGraph(graph).screens;
    for (const screen of [defaultExport, defaultLive]) {
      expect(screen.queryArc(0, 0)[0].value).toMatchObject({
        x: 0.5, y: 0.5, rotateZ: 0, scaleX: 1, scaleY: 1,
      });
    }
  });

  it("exports the values and connections of sequenced Color inputs", () => {
    const source = makeNode("color", 0, 0, { color: { hex: "#0000ff", alpha: 0.5 } });
    const pattern = makeNode("color", 0, 0, {
      mode: "pattern", inputCount: 2, "color-1": { hex: "#ff0000", alpha: 1 },
    });
    const output = makeNode("output", 0, 0);
    const graph: Graph = {
      nodes: [source, pattern, output], variables: [],
      edges: [
        { from: source.id, to: pattern.id, input: "color-2" },
        { from: pattern.id, to: output.id, input: "image" },
      ],
    };
    const [screen] = runExport(exportNodeCode(graph, []));
    expect(screen.queryArc(0.25, 0.25)[0].value).toMatchObject({ color: "#ff0000", colorAlpha: 1 });
    expect(screen.queryArc(0.75, 0.75)[0].value).toMatchObject({ color: "#0000ff", colorAlpha: 0.5 });
  });

  it("preserves literal text through the PicoDevil transpiler", () => {
    const content = "It's a \"draft\".\nC:\\media";
    const text = makeNode("text", 0, 0, { content });
    const output = makeNode("output", 0, 0);
    const graph: Graph = {
      nodes: [text, output], edges: [{ from: text.id, to: output.id, input: "image" }], variables: [],
    };
    const [screen] = runExport(exportNodeCode(graph, []));
    expect(screen.queryArc(0, 0)[0].value.text).toBe(content);
  });

  it("keeps native position controls after opacity masks", () => {
    const color = makeNode("color", 0, 0);
    const ramp = makeNode("colorRamp", 0, 0);
    const opacity = makeNode("alpha", 0, 0);
    const position = makeNode("position", 0, 0, { x: 0.25, y: 0.75 });
    const output = makeNode("output", 0, 0);
    const graph: Graph = {
      nodes: [color, ramp, opacity, position, output],
      edges: [
        { from: color.id, to: opacity.id, input: "image" },
        { from: ramp.id, output: "mask", to: opacity.id, input: "value" },
        { from: opacity.id, to: position.id, input: "image" },
        { from: position.id, to: output.id, input: "image" },
      ],
      variables: [],
    };
    const code = exportNodeCode(graph, []);
    expect(code).toContain("nodeGraphValues(");
    expect(code).not.toContain(position.id);
    expect(code).toContain(`$: readNode('${opacity.id}')\n  .x(0.25)\n  .y(0.75)`);
    const screens = runExport(code);
    const reference = compileLiveGraph(graph).screens;
    expect(screens).toHaveLength(reference.length);
    expect(screens.at(-1)?.queryArc(0, 0)[0].value).toEqual(reference.at(-1)?.queryArc(0, 0)[0].value);

    opacity.data.mode = "black";
    const keyedCode = exportNodeCode(graph, []);
    expect(keyedCode).toContain(".colorKey('#000000', 0.35)");
    expect(keyedCode).not.toContain("nodeGraphValues(");
    const migratedTile = compileLiveGraph(graph).screens.at(-1)?.queryArc(0, 0)[0].value;
    expect(migratedTile).toMatchObject({ colorKey: { hex: "#000000", alpha: 1 }, x: 0.25, y: 0.75 });

    const keyColor = { hex: "#0000ff", alpha: 1 };
    opacity.data = { mode: "colorKey", keyColor, tolerance: 0.25 };
    const colorKeyCode = exportNodeCode(graph, []);
    expect(colorKeyCode).toContain(".colorKey('#0000ff', 0.25)");
    const keyedTile = { colorKeyTolerance: 0.25, x: 0.25, y: 0.75 };
    expect(runExport(colorKeyCode).at(-1)?.queryArc(0, 0)[0].value).toMatchObject({ ...keyedTile, colorKey: keyColor.hex });
    expect(compileLiveGraph(graph).screens.at(-1)?.queryArc(0, 0)[0].value).toMatchObject({ ...keyedTile, colorKey: keyColor });
  });

  it("exports space_tv in classic order and ignores unused branches when naming patterns", () => {
    const graph = createExampleGraph("space_tv");
    const shuffled = graph.nodes.find(node => node.kind === "index")!;
    const unused = makeNode("brightness", 0, 0);
    graph.nodes.push(unused);
    graph.edges.push({ from: shuffled.id, to: unused.id, input: "image" });
    const code = exportNodeCode(graph, []);
    expect(code).toMatch(/\$: s\("#222"\)[\s\S]*Hscan: s\("scanlines"\)[\s\S]*\$: s\("issexercise1,/);
    expect(code).toContain(`.stack(s("scan").blend('multiply').alpha(0.4))\n  .rows(3)\n  .cols(4)\n  .gridMod()\n  .scale(0.9)`);
    expect(code).not.toContain("const pattern");
  });

  it("keeps explicit output order and explains when an opaque layer covers the scene", () => {
    const graph = createExampleGraph("space_tv");
    const background = graph.nodes.find(node => node.kind === "output")!;
    graph.nodes = [...graph.nodes.filter(node => node !== background), background];
    const code = exportNodeCode(graph, []);
    expect(code).toContain(`// Layer 1 covers the outputs behind it. For a background, move this Output to Layer 2.\n$: s("#222")`);
    const lastScreen = runExport(code).at(-1)!;
    expect(lastScreen.queryArc(0, 0)[0].value).toEqual({ _type: "color", color: "#222" });

    graph.nodes.push(makeNode("output", 0, 0));
    expect(exportNodeCode(graph, [])).toContain(`// Layer 2 covers the outputs behind it. For a background, move this Output to Layer 3.\n$: s("#222")`);
  });

  it("exports the connected layers in order with an isolated Output in between", () => {
    const graph = createExampleGraph("space_tv");
    const code = exportNodeCode(graph, []);
    const firstOutput = graph.nodes.findIndex(node => node.kind === "output");
    graph.nodes.splice(firstOutput + 1, 0, makeNode("output", 0, 0));
    expect(exportNodeCode(graph, [])).toBe(code);
  });

  it.each(examples.map(example => example.name))("exports the %s example as native code", name => {
    const graph = createExampleGraph(name);
    const code = exportNodeCode(graph, []);
    expect(code).not.toContain("nodeGraph");
    const screens = runExport(code);
    expect(screens).toHaveLength(compileLiveGraph(graph).screens.length);
  });
});
