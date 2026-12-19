import { CYCLES_PER_SECOND, normalizeFrameOffset } from "./config";
import { clampUnit, colorCss, colorFromCss, isColorValue } from "./color-value";
import { EFFECT_FIELDS, fieldsToBakeBefore } from "./effect-fields";
import {
  acceptsPixelField, expressionOperations, fftBands, inputsFor, isFontVariation, isPixelOutput, listInputCount, listInputId, modeFor, outputNodesForEvaluation, outputNodesInLayerOrder, outputType, patternEffectFor,
  pitchClasses, playbackCycles, rampInterpolation, rampStops, roundNumber, sequenceCyclesId, signalGraph, testCardStrips, variableFor, variableValue, VIDEO_TEST_CARD,
  type Band, type Graph, type GraphEdge, type GraphNode, type Literal,
} from "./node-graph";
import type { MediaEntry } from "./media-registry";

function codeLiteral(value: unknown): string {
  // Double-quoted strings are Strudel mini-notation in the code editor.
  return JSON.stringify(value).replace(/"(?:[^"\\]|\\.)*"/g, (token, offset: number, json: string) => {
    const quoted = `'${token.slice(1, -1).replace(/'/g, "\\'")}'`;
    return token === '"__proto__"' && json[offset + token.length] === ":" ? `[${quoted}]` : quoted;
  });
}

function portableMedia(entry: MediaEntry) {
  return (entry.type === "video" || entry.type === "image") && entry.url && !entry.url.startsWith("blob:");
}

function graphCall(name: string, graph: Graph, media: readonly MediaEntry[]) {
  const namedSources = graph.nodes.some(node => node.kind === "screen");
  const sourceIds = new Set(graph.nodes.flatMap(node => node.kind === "media" || node.kind === "texture" ? [node.data.media] : []));
  const hasVideoNodes = graph.nodes.some(node => node.kind === "video");
  const sources = media.filter(entry => portableMedia(entry) && (namedSources || sourceIds.has(entry.id) || (hasVideoNodes && entry.trim)))
    .map(({ id, name, url, type, collection, trim }) => ({ id, name, url, type, collection, trim }));
  const list = (items: readonly object[], indent: string) => items.length
    ? `[\n${items.map(item => `${indent}  ${codeLiteral(item)},\n`).join("")}${indent}]` : "[]";
  const settings = (["tempo", "tempoRate", "timeUpdates"] as const)
    .flatMap(key => graph[key] === undefined ? [] : [`  ${key}: ${graph[key]},\n`]).join("");

  return `${name}({
  nodes: ${list(graph.nodes, "  ")},
  edges: ${list(graph.edges, "  ")},
  variables: ${list(graph.variables, "  ")},
${settings}}${sources.length ? `, ${list(sources, "")}` : ""})`;
}

interface Expression {
  source: string;
  methods: string[];
  literal?: Literal;
  effectFields?: readonly string[];
}

const expression = (source: string, effectFields?: readonly string[]): Expression => ({ source, methods: [], effectFields });
const literal = (value: Literal): Expression => ({ ...expression(codeLiteral(value)), literal: value });
const format = (value: Expression, separator = "") => [value.source, ...value.methods].join(separator);
const method = (value: Expression, name: string, ...args: (Expression | undefined)[]): Expression => {
  while (args.length && args.at(-1) === undefined) args.pop();
  const methods = [...value.methods];
  const fields = fieldsToBakeBefore(name);
  let effectFields = value.effectFields;
  if (fields) {
    if (effectFields?.some(field => fields.includes(field))) methods.push(`.renderBeforeEffect(${codeLiteral(name)})`);
    effectFields = [...(effectFields ?? []).filter(field => !fields.includes(field)), fields[0]];
  } else if (name === "render") {
    effectFields = undefined;
  } else if (name === "stack" || name === "sometimes") {
    effectFields = [...(effectFields ?? []), ...args.flatMap(arg => arg?.effectFields ?? [])];
  }
  methods.push(`.${name}(${args.map(arg => arg ? format(arg) : "undefined").join(", ")})`);
  return { source: value.source, methods, effectFields };
};
const invoke = (name: string, ...args: Expression[]) =>
  expression(`${name}(${args.map(arg => format(arg)).join(", ")})`, args.flatMap(arg => arg.effectFields ?? []));
