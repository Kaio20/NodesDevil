import { arrange, Pattern, pure, reify, sequence, signal, slowcat, sine, cosine, saw, isaw, tri, square, mouseX, mouseY, stack, silence } from "@strudel/core";
import type { FloatInputs, FloatMemoryInputs, LiveControls } from "./node-live-controls";
import { mini } from "@strudel/mini";
import { color } from "./color-pattern";
import { replaceColorPatternTokens } from "./node-color-pattern";
import { s } from "./screen-pattern";
import { text } from "./text-pattern";
import { qr } from "./qr-pattern";
import { vignette } from "./vignette-pattern";
import { gradient, noise, oscillator, shape, voronoi } from "./procedural-pattern";
import { choose, rand } from "./event-random";
import { stackN } from "./grid-stack";
import { fft, previewFft } from "./fft-audio";
import { isTexture, resolveMedia, resolveMediaId } from "./media-registry";
import { resolveUrl } from "./server-config";
import { catalogTexture } from "./texture-library";
import { CYCLES_PER_SECOND, getRuntimeCps, MAX_SOURCES_PER_FRAME, setRuntimeCps } from "./config";
import { createMetrics } from "./frame-metrics";
import { FrameRenderer } from "./renderer";
import { AUTO_PIXEL_SAMPLE_PREFIX } from "./renderer-interface";
import { WebGLRenderer } from "./webgl-renderer";
import { createVideoPoolManager } from "./video-pool-manager";
import { hashStr, withLayoutCounter } from "./layout-counter";
import { collectScreens, getNamedScreenIndices, nextAutoRenderName, registerAutoHidden, resetRegistry, restoreRegistry, snapshotRegistry } from "./pattern-registry";
import { acceptsPixelField, expressionInputType, expressionOperations, fftBands, graphTempoRate, graphTimeUpdates, inputsFor, isFontVariation, isPixelOutput, isRenderable, isVariableSetter, listInputCount, listInputId, modeFor, outputNodesForEvaluation, outputType, patternEffectFor, pitchClasses, playbackCycles, previewType, rampInterpolation, rampStops, roundNumber, sequenceCyclesId, signalGraph, testCardStrips, variableFor, variableValue, VIDEO_TEST_CARD, type Band, type Graph, type GraphEdge, type GraphNode, type Literal } from "./node-graph";
import { gradientSampler, type Gradient } from "./gradient";
import { renderBeforeEffect } from "./effects-controls";
import { clampUnit, colorCss, colorFromCss, colorHex, isColorValue, rgbFromHex, rgbHex, whiteColor, type ColorValue } from "./color-value";
import type { PixelExpression, PixelOperator, PixelRaster, PixelSample } from "./pixel-field";
import { index, indexCycle } from "./index-patterns";
import "./shuffle-stack";
import { NodeMotions, NodeTime, NodeTransport, wrapCycle } from "./node-transport";
import { nodeVideoPattern, videoDuration } from "./node-video";

export function mediaUrl(name: string, base: string): string {
  const entry = resolveMedia(name);
  return entry ? resolveUrl(entry.url) : /^(https?:|blob:|data:)/i.test(name) ? name : base + name;
}

function call(pattern: Pattern, method: string, ...args: unknown[]): Pattern {
  return renderBeforeEffect(pattern, method)[method](...args);
}

function makeTestCard(): Pattern {
  return stack(...testCardStrips.flatMap(({ colors, y, height }) => colors.map((value, i) =>
    call(call(call(call(color(value), "x", (i + 0.5) / colors.length), "y", y), "width", 1 / colors.length), "height", height))));
}

class PixelField {
  constructor(readonly signal: Pattern) {}

  map(fn: (value: PixelExpression) => PixelExpression) {
    return new PixelField(this.signal.withValue(fn));
  }
}

type UniformValue = Pattern | Literal;
type Value = UniformValue | PixelField;
type PreviewValue = { layer: string; message: string } | { value: Value; elapsed?: boolean } | { error: string } | { empty: true };
const sceneSource = /(?:^|[\s<\[,(])(?:all|prev)(?=$|[\s>\],):*?!/@])/;
const scenePreviewMessage = "This source uses the full scene. Run to see it in Output.";
const sceneStillMessage = "Still from Output. Effects are previewed on this fixed frame. Run to see live feedback in Output.";
const waveforms: Record<string, Pattern> = { sine, cosine, saw, tri, square, isaw };
const rampPreview = "rampPreview";

function solidImage(value: Value): Pattern {
  return reify(value).fmap(({ hex, alpha }: ColorValue) => ({ _type: "color", color: hex, colorAlpha: alpha }));
}

function renderLayer(id: string, image: Pattern): Pattern {
  const name = `__auto_layer_${id}`;
  registerAutoHidden(name, image);
  return pure({ _type: "pattern", src: name });
}

function bounded(value: Value, max: number): Pattern {
  return reify(value).fmap((item: unknown) => Math.max(1, Math.min(max, Math.round(Number(item)) || 1)));
}

function arrangeImages(images: readonly { image: Pattern; cycles: UniformValue }[]): Pattern {
  const sections = images.map(({ image, cycles }) => ({
    image, cycles: mapScalar(cycles, playbackCycles),
  }));
  if (sections.every(({ cycles }) => typeof cycles === "number")) {
    return arrange(...sections.map(({ cycles, image }) => [cycles, image]));
  }
  let durations = pure([] as number[]);
  for (const { cycles } of sections) {
    durations = durations.withValue((values: number[]) => (cycles: number) => [...values, cycles]).appBoth(reify(cycles));
  }
  return durations.withValue((values: number[]) => arrange(...sections.map(({ image }, i) => [values[i], image]))).innerJoin();
}

function fftSignal(band: Band, input: Record<string, Value>, preview: boolean): Pattern {
  if (band !== "bin" && band !== "chroma") return preview ? previewFft(band) : fft[band];
  const selection = band === "bin" ? input.bin : input.pitch;
  const signal = (value: unknown) => {
    if (band === "bin") {
      const bin = Math.max(0, Math.min(63, Math.round(Number(value)) || 0));
      return preview ? previewFft(band, bin) : fft[bin];
    }
    const pitch = pitchClasses.includes(String(value)) ? String(value) : "C";
    return preview ? previewFft(band, pitch) : fft.chroma(pitch) as Pattern;
  };
  return selection instanceof Pattern ? selection.withValue(signal).innerJoin() : signal(selection);
}

function mapScalar<T extends Literal>(value: UniformValue, convert: (item: unknown) => T): UniformValue {
  return value instanceof Pattern ? value.withValue(convert) : convert(value);
}

function fieldMath(operator: PixelOperator, a: Value, b: Value): PixelField {
  const asField = (value: Value) => value instanceof PixelField ? value.signal : reify(value).withValue(Number);
  return new PixelField(asField(a).withValue((a: PixelExpression) => (b: PixelExpression): PixelExpression =>
    ({ kind: "math", operator, a, b })).appBoth(asField(b)));
}

