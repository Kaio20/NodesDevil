import { defaultGradient, maxGradientStops, rgbInterpolations, type Gradient } from "./gradient";
import { isColorValue, whiteColor, type ColorValue } from "./color-value";
import { colorPatternTokens } from "./node-color-pattern";
import { blendModes, DEFAULT_COLOR_KEY_TOLERANCE, fitModes } from "./renderer-interface";
import { CYCLES_PER_SECOND, MAX_FRAME_HISTORY } from "./config";

export type ValueType = "visual" | "textLayer" | "number" | "text" | "boolean" | "color";
export type Literal = string | number | boolean | ColorValue | readonly RampStop[];
export type VariableValue = string | number | boolean | ColorValue;
export const MIN_GRAPH_ZOOM = 0.12;
export const MAX_LIST_INPUTS = 32;
export const VIDEO_TEST_CARD = "nodesdevil:test-card";
export const DEFAULT_TIME_RATE = 0.1;
export const DEFAULT_TIME_UPDATES = 60;

export function listInputCount(node: GraphNode): number {
  const count = node.data.inputCount;
  return typeof count === "number" && Number.isFinite(count) ? Math.min(MAX_LIST_INPUTS, Math.max(1, Math.floor(count))) : 1;
}

export function listInputId(kind: "video" | "index" | "color" | "sequence", index: number): string {
  if (kind === "video") return `clip-${index + 1}`;
  if (kind === "color") return `color-${index + 1}`;
  return index === 0 ? "image" : `image-${index + 1}`;
}

export interface RampStop { readonly id: string; readonly position: number }
const defaultRampStops = [{ id: "stop-start", position: 0 }, { id: "stop-end", position: 1 }];
const blackColor: ColorValue = { hex: "#000000", alpha: 1 };

export function isRampStops(value: unknown): value is readonly RampStop[] {
  return Array.isArray(value) && value.length > 0 && value.length <= maxGradientStops &&
    value.every(stop => stop && typeof stop.id === "string" && /^stop-[\w-]+$/.test(stop.id) &&
      typeof stop.position === "number" && stop.position >= 0 && stop.position <= 1) &&
    new Set(value.map(stop => stop.id)).size === value.length;
}

export function rampStops(node: GraphNode): readonly RampStop[] {
  const stops = node.data.stops;
  return isRampStops(stops) ? [...stops].sort((a, b) => a.position - b.position) : defaultRampStops;
}

export function rampInterpolation(node: GraphNode): Gradient["interpolation"] {
  return rgbInterpolations.find(value => value === node.data.interpolation) ?? defaultGradient.interpolation;
}

export interface Socket {
  id: string;
  label: string;
  type: ValueType;
  acceptsTextLayer?: boolean;
  default?: Literal;
  choices?: readonly string[];
  optional?: boolean;
  dragStep?: number;
  unitInterval?: boolean;
  rgbOnly?: boolean;
  acceptedTypes?: readonly ValueType[];
}

interface NodeDefinition {
  label: string;
  category: string;
  inputs: readonly Socket[];
  output?: ValueType;
  outputLabel?: string;
  extraOutputs?: readonly OutputSocket[];
  reference?: readonly string[];
  aliases?: readonly string[];
  help?: string;
  modes?: readonly NodeMode[];
  hidden?: boolean;
  patternEffect?: { method: string; input: string };
}

interface OutputSocket {
  id?: string;
  label?: string;
  type: ValueType;
}

export interface NodeMode {
  id: string;
  label: string;
  reference?: readonly string[];
  help?: string;
  aliases?: readonly string[];
  inputs?: readonly Socket[];
  output?: ValueType;
}

const imageInput: Socket = { id: "image", label: "Image", type: "visual", acceptsTextLayer: true };
const textLayerInput: Socket = { id: "image", label: "Text", type: "textLayer" };
const number = (id: string, label: string, value: number, dragStep?: number): Socket => ({ id, label, type: "number", default: value, dragStep });
const boolean = (id: string, label: string, value: boolean): Socket => ({ id, label, type: "boolean", default: value });
const text = (id: string, label: string, value: string): Socket => ({ id, label, type: "text", default: value });
const solidColorInput: Socket = { id: "color", label: "Color", type: "color", default: { hex: "#ff695b", alpha: 1 } };
const legacyColorPatternInput = text("pattern", "Color pattern", "#ff695b");
const modeInput = (choices: readonly [string, ...string[]]): Socket => ({
  ...text("mode", "Mode", choices[0]), choices,
});
const axis = (id: string, label: string, dragStep?: number): Socket => ({ id, label, type: "number", optional: true, dragStep });
const unitInterval = (socket: Socket): Socket => ({ ...socket, unitInterval: true, dragStep: 0.01 });
const axes = (x: number, y: number) => [number("x", "X", x), number("y", "Y", y)];
const effect = (label: string, reference: string, input?: Socket): NodeDefinition => ({
  label, reference: [reference], category: "Image", inputs: input ? [imageInput, input] : [imageInput], output: "visual",
});
const patternEffect = (label: string, method: string, input: Socket): NodeDefinition => ({
  ...effect(label, method, input), patternEffect: { method, input: input.id },
});
const signalInput = number("signal", "Signal", 0);
const gridSize = [number("rows", "Rows", 2, 1), number("columns", "Columns", 2, 1)];
const samplingSpace = { ...text("space", "Space", "uv"), choices: ["uv", "tile", "screen"] };
const seedInput = axis("seed", "Seed");
const sliceInputs = [number("value", "Slices", 4, 1), number("indices", "Index", 0, 1)];
export const interpolationCurves = ["linear", "quad", "cubic", "quart", "quint", "sine", "expo", "circ", "back", "elastic", "bounce"];
export const pitchClasses = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export const sequenceCyclesId = (index: number) => `cycles-${index + 1}`;

export function playbackCycles(value: unknown) {
  const cycles = Number(value);
  return Number.isFinite(cycles) && cycles > 0 ? cycles : 1;
}

const conversionColor: Socket = { id: "color", label: "Color", type: "color", default: whiteColor };
const conversionBoolean = boolean("boolean", "Boolean", false);
const conversionFloat = number("float", "Float", 0);
const conversionString = text("text", "String", "");
const conversionModes = [
  { id: "floatToBoolean", label: "Float to Boolean", inputs: [conversionFloat], output: "boolean",
    help: "Zero and NaN become false. Other numbers, including negative values, become true." },
  { id: "booleanToFloat", label: "Boolean to Float", inputs: [conversionBoolean], output: "number",
    help: "Convert false to 0 and true to 1." },
  { id: "floatToString", label: "Float to String", inputs: [conversionFloat], output: "text",
    help: "Format a uniform Float or signal as text." },
  { id: "booleanToString", label: "Boolean to String", inputs: [conversionBoolean], output: "text" },
  { id: "stringToFloat", label: "String to Float", inputs: [conversionString], output: "number",
    help: "Parse a number. Empty or invalid strings return 0." },
  { id: "stringToBoolean", label: "String to Boolean", inputs: [conversionString], output: "boolean",
    help: "Empty strings, 0, false, off, and no are false. Other strings are true." },
  { id: "stringToColor", label: "String to Color", inputs: [conversionString], output: "color",
    help: "Parse a CSS color. Invalid colors become transparent." },
  { id: "colorToString", label: "Color to String", inputs: [conversionColor], output: "text" },
  { id: "floatToColor", label: "Float to Color", inputs: [conversionFloat], output: "color",
    help: "Map a uniform Float from 0–1 to a grayscale swatch." },
  { id: "booleanToColor", label: "Boolean to Color", inputs: [conversionBoolean], output: "color" },
  { id: "colorToFloat", label: "Color to Float", inputs: [conversionColor], output: "number",
    help: "Use brightness multiplied by alpha." },
  { id: "colorToBoolean", label: "Color to Boolean", inputs: [conversionColor], output: "boolean" },
  { id: "stringToText", label: "String to Text", inputs: [conversionString], output: "textLayer" },
  { id: "floatToText", label: "Float to Text", inputs: [conversionFloat], output: "textLayer" },
  { id: "booleanToText", label: "Boolean to Text", inputs: [conversionBoolean], output: "textLayer" },
  { id: "colorToText", label: "Color to Text", inputs: [conversionColor], output: "textLayer" },
  { id: "textToString", label: "Text to String", inputs: [textLayerInput], output: "text",
    help: "Use the content of a text layer." },
  { id: "stringToImage", label: "String to Image", inputs: [conversionString], output: "visual",
    help: "Display the string as text in the image." },
  { id: "floatToImage", label: "Float to Image", inputs: [conversionFloat], output: "visual",
    help: "Display grayscale from 0–1. Pixel values stay spatial." },
  { id: "booleanToImage", label: "Boolean to Image", inputs: [conversionBoolean], output: "visual",
    help: "Display false as black and true as white." },
  { id: "imageToFloat", label: "Image to Float", inputs: [imageInput], output: "number",
    help: "Use brightness multiplied by alpha at each canvas pixel." },
  { id: "imageToBoolean", label: "Image to Boolean", inputs: [imageInput], output: "boolean",
    help: "Test whether each pixel has nonzero brightness after applying alpha." },
  { id: "imageAlphaToFloat", label: "Image Alpha to Float", inputs: [imageInput], output: "number", explicit: true,
    help: "Extract transparency as a Float per pixel. Opaque pixels are 1." },
] as const satisfies readonly (NodeMode & { explicit?: boolean })[];