const reified = (value: Expression) => value.literal === undefined ? value : invoke("reify", value);
const miniTokens = (pattern: string) => pattern.split(/[\s<>\[\](),{}:!?*%@/|]+/).filter(Boolean);

function testCardExpression(): Expression {
  const strips = testCardStrips.map(({ colors, y, height }) =>
    `  ...${codeLiteral(colors)}.map((shade, i, colors) => color(shade).x((i + 0.5) / colors.length).y(${y}).width(1 / colors.length).height(${height}))`);
  return expression(`stack(\n${strips.join(",\n")}\n)`);
}

function bounded(value: Expression | undefined, max: number): Expression | undefined {
  if (!value) return;
  if (typeof value.literal === "number") return literal(Math.max(1, Math.min(max, Math.round(value.literal) || 1)));
  return method(reified(value), "fmap", expression(`value => Math.max(1, Math.min(${max}, Math.round(Number(value)) || 1))`));
}

function cyclesExpression(value: Expression): Expression {
  if (typeof value.literal === "number") return literal(playbackCycles(value.literal));
  return method(reified(value), "withValue",
    expression("value => { const cycles = Number(value); return Number.isFinite(cycles) && cycles > 0 ? cycles : 1; }"));
}

class IncompleteGraph extends Error {}

export function exportNodeCode(draft: Graph, media: readonly MediaEntry[]): string {
  if (draft.nodes.some(node => node.kind === "floatMemory" || node.kind === "keyButton" || node.kind === "mixAB")) {
    return `${graphCall("nodeGraph", draft, media)}\n`;
  }
  const graph = signalGraph(draft);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const inputs = new Map<string, Map<string, GraphEdge>>();
  const counts = new Map<string, number>();
  const keyFor = (id: string, output?: string) => JSON.stringify([id, output]);
  for (const edge of graph.edges) {
    const sockets = inputs.get(edge.to) ?? new Map<string, GraphEdge>();
    sockets.set(edge.input, edge);
    inputs.set(edge.to, sockets);
  }
  const setters = new Map(graph.nodes.filter(node => node.kind === "variable" && inputs.get(node.id)?.has("value"))
    .map(node => [node.data.variable, node]));
  const outputs = outputNodesForEvaluation(draft);
  const tempo = graph.nodes.filter(node => node.kind === "tempo").at(-1);
  const reachable = new Set<string>();
  function countUses(id: string, output?: string) {
    const key = keyFor(id, output);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const node = nodes.get(id);
    if (!node || reachable.has(key)) return;
    reachable.add(key);
    const incoming = inputs.get(id);
    if (node.kind === "variable" && !incoming?.has("value")) {
      const setter = setters.get(node.data.variable);
      if (setter) countUses(setter.id, output);
    }
    for (const socket of inputsFor(graph, node)) {
      const edge = incoming?.get(socket.id);
      if (edge) countUses(edge.from, edge.output);
    }
  }
  if (tempo) countUses(tempo.id);
  for (const node of outputs) countUses(node.id);
  const cache = new Map<string, Expression>();
  const visiting = new Set<string>();
  const statements: string[] = [];
  const nativeMedia = new Set<MediaEntry>();
  const fallbackNodes = new Set<string>();
  const fallbackVariables = new Set<Literal>();
  const usedNames = new Set(media.map(entry => entry.name));
  for (const node of graph.nodes) {
    if (typeof node.data.pattern === "string") miniTokens(node.data.pattern).forEach(token => usedNames.add(token));
  }
  let variableIndex = 0;
  let layerIndex = 0;

  function addFallback(id: string) {
    if (fallbackNodes.has(id)) return;
    fallbackNodes.add(id);
    const node = nodes.get(id);
    if (node?.kind === "variable") {
      fallbackVariables.add(node.data.variable);
      const setter = setters.get(node.data.variable);
      if (setter) addFallback(setter.id);
    }
    for (const edge of inputs.get(id)?.values() ?? []) addFallback(edge.from);
  }

  function fallback(node: GraphNode, output?: string) {
    addFallback(node.id);
    return { ...invoke("readNode", literal(node.id), ...(output ? [literal(output)] : [])), effectFields: [...EFFECT_FIELDS] };
  }

  function hiddenLayer(value: Expression, preferred?: Literal) {
    let name = typeof preferred === "string" && /^[a-zA-Z]\w*$/.test(preferred) && !usedNames.has(preferred) ? preferred : "";
    while (!name || usedNames.has(name)) name = `nodeLayer${++layerIndex}`;
    usedNames.add(name);
    statements.push(`H${name}: ${format(value, "\n  ")}`);
    return invoke("s", expression(JSON.stringify(name)));
  }

  function coversCanvas(output: GraphNode) {
    const edge = inputs.get(output.id)?.get("image");
    const source = edge && nodes.get(edge.from);
    if (!source || inputs.get(source.id)?.size) return false;
    if (source.kind === "color" && modeFor(source)?.id === "solid") {
      const color = source.data.color ?? inputsFor(graph, source)[0]?.default;
      return isColorValue(color) && color.alpha === 1;
    }
    const pattern = source.data.pattern;
    return source.kind === "screen" && typeof pattern === "string" && /^[#a-zA-Z0-9]+$/.test(pattern) &&
      !media.some(entry => entry.name === pattern) && colorFromCss(pattern)?.alpha === 1;
  }

  function imageColor(value: Expression) {
    if (isColorValue(value.literal)) {
      const { hex, alpha } = value.literal;
      if (alpha === 1) return invoke("color", literal(hex));
      return method(invoke("color", literal(hex)), "withValue", expression(`value => ({ ...value, colorAlpha: ${alpha} })`));
    }
    return method(reified(value), "fmap", expression("({ hex, alpha }) => ({ _type: 'color', color: hex, colorAlpha: alpha })"));
  }

  function read(id: string, output?: string, asImage = false): Expression {
    const node = nodes.get(id);
    if (!node) throw new IncompleteGraph();
    const key = keyFor(id, output);
    const renderColor = asImage && outputType(graph, node, output) === "color";
    const cacheKey = renderColor ? `${key}:image` : key;
    const cached = cache.get(cacheKey);
    if (cached) return cached;
    if (visiting.has(cacheKey)) throw new IncompleteGraph();
    visiting.add(cacheKey);
    try {
      let result: Expression | undefined;
      if (renderColor && node.kind === "color" && modeFor(node)?.id === "pattern" && !inputs.get(id)?.size) {
        const pattern = node.data.pattern;
        if (typeof pattern === "string" && !pattern.includes(":") &&
            miniTokens(pattern).every(token => token === "~" || token === "-" || colorFromCss(token)?.alpha === 1)) {
          result = invoke("color", expression(JSON.stringify(pattern)));
        }
      }
      if (!result && renderColor) result = imageColor(read(id, output));
      if (!result) {
        const samplesField = inputsFor(graph, node).some(socket => {
          if (socket.type !== "number" || acceptsPixelField(node, socket.id)) return false;
          const edge = inputs.get(id)?.get(socket.id);
          const source = edge && nodes.get(edge.from);
          return source && isPixelOutput(graph, source, edge.output);
        });
        result = samplesField || isPixelOutput(graph, node, output) ? fallback(node, output) : translate(node, output) ?? fallback(node, output);
      }
      if (result.literal === undefined && (counts.get(key) ?? 0) > 1 && (result.methods.length || result.source.includes("("))) {
        const name = `pattern${++variableIndex}`;
        statements.push(`const ${name} = ${format(result, "\n  ")}`);
        result = expression(name, result.effectFields);
      }
      cache.set(cacheKey, result);
      return result;
    } finally { visiting.delete(cacheKey); }
  }

  function translate(node: GraphNode, output?: string): Expression | undefined {
    const sockets = inputsFor(graph, node);
    const incoming = inputs.get(node.id);
    const mode = modeFor(node)?.id;
    const input = (id: string) => {
      const socket = sockets.find(item => item.id === id);
      if (!socket) return;
      const edge = incoming?.get(id);
      const data = node.data[id] ?? socket.default;
      const value = edge ? read(edge.from, edge.output, socket.type === "visual" || edge.legacyTextInput === true)
        : data !== undefined ? literal(data) : undefined;
      if (!value || !socket.unitInterval) return value;
      return typeof value.literal === "number" ? literal(clampUnit(value.literal))
        : method(reified(value), "withValue", expression("value => Math.max(0, Math.min(1, Number(value)))"));
    };
    const required = (id: string) => {
      const value = input(id);
      if (!value) throw new IncompleteGraph();
      return value;
    };
    const image = () => required("image");
    const effect = (name: string, ...args: (Expression | undefined)[]) => method(image(), name, ...args);
    const signal = (name: string, ...args: Expression[]) => method(reified(required("signal")), name, ...args);
    const value = () => required("value");
    const scaleImage = (source: Expression, uniform: Expression, x?: Expression, y?: Expression) =>
      x || y ? method(method(source, "scaleX", x ?? uniform), "scaleY", y ?? uniform) : method(source, "scale", uniform);
    const rotateImage = (source: Expression, z: Expression, x?: Expression, y?: Expression) => {
      let result = method(source, "rotateZ", z);
      if (x) result = method(result, "rotateX", x);
      if (y) result = method(result, "rotateY", y);
      return result;
    };

    if (isFontVariation(node.kind)) {
      let result = image();
      for (const { id } of sockets) {
        if (id === "image") continue;
        const setting = input(id);
        if (!setting) continue;
        if (id === "scaleY") result = method(result, "scaleY", setting);
        else if (id === "enabled") result = method(result, "fontAxis", literal("ital"), numericBoolean(setting));
        else result = method(result, "fontAxis", literal(id), setting);
      }
      return result;
    }

    const patternEffect = patternEffectFor(node.kind);
    if (patternEffect) return effect(patternEffect.method, required(patternEffect.input));

    switch (node.kind) {
      case "media":
      case "texture": {
        if (node.kind === "texture" && (!node.data.media || node.data.media === VIDEO_TEST_CARD)) return testCardExpression();
        const medium = media.find(entry => entry.id === node.data.media);
        if (!medium || medium.unavailable) return;
        nativeMedia.add(medium);
        const name = medium.name;
        return invoke("s", /^[\w.-]+$/.test(name) && Number.isNaN(Number(name))
          ? expression(JSON.stringify(name)) : invoke("pure", literal(name)));
      }
      case "screen": {
        const pattern = required("pattern");
        const tokens = typeof pattern.literal === "string" ? new Set(miniTokens(pattern.literal)) : undefined;
        for (const entry of media) if (!tokens || tokens.has(entry.name)) nativeMedia.add(entry);
        return invoke("s", typeof pattern.literal === "string" ? expression(JSON.stringify(pattern.literal)) : pattern);
      }
      case "previousFrame": {
        const offset = required("framesAgo");
        if (offset.literal !== undefined) {
          const frames = normalizeFrameOffset(offset.literal);
          return invoke("s", expression(frames === 1 ? '"prev"' : `"prev:${frames}"`));
        }
        return invoke("s", method(reified(offset), "withValue", expression("value => ['prev', value]")));
      }
      case "qr": return invoke("qr", required("payload"));
      case "vignette": return { ...invoke("vignette", value()), effectFields: ["vignette"] };
      case "noise": case "voronoi": return invoke(node.kind, required("scale"), required("speed"));
      case "oscillator": return invoke("oscillator", required("frequency"), required("speed"), required("offset"));
      case "shape": return invoke("shape", required("sides"), required("radius"), required("softness"), required("color"));
      case "gradient": return invoke("gradient", required("speed"));
      case "testCard": return testCardExpression();
      case "color": {
        if (mode === "solid") return required("color");
        if (node.data.pattern === undefined && !incoming?.has("pattern")) {
          return invoke("sequence", ...sockets.map(socket => required(socket.id)));
        }
        return;
      }
      case "constant":
      case "tempo": return value();
      case "createVariable": return input("value");
      case "variable": {
        const variable = variableFor(graph, node);
        if (!variable) return;
        const setter = setters.get(node.data.variable);
        if (setter) return setter.id === node.id ? value() : read(setter.id, output);
        const fallback = variableValue(variable);
        return fallback === undefined ? undefined : literal(fallback);
      }
      case "waveform": return expression(mode ?? "sine");
      case "pointer": return expression(output === "y" ? "mouseY" : "mouseX");
      case "rand": return expression("rand");
      case "fft": {
        const band = fftBands.includes(node.data.band as Band) ? node.data.band : "bass";
        if (band === "bin") {
          const bin = required("bin").literal;
          return typeof bin === "number" ? invoke("fft.bin", literal(Math.max(0, Math.min(63, Math.round(bin) || 0)))) : undefined;
        }
        if (band === "chroma") {
          const pitch = required("pitch").literal;
          return typeof pitch === "string" ? invoke("fft.chroma", literal(pitchClasses.includes(pitch) ? pitch : "C")) : undefined;
        }
        return expression(`fft.${band}`);
      }
      case "numberPattern": {
        const pattern = required("pattern");
        if (typeof pattern.literal !== "string") return method(pattern, "withValue", expression("value => Number(value) || 0"));
        const sequence = expression(JSON.stringify(pattern.literal));
        const numeric = !pattern.literal.includes(":") && miniTokens(pattern.literal).every(token =>
          token === "~" || token === "-" || Number.isFinite(Number(token)));
        return numeric ? sequence
          : method(sequence, "withValue", expression("value => Number(value) || 0"));
      }
      case "choose": {
        const choices = required("choices").literal;
        if (typeof choices !== "string") return;
        const numbers = choices.trim().split(/[\s,]+/).filter(Boolean).map(Number);
        if (numbers.length && numbers.every(Number.isFinite)) return invoke("choose", ...numbers.map(literal));
        return;
      }
      case "expression": return arithmetic(mode, required("a"), required("b"));
      case "rounding": {
        const value = required("value");
        return value.literal !== undefined ? literal(roundNumber(value.literal)) : method(value, "withValue",
          expression("value => { const number = Number(value); return Number.isFinite(number) ? Math.round(number) || 0 : 0; }"));
      }
      case "convert": {
        switch (mode) {
          case "booleanToFloat": return numericBoolean(required("boolean"));
          case "floatToBoolean": {
            const number = required("float");
            return number.literal !== undefined ? literal(Boolean(number.literal)) : method(number, "withValue", expression("Boolean"));
          }
          case "floatToString":
          case "booleanToString": {
            const scalar = required(mode === "floatToString" ? "float" : "boolean");
            return scalar.literal !== undefined ? literal(String(scalar.literal)) : method(scalar, "withValue", expression("String"));
          }
          case "stringToImage":
          case "stringToText": return invoke("text", required("text"));
          default: return;
        }
      }
      case "range": return signal("range", required("min"), required("max"));
      case "segment": return signal("segment", value());
      case "signalRate": return signal(mode === "slow" ? "slow" : "fast", value());
      case "lerp": {
        if (mode === "spline") return signal("spline", required("tension"));
        const curve = required("curve"), direction = required("direction");
        return curve.literal === "linear" && direction.literal === "inout" ? signal("lerp") : signal("lerp", curve, direction);
      }
      case "speed": case "late": case "scrub":
        return effect(node.kind, value());
      case "sync":
        if (mode === "stack") return effect("syncStack", bounded(value(), 128));
        if (mode === "rolling") return effect("rolling");
        return effect("sync", input("phase"));
      case "reverse": return effect("rev");
      case "chop": return effect(mode ?? "chop", bounded(value(), 128), input("indices"));
      case "videoTrim": return method(effect("begin", required("begin")), mode === "duration" ? "duration" : "end",
        required(mode === "duration" ? "duration" : "end"));
      case "fitPlayback": return mode === "cycles" ? effect("loopAt", cyclesExpression(value())) : effect("fit");
      case "echo": return effect("echo", bounded(required("copies"), 128), required("delay"), required("decay"));
      case "sequence": {
        const sections = Array.from({ length: listInputCount(node) }, (_, i) => ({
          image: input(listInputId("sequence", i)), cycles: input(sequenceCyclesId(i)),
        })).filter((section): section is { image: Expression; cycles: Expression | undefined } => section.image !== undefined);
        if (!sections.length) throw new IncompleteGraph();
        if (mode === "arrange") {
          if (sections.some(({ cycles }) => typeof cycles?.literal !== "number")) return;
          return invoke("arrange", ...sections.map(({ image, cycles }) =>
            expression(`[${playbackCycles(cycles?.literal)}, ${format(image)}]`, image.effectFields)));
        }
        return invoke(mode === "alternate" ? "slowcat" : "sequence", ...sections.map(({ image }) => image));
      }
      case "chance": {
        if (mode === "fast") return effect("rarely", invoke("fast", value()));
        if (mode === "reverse") return effect("someCycles", expression("rev"));
        let result = image();
        const y = input("y"), x = input("x");
        if (y) result = method(result, "sometimes", invoke("croph", y));
        if (x) result = method(result, "sometimes", invoke("cropw", x));
        return x || y ? { ...result, effectFields: [...(result.effectFields ?? []), "cropx"] } : result;
      }
      case "stack": return mode === "repeat" ? effect("stackN", bounded(value(), 128)) : method(image(), "stack", required("second"));
      case "index": {
        const images = Array.from({ length: listInputCount(node) }, (_, i) => input(listInputId("index", i)))
          .filter((image): image is Expression => image !== undefined);
        if (!images.length) throw new IncompleteGraph();
        if (mode === "shuffle" || mode === "shuffleCycle") {
          const source = images.length === 1 ? images[0] : invoke("stack", ...images);
          return method(source, mode === "shuffle" ? "shuffleIndex" : "shuffleIndexCycle", input("seed"));
        }
        const transform = mode === "cycle" ? "indexCycle" : "index";
        return images.length === 1 ? method(images[0], transform) : invoke(transform, ...images);
      }
      case "grid": {
        if (mode === "tile") return effect("tile");
        const rows = bounded(input("rows"), 64), cols = bounded(input("columns"), 64);
        if (mode === "dimensions") return method(effect("rows", rows), "cols", cols);
        return effect(mode === "cropStack" ? "cropStack" : "gridMod", rows, cols);
      }
      case "position": return method(effect("x", required("x")), "y", required("y"));
      case "size": return method(effect("width", required("x")), "height", required("y"));
      case "circle": return effect(mode === "place" ? "circle" : "circleMod", required("radius"), required("offset"),
        bounded(input("count"), 128), input("index"));
      case "scroll": return effect("scroll", required("x"), required("y"));
      case "scale": return scaleImage(image(), value(), input("x"), input("y"));
      case "rgbaGain": return effect("rgbaGain", required("red"), required("green"), required("blue"), required("alpha"));
      case "rotate": return rotateImage(image(), value(), input("x"), input("y"));
      case "transform": {
        const positioned = method(effect("x", required("positionX")), "y", required("positionY"));
        const rotated = rotateImage(positioned, required("rotateZ"), input("rotateX"), input("rotateY"));
        return scaleImage(rotated, required("scale"), input("scaleX"), input("scaleY"));
      }
      case "fit": return effect("objectfit", required("mode"));
      case "posterize": return effect("posterize", required("levels"), required("gamma"));
      case "threshold": return effect("threshold", required("level"), required("softness"));
      case "imageChannel": return method(mode === "alpha" ? hiddenLayer(image()) : image(), "imageChannel", literal(mode ?? "luminance"));
      case "tileTexture": return method(hiddenLayer(image()), "tileTexture", required("columns"), required("rows"));
      case "textureScale": return effect("textureScale", required("x"), required("y"));
      case "crop": return effect("crop", required("x"), required("y"), required("width"), required("height"));
      case "blend": {
        const main = image();
        const second = input("second"), blend = required("mode");
        return second ? hiddenLayer(invoke("stack", main, method(second, "blend", blend))) : method(main, "blend", blend);
      }
      case "renderLayer": return hiddenLayer(image(), node.data.name);
      case "bakeEffects": return effect("render");
      case "alpha": {
        if (mode === "colorKey") {
          const color = required("keyColor");
          return effect("colorKey", isColorValue(color.literal) ? literal(color.literal.hex) : color, required("tolerance"));
        }
        const edge = incoming?.get("value");
        const source = edge && nodes.get(edge.from);
        if (edge && source && isPixelOutput(graph, source, edge.output)) return;
        return effect("alpha", value());
      }
      case "smear": return mode === "dilate" || mode === "erode" ? effect(mode, required("pixels"), required("jitter"))
        : method(effect("smear", required("angle"), required("pixels"), required("jitter")), "smearop", required("reducer"));
      case "modulate": case "matte": {
        const result = effect(node.kind, required("texture"), value(),
          node.kind === "modulate" && mode && mode !== "displace" ? literal(mode) : undefined,
          mode === "hydraScale" ? required("offset") : undefined);
        const space = required("space");
        return space.literal === "uv" ? result : method(result, node.kind === "modulate" ? "modspace" : "mattespace", space);
      }
      case "colorRamp": {
        const stops = rampStops(node);
        const factor = incoming?.get("factor");
        const source = factor && nodes.get(factor.from);
        if (output === "mask" || (factor && source && isPixelOutput(graph, source, factor.output)) ||
            stops.some(stop => incoming?.has(stop.id))) return;
        const gradient = { interpolation: rampInterpolation(node), stops: stops.map(({ id, position }) => {
          const color = required(id).literal;
          if (!isColorValue(color)) throw new IncompleteGraph();
          return { position, color: color.hex, alpha: color.alpha };
        }) };
        const image = input("image");
        return image ? method(method(image, "colorRamp", invoke("pure", expression(codeLiteral(gradient)))), "render")
          : invoke("pure", expression(codeLiteral({ _type: "gradient", gradient })));
      }
      case "text": return invoke("text", required("content"));
      case "textStyle": {
        let result = image();
        const family = input("family"), size = input("size");
        if (family) result = method(result, "font", family);
        if (size) result = method(result, "fontSize", size);
        for (const [id, control] of [["color", "fontColor"], ["background", "fontBGColor"]]) {
          const color = input(id);
          if (!color) continue;
          if (!isColorValue(color.literal) && typeof color.literal !== "string") return;
          const css = isColorValue(color.literal) ? colorCss(color.literal) : String(color.literal);
          const param = isColorValue(color.literal) && color.literal.alpha !== 1 ? invoke("pure", literal(css)) : literal(css);
          result = method(result, control, param);
        }
        return result;
      }
      case "fontAxis":
      case "fontCustomAxis": {
        const enabled = input("enabled");
        if (enabled) return effect("fontAxis", literal("ital"), numericBoolean(enabled));
        const tag = required("tag");
        return tag.literal === "" ? image() : effect("fontAxis", tag, value());
      }
      case "output": return image();
      default: return;
    }
  }

  try {
    if (!outputs.length) throw new IncompleteGraph();
    const layers = outputNodesInLayerOrder(draft);
    statements.push(format(invoke("setCpm", tempo ? read(tempo.id) : literal(CYCLES_PER_SECOND * 60))));
    outputs.forEach((node, index) => {
      const output = `$: ${format(read(node.id), "\n  ")}`;
      const note = index > 0 && coversCanvas(node)
        ? `// Layer ${layers.indexOf(node) + 1} covers the outputs behind it. For a background, move this Output to Layer ${layers.length}.\n` : "";
      statements.push(note + output);
    });
  } catch (error) {
    if (!(error instanceof IncompleteGraph)) throw error;
    return `${graphCall("nodeGraph", draft, media)}\n`;
  }

  const setup = [...nativeMedia].filter(portableMedia).map(entry =>
    format(invoke(entry.type === "image" ? "loadImage" : "loadVideo", literal(entry.name), literal(entry.url),
      ...(entry.trim ? [literal(entry.trim)] : []))));
  if (fallbackNodes.size) {
    const fragment = {
      nodes: graph.nodes.filter(node => fallbackNodes.has(node.id)).map(node => ({ ...node, x: 0, y: 0 })),
      edges: graph.edges.filter(edge => fallbackNodes.has(edge.from) && fallbackNodes.has(edge.to)),
      variables: graph.variables.filter(item => fallbackVariables.has(item.id)),
      tempo: graph.tempo,
      tempoRate: graph.tempoRate,
      timeUpdates: graph.timeUpdates,
    };
    setup.unshift(`const readNode = ${graphCall("nodeGraphValues", fragment, media)}`);
  }
  return `${[setup.join("\n"), ...statements].filter(Boolean).join("\n\n")}\n`;
}

function numericBoolean(value: Expression) {
  return value.literal !== undefined ? literal(Number(value.literal)) : method(value, "withValue", expression("Number"));
}

function arithmetic(mode: string | undefined, a: Expression, b: Expression) {
  const operation = expressionOperations.find(item => item.id === mode) ?? expressionOperations[0];
  if (typeof a.literal === "number" && typeof b.literal === "number") {
    const result = operation.evaluate(a.literal, b.literal);
    if (Number.isFinite(result)) return literal(result);
  }
  const formula = (left: string, right: string) => {
    switch (operation.id) {
      case "add": return `Number(${left}) + Number(${right})`;
      case "subtract": return `Number(${left}) - Number(${right})`;
      case "multiply": return `Number(${left}) * Number(${right})`;
      case "divide": return `Number(${right}) === 0 ? 0 : Number(${left}) / Number(${right})`;
      case "remainder": return `Number(${right}) === 0 ? 0 : Number(${left}) % Number(${right})`;
      default: return `Math.${operation.id}(${left}, ${right})`;
    }
  };
  if (b.literal !== undefined) return method(reified(a), "withValue", expression(`a => ${formula("a", format(b))}`));
  if (a.literal !== undefined) return method(b, "withValue", expression(`b => ${formula(format(a), "b")}`));
  return method(method(a, "withValue", expression(`a => b => ${formula("a", "b")}`)), "appBoth", b);
}