function bakeImage(image: Pattern) {
  const layer = nextAutoRenderName();
  registerAutoHidden(layer, image);
  return layer;
}

function imageField(image: Pattern, channel: "luma" | "alpha"): PixelField {
  const value: PixelExpression = { kind: "image", layer: bakeImage(image), channel };
  return new PixelField(pure(value));
}

function fieldRaster(field: PixelField, ramp?: Pattern): Pattern {
  const raster = ramp ? field.signal.withValue((value: PixelExpression) => (gradient: Gradient): PixelRaster =>
    ({ value, gradient })).appBoth(ramp) : field.signal.withValue((value: PixelExpression): PixelRaster => ({ value }));
  return raster.withValue((raster: PixelRaster) => ({ _type: "pixelField", raster }));
}

function fieldImage(field: PixelField, ramp?: Pattern): Pattern {
  return pure({ _type: "pattern", src: bakeImage(fieldRaster(field, ramp)) });
}

const pixelBoolean = (value: PixelExpression): PixelExpression => ({ kind: "boolean", value });
const transparent = { hex: "#000000", alpha: 0 };

function grayColor(value: unknown): ColorValue {
  const gray = clampUnit(Number(value) || 0);
  return { hex: rgbHex([gray, gray, gray]), alpha: 1 };
}

function colorBrightness({ hex, alpha }: ColorValue): number {
  const [r, g, b] = rgbFromHex(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) * alpha;
}

function convertValue(mode: string | undefined, value: Value): Value {
  if (value instanceof PixelField) {
    if (mode === "floatToImage" || mode === "booleanToImage") return fieldImage(value);
    return mode === "floatToBoolean" ? value.map(pixelBoolean) : value;
  }
  const asText = () => mapScalar(value, item => isColorValue(item) ? colorHex(item) : String(item));
  switch (mode) {
    case "imageToFloat": return imageField(value as Pattern, "luma");
    case "imageToBoolean": return imageField(value as Pattern, "luma").map(pixelBoolean);
    case "imageAlphaToFloat": return imageField(value as Pattern, "alpha");
    case "floatToBoolean": return mapScalar(value, Boolean);
    case "booleanToFloat": return mapScalar(value, Number);
    case "floatToString":
    case "booleanToString":
    case "colorToString": return asText();
    case "stringToFloat": return mapScalar(value, item => Number.isFinite(Number(item)) ? Number(item) : 0);
    case "stringToBoolean": return mapScalar(value, item => !["", "0", "false", "off", "no"].includes(String(item).trim().toLowerCase()));
    case "stringToColor": return mapScalar(value, item => colorFromCss(String(item)) ?? transparent);
    case "floatToColor":
    case "booleanToColor": return mapScalar(value, grayColor);
    case "colorToFloat": return mapScalar(value, color => colorBrightness(color as ColorValue));
    case "colorToBoolean": return mapScalar(value, color => Boolean(colorBrightness(color as ColorValue)));
    case "textToString": return (value as Pattern).withValue((item: { text?: string }) => item.text ?? "");
    case "floatToImage":
    case "booleanToImage": return solidImage(mapScalar(value, grayColor));
    case "stringToImage":
    case "stringToText":
    case "floatToText":
    case "booleanToText":
    case "colorToText": return text(asText() as string | Pattern) as Pattern;
    default: throw new Error("Choose a conversion mode.");
  }
}

function numberChoices(value: unknown): number[] {
  const choices = String(value).trim().split(/[\s,]+/).filter(Boolean).map(Number);
  return choices.every(Number.isFinite) ? choices : [];
}

function addColors(a: unknown, b: unknown): ColorValue {
  const rgb = (value: unknown) => isColorValue(value) ? rgbFromHex(value.hex) : [Number(value), Number(value), Number(value)];
  const left = rgb(a);
  const right = rgb(b);
  const alpha = (isColorValue(a) ? a.alpha : 0) + (isColorValue(b) ? b.alpha : 0);
  return { hex: rgbHex([clampUnit(left[0] + right[0]), clampUnit(left[1] + right[1]), clampUnit(left[2] + right[2])]), alpha: clampUnit(alpha) };
}

interface RuntimeContext {
  transport: NodeTransport;
  motions: NodeMotions;
  incoming: Map<string, GraphEdge>;
  nodes: Map<string, GraphNode>;
  sceneStill: () => HTMLCanvasElement;
  controls?: LiveControls;
  floatInputs: Map<string, FloatMemoryInputs>;
}

export class NodeInputError extends Error {
  constructor(message: string, readonly nodeId: string, readonly inputId: string) {
    super(message);
  }
}