export function acceptsPixelField(node: GraphNode, input: string) {
  switch (node.kind) {
    case "expression":
    case "rounding":
    case "range":
    case "variable":
    case "createVariable":
    case "junction":
    case "cableEnd": return true;
    case "constant": return node.data.mode !== "text";
    case "colorRamp": return input === "factor";
    case "alpha": return input === "value";
    case "convert": return ["floatToBoolean", "booleanToFloat", "floatToImage", "booleanToImage"].includes(modeFor(node)?.id ?? "");
    default: return false;
  }
}

export function roundNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) || 0 : 0;
}

export const expressionOperations = [
  { id: "add", label: "Add", right: 0, evaluate: (a: number, b: number) => a + b, help: "Add A and B." },
  { id: "subtract", label: "Subtract", right: 0, evaluate: (a: number, b: number) => a - b, help: "Subtract B from A." },
  { id: "multiply", label: "Multiply", right: 1, evaluate: (a: number, b: number) => a * b, help: "Multiply A by B." },
  { id: "divide", label: "Divide", right: 1, evaluate: (a: number, b: number) => b === 0 ? 0 : a / b, help: "Divide A by B. A divisor of zero returns 0." },
  { id: "remainder", label: "Remainder", aliases: ["Modulo"], right: 1, evaluate: (a: number, b: number) => b === 0 ? 0 : a % b, help: "Return the remainder of A divided by B. A divisor of zero returns 0." },
  { id: "min", label: "Minimum", aliases: ["Min"], right: 0, evaluate: Math.min,
    help: "Return the smaller of A and B. Use a fixed B as an upper limit for A." },
  { id: "max", label: "Maximum", aliases: ["Max"], right: 0, evaluate: Math.max,
    help: "Return the larger of A and B. Use a fixed B as a lower limit for A." },
] satisfies readonly (NodeMode & { right: number; evaluate: (a: number, b: number) => number })[];

export const fontAxes = [
  { tag: "wght", label: "Weight", value: 400 },
  { tag: "wdth", label: "Width", value: 100 },
  { tag: "italic", label: "Italic On/Off", value: true },
  { tag: "ital", label: "Italic Blend", value: 1 },
  { tag: "slnt", label: "Slant", value: -10 },
  { tag: "opsz", label: "Optical Size", value: 20 },
  { tag: "BNCE", label: "Bounce", value: 0 },
  { tag: "CASL", label: "Casual", value: 0 },
  { tag: "CRSV", label: "Cursive", value: 0.5 },
  { tag: "ELGR", label: "Element Grid", value: 1 },
  { tag: "ELSH", label: "Element Shape", value: 2 },
  { tag: "INFM", label: "Informality", value: 0 },
  { tag: "MONO", label: "Monospace", value: 1 },
  { tag: "SPAC", label: "Spacing", value: 0 },
] as const;

export function fontAxisFor(tag: Literal) {
  return fontAxes.find(axis => axis.tag.toLowerCase() === String(tag).toLowerCase());
}

function fontAmount(tag: Exclude<typeof fontAxes[number]["tag"], "italic">, optional = false, dragStep?: number): Socket {
  const { label, value } = fontAxes.find(axis => axis.tag === tag)!;
  return optional ? axis(tag, label, dragStep) : number(tag, label, Number(value), dragStep);
}

function fontVariation(label: string, help: string, amounts: readonly Socket[], modes?: readonly NodeMode[]): NodeDefinition {
  return {
    label, help, category: "Text", output: "textLayer", inputs: [textLayerInput, ...amounts], modes,
    aliases: ["Font Variation", "Font Axis", ...amounts.flatMap(({ id, label }) => [id, label, `Font ${label}`])],
  };
}

const fontVariationNodes = {
  fontShape: fontVariation("Font Shape", "Adjust Weight, Width, and Optical Size on fonts that support those axes. Height stretches the text vertically (1 is original height). Empty inputs keep their current values.", [
    fontAmount("wght", true, 1), axis("scaleY", "Height"), fontAmount("wdth", true, 1), fontAmount("opsz", true),
  ]),
  fontItalic: fontVariation("Font Italic", "Use a switch or a numeric blend to set the italic axis in fonts such as Anybody or Shantell Sans.", [], [
    { id: "toggle", label: "On/Off", aliases: ["Italic On/Off"], inputs: [boolean("enabled", "Italic", true)] },
    { id: "blend", label: "Blend", aliases: ["Italic Blend", "ital"], inputs: [fontAmount("ital")] },
  ]),
  fontSlant: fontVariation("Font Slant", "Set the slant angle in a font such as Recursive. 0° is upright. Negative values lean right.", [
    { ...fontAmount("slnt"), label: "Angle (°)" },
  ]),
  fontHandwriting: fontVariation("Font Handwriting", "Adjust Bounce, Informality, and Spacing in Shantell Sans. Empty inputs keep their current values.", [
    fontAmount("BNCE", true), fontAmount("INFM", true), fontAmount("SPAC", true),
  ]),
  fontLetterforms: fontVariation("Font Letterforms", "Blend Casual, Cursive, and Monospace in Recursive from 0 to 1. Empty inputs keep their current values.", [
    unitInterval(fontAmount("CASL", true)), unitInterval(fontAmount("CRSV", true)), unitInterval(fontAmount("MONO", true)),
  ]),
  fontElements: fontVariation("Font Elements", "Adjust Handjet’s Element Grid and Element Shape. Empty inputs keep their current values.", [
    fontAmount("ELGR", true), fontAmount("ELSH", true),
  ]),
};

export function isFontVariation(kind: NodeKind) {
  return Object.hasOwn(fontVariationNodes, kind);
}

export function fontVariationFor(tag: string) {
  const input = tag === "italic" ? "enabled" : tag;
  for (const [kind, def] of Object.entries(fontVariationNodes)) {
    if (def.inputs.some(socket => socket.id === input)) return { kind: kind as keyof typeof fontVariationNodes, input };
    const mode = def.modes?.find(mode => mode.inputs?.some(socket => socket.id === input));
    if (mode) return { kind: kind as keyof typeof fontVariationNodes, input, mode: mode.id };
  }
}