function buildValues(
  graph: Graph, preview: boolean,
  transport = new NodeTransport(), motions = new NodeMotions(new NodeTime(graphTempoRate(graph), 0, graphTimeUpdates(graph))),
  pixelSamples = new Map<string, PixelSample>(),
  getSceneStill?: () => HTMLCanvasElement | undefined, controls?: LiveControls,
) {
  const floatInputs = new Map<string, FloatMemoryInputs>();
  const values = new Map<string, Value>();
  const uniformFields = new Map<PixelField, Pattern>();
  const visiting = new Set<string>();
  const readStack: string[] = [];
  const sceneReads = new Set<string>();
  const markScene = () => { for (const key of readStack) sceneReads.add(key); };
  const sceneStill = () => {
    const still = getSceneStill?.();
    if (!still) throw new Error(scenePreviewMessage);
    markScene();
    return still;
  };
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const incoming = new Map(graph.edges.map(edge => [edge.to + ":" + edge.input, edge]));
  const setters = new Map(graph.nodes.filter(node => isVariableSetter(graph, node)).map(node => [node.data.variable, node]));
  const sampleField = (field: PixelField, edge: GraphEdge) => {
    const cached = uniformFields.get(field);
    if (cached) return cached;
    const key = JSON.stringify([edge.from, edge.output]);
    const sample = pixelSamples.get(key) ?? {};
    pixelSamples.set(key, sample);
    registerAutoHidden(nextAutoRenderName(AUTO_PIXEL_SAMPLE_PREFIX), field.signal
      .filterValues((expression: PixelExpression) => typeof expression !== "number")
      .withValue((expression: PixelExpression) => ({ _type: "pixelSample", expression, sample })));
    const signal = field.signal.withValue((expression: PixelExpression) => typeof expression === "number" ? expression : sample.value);
    uniformFields.set(field, signal);
    return signal;
  };
  const read = (id: string, output?: string): Value => {
    const key = JSON.stringify([id, output]);
    const cached = values.get(key);
    if (cached !== undefined) {
      if (sceneReads.has(key)) markScene();
      return cached;
    }
    const node = nodes.get(id);
    if (!node) throw new Error("A connected node is missing.");
    if (visiting.has(id)) throw new Error("This connection creates a cycle.");
    visiting.add(id);
    readStack.push(key);
    try {
      const factorEdge = node.kind === "colorRamp" && output !== rampPreview
        ? incoming.get(node.id + ":factor") : undefined;
      const factorSource = factorEdge && nodes.get(factorEdge.from);
      const useFactor = factorSource && (output === "mask" || isPixelOutput(graph, factorSource, factorEdge.output));
      const inputs = Object.fromEntries(inputsFor(graph, node).flatMap(socket => {
        const source = incoming.get(node.id + ":" + socket.id);
        if (node.kind === "colorRamp" && socket.id === "factor" && !useFactor) return [];
        if (node.kind === "colorRamp" && socket.id === "image" && (output === rampPreview || useFactor)) return [];
        if (node.kind === "variable" && !source) return [];
        const literal = node.kind === "variable" ? socket.default : node.data[socket.id] ?? socket.default;
        let value = source ? read(source.from, source.output) : literal;
        if (source && (socket.type === "visual" || source.legacyTextInput) && outputType(graph, nodes.get(source.from)!, source.output) === "color") {
          value = solidImage(value!);
        }
        if (value !== undefined) {
          if (value instanceof PixelField) {
            if (!acceptsPixelField(node, socket.id)) {
              if (!source || socket.type !== "number") throw new NodeInputError(`${socket.label} needs one value for the whole frame.`, node.id, socket.id);
              const initial = Number(literal ?? 0);
              value = sampleField(value, source).withValue((item: number | undefined) => item ?? initial);
            } else {
              if (socket.unitInterval) value = value.map(item => ({ kind: "clamp", value: item }));
              return [[socket.id, value] as const];
            }
          }
          // withValue preserves per-event sampling for random signal sources.
          if (socket.unitInterval) value = node.kind === "mixAB"
            ? mapScalar(value, (item: unknown) => clampUnit(Number(item)))
            : reify(value).withValue((item: unknown) => clampUnit(Number(item)));
          return [[socket.id, value] as const];
        }
        if (socket.optional) return [];
        throw new NodeInputError(`${socket.label} needs a connection.`, node.id, socket.id);
      }));
      const value = withLayoutCounter(hashStr(node.id), () => buildNode(node, inputs, graph, preview, setters, read,
        { transport, motions, incoming, nodes, sceneStill, controls, floatInputs }, output));
      values.set(key, value);
      return value;
    } finally { readStack.pop(); visiting.delete(id); }
  };
  return { read, floatInputs, usesSceneStill: (id: string, output?: string) => sceneReads.has(JSON.stringify([id, output])) };
}

function buildNode(
  node: GraphNode, input: Record<string, Value>, graph: Graph, preview: boolean,
  setters: Map<Literal, GraphNode>, read: (id: string) => Value, context: RuntimeContext, output?: string,
): Value {
  const image = input.image as Pattern;
  const effect = patternEffectFor(node.kind);
  if (effect) return call(image, effect.method, input[effect.input]);
  if (isFontVariation(node.kind)) {
    let styled = image;
    for (const [tag, value] of Object.entries(input)) {
      if (tag === "image") continue;
      if (tag === "scaleY") styled = call(styled, "scaleY", value);
      else if (tag === "enabled") styled = call(styled, "fontAxis", "ital", reify(value).fmap(Number));
      else styled = call(styled, "fontAxis", tag, value);
    }
    return styled;
  }
  const mode = modeFor(node)?.id;
  const wrapTime = (value: Value) => context.motions.isTime(value) ? value.withValue(wrapCycle) : value;
  const rotateImage = (source: Pattern, z: Value, x?: Value, y?: Value) => {
    let rotated = call(source, "rotateZ", wrapTime(z));
    if (x !== undefined) rotated = call(rotated, "rotateX", wrapTime(x));
    if (y !== undefined) rotated = call(rotated, "rotateY", wrapTime(y));
    return rotated;
  };
  switch (node.kind) {
    case "time": return output === "rate" ? context.motions.time.rateSignal : context.motions.elapsed(node.id);
    case "video": return nodeVideoPattern(node.id, Array.from({ length: listInputCount(node) }, (_, i) =>
      input[listInputId("video", i)] as string | Pattern ?? ""), mode ?? "clipEnd", context.transport);
    case "media":
    case "texture": {
      const mediaId = String(node.data.media ?? "");
      const texture = node.kind === "texture";
      if (texture && (!mediaId || mediaId === VIDEO_TEST_CARD)) return makeTestCard();
      const catalog = texture && preview && catalogTexture(mediaId);
      if (catalog) return pure({ _type: "image", src: catalog.url, begin: 0, end: 1 });
      const resolveSource = () => {
        const entry = resolveMediaId(mediaId);
        return entry && (!texture || isTexture(entry)) ? entry : undefined;
      };
      const medium = resolveSource();
      if (!medium || medium.unavailable) throw new Error(texture ? "Choose an available texture." : "Choose an available medium.");
      // Resolve by ID at query time so renaming the source also updates the live graph.
      return pure(mediaId).fmap(() => {
        const entry = resolveSource();
        return entry ? { _type: entry.type, src: entry.name, begin: 0, end: 1 } : { _type: "color", color: "black" };
      });
    }
    case "testCard": return makeTestCard();
    case "constant": return input.value;
    case "floatMemory": {
      context.floatInputs.set(node.id, input as FloatMemoryInputs);
      return signal(() => context.controls?.floats.value(node.id) ?? 0);
    }
    case "keyButton": {
      const keys = reify(input.key);
      return signal((cycle: number) => context.controls?.keys.value(String(keys.queryArc(cycle, cycle)[0]?.value ?? "")) ?? 0);
    }
    case "mixAB": {
      const { a, b, mix } = input;
      if (outputType(graph, node) === "visual") {
        if (mix === 0 || mix === 1) return renderLayer(node.id, (mix === 0 ? a : b) as Pattern);
        const weight = reify(mix);
        const crossfade = (image: Value) => weight.withValue((t: number) => t > 0 && t < 1 ? image : silence).innerJoin();
        const left = renderLayer(`${node.id}_a`, crossfade(a));
        const right = renderLayer(`${node.id}_b`, crossfade(b));
        return renderLayer(node.id, weight.withValue((t: number) => {
          if (t === 0) return a;
          if (t === 1) return b;
          return stack(call(left, "alpha", 1 - t), call(call(right, "alpha", t), "blend", "add"));
        }).innerJoin());
      }
      const interpolate = (left: number, right: number) => (t: number) => left * (1 - t) + right * t;
      const withRight = (left: number) => (right: number) => interpolate(left, right);
      const endpoints = a instanceof Pattern
        ? b instanceof Pattern ? a.withValue(withRight).appBoth(b)
          : a.withValue((left: number) => interpolate(left, Number(b)))
        : b instanceof Pattern ? b.withValue(withRight(Number(a)))
          : interpolate(Number(a), Number(b));
      if (!(endpoints instanceof Pattern)) return mapScalar(mix as UniformValue, t => endpoints(Number(t)));
      return mix instanceof Pattern ? endpoints.appBoth(mix) : endpoints.withValue((lerp: (t: number) => number) => lerp(Number(mix)));
    }
    case "expression": {
      const { id, evaluate } = expressionOperations.find(operation => operation.id === mode) ?? expressionOperations[0];
      const { a, b } = input;
      if (id === "add") {
        const leftType = expressionInputType(graph, node, "a");
        const rightType = expressionInputType(graph, node, "b");
        const leftImage = isRenderable(leftType);
        const rightImage = isRenderable(rightType);
        if (leftImage || rightImage) {
          if (a instanceof PixelField || b instanceof PixelField) throw new Error("Image addition needs an image, color, or uniform number.");
          if (leftImage && (rightImage || rightType === "color")) return renderLayer(node.id, stack(a, call(rightImage ? b as Pattern : solidImage(b), "blend", "add")));
          if (rightImage && leftType === "color") return renderLayer(node.id, stack(solidImage(a), call(b as Pattern, "blend", "add")));
          const composite = renderLayer(node.id, (leftImage ? a : b) as Pattern);
          return call(composite, "brightness", leftImage ? b : a);
        }
        if (leftType === "color" || rightType === "color") {
          if (a instanceof PixelField || b instanceof PixelField) throw new Error("Color addition needs a color or uniform number.");
          if (!(a instanceof Pattern) && !(b instanceof Pattern)) return addColors(a, b);
          if (!(a instanceof Pattern)) return b.withValue((right: unknown) => addColors(a, right));
          if (!(b instanceof Pattern)) return a.withValue((left: unknown) => addColors(left, b));
          return a.withValue((left: unknown) => (right: unknown) => addColors(left, right)).appBoth(b);
        }
        const type = outputType(graph, node);
        if (type === "visual") return silence;
        if (type === "color") return transparent;
      }
      if (a instanceof PixelField || b instanceof PixelField) return fieldMath(id, a, b);
      if (id === "multiply" && context.motions.isTime(a) !== context.motions.isTime(b)) {
        const timeInput = context.motions.isTime(a) ? "a" : "b";
        const factorInput = timeInput === "a" ? "b" : "a";
        const timeEdge = context.incoming.get(`${node.id}:${timeInput}`);
        const factorEdge = context.incoming.get(`${node.id}:${factorInput}`);
        const constant = factorEdge && context.nodes.get(factorEdge.from);
        const editable = !factorEdge ? `${node.id}:${factorInput}` : constant?.kind === "constant" &&
          !context.incoming.has(`${constant.id}:value`) ? `${constant.id}:value` : undefined;
        const factor = input[factorInput];
        return context.motions.multiply(`${node.id}:${timeInput}:${timeEdge?.from ?? ""}`, input[timeInput] as Pattern,
          factor instanceof Pattern ? factor : Number(factor), editable);
      }
      if (!(b instanceof Pattern)) return mapScalar(a, left => evaluate(Number(left), Number(b)));
      if (!(a instanceof Pattern)) return mapScalar(b, right => evaluate(Number(a), Number(right)));
      return a.withValue((left: unknown) => (right: unknown) => evaluate(Number(left), Number(right))).appBoth(b);
    }
    case "rounding": {
      const { value } = input;
      return value instanceof PixelField ? value.map(item => ({ kind: "round", value: item })) : mapScalar(value, roundNumber);
    }
    case "convert": return convertValue(mode, input[modeFor(node)!.inputs![0].id]);
    case "previousFrame":
      if (preview) return pure({ _type: "previewStill", canvas: context.sceneStill() });
      return s(reify(input.framesAgo).withValue((value: unknown) => ["prev", value])) as Pattern;
    case "screen": {
      const expression = input.pattern instanceof Pattern ? input.pattern : String(input.pattern);
      const signal = s(expression) as Pattern;
      if (!preview || typeof expression !== "string" || !sceneSource.test(expression)) return signal;
      const canvas = context.sceneStill();
      return signal.withValue((event: { _type?: string; src?: string }) =>
        event?._type === "pattern" && (event.src === "prev" || event.src === "all")
          ? { ...event, _type: "previewStill", canvas } : event);
    }
    case "qr": return qr(input.payload as string | Pattern) as Pattern;
    case "vignette": return vignette(input.value as number | Pattern) as Pattern;
    case "noise": return noise(input.scale as number | Pattern, input.speed as number | Pattern);
    case "oscillator": return oscillator(input.frequency as number | Pattern, input.speed as number | Pattern, input.offset as number | Pattern);
    case "shape": return shape(input.sides as number | Pattern, input.radius as number | Pattern, input.softness as number | Pattern, input.color);
    case "voronoi": return voronoi(input.scale as number | Pattern, input.speed as number | Pattern);
    case "gradient": return gradient(input.speed as number | Pattern);
    case "color": {
      if (mode !== "pattern") return input.color;
      const saved = input.pattern ?? node.data.pattern;
      if (saved === undefined) {
        return sequence(...Array.from({ length: listInputCount(node) }, (_, index) => input[listInputId("color", index)]));
      }

      let notation = typeof saved === "string" ? saved : undefined;
      const wired = new Map<string, Value>();
      if (input.pattern === undefined && notation !== undefined &&
          Object.keys(input).some(id => context.incoming.has(`${node.id}:${id}`))) {
        let prefix = "nodeColorStep";
        while (notation.includes(prefix)) prefix += "_";
        notation = replaceColorPatternTokens(notation, index => {
          const id = listInputId("color", index);
          if (!context.incoming.has(`${node.id}:${id}`)) return;
          const name = prefix + index;
          wired.set(name, input[id]);
          return name;
        });
        if (!wired.size) return input["color-1"];
      }
      const palette = new Map<string, ColorValue>();
      const resolveColor = (value: unknown) => {
        const name = String(value);
        const color = palette.get(name) ?? colorFromCss(name) ?? whiteColor;
        palette.set(name, color);
        return color;
      };
      const pattern = notation === undefined ? reify(saved) : mini(notation);
      return wired.size ? pattern.squeezeBind((value: unknown) => reify(wired.get(String(value)) ?? resolveColor(value))) : pattern.fmap(resolveColor);
    }
    case "colorRamp": {
      const stops = rampStops(node);
      const interpolation = rampInterpolation(node);
      let palette = pure([] as ColorValue[]);
      for (const { id } of stops) {
        const value = input[id];
        if (value instanceof Pattern) {
          palette = palette.fmap((colors: ColorValue[]) => (color: ColorValue) => [...colors, color]).appBoth(value);
        } else {
          if (!isColorValue(value)) throw new Error("Choose a valid color.");
          palette = palette.fmap((colors: ColorValue[]) => [...colors, value]);
        }
      }
      let previous: Gradient | undefined;
      const ramp = palette.fmap((colors: ColorValue[]): Gradient => {
        if (previous?.stops.every((stop, index) => stop.color === colors[index].hex && stop.alpha === colors[index].alpha)) return previous;
        previous = { interpolation, stops: stops.map(({ position }, index) => ({
          position, color: colors[index].hex, alpha: colors[index].alpha,
        })) };
        return previous;
      });
      const { factor } = input;
      if (output === "mask" && factor !== undefined) {
        if (factor instanceof PixelField) {
          return new PixelField(ramp.fmap((gradient: Gradient) => (value: PixelExpression): PixelExpression =>
            ({ kind: "rampAlpha", gradient, value })).appBoth(factor.signal));
        }
        let sampled: Gradient | undefined;
        let sample: ReturnType<typeof gradientSampler>;
        return new PixelField(ramp.fmap((gradient: Gradient) => {
          if (sampled !== gradient) { sample = gradientSampler(gradient); sampled = gradient; }
          const current = sample;
          return (factor: number) => current(factor)[3];
        }).appBoth(reify(factor)));
      }
      if (output === "mask" && !image) {
        return new PixelField(ramp.withValue((gradient: Gradient): PixelExpression => ({ kind: "gradientAlpha", gradient })));
      }
      const result = factor instanceof PixelField ? fieldImage(factor, ramp)
        : image ? call(call(image, "colorRamp", ramp), "render")
        : ramp.fmap((gradient: Gradient) => ({ _type: "gradient", gradient }));
      return output === "mask" ? imageField(result, "alpha") : result;
    }
    case "waveform": return waveforms[mode ?? "sine"];
    case "pointer": return output === "y" ? mouseY : mouseX;
    case "rand": return rand;
    case "fft": {
      const band = fftBands.includes(node.data.band as Band) ? node.data.band as Band : "bass";
      return fftSignal(band, input, preview);
    }
    case "numberPattern": {
      const pattern = input.pattern instanceof Pattern ? input.pattern : mini(String(input.pattern)) as Pattern;
      return pattern.withValue((value: unknown) => Number(value) || 0);
    }
    case "range": {
      const { signal, min, max } = input;
      if ([signal, min, max].some(value => value instanceof PixelField)) {
        return fieldMath("add", min, fieldMath("multiply", signal, fieldMath("subtract", max, min)));
      }
      return call(reify(signal), "range", min, max);
    }
    case "choose": {
      if (input.choices instanceof Pattern) {
        return input.choices.withValue((value: unknown) => {
          const choices = numberChoices(value);
          return choices.length ? choose(...choices) : silence;
        }).innerJoin();
      }
      const choices = numberChoices(input.choices);
      if (!choices.length) throw new Error("Enter numbers separated by commas.");
      return choose(...choices);
    }
    case "segment": return call(reify(input.signal), "segment", input.value);
    case "signalRate": return call(reify(input.signal), mode === "slow" ? "slow" : "fast", input.value);
    case "lerp": return mode === "spline" ? call(reify(input.signal), "spline", input.tension)
      : call(reify(input.signal), "lerp", input.curve, input.direction);
    case "tempo": return input.value;
    case "speed": return call(image, "speed", input.value);
    case "sync":
      if (mode === "stack") return call(image, "syncStack", bounded(input.value, 128));
      if (mode === "rolling") return call(image, "rolling");
      return call(image, "sync", input.phase);
    case "reverse": return call(image, "rev");
    case "chop": {
      const count = bounded(input.value, 128);
      return mode === "slice" || mode === "splice" ? call(image, mode, count, input.indices) : call(image, mode ?? "chop", count);
    }
    case "videoTrim": {
      const trimmed = call(image, "begin", input.begin);
      return mode === "duration" ? call(trimmed, "duration", input.duration) : call(trimmed, "end", input.end);
    }
    case "scrub": return call(image, "scrub", input.value);
    case "fitPlayback": return mode === "cycles" ? call(image, "loopAt", reify(input.value).fmap(playbackCycles)) : call(image, "fit");
    case "echo": return call(image, "echo", bounded(input.copies, 128), input.delay, input.decay);
    case "sequence": {
      const sections = Array.from({ length: listInputCount(node) }, (_, i) => ({
        image: input[listInputId("sequence", i)] as Pattern | undefined, cycles: input[sequenceCyclesId(i)] as UniformValue,
      })).filter((section): section is { image: Pattern; cycles: UniformValue } => section.image !== undefined);
      if (!sections.length) throw new NodeInputError("Connect an image to Sequence.", node.id, "image");
      if (mode === "arrange") return arrangeImages(sections);
      const images = sections.map(({ image }) => image);
      return mode === "alternate" ? slowcat(...images) : sequence(...images);
    }
    case "late": return call(image, "late", input.value);
    case "chance": {
      if (mode === "fast") return call(image, "rarely", (pattern: Pattern) => call(pattern, "fast", input.value));
      if (mode === "reverse") return call(image, "someCycles", (pattern: Pattern) => call(pattern, "rev"));
      let cropped = image;
      if (input.y !== undefined) cropped = call(cropped, "sometimes", (pattern: Pattern) => call(pattern, "croph", input.y));
      if (input.x !== undefined) cropped = call(cropped, "sometimes", (pattern: Pattern) => call(pattern, "cropw", input.x));
      return cropped;
    }
    case "stack": return mode === "repeat" ? stackN(bounded(input.value, 128), image) : stack(image, input.second);
    case "index": {
      const images = Array.from({ length: listInputCount(node) }, (_, i) => input[listInputId("index", i)] as Pattern).filter(Boolean);
      if (!images.length) throw new Error("Connect an image to Index.");
      if (mode === "shuffle" || mode === "shuffleCycle") {
        return call(images.length === 1 ? images[0] : stack(...images), mode === "shuffle" ? "shuffleIndex" : "shuffleIndexCycle", input.seed);
      }
      return mode === "cycle" ? indexCycle(...images) : index(...images);
    }
    case "grid": {
      if (mode === "tile") return call(image, "tile");
      const rows = input.rows === undefined ? undefined : bounded(input.rows, 64);
      const columns = input.columns === undefined ? undefined : bounded(input.columns, 64);
      if (mode === "dimensions") return call(call(image, "rows", rows), "cols", columns);
      return call(image, mode === "cropStack" ? "cropStack" : "gridMod", rows, columns);
    }
    case "circle": {
      const count = input.count === undefined ? undefined : bounded(input.count, 128);
      return mode === "place" ? call(image, "circle", input.radius, input.offset, count, input.index)
        : call(image, "circleMod", input.radius, input.offset, count);
    }
    case "position": return call(call(image, "x", input.x), "y", input.y);
    case "size": return call(call(image, "width", input.x), "height", input.y);
    case "scroll": return call(image, "scroll", wrapTime(input.x), wrapTime(input.y));
    case "scale": return call(call(image, "scaleX", input.x ?? input.value), "scaleY", input.y ?? input.value);
    case "rotate": return rotateImage(image, input.value, input.x, input.y);
    case "transform": {
      const { positionX, positionY, rotateX, rotateY, rotateZ, scale, scaleX, scaleY } = input;
      const positioned = call(call(image, "x", positionX), "y", positionY);
      const rotated = rotateImage(positioned, rotateZ, rotateX, rotateY);
      return call(call(rotated, "scaleX", scaleX ?? scale), "scaleY", scaleY ?? scale);
    }
    case "fit": return call(image, "objectfit", input.mode);
    case "posterize": return call(image, "posterize", input.levels, input.gamma);
    case "rgbaGain": return call(image, "rgbaGain", input.red, input.green, input.blue, input.alpha);
    case "threshold": return call(image, "threshold", input.level, input.softness);
    case "imageChannel": return call(mode === "alpha" ? renderLayer(node.id, image) : image, "imageChannel", mode);
    case "tileTexture": return call(renderLayer(node.id, image), "tileTexture", input.columns, input.rows);
    case "textureScale": return call(image, "textureScale", input.x, input.y);
    case "crop": return call(image, "crop", input.x, input.y, input.width, input.height);
    case "blend": {
      if (input.second === undefined) return call(image, "blend", input.mode);
      const overlay = call(input.second as Pattern, "blend", input.mode);
      return renderLayer(node.id, stack(image, overlay));
    }
    case "renderLayer": return renderLayer(node.id, image);
    case "bakeEffects": return call(image, "render");
    case "alpha":
      if (mode === "colorKey") return call(image, "colorKey", input.keyColor, input.tolerance);
      if (input.value instanceof PixelField) {
        const opacityFieldSrc = bakeImage(fieldRaster(input.value));
        return image.withValue((value: object) => ({ ...value, opacityFieldSrc }));
      }
      return call(image, "alpha", input.value);
    case "smear": return mode === "dilate" || mode === "erode" ? call(image, mode, input.pixels, input.jitter)
      : call(call(image, "smear", input.angle, input.pixels, input.jitter), "smearop", input.reducer);
    case "modulate":
    case "matte": {
      const result = node.kind === "modulate" ? call(image, "modulate", input.texture, input.value, mode, input.offset)
        : call(image, "matte", input.texture, input.value);
      return input.space === "uv" ? result : call(result, node.kind === "modulate" ? "modspace" : "mattespace", input.space);
    }
    case "text": return text(input.content as Parameters<typeof text>[0]) as Pattern;
    case "textStyle": {
      let styled = image;
      if (input.family !== undefined) styled = call(styled, "font", input.family);
      if (input.size !== undefined) styled = call(styled, "fontSize", input.size);
      if (input.color !== undefined) styled = call(styled, "fontColor", reify(input.color).fmap((value: unknown) =>
        isColorValue(value) ? colorCss(value) : value));
      if (input.background !== undefined) styled = call(styled, "fontBGColor", reify(input.background).fmap((value: unknown) =>
        isColorValue(value) ? colorCss(value) : value));
      return styled;
    }
    case "fontAxis":
    case "fontCustomAxis": {
      if (input.enabled !== undefined) return call(image, "fontAxis", "ital", reify(input.enabled).fmap(Number));
      return input.tag === "" ? image : call(image, "fontAxis", input.tag, input.value);
    }
    case "variable": {
      const variable = variableFor(graph, node);
      if (!variable) throw new Error("Choose a variable.");
      const setter = setters.get(node.data.variable);
      if (input.value !== undefined) {
        if (setter !== node) throw new Error("Use one Set node per variable.");
        return input.value;
      }
      if (setter) return read(setter.id);
      const value = variableValue(variable);
      if (value !== undefined) return value;
      throw new Error("Connect an input to a Variable node for this variable.");
    }
    case "output": return image;
    case "createVariable": {
      if (input.value !== undefined) return input.value;
      throw new Error("Create the variable to use its output.");
    }
    case "junction":
    case "cableEnd": throw new Error("A cable point cannot be evaluated directly.");
  }
  throw new Error(`Unknown node kind ${node.kind}`);
}