export const catalog = {
  media: { label: "Media", help: "Use a single image, video, or stream from the media library.", category: "Sources", inputs: [], output: "visual", hidden: true },
  video: {
    label: "Video", category: "Sources", inputs: [], output: "visual", reference: ["video"],
    help: "Choose a video. Add another input to build a playlist or a cycle pattern.",
    modes: [
      { id: "clipEnd", label: "Full Length", aliases: ["Until Clip Ends"], help: "Play each clip for its full duration." },
      { id: "listPerCycle", label: "Split Cycle", aliases: ["List per Cycle"], help: "Split one cycle evenly across the video list." },
      { id: "clipPerCycle", label: "1 per Cycle", aliases: ["One Video per Cycle", "Alternate"], help: "Play one entry per cycle in list order." },
    ],
  },
  texture: { label: "Texture", help: "Starts with the built-in test image. Choose an image from My textures, a texture pack, or an imported folder.", category: "Sources", inputs: [], output: "visual" },
  testCard: { label: "Test Card", help: "Generate the built-in test image to check the output and preview effects.", category: "Sources", inputs: [], output: "visual", hidden: true },
  screen: { label: "Media Pattern", reference: ["screen", "s"], category: "Sources", inputs: [text("pattern", "Pattern", "testcard")], output: "visual", hidden: true },
  color: {
    label: "Color", reference: ["color"], category: "Sources", inputs: [], output: "color",
    help: "Pick a color with opacity, or switch to Pattern to sequence colors. Connect it to a Color input or render it as a solid image.",
    modes: [
      { id: "solid", label: "Solid", inputs: [solidColorInput] },
      { id: "pattern", label: "Pattern", help: "Sequence Color inputs in equal steps within a cycle." },
    ],
  },
  constant: {
    label: "Constant", category: "Sources", inputs: [],
    modes: [
      { id: "number", label: "Float", help: "Supply a fixed number.", inputs: [number("value", "Value", 0)] },
      { id: "text", label: "String", help: "Supply a fixed string.", inputs: [text("value", "Value", "")] },
      { id: "boolean", label: "Boolean", help: "Supply a fixed on/off value.", inputs: [boolean("value", "Value", false)] },
    ],
  },
  previousFrame: { label: "Previous Frame", aliases: ["Prev", "Feedback"], category: "Sources",
    inputs: [number("framesAgo", "Frames Ago", 1, 1)], output: "visual",
    help: `Read the full output from 1 to ${MAX_FRAME_HISTORY} rendered frames ago. Connect it to effects and back to Output for feedback. Run to see it in Output.` },
  qr: { label: "QR Code", reference: ["qr"], category: "Sources", inputs: [text("payload", "Payload", "https://picodevil.com")], output: "visual" },
  vignette: { label: "Vignette", reference: ["vignette"], category: "Sources", inputs: [number("value", "Amount", 1)], output: "visual" },
  noise: { label: "Noise", reference: ["noise"], category: "Sources", output: "visual",
    help: "Generate a grayscale texture. Speed controls its motion per cycle. Connect it to an image input or use it as a modulator.",
    inputs: [number("scale", "Scale", 8), number("speed", "Speed", 0.4)] },
  oscillator: { label: "Oscillator", aliases: ["Osc", "Stripes"], reference: ["oscillator"], category: "Sources", output: "visual",
    help: "Generate moving waves. Frequency sets the number of waves, Speed sets the drift per cycle, and Offset separates the color channels.",
    inputs: [number("frequency", "Frequency", 3), number("speed", "Speed", 0.5), number("offset", "Offset", 0)] },
  shape: { label: "Shape", aliases: ["Polygon", "Circle"], reference: ["shape"], category: "Sources", output: "visual",
    help: "Generate a polygon with a transparent background. Connect a Color node or use the swatch.",
    inputs: [number("sides", "Sides", 6, 1), number("radius", "Radius", 0.32), number("softness", "Softness", 0.06),
      { ...solidColorInput, default: whiteColor }] },
  voronoi: { label: "Voronoi", reference: ["voronoi"], category: "Sources", output: "visual",
    help: "Generate a pattern of moving cells. Use Speed 0 for a still texture.",
    inputs: [number("scale", "Scale", 6), number("speed", "Speed", 0.3)] },
  gradient: { label: "Gradient", reference: ["gradient"], category: "Sources", output: "visual",
    help: "Generate a color texture with horizontal red and vertical green ramps and an animated blue channel.",
    inputs: [number("speed", "Speed", 0)] },
  colorRamp: {
    label: "Color Ramp", category: "Image", inputs: [unitInterval(number("factor", "Factor", 0.5)), { ...imageInput, optional: true }],
    output: "visual", outputLabel: "Image", extraOutputs: [{ id: "mask", label: "Mask", type: "number" }],
    help: "Connect an image to remap its shadows and highlights. Mask uses the connected Factor, or the rendered image's opacity when Factor is unconnected. A Float input reads the mask's top-left pixel.",
  },
  waveform: {
    label: "Waveform", category: "Signals", inputs: [], output: "number",
    modes: [
      { id: "sine", label: "Sine", reference: ["sine", "sin"] },
      { id: "cosine", label: "Cosine", reference: ["cosine", "cos"] },
      { id: "saw", label: "Saw", reference: ["saw"] },
      { id: "tri", label: "Triangle", reference: ["tri"] },
      { id: "square", label: "Square", reference: ["square"] },
      { id: "isaw", label: "Inverted Saw", reference: ["isaw"] },
    ],
  },
  time: {
    label: "Local Time", aliases: ["Time"], category: "Signals", inputs: [], output: "number", outputLabel: "Elapsed (s)", reference: ["time"],
    extraOutputs: [{ id: "rate", label: "Rate", type: "number" }],
    help: "Elapsed starts at zero when you add the node and wraps at 32,768 seconds. The global Rate controls how fast it counts from its current value.",
  },
  rand: { label: "Random", reference: ["rand"], category: "Signals", inputs: [], output: "number" },
  fft: { label: "Audio FFT", reference: ["fft"], category: "Signals", inputs: [], output: "number" },
  pointer: { label: "Pointer", reference: ["mouseX", "mouseY"], category: "Signals", inputs: [], output: "number", outputLabel: "X",
    extraOutputs: [{ id: "y", label: "Y", type: "number" }] },
  numberPattern: { label: "Number Pattern", help: "Sequence numbers with mini-notation. For example, `0 1` plays both values in one cycle, and `<0 1>` alternates them across cycles.", category: "Signals", inputs: [text("pattern", "Pattern", "0 1")], output: "number" },
  floatMemory: { label: "Float Memory", category: "Signals", output: "number",
    help: "Input adds to the running total. A new Reset event sets it to 0.",
    inputs: [
      { ...number("value", "Input", 0), optional: true, default: undefined },
      { ...number("reset", "Reset", 0), optional: true, default: undefined },
    ] },
  keyButton: { label: "Keyboard Button", aliases: ["Button", "Key"], category: "Signals", output: "number",
    help: "Output 1 while the assigned keyboard key is held and 0 when released.",
    inputs: [text("key", "Key", "K")] },
  mixAB: { label: "Crossfade", aliases: ["Mix", "A/B Lerp"], category: "Expressions",
    help: "Interpolate two numbers or crossfade two visual inputs. Mix 0 selects A and 1 selects B.",
    inputs: [number("a", "A", 0), number("b", "B", 1), unitInterval(number("mix", "Mix", 0))], output: "number" },
  range: { label: "Remap Range", reference: ["range"], category: "Expressions", inputs: [signalInput, number("min", "Min", 0), number("max", "Max", 1)], output: "number" },
  choose: { label: "Choose Number", reference: ["choose"], category: "Signals", inputs: [text("choices", "Choices", "0, 1")], output: "number" },
  segment: { label: "Segment", reference: ["segment"], category: "Signals", inputs: [signalInput, number("value", "Rate", 1)], output: "number" },
  signalRate: {
    label: "Signal Rate", category: "Signals", inputs: [signalInput, number("value", "Factor", 2)], output: "number", hidden: true,
    modes: [
      { id: "fast", label: "Fast", reference: ["fast"], aliases: ["Fast Signal"] },
      { id: "slow", label: "Slow", reference: ["slow"], aliases: ["Slow Signal"] },
    ],
  },
  lerp: { label: "Interpolate", category: "Signals", inputs: [signalInput], output: "number", modes: [
    { id: "lerp", label: "Ease", reference: ["lerp"], inputs: [
      { ...text("curve", "Curve", "linear"), choices: interpolationCurves },
      { ...text("direction", "Direction", "inout"), choices: ["inout", "in", "out"] },
    ] },
    { id: "spline", label: "Spline", reference: ["spline"], inputs: [number("tension", "Tension", 0.5)] },
  ] },
  expression: {
    label: "Expression", category: "Expressions", inputs: [], output: "number",
    help: "Choose a Mode to calculate with two floats. Enter fixed values or connect signals and Float variables to A and B.",
    modes: expressionOperations.map(({ id, label, aliases, help, right }) => ({
      id, label, aliases, help, inputs: [number("a", "A", 0), number("b", "B", right)],
    })),
  },
  rounding: {
    label: "Rounding", aliases: ["Round", "Integer"], category: "Expressions",
    inputs: [number("value", "Value", 0)], output: "number", outputLabel: "Rounded",
    help: "Round each value to the nearest whole number. Halfway values round toward positive infinity.",
  },
  convert: {
    label: "Conversion", category: "Expressions", inputs: [], modes: conversionModes,
  },
  tempo: { label: "Tempo", reference: ["setCpm"], category: "Playback", inputs: [number("value", "CPM", 30, 1)], hidden: true },
  speed: { ...effect("Speed", "speed", number("value", "Speed", 1)), category: "Playback" },
  sync: {
    label: "Sync", category: "Playback", inputs: [imageInput], output: "visual",
    modes: [
      { id: "single", label: "Single", reference: ["sync"], inputs: [axis("phase", "Phase")] },
      { id: "stack", label: "Stack", reference: ["syncStack"], aliases: ["Sync Stack"], inputs: [number("value", "Copies", 4, 1)] },
      { id: "rolling", label: "Rolling", reference: ["rolling"] },
    ],
  },
  reverse: { ...effect("Reverse", "rev"), category: "Playback" },
  chop: { label: "Chop", category: "Playback", inputs: [imageInput], output: "visual", modes: [
    { id: "chop", label: "Chop", reference: ["chop"], inputs: [sliceInputs[0]] },
    { id: "chopStack", label: "Stack Slices", reference: ["chopStack"], inputs: [sliceInputs[0]] },
    { id: "slice", label: "Slice", reference: ["slice"], inputs: sliceInputs },
    { id: "splice", label: "Splice", reference: ["splice"], inputs: sliceInputs },
  ] },
  videoTrim: { label: "Video Trim", category: "Playback", inputs: [imageInput, unitInterval(number("begin", "Begin", 0))], output: "visual", modes: [
    { id: "range", label: "Range", reference: ["begin", "end"], inputs: [unitInterval(number("end", "End", 1))] },
    { id: "duration", label: "Duration", reference: ["duration", "dur"], inputs: [unitInterval(number("duration", "Duration", 0.5))] },
  ] },
  scrub: { ...effect("Scrub", "scrub", number("value", "Position", 0.5, 0.01)), category: "Playback" },
  fitPlayback: { label: "Fit Playback", category: "Playback", inputs: [imageInput], output: "visual", modes: [
    { id: "event", label: "To Event", reference: ["fit"] },
    { id: "cycles", label: "To Cycles", reference: ["loopAt"], inputs: [number("value", "Cycles", 2, 0.25)] },
  ] },
  echo: { label: "Echo", reference: ["echo"], category: "Playback", inputs: [imageInput, number("copies", "Copies", 4, 1),
    number("delay", "Delay (cycles)", 0.125), unitInterval(number("decay", "Decay", 0.6))], output: "visual" },
  sequence: { label: "Sequence", category: "Playback", inputs: [], output: "visual", modes: [
    { id: "split", label: "Split Cycle", reference: ["sequence", "seq"] },
    { id: "alternate", label: "Alternate Cycles", reference: ["slowcat", "cat"] },
    { id: "arrange", label: "Arrange", reference: ["arrange"], help: "Set the cycle length of each image in the sequence." },
  ] },
  late: { ...effect("Late", "late", number("value", "Cycles", 0.5)), category: "Playback" },
  chance: {
    label: "Chance Transform", category: "Playback", inputs: [imageInput], output: "visual",
    modes: [
      { id: "fast", label: "Rarely Fast", reference: ["rarely"], help: "Speed up roughly 25% of events by the Rate factor.", inputs: [number("value", "Rate", 2)] },
      { id: "reverse", label: "Reverse Some Cycles", reference: ["someCycles"], help: "Reverse the order of events in roughly half of all cycles." },
      { id: "crop", label: "Sometimes Crop", reference: ["sometimes"], help: "Apply the configured horizontal or vertical crop to roughly half of the events.", inputs: [axis("x", "X"), axis("y", "Y")] },
    ],
  },
  stack: {
    label: "Stack", category: "Layout", inputs: [], output: "visual",
    modes: [
      { id: "overlay", label: "Overlay", reference: ["stack"], inputs: [
        { ...imageInput, id: "second", label: "Overlay" },
        { ...imageInput, label: "Background" },
      ] },
      { id: "repeat", label: "Repeat", reference: ["stackN"], inputs: [imageInput, number("value", "Copies", 4, 1)] },
    ],
  },
  index: {
    label: "Index", category: "Layout", inputs: [imageInput], output: "visual",
    modes: [
      { id: "ordered", label: "Ordered", reference: ["index"] },
      { id: "shuffle", label: "Shuffle", reference: ["shuffleIndex"], aliases: ["Shuffle Index"], inputs: [seedInput] },
      { id: "cycle", label: "Cycle Order", reference: ["indexCycle"] },
      { id: "shuffleCycle", label: "Shuffle per Cycle", reference: ["shuffleIndexCycle"], inputs: [seedInput] },
    ],
  },
  grid: {
    label: "Grid", category: "Layout", inputs: [imageInput], output: "visual",
    modes: [
      { id: "arrange", label: "Arrange", reference: ["gridMod"], inputs: [axis("rows", "Rows", 1), axis("columns", "Columns", 1)] },
      { id: "dimensions", label: "Set Dimensions", reference: ["rows", "cols", "rowscols"], help: "Set the row and column counts for a downstream grid.", aliases: ["Grid Dimensions"], inputs: gridSize },
      { id: "tile", label: "Auto Layout", reference: ["tile"], help: "Arrange indexed images in rows sized for the image count. Use Index upstream to assign slots." },
      { id: "cropStack", label: "Split Image", reference: ["cropStack"], inputs: gridSize },
    ],
  },
  position: { label: "Position", reference: ["x", "y"], help: "Place the image on the canvas. X sets horizontal position, Y sets vertical position, and 0.5 centers either axis.", category: "Layout", inputs: [imageInput, ...axes(0.5, 0.5)], output: "visual" },
  size: { label: "Size", reference: ["size", "width", "height"], help: "Set the image width and height as fractions of the canvas. A value of 1 fills that dimension.", category: "Layout", inputs: [imageInput, ...axes(1, 1)], output: "visual" },
  circle: { label: "Circle Layout", category: "Layout", inputs: [imageInput, number("radius", "Radius", 0.3), number("offset", "Start Offset", 0),
    axis("count", "Slots", 1)], output: "visual", modes: [
    { id: "arrange", label: "Arrange", reference: ["circleMod", "radius", "startOffset", "circleCount"] },
    { id: "place", label: "Place in Slot", reference: ["circle"], inputs: [axis("index", "Slot Index", 1)] },
  ] },
  scroll: { label: "Scroll", reference: ["scroll", "scrollx", "scrolly"], category: "Layout", inputs: [imageInput, ...axes(0, 0)], output: "visual" },
  scale: { label: "Scale", reference: ["scale", "scaleX", "scaleY"], help: "Scale the image by the Uniform factor. X and Y override that factor for their respective axes.", category: "Layout", inputs: [imageInput, number("value", "Uniform", 1), axis("x", "X"), axis("y", "Y")], output: "visual" },
  rotate: { label: "Rotate", reference: ["rotateZ", "rotateX", "rotateY", "rotate"], help: "Rotate the image in turns. Z rotates in the image plane, and X and Y tilt the image.", category: "Layout", inputs: [imageInput, axis("x", "X"), axis("y", "Y"), number("value", "Z", 0)], output: "visual" },
  transform: {
    label: "Transform", category: "Layout", output: "visual",
    reference: ["x", "y", "rotateZ", "rotateX", "rotateY", "scale", "scaleX", "scaleY"],
    help: "Set position, rotation, and scale together. Position 0.5 centers an axis. Rotation is measured in turns. Scale X and Y override Scale Uniform on their respective axes.",
    inputs: [
      imageInput,
      number("positionX", "Position X", 0.5), number("positionY", "Position Y", 0.5),
      axis("rotateX", "Rotate X"), axis("rotateY", "Rotate Y"), number("rotateZ", "Rotate Z", 0),
      number("scale", "Scale Uniform", 1), axis("scaleX", "Scale X"), axis("scaleY", "Scale Y"),
    ],
  },
  fit: effect("Image Fit", "objectfit", modeInput(fitModes)),
  tileTexture: { label: "Tile Texture", aliases: ["Tile", "Repeat Texture"], reference: ["tileTexture"],
    category: "Image", output: "visual", help: "Repeat the entire input image across the output.",
    inputs: [imageInput, number("columns", "Columns", 2, 1), number("rows", "Rows", 2, 1)] },
  textureScale: { label: "Texture Scale", reference: ["textureScale"], category: "Image", output: "visual",
    help: "Scale the texture around its center. The image stays full-size and texture edges wrap.",
    inputs: [imageInput, ...axes(1, 1)] },
  crop: { label: "Crop", reference: ["crop", "cropx", "cropy", "cropw", "croph", "cropwh"], category: "Image",
    inputs: [imageInput, ...axes(0.5, 0.5), number("width", "Width", 1), number("height", "Height", 1)], output: "visual" },
  blend: {
    label: "Blend", reference: ["blend"], category: "Image", output: "visual",
    help: "Blend the Overlay over Image and output the result as one layer. Leave Overlay empty to blend Image over the layers already drawn.",
    inputs: [imageInput, { ...imageInput, id: "second", label: "Overlay", optional: true }, modeInput(blendModes)],
  },
  renderLayer: { label: "Render Layer", help: "Render the incoming image pattern into a single layer that downstream nodes can use as an image.", category: "Layout", inputs: [imageInput], output: "visual" },
  bakeEffects: effect("Bake Effects", "render"),
  alpha: {
    ...effect("Opacity", "alpha"),
    modes: [
      { id: "uniform", label: "Uniform", inputs: [number("value", "Opacity", 0.8)],
        help: "Set opacity with a Float from 0 to 1, or connect a per-pixel mask." },
      { id: "colorKey", label: "Color Key", reference: ["colorKey"], aliases: ["Chroma Key", "Greenscreen", "Green Screen"],
        inputs: [
          { id: "keyColor", label: "Background Color", type: "color", default: blackColor, rgbOnly: true },
          unitInterval(number("tolerance", "Tolerance", DEFAULT_COLOR_KEY_TOLERANCE)),
        ],
        help: "Make the background color transparent. Increase Tolerance to fade out more similar colors." },
    ],
  },
  hue: patternEffect("Hue Rotate", "huerot", number("value", "Turns", 0.3)),
  grey: patternEffect("Grayscale", "grey", number("value", "Amount", 1)),
  brightness: patternEffect("Brightness", "brightness", number("value", "Amount", 0.2)),
  rgbaGain: { label: "RGBA Gain", aliases: ["RGB Multiply", "Hydra Color"], reference: ["rgbaGain"],
    category: "Image", output: "visual", help: "Multiply each image channel by a separate number or signal.",
    inputs: [imageInput, number("red", "Red", 1), number("green", "Green", 1), number("blue", "Blue", 1), number("alpha", "Alpha", 1)] },
  contrast: patternEffect("Contrast", "contrast", number("value", "Amount", 1.25)),
  kaleidoscope: patternEffect("Kaleidoscope", "kaleidoscope", number("value", "Segments", 6, 1)),
  posterize: { label: "Posterize", reference: ["posterize"], category: "Image", output: "visual",
    help: "Reduce each color channel to a set number of levels.",
    inputs: [imageInput, number("levels", "Levels", 4, 1), number("gamma", "Gamma", 1)] },
  threshold: { label: "Threshold", reference: ["threshold"], category: "Image", output: "visual",
    help: "Turn an image into black and white based on brightness. Use Softness for a gradual edge.",
    inputs: [imageInput, unitInterval(number("level", "Level", 0.5)), unitInterval(number("softness", "Softness", 0.05))] },
  imageChannel: { label: "Image Channel", reference: ["imageChannel"], category: "Image", output: "visual",
    help: "Read a color channel, alpha, or brightness as a grayscale image.",
    inputs: [imageInput], modes: [
      { id: "luminance", label: "Luminance" }, { id: "red", label: "Red" }, { id: "green", label: "Green" },
      { id: "blue", label: "Blue" }, { id: "alpha", label: "Alpha" },
    ] },
  pixelate: patternEffect("Pixelate", "pixelate", number("value", "Size", 8)),
  blur: patternEffect("Blur", "blur", number("value", "Radius", 4)),
  smear: { label: "Smear", category: "Image", inputs: [imageInput], output: "visual", modes: [
    { id: "smear", label: "Smear", reference: ["smear", "smearop"], inputs: [
      number("angle", "Angle (turns)", 0), number("pixels", "Distance (px)", 20), number("jitter", "Jitter", 0.5, 0.01),
      { ...text("reducer", "Reducer", "avg"), choices: ["avg", "avgl", "max", "maxl", "min", "minl", "median", "medianl", "range", "rangel",
        ...Array.from({ length: 9 }, (_, index) => `sharpen${index + 1}`)] },
    ] },
    { id: "dilate", label: "Dilate", reference: ["dilate"], inputs: [number("pixels", "Radius (px)", 3), number("jitter", "Jitter", 0.5, 0.01)] },
    { id: "erode", label: "Erode", reference: ["erode"], inputs: [number("pixels", "Radius (px)", 3), number("jitter", "Jitter", 0.5, 0.01)] },
  ] },
  barrel: patternEffect("Barrel", "barrel", number("value", "Amount", 0.2)),
  modulate: { label: "Modulate", reference: ["modulate", "modspace"], category: "Image",
    inputs: [imageInput, { ...imageInput, id: "texture", label: "Modulator" }, number("value", "Amount", 0.1), samplingSpace],
    output: "visual", modes: [
      { id: "displace", label: "Displace", help: "Offset each pixel using the colors of the modulator." },
      { id: "scale", label: "Scale", help: "Zoom around the center using the colors of the modulator." },
      { id: "hydraScale", label: "Hydra Scale", inputs: [number("offset", "Offset", 1)],
        help: "Divide centered coordinates by Offset plus Amount times the modulator's red and green channels." },
      { id: "rotate", label: "Rotate", help: "Rotate around the center using the red channel of the modulator." },
      { id: "pixelate", label: "Pixelate", help: "Vary pixelation using the colors of the modulator." },
    ] },
  matte: { label: "Matte", reference: ["matte", "mattespace"], category: "Image", inputs: [imageInput, { ...imageInput, id: "texture", label: "Matte" }, number("value", "Amount", 1), samplingSpace], output: "visual" },
  text: {
    label: "Text", reference: ["text"], category: "Text",
    help: "Create a text layer. Connect it to Text Style or Font Shape to change how it looks.",
    inputs: [text("content", "Content", "Hello")], output: "textLayer",
  },
  textStyle: {
    label: "Text Style", category: "Text", output: "textLayer", reference: ["font", "fontPicker", "fontSize", "fontColor", "fontBGColor"],
    help: "Set the font, size, color, or background color of a text layer. Empty inputs leave the existing style in place.",
    inputs: [textLayerInput, { id: "family", label: "Font", type: "text", optional: true }, axis("size", "Size"),
      { id: "color", label: "Color", type: "color", optional: true },
      { id: "background", label: "Background", type: "color", optional: true }],
  },
  ...fontVariationNodes,
  fontCustomAxis: {
    ...fontVariation("Custom Font Axis", "Set any OpenType axis by its four-character tag.", [text("tag", "Axis Tag", ""), number("value", "Amount", 400)]),
    reference: ["fontAxis"],
  },
  fontAxis: {
    label: "Font Variation", reference: ["fontAxis"], category: "Text", output: "textLayer", hidden: true,
    inputs: [textLayerInput, text("tag", "Axis", "wght"), number("value", "Amount", 400), boolean("enabled", "Italic", true)],
  },
  variable: {
    label: "Variable", aliases: ["Get Variable", "Set Variable"], category: "Variables", inputs: [], outputLabel: "Get Value",
    help: "Connect Get Value to use the variable directly. Edit an unwired Set Value to change the shared default. A connected Set Value takes priority.",
  },
  createVariable: {
    label: "Create Variable", category: "Variables", inputs: [],
    help: "Name a variable and choose its type to make it available to Get and Set nodes.",
  },
  output: { label: "Output", help: "Send an image to the final composition. Layer 1 is in front, with Layer 2 directly behind it.", category: "Output", inputs: [imageInput] },
  junction: { label: "Junction", category: "Routing", inputs: [], hidden: true },
  cableEnd: { label: "Loose cable end", category: "Routing", inputs: [], hidden: true },
} satisfies Record<string, NodeDefinition>;