function previewKey(target: PreviewTarget) {
  return JSON.stringify([target.id, target.sourceDuration ? "sourceDuration" : target.showRamp ? "ramp" : "value"]);
}

function sourceVideoDuration(signal: Value, cycle: number) {
  if (!(signal instanceof Pattern)) return "";
  let events;
  try { events = signal.queryArc(cycle, cycle); }
  catch { return ""; }
  const sources = new Set<string>();
  const lengths = new Set<string>();
  for (const { value } of events) {
    if (value?._type !== "video" || typeof value.src !== "string" || sources.has(value.src)) continue;
    sources.add(value.src);
    const duration = videoDuration(value.src);
    if (typeof duration === "number") lengths.add(`${Number(duration.toFixed(2))} s`);
    if (sources.size >= MAX_SOURCES_PER_FRAME) break;
  }
  return [...lengths].join(" / ");
}

function registerGraph(
  draft: Graph, targets?: readonly PreviewTarget[], transport?: NodeTransport,
  motions = new NodeMotions(new NodeTime(graphTempoRate(draft), 0, graphTimeUpdates(draft))),
  trimFrame?: TrimFramePreview, pixelSamples?: Map<string, PixelSample>, sceneStill?: () => HTMLCanvasElement | undefined,
  controls?: LiveControls,
) {
  const graph = signalGraph(draft);
  const outputs = outputNodesForEvaluation(draft);
  const previews = new Map<string, PreviewValue>();
  const { read, usesSceneStill, floatInputs } = buildValues(graph, targets !== undefined, transport, motions, pixelSamples, sceneStill, controls);
  let tempo: Value = graph.tempoRate === undefined ? graph.tempo ?? CYCLES_PER_SECOND * 60 : CYCLES_PER_SECOND * 60;
  const tempoNode = graph.nodes.filter(node => node.kind === "tempo").at(-1);
  if (tempoNode) {
    try { tempo = read(tempoNode.id); }
    catch (error) { if (!targets) throw error; }
  }
  if (targets) {
    for (const target of targets) {
      const { id } = target;
      const key = previewKey(target);
      if (previews.has(key)) continue;
      const node = graph.nodes.find(item => item.id === id);
      if (!node) continue;
      if (node.kind === "output" && !outputs.includes(node)) {
        previews.set(key, { empty: true });
        continue;
      }
      try {
        if (target.sourceDuration) {
          const source = graph.edges.find(edge => edge.to === id && edge.input === "image");
          previews.set(key, source ? { value: read(source.from, source.output) } : { empty: true });
          continue;
        }
        const value = read(id, target.showRamp ? rampPreview : undefined);
        if (value instanceof PixelField || (!target.showRamp && isRenderable(previewType(graph, node)))) {
          const layer = `__auto_preview_${id}`;
          let image = value instanceof PixelField ? fieldRaster(value) : value as Pattern;
          if (trimFrame?.id === id && node.kind === "videoTrim") {
            const { boundary, position } = trimFrame;
            image = image.withValue((event: any) => {
              if (event?._type !== "video") return event;
              const frame = position ?? event[boundary] ?? (boundary === "begin" ? 0 : 1);
              return { ...event, begin: frame, end: frame, speed: 0, sync: undefined, rolling: undefined };
            });
          }
          registerAutoHidden(layer, image);
          const zeroOpacity = node.kind === "alpha" && modeFor(node)?.id === "uniform" && node.data.value === 0 &&
            !graph.edges.some(edge => edge.to === id && edge.input === "value");
          const message = [
            zeroOpacity && "Opacity is 0. The whole image is transparent.",
            usesSceneStill(id) && sceneStillMessage,
          ].filter(Boolean).join(" ");
          previews.set(key, { layer, message });
        } else previews.set(key, { value, elapsed: node.kind === "time" });
      } catch (error) {
        previews.set(key, { error: error instanceof Error ? error.message : String(error) });
      }
    }
  } else {
    if (!outputs.length && !graph.nodes.some(node => node.kind === "floatMemory" || node.kind === "keyButton" || node.kind === "mixAB")) {
      throw new Error("Add an Output node to run this graph.");
    }
    for (const node of outputs) call(read(node.id) as Pattern, "p", "$");
    for (const node of graph.nodes) if (node.kind === "floatMemory" && !floatInputs.has(node.id)) read(node.id);
  }
  motions.finish();
  return { tempo: tempo as number | Pattern, previews, motions, floatInputs };
}

function compile(draft: Graph, targets?: readonly PreviewTarget[], transport?: NodeTransport, motions?: NodeMotions,
  trimFrame?: TrimFramePreview, pixelSamples?: Map<string, PixelSample>, sceneStill?: () => HTMLCanvasElement | undefined, controls?: LiveControls) {
  const previous = snapshotRegistry();
  resetRegistry();
  try {
    const result = registerGraph(draft, targets, transport, motions, trimFrame, pixelSamples, sceneStill, controls);
    const screens = collectScreens();
    const namedScreens = getNamedScreenIndices();
    return { ...result, screens, namedScreens, registry: snapshotRegistry() };
  } finally { restoreRegistry(previous); }
}

export function compileLiveGraph(graph: Graph, transport?: NodeTransport, motions?: NodeMotions, controls?: LiveControls) {
  return compile(graph, undefined, transport, motions, undefined, undefined, undefined, controls);
}

export function registerLiveGraph(graph: Graph, transport?: NodeTransport, controls?: LiveControls, bind?: (inputs: FloatInputs) => void) {
  const result = registerGraph(graph, undefined, transport, undefined, undefined, undefined, undefined, controls);
  bind?.(result.floatInputs);
  return result.tempo;
}

export function readLiveGraph(graph: Graph) { return buildValues(signalGraph(graph), false).read; }