export type NodeKind = keyof typeof catalog;
export const nodeKinds = Object.keys(catalog) as NodeKind[];

/** Shared execution and export binding for a node that applies a registered pattern effect. */
export function patternEffectFor(kind: NodeKind) {
  return (catalog[kind] as NodeDefinition | undefined)?.patternEffect;
}
export const valueTypes: ValueType[] = ["number", "text", "boolean", "color", "visual", "textLayer"];
export const fftBands = ["vol", "bass", "mid", "treble", "centroid", "flatness", "bin", "chroma"] as const;
export type Band = typeof fftBands[number];

export const testCardStrips = [
  { colors: ["#eeeeee", "#e4de37", "#59e4dd", "#4dd45b", "#df59e5", "#e14849", "#445ae2"], y: 0.36, height: 0.72 },
  { colors: ["#121212", "#373737", "#797979", "#a5a5a5", "#eaeaea"], y: 0.86, height: 0.28 },
];

export interface GraphNode {
  id: string;
  kind: NodeKind;
  x: number;
  y: number;
  data: Record<string, Literal>;
}

export interface GraphEdge { from: string; to: string; input: string; output?: string; legacyTextInput?: true; legacyColorInput?: true }
export interface Variable { id: string; name: string; type: ValueType; value?: VariableValue }
export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  variables: Variable[];
  tempoRate?: number;
  timeUpdates?: number;
  /** Tempo in cycles per minute in older patches. */
  tempo?: number;
}
export type NodeDrop = { kind: NodeKind; data?: Record<string, Literal> };