export interface PreviewTarget {
  id: string;
  element: HTMLElement;
  canvas?: HTMLCanvasElement;
  status: HTMLElement;
  samples: number[];
  sourceDuration?: true;
  timeHistory?: { revision: number; samples: { wall: number; value: number }[] };
  gradient?: Gradient;
  showRamp?: (gradient?: Gradient) => void;
  color?: string;
}

export interface TrimFramePreview {
  id: string;
  boundary: "begin" | "end";
  position?: number;
}

export class NodePreviews {
  private canvas?: HTMLCanvasElement;
  private sceneSnapshot?: HTMLCanvasElement;
  private renderer?: WebGLRenderer;
  private frameRenderer?: FrameRenderer;
  private pool?: ReturnType<typeof createVideoPoolManager>;
  private transport = new NodeTransport();
  private graph?: Graph;
  private readonly pixelSamples = new Map<string, PixelSample>();
  private result?: ReturnType<typeof compile>;
  private signature = "";
  private nextFrame = 0;
  private nextBatch = 0;
  private priority?: string;
  private idleSince = 0;
  private unavailable = false;

  constructor(private readonly controls?: LiveControls) {}

  draw(graph: Graph, visibleTargets: () => PreviewTarget[], now: number, cycle: number, cps: number, time: NodeTime, ratio: number,
    priority?: string, pinned?: PreviewTarget, trimFrame?: TrimFramePreview, sceneSource?: HTMLCanvasElement) {
    if (now < this.nextFrame) return;
    this.nextFrame = now + 1000 / 15;
    const visible = visibleTargets();
    const focused = priority ?? this.priority;
    this.priority = priority;
    const preferred = focused ? visible.filter(target => target.id === focused) : [];
    if (pinned) preferred.unshift(pinned);
    const targets = focused ? visible.filter(target => target.id !== focused) : visible;
    if (!visible.length && !pinned) {
      this.idleSince ||= now;
      if (this.renderer && now - this.idleSince > 5000) this.dispose();
      this.refreshSceneSnapshot();
      this.result = undefined;
      return;
    }
    this.idleSince = 0;
    // Rotate the first target so an expensive preview can't consume the budget every tick.
    const start = targets.length ? this.nextBatch % targets.length : 0;
    const budget = 4 - preferred.length;
    const rotating = [...targets.slice(start), ...targets.slice(0, start)];
    const batch = preferred.concat(rotating.slice(0, budget));
    this.nextBatch = start + (targets.length > budget ? budget : 1);
    const signature = JSON.stringify([[...new Set(batch.map(previewKey))], trimFrame]);
    if (!this.result || cycle < this.transport.position) {
      this.transport.reset(now);
      this.result = undefined;
    }
    this.transport.advance(cycle, cps, now);
    if (!this.result || this.graph !== graph || this.signature !== signature) {
      if (this.graph !== graph) this.pixelSamples.clear();
      this.graph = graph;
      this.signature = signature;
      this.result = compile(graph, batch, this.transport, new NodeMotions(time, this.result?.motions, cycle), trimFrame,
        this.pixelSamples, () => this.captureSceneSnapshot(sceneSource), this.controls);
    }
    const result = this.result;
    result.motions.advance(cycle);
    const registry = snapshotRegistry();
    const previousCps = getRuntimeCps();
    restoreRegistry(result.registry);
    setRuntimeCps(cps);
    try {
      const hasImages = result.screens.length > 0 && !this.unavailable;
      if (hasImages) {
        this.prepareRenderer(ratio);
        if (!this.renderer?.isContextLost()) this.frameRenderer?.render(result.screens, result.namedScreens, cycle, cps, cycle, now);
      }
      for (const target of batch) this.drawTarget(target, result.previews.get(previewKey(target)), cycle, now, time);
    } catch (error) {
      for (const target of batch) {
        target.status.textContent = target.sourceDuration ? "" : error instanceof Error ? error.message : String(error);
      }
    } finally {
      setRuntimeCps(previousCps);
      restoreRegistry(registry);
    }
  }

  private captureSceneSnapshot(source?: HTMLCanvasElement) {
    if (this.sceneSnapshot) return this.sceneSnapshot;
    if (!source?.width || !source.height) return;
    const scale = Math.min(1, 640 / Math.max(source.width, source.height));
    const still = document.createElement("canvas");
    still.width = Math.max(1, Math.round(source.width * scale));
    still.height = Math.max(1, Math.round(source.height * scale));
    const ctx = still.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(source, 0, 0, still.width, still.height);
    this.sceneSnapshot = still;
    return still;
  }

  refreshSceneSnapshot() {
    if (!this.sceneSnapshot) return;
    this.renderer?.releaseSource(this.sceneSnapshot);
    this.sceneSnapshot = undefined;
    this.result = undefined;
  }

  private prepareRenderer(ratio: number) {
    if (!this.renderer) {
      const canvas = document.createElement("canvas");
      // Blitting a single-sample preview target into a multisampled drawing buffer is invalid in WebGL2.
      try { this.renderer = new WebGLRenderer(canvas, { antialias: false, onUnrecoverable: () => this.unavailable = true }); }
      catch { this.unavailable = true; return; }
      this.canvas = canvas;
      this.pool = createVideoPoolManager({
        resolveMediaUrl: (name, base) => {
          const texture = catalogTexture(name);
          return texture ? resolveUrl(texture.url) : mediaUrl(name, base);
        },
        createElement: () => Object.assign(document.createElement("video"), { crossOrigin: "anonymous" }),
        onDestroyElement: el => this.renderer?.releaseSource(el),
        maxFreeTotal: 12,
      });
      this.frameRenderer = new FrameRenderer(this.renderer, this.pool, createMetrics());
      this.frameRenderer.prewarmVideos = false;
      this.frameRenderer.maxDrawTimeMs = 10;
    }
    const width = Math.max(1, Math.round(320 * Math.min(1, ratio)));
    const height = Math.max(1, Math.round(320 / Math.max(1, ratio)));
    if (this.canvas && (this.canvas.width !== width || this.canvas.height !== height)) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.renderer.resize(width, height);
    }
  }

  private drawTarget(target: PreviewTarget, preview: PreviewValue | undefined, cycle: number, now: number, time: NodeTime) {
    if (!preview) return;
    if (target.sourceDuration) {
      const label = "value" in preview ? sourceVideoDuration(preview.value, cycle) : "";
      if (target.status.textContent !== label) target.status.textContent = label;
      return;
    }
    if ("empty" in preview) {
      if (target.canvas) target.canvas.hidden = true;
      target.status.textContent = "";
      return;
    }
    if ("error" in preview) {
      if (target.canvas) target.canvas.hidden = true;
      if (target.gradient) target.showRamp?.();
      target.gradient = undefined;
      if (target.status.textContent !== preview.error) target.status.textContent = preview.error;
      return;
    }
    if ("layer" in preview) {
      if (this.unavailable) { target.status.textContent = "Image preview unavailable."; return; }
      if (!this.canvas || !target.canvas || this.renderer?.isContextLost() || !this.renderer?.presentLayer(preview.layer)) return;
      if (target.canvas.width !== this.canvas.width || target.canvas.height !== this.canvas.height) {
        target.canvas.width = this.canvas.width;
        target.canvas.height = this.canvas.height;
      }
      const context = target.canvas.getContext("2d")!;
      context.globalCompositeOperation = "copy";
      context.drawImage(this.canvas, 0, 0);
      target.canvas.hidden = false;
      target.samples.length = 0;
      if (target.status.textContent !== preview.message) target.status.textContent = preview.message;
      return;
    }
    const dynamic = preview.value instanceof Pattern;
    const value = dynamic ? (preview.value as Pattern).queryArc(cycle, cycle)[0]?.value : preview.value;
    if (isColorValue(value) && target.canvas) {
      const color = colorCss(value);
      if (target.color !== color) {
        const context = target.canvas.getContext("2d")!;
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        target.color = color;
      }
      target.canvas.hidden = false;
      target.status.textContent = "";
      return;
    }
    if (target.showRamp) {
      const gradient: Gradient | undefined = value?.gradient;
      if (target.gradient !== gradient) {
        target.showRamp(gradient);
        target.gradient = gradient;
      }
      target.status.textContent = "";
      return;
    }
    const elapsed = preview && "value" in preview && preview.elapsed;
    target.status.textContent = typeof value === "number" ? String(Number(value.toFixed(3))) : String(value ?? "—");
    if (!target.canvas) return;
    const g = target.canvas.getContext("2d")!;
    if (target.element.dataset.type === "number" && target.canvas.height !== 36) {
      target.canvas.width = 200;
      target.canvas.height = 36;
    }
    const { width, height } = target.canvas;
    g.clearRect(0, 0, width, height);
    target.color = undefined;
    const chart = dynamic && typeof value === "number" && Number.isFinite(value);
    target.canvas.hidden = !chart;
    if (!chart) { target.samples.length = 0; target.timeHistory = undefined; return; }
    let points: { x: number; value: number }[];
    if (elapsed) {
      const windowStart = now - 5000;
      if (target.timeHistory?.revision !== time.revision) target.timeHistory = { revision: time.revision, samples: [] };
      const history = target.timeHistory.samples;
      history.push({ wall: now, value: time.unwrappedElapsed(target.id, cycle) });
      while (history[0].wall < windowStart) history.shift();
      const origin = history[0].value;
      points = history.map(sample => ({ x: (sample.wall - windowStart) / 5000, value: sample.value - origin }));
    } else {
      target.samples.push(value);
      if (target.samples.length > 80) target.samples.shift();
      points = target.samples.map((sample, index) => ({ x: index / 79, value: sample }));
    }
    const values = points.map(point => point.value);
    const lo = Math.min(0, ...values), hi = Math.max(elapsed ? 0.01 : 1, ...values);
    g.beginPath();
    points.forEach(point => g.lineTo(point.x * width, 2 + (hi - point.value) / (hi - lo) * (height - 4)));
    g.strokeStyle = getComputedStyle(target.canvas).color;
    g.lineWidth = 1.5;
    g.stroke();
  }

  dispose() {
    if (this.pool && this.frameRenderer) {
      for (const item of this.frameRenderer.activeVideoEls.splice(0)) this.pool.destroyVideoEl(item);
      for (const list of this.pool.freeVideoPool.values()) for (const item of list) this.pool.destroyVideoEl(item);
    }
    this.refreshSceneSnapshot();
    this.renderer?.dispose();
    this.pixelSamples.clear();
    this.canvas = this.renderer = this.frameRenderer = this.pool = undefined;
  }
}