export function graphTempoRate(graph: Graph): number {
  return graph.tempoRate ?? (graph.tempo === undefined ? DEFAULT_TIME_RATE : graph.tempo / 60);
}

export function graphTimeUpdates(graph: Graph): number {
  return graph.timeUpdates ?? DEFAULT_TIME_UPDATES;
}

export function makeNode(kind: NodeKind, x: number, y: number, data: Record<string, Literal> = {}): GraphNode {
  return { id: crypto.randomUUID(), kind, x, y, data };
}

export function starterGraph(): Graph {
  const texture = makeNode("texture", 64, 96);
  const output = makeNode("output", 330, 96);
  return { nodes: [texture, output], edges: [{ from: texture.id, to: output.id, input: "image" }], variables: [], tempoRate: DEFAULT_TIME_RATE };
}

export function definition(kind: NodeKind): NodeDefinition {
  return catalog[kind];
}

export function modeFor(node: GraphNode): NodeMode | undefined {
  const modes = definition(node.kind).modes;
  const selected = node.data.mode ?? (node.kind === "color" && typeof node.data.pattern === "string" ? "pattern" : undefined);
  return modes?.find(mode => mode.id === selected) ?? modes?.[0];
}

export function variableFor(graph: Graph, node: GraphNode): Variable | undefined {
  return graph.variables.find(variable => variable.id === node.data.variable);
}

const variableDefaults: Partial<Record<ValueType, VariableValue>> = { number: 0, text: "", boolean: false, color: whiteColor };

export function variableValue(variable: Variable): VariableValue | undefined {
  return variable.value ?? variableDefaults[variable.type];
}

export function isVariableValue(type: ValueType, value: unknown): value is VariableValue {
  switch (type) {
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "text": return typeof value === "string";
    case "boolean": return typeof value === "boolean";
    case "color": return isColorValue(value);
    default: return false;
  }
}

export const cableInput = "in";

export function cableType(node: GraphNode): ValueType | undefined {
  return valueTypes.find(type => type === node.data.type);
}

export function isCablePoint(node: GraphNode) {
  return node.kind === "junction" || node.kind === "cableEnd";
}

export function isAutomaticConversion(node: GraphNode | undefined) {
  return node?.kind === "convert" && node.data.automatic === true;
}

function sourceEdge(graph: Graph, edge: GraphEdge | undefined): GraphEdge | undefined {
  let visited: Set<string> | undefined;
  let conversion: GraphEdge | undefined;
  while (edge) {
    const { from } = edge;
    const source = graph.nodes.find(node => node.id === from);
    if (!source || source.kind === "cableEnd") return;
    const input = source.kind === "junction" ? cableInput
      : source.kind === "convert" ? modeFor(source)?.inputs?.[0]?.id : undefined;
    if (!input) return conversion ?? edge;
    if (source.kind === "convert") conversion ??= edge;
    visited ??= new Set();
    if (visited.has(source.id)) return;
    visited.add(source.id);
    edge = graph.edges.find(item => item.to === source.id && item.input === input);
  }
}

export function hasConnectedInput(graph: Graph, id: string, input: string) {
  return Boolean(sourceEdge(graph, graph.edges.find(edge => edge.to === id && edge.input === input)));
}

/** Number layers from front to back. Graph nodes are stored in draw order. */
export function outputNodesInLayerOrder(graph: Graph): GraphNode[] {
  return graph.nodes.filter(node => node.kind === "output").reverse();
}

/** Keep partially wired Outputs eligible for validation when another Output has a source. */
export function outputNodesForEvaluation(graph: Graph): GraphNode[] {
  const outputs = graph.nodes.filter(node => node.kind === "output");
  if (outputs.length < 2 || !outputs.some(node => hasConnectedInput(graph, node.id, imageInput.id))) return outputs;
  const attached = new Set(graph.edges.flatMap(({ from, to }) => [from, to]));
  return outputs.filter(node => attached.has(node.id));
}

/** Treat the retired Color Ramp outlet as Mask in saved and exported graphs. */
export function migrateColorRampOutputs(graph: Graph): Graph {
  if (!graph.edges.some(edge => edge?.output === "alpha")) return graph;
  const ramps = new Set(graph.nodes.filter(node => node?.kind === "colorRamp").map(node => node.id));
  return { ...graph, edges: graph.edges.map(edge => edge?.output === "alpha" && ramps.has(edge.from)
    ? { ...edge, output: "mask" } : edge) };
}

/** Restore retired Opacity modes in saved sessions and exported graphs. */
export function migrateOpacityNode(node: GraphNode): GraphNode {
  const formerLumaNode = String(node.kind) === "lumaToAlpha";
  if (!formerLumaNode && node.kind !== "alpha") return node;
  if (node.data.mode === "black") {
    return { ...node, kind: "alpha", data: { ...node.data, mode: "colorKey", keyColor: blackColor } };
  }
  if (formerLumaNode || node.data.mode === "white") {
    const { mode, ...data } = node.data;
    data.value ??= 1;
    return { ...node, kind: "alpha", data };
  }
  return node;
}

/** Resolve cables to their signal sources before evaluating the graph. */
export function signalGraph(graph: Graph): Graph {
  graph = migrateColorRampOutputs(graph);
  const migrated = graph.nodes.map(migrateOpacityNode);
  if (migrated.some((node, index) => node !== graph.nodes[index])) graph = { ...graph, nodes: migrated };
  if (!graph.nodes.some(node => isCablePoint(node) || node.kind === "convert")) return graph;
  const nodes = graph.nodes.filter(node => !isCablePoint(node));
  const receiving = new Set(nodes.map(node => node.id));
  const edges = graph.edges.flatMap(edge => {
    if (!receiving.has(edge.to)) return [];
    const source = sourceEdge(graph, edge);
    if (!source) return [];
    return [source === edge ? edge : { ...edge, from: source.from, output: source.output }];
  });
  return { ...graph, nodes, edges };
}

export function pruneRoutingNodes(graph: Graph): Graph {
  if (!graph.nodes.some(node => node.kind === "cableEnd" || isAutomaticConversion(node))) return graph;
  const attached = new Set(graph.edges.flatMap(edge => [edge.from, edge.to]));
  const nodes = graph.nodes.filter(node => (node.kind !== "cableEnd" && !isAutomaticConversion(node)) || attached.has(node.id));
  return nodes.length === graph.nodes.length ? graph : { ...graph, nodes };
}

export function isVariableSetter(graph: Graph, node: GraphNode): boolean {
  return node.kind === "variable" && hasConnectedInput(graph, node.id, "value");
}

export function migrateTempo(graph: Graph): Graph {
  const nodes = graph.nodes.filter(node => node.kind === "tempo");
  if (!nodes.length || nodes.some(node => graph.edges.some(edge => edge.to === node.id || edge.from === node.id))) return graph;
  const value = nodes.at(-1)?.data.value;
  return { ...graph, tempo: undefined, tempoRate: typeof value === "number" && value >= 0 ? value / 60 : CYCLES_PER_SECOND,
    nodes: graph.nodes.filter(node => node.kind !== "tempo") };
}

export const addOperandTypes: readonly ValueType[] = ["number", "color", "visual", "textLayer"];

export function expressionInputType(graph: Graph, node: GraphNode, input: string, seen?: Set<string>): ValueType | undefined {
  const edge = graph.edges.find(item => item.to === node.id && item.input === input);
  const source = edge && graph.nodes.find(item => item.id === edge.from);
  return source && outputType(graph, source, edge.output, seen);
}

export function expressionOutputType(graph: Graph, node: GraphNode, seen = new Set<string>()): ValueType | undefined {
  if (seen.has(node.id)) return;
  seen.add(node.id);
  try {
    const a = expressionInputType(graph, node, "a", seen);
    const b = expressionInputType(graph, node, "b", seen);
    if (modeFor(node)?.id === "add") {
      if (isRenderable(a) || isRenderable(b)) return "visual";
      if (a === "color" || b === "color") return "color";
      if ((!a && !b) || ((a ?? b) === "number" && (!a || !b))) {
        const edge = graph.edges.find(item => item.from === node.id);
        const target = edge && graph.nodes.find(item => item.id === edge.to);
        const type = target && inputsFor(graph, target, true).find(socket => socket.id === edge.input)?.type;
        if (type === "visual" || type === "color") return type;
      }
    }
    return a || b || graph.edges.some(edge => edge.from === node.id) ? "number" : undefined;
  } finally { seen.delete(node.id); }
}

export function outputType(graph: Graph, node: GraphNode, output?: string, seen?: Set<string>): ValueType | undefined {
  if (output !== undefined) return definition(node.kind).extraOutputs?.find(socket => socket.id === output)?.type;
  if (node.kind === "variable") return variableFor(graph, node)?.type;
  if (node.kind === "createVariable") return valueTypes.find(type => type === node.data.type) ?? "number";
  if (node.kind === "expression") return expressionOutputType(graph, node, seen);
  if (node.kind === "mixAB") return lerpType(graph, node, seen);
  if (node.kind === "constant") return modeFor(node)?.inputs?.[0]?.type;
  if (node.kind === "junction" || (node.kind === "cableEnd" && node.data.side === "source")) return cableType(node);
  if (node.kind === "convert" && !graph.edges.some(edge => edge.from === node.id)) return;
  return modeFor(node)?.output ?? definition(node.kind).output;
}

function lerpType(graph: Graph, node: GraphNode, seen = new Set<string>()): ValueType {
  if (seen.has(node.id)) return "number";
  seen.add(node.id);
  try {
    const a = expressionInputType(graph, node, "a", seen);
    const b = expressionInputType(graph, node, "b", seen);
    return [a, b].some(type => isRenderable(type) || type === "color") ? "visual" : "number";
  } finally { seen.delete(node.id); }
}

export function outputsFor(graph: Graph, node: GraphNode): readonly OutputSocket[] {
  const type = outputType(graph, node);
  const def = definition(node.kind);
  if (!type) return [];
  const extra = node.kind === "time"
    ? def.extraOutputs?.filter(socket => graph.edges.some(edge => edge.from === node.id && edge.output === socket.id))
    : def.extraOutputs;
  return [{ type, label: def.outputLabel }, ...(extra ?? [])];
}

export function inputsFor(graph: Graph, node: GraphNode, includeInactive = false): readonly Socket[] {
  if (isCablePoint(node)) {
    const type = cableType(node);
    return type && (node.kind === "junction" || node.data.side === "target") ? [{ id: cableInput, label: "Input", type }] : [];
  }
  if (node.kind === "createVariable") {
    const type = outputType(graph, node)!;
    return [{ id: "value", label: "Set Value", type, optional: true, ...(type === "visual" && { acceptsTextLayer: true }) }];
  }
  if (node.kind !== "variable") {
    const def = definition(node.kind);
    if (node.kind === "mixAB") {
      const type = lerpType(graph, node);
      return def.inputs.map(socket => {
        if (socket.id === "mix") return socket;
        const other = expressionInputType(graph, node, socket.id === "a" ? "b" : "a");
        return { ...(type === "visual" ? { ...imageInput, id: socket.id, label: socket.label } : socket),
          acceptedTypes: includeInactive || !other ? addOperandTypes : undefined };
      });
    }
    if (node.kind === "video") return Array.from({ length: listInputCount(node) }, (_, index) =>
      ({ id: listInputId("video", index), label: `Video ${index + 1}`, type: "text", optional: true }));
    if (node.kind === "sequence") {
      const arrange = includeInactive || modeFor(node)?.id === "arrange";
      return Array.from({ length: listInputCount(node) }, (_, index) => {
        const image = { ...imageInput, id: listInputId("sequence", index), label: `Image ${index + 1}`, optional: true };
        return arrange ? [image, number(sequenceCyclesId(index), `Cycles ${index + 1}`, 1, 0.25)] : [image];
      }).flat();
    }
    if (node.kind === "fft") {
      const sockets: Socket[] = [];
      if (includeInactive || node.data.band === "bin") sockets.push(number("bin", "Bin Index", 0, 1));
      if (includeInactive || node.data.band === "chroma") sockets.push({ ...text("pitch", "Pitch Class", "C"), choices: pitchClasses });
      return sockets;
    }
    if (node.kind === "index" && listInputCount(node) > 1) {
      const images = Array.from({ length: listInputCount(node) }, (_, index) =>
        ({ ...imageInput, id: listInputId("index", index), label: `Image ${index + 1}`, optional: true }));
      return [...images, ...(modeFor(node)?.inputs ?? [])];
    }
    if (node.kind === "color") {
      if (!includeInactive && modeFor(node)?.id !== "pattern") return [solidColorInput];
      if (!includeInactive && graph.edges.some(edge => edge.to === node.id && edge.input === legacyColorPatternInput.id)) {
        return [legacyColorPatternInput];
      }
      const saved = typeof node.data.pattern === "string" ? colorPatternTokens(node.data.pattern) : [];
      const colors = Array.from({ length: saved.length || listInputCount(node) }, (_, index) => ({
        ...solidColorInput, id: listInputId("color", index),
        label: index === 0 ? "Color" : `Color ${index + 1}`,
        default: saved[index]?.color ?? solidColorInput.default,
      }));
      return includeInactive ? [solidColorInput, ...colors, legacyColorPatternInput] : colors;
    }
    if (node.kind === "expression" && modeFor(node)?.id === "add" && !includeInactive) {
      return (modeFor(node)?.inputs ?? []).map(socket => ({ ...socket, acceptedTypes: addOperandTypes }));
    }
    if (node.kind === "colorRamp") {
      const stops = rampStops(node).map(({ id }, index): Socket => ({
        id, label: `Color ${index + 1}`, type: "color", default: id === "stop-start" ? blackColor : whiteColor,
      }));
      return [...stops, ...def.inputs];
    }
    if (node.kind === "fontAxis" && !includeInactive) {
      const choice = fontAxisFor(node.data.tag ?? "wght");
      const wiredTag = hasConnectedInput(graph, node.id, "tag");
      const toggle = choice?.tag === "italic" && !wiredTag;
      return def.inputs.filter(socket => socket.id !== (toggle ? "value" : "enabled")).map(socket =>
        socket.id === "value" && choice?.tag === "slnt" && !wiredTag ? { ...socket, label: "Angle (°)" } : socket);
    }
    if (!def.modes) return def.inputs;
    const modeInputs = includeInactive ? def.modes.flatMap(mode => mode.inputs ?? []) : modeFor(node)?.inputs ?? [];
    return [...def.inputs, ...modeInputs];
  }
  const variable = node.data.mode === "get" ? undefined : variableFor(graph, node);
  if (!variable) return [];
  const { type } = variable;
  return [{ id: "value", label: "Set Value", type, default: variableValue(variable), ...(type === "visual" && { acceptsTextLayer: true }) }];
}

export function isRenderable(type: ValueType | undefined) {
  return type === "visual" || type === "textLayer";
}

export function inputType(graph: Graph, node: GraphNode, input: string): ValueType | undefined {
  if (node.kind === "convert" && !graph.edges.some(edge => edge.to === node.id && edge.input === input)) return;
  if (node.kind === "expression") return expressionInputType(graph, node, input);
  return inputsFor(graph, node).find(socket => socket.id === input)?.type;
}

export function previewType(graph: Graph, node: GraphNode): ValueType | undefined {
  if (node.kind === "createVariable") return;
  return node.kind === "output" ? "visual" : node.kind === "tempo" ? "number" : outputType(graph, node);
}

export function isPixelOutput(graph: Graph, node: GraphNode, output?: string): boolean {
  const seen = new Set<string>();
  function readsPixels(source: GraphNode, port?: string): boolean {
    const type = outputType(graph, source, port);
    if ((type !== "number" && type !== "boolean") || seen.has(source.id)) return false;
    if (source.kind === "colorRamp" && port === "mask") return true;
    if (source.kind === "convert" && ["imageToFloat", "imageAlphaToFloat", "imageToBoolean"].includes(modeFor(source)?.id ?? "")) {
      return hasConnectedInput(graph, source.id, "image");
    }
    seen.add(source.id);
    const inputNode = source.kind === "variable" && !isVariableSetter(graph, source)
      ? graph.nodes.find(item => item.data.variable === source.data.variable && isVariableSetter(graph, item))
      : source;
    if (!inputNode) return false;
    return inputsFor(graph, inputNode).some(socket => {
      if (!acceptsPixelField(inputNode, socket.id)) return false;
      const edge = graph.edges.find(item => item.to === inputNode.id && item.input === socket.id);
      const upstream = edge && graph.nodes.find(item => item.id === edge.from);
      return upstream !== undefined && readsPixels(upstream, edge.output);
    });
  }
  return readsPixels(node, output);
}

export function referenceNode(name: string, aliases: string[]): NodeDrop | undefined {
  const names = [name, ...aliases].map(item => item.toLowerCase());
  const matches = (references?: readonly string[]) => references?.some(item => names.includes(item.toLowerCase()));
  for (const kind of nodeKinds) {
    const def = definition(kind);
    if (def.hidden) continue;
    const mode = def.modes?.find(item => matches(item.reference));
    if (mode) return { kind, data: { mode: mode.id } };
    if (matches(def.reference)) return { kind };
  }
}

function automaticConversionMode(input?: ValueType, output?: ValueType) {
  return conversionModes.find(mode => !("explicit" in mode) && mode.inputs[0].type === input && mode.output === output)
    ?? conversionModes.find(mode => !("explicit" in mode) && input === "textLayer" && mode.inputs[0].acceptsTextLayer && mode.output === output);
}

function acceptsType(input: Socket, output: ValueType) {
  return input.type === output || input.acceptedTypes?.includes(output) || (output === "textLayer" && input.acceptsTextLayer) || (output === "color" && input.type === "visual");
}

export function withEdge(graph: Graph, edge: GraphEdge, inferConversion = true, typingGraph = graph): Graph | undefined {
  const source = graph.nodes.find(node => node.id === edge.from);
  const target = graph.nodes.find(node => node.id === edge.to);
  if (!source || !target || source === target) return;
  let from = source;
  let to = target;
  // Mode-specific cables stay on the graph while their sockets are hidden.
  let input = inputsFor(graph, to).find(socket => socket.id === edge.input)
    ?? (to.kind !== "convert" ? inputsFor(graph, to, true).find(socket => socket.id === edge.input) : undefined);
  if (!input) return;
  let output = outputType(typingGraph, from, edge.output);
  if (from.kind === "expression" && !output) {
    output = modeFor(from)?.id === "add" && (input.type === "visual" || input.type === "color") ? input.type : "number";
  }
  if (from.kind === "convert" && edge.output === undefined && !output) {
    const current = modeFor(from);
    const matches = current?.output && (isCablePoint(to) ? current.output === input.type : acceptsType(input, current.output));
    let mode = current;
    if (inferConversion && !matches) {
      const inputSocket = current?.inputs?.[0];
      const sourceType = inputSocket && inputType(graph, from, inputSocket.id);
      mode = automaticConversionMode(inputSocket?.type, input.type);
      if (!mode && !sourceType) mode = conversionModes.find(item => !("explicit" in item) && item.output === input.type);
    }
    if (!mode) return;
    if (inferConversion && from.data.mode !== mode.id) from = { ...from, data: { ...from.data, mode: mode.id } };
    output = mode.output;
  }
  if (!output) return;
  if (inferConversion && to.kind === "convert" && !inputType(graph, to, edge.input) && !acceptsType(input, output)) {
    const targetType = outputType(graph, to);
    const mode = targetType ? automaticConversionMode(output, targetType)
      : conversionModes.find(item => item.inputs[0].type === output);
    if (!mode) return;
    input = mode.inputs[0];
    edge = { ...edge, input: input.id };
    to = { ...to, data: { ...to.data, mode: mode.id } };
  }
  if (output !== input.type && (isCablePoint(to) || !(
    acceptsType(input, output) ||
    ((output === "visual" || output === "color") && input === textLayerInput && edge.legacyTextInput) ||
    (output === "text" && input.type === "color" && to.kind === "textStyle" && edge.legacyColorInput)))) return;
  if (from.kind === "cableEnd" && graph.edges.some(existing => existing.from === from.id && (existing.to !== edge.to || existing.input !== edge.input))) return;
  const edges = graph.edges.filter(existing => existing.to !== edge.to || (to.kind !== "convert" && existing.input !== edge.input));
  edges.push(edge);
  const nodes = from === source && to === target ? graph.nodes : graph.nodes.map(node => node === source ? from : node === target ? to : node);
  const next = { ...graph, nodes, edges };
  if (inferConversion && (to.kind === "expression" || to.kind === "mixAB")) {
    const affected = new Set([to]);
    for (const expression of affected) {
      const type = outputType(next, expression);
      if (!type || type === outputType(graph, expression)) continue;
      for (const item of edges) {
        if (item.from !== expression.id) continue;
        const destination = nodes.find(node => node.id === item.to);
        if (!destination) continue;
        const socket = inputsFor(next, destination).find(input => input.id === item.input)
          ?? inputsFor(next, destination, true).find(input => input.id === item.input);
        if (socket && (isCablePoint(destination) ? socket.type !== type : !acceptsType(socket, type))) return;
        if (destination.kind === "expression" || destination.kind === "mixAB") affected.add(destination);
      }
    }
  }
  if (inferConversion && input.type !== "number" && !acceptsPixelField(to, edge.input) && isPixelOutput(next, from, edge.output)) return;
  if (inferConversion && to.kind === "convert" && outputType(next, to) === "boolean" &&
      isPixelOutput(next, to) && !isPixelOutput(graph, target)) {
    // Boolean fields still require a port that supports per-pixel values.
    for (const connection of edges) {
      const downstream = nodes.find(node => node.id === connection.to);
      if (!downstream || acceptsPixelField(downstream, connection.input)) continue;
      const producer = nodes.find(node => node.id === connection.from);
      const previous = producer === to ? target : producer === from ? source : producer;
      if (producer && previous && isPixelOutput(next, producer, connection.output) && !isPixelOutput(graph, previous, connection.output)) return;
    }
  }
  if (to.kind === "variable" || to.kind === "junction" || to.kind === "convert") {
    const setters = new Set<Literal>();
    for (const node of graph.nodes) {
      if (!isVariableSetter(next, node)) continue;
      if (setters.has(node.data.variable)) return;
      setters.add(node.data.variable);
    }
  }
  const pending = [from.id];
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    if (id === to.id) return;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = graph.nodes.find(item => item.id === id);
    if (node?.kind === "variable" && !isVariableSetter(next, node)) {
      const setter = graph.nodes.find(item => item.data.variable === node.data.variable && isVariableSetter(next, item));
      if (setter) pending.push(setter.id);
    }
    for (const connection of edges) if (connection.to === id) pending.push(connection.from);
  }
  return next;
}

export function withConvertedEdge(graph: Graph, edge: GraphEdge, locate?: () => { x: number; y: number } | undefined): Graph | undefined {
  const direct = withEdge(graph, edge);
  if (direct) return direct;
  const from = graph.nodes.find(node => node.id === edge.from);
  const to = graph.nodes.find(node => node.id === edge.to);
  if (!from || !to || from === to) return;
  if (to.kind === "convert" && !inputType(graph, to, edge.input)) return;
  const output = outputType(graph, from, edge.output);
  const input = inputsFor(graph, to).find(socket => socket.id === edge.input);
  const mode = automaticConversionMode(output, input?.type);
  if (!mode) return;
  if ((mode.id === "imageToFloat" || mode.id === "imageToBoolean") && !acceptsPixelField(to, edge.input)) return;
  const previous = graph.edges.find(item => item.to === edge.to && item.input === edge.input);
  const adapter = previous && graph.nodes.find(node => node.id === previous.from);
  if (isAutomaticConversion(adapter) && adapter?.data.mode === mode.id && graph.edges.some(item =>
    item.to === adapter.id && item.input === mode.inputs[0].id && item.from === edge.from && item.output === edge.output)) return graph;
  const position = locate?.();
  const x = position?.x ?? (from.x + to.x) / 2;
  const y = position?.y ?? (from.y + to.y) / 2;
  const converter = makeNode("convert", x, y, { mode: mode.id, automatic: true });
  const next = withEdge({ ...graph, nodes: [...graph.nodes, converter] }, {
    from: from.id, output: edge.output, to: converter.id, input: mode.inputs[0].id,
  });
  return next && withEdge(next, { from: converter.id, to: to.id, input: edge.input });
}

export function insertNodeOnEdge(graph: Graph, node: GraphNode, target: GraphEdge, inputId?: string, outputId?: string) {
  if (target.from === node.id || target.to === node.id || !graph.edges.includes(target)) return;
  let fallback: Graph | undefined;
  for (const input of inputsFor(graph, node)) {
    if (inputId !== undefined && input.id !== inputId) continue;
    if (graph.edges.some(edge => edge.to === node.id && edge.input === input.id)) continue;
    const branch = withEdge(graph, { ...target, to: node.id, input: input.id });
    if (!branch) continue;
    fallback ??= branch;
    const connectedNode = branch.nodes.find(item => item.id === node.id)!;
    const outputs = node.kind === "convert" ? [{ id: undefined }] : outputsFor(branch, connectedNode);
    for (const output of outputs) {
      if (outputId !== undefined && (output.id ?? "") !== outputId) continue;
      const inserted = withEdge(branch, {
        from: node.id, to: target.to, input: target.input, ...(output.id && { output: output.id }),
      });
      if (!inserted) continue;
      if (node.kind === "convert" && modeFor(inserted.nodes.find(item => item.id === node.id)!) !== modeFor(connectedNode)) continue;
      return { graph: inserted, spliced: true };
    }
  }
  if (fallback) return { graph: fallback, spliced: false };
}

export function keepCompatibleEdges(graph: Graph): Graph {
  let result: Graph = { ...graph, edges: [] };
  // Restore each edge using its saved conversion mode.
  for (const edge of graph.edges) result = withEdge(result, edge, false, graph) ?? result;
  return pruneRoutingNodes(result);
}
