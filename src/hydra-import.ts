import { parse, type CallExpression, type Expression, type MemberExpression, type Node } from "acorn";
import { makeNode, type Graph, type GraphNode, type Literal, type NodeKind } from "./node-graph";

export const hydraExample = `shape(200,0.5,1.5)
.scale(0.5,0.5)
.color([0.5,2].smooth(1),0.3,0)
.repeat(2,2)
.modulateScale(osc(3,0.5),-0.6)
.add(o0,0.5)
.scale(0.9)
.out()`;

type Value = number | GraphNode;
type Inputs = Record<string, Literal | GraphNode>;
const tau = 2 * Math.PI;

function unsupported(node: Node, message: string): never {
  const { line, column } = node.loc!.start;
  throw new Error(`Line ${line}, column ${column + 1}: ${message}`);
}

function callName(node: CallExpression) {
  const { callee } = node;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
    return callee.property.name;
  }
  return unsupported(node, "Use a named Hydra function.");
}

function expression(node: CallExpression, index: number): Expression | undefined {
  const arg = node.arguments[index];
  if (arg?.type === "SpreadElement") return unsupported(arg, "Spread arguments cannot be imported.");
  return arg;
}

function receiver(member: MemberExpression): Expression {
  if (member.object.type === "Super") return unsupported(member, "Use a Hydra texture or numeric array.");
  return member.object;
}

/** Translate a supported subset of Hydra JavaScript without executing the source. */
export function importHydra(code: string): Graph {
  if (code.length > 32_000) throw new Error("Hydra code must be under 32,000 characters.");
  const source = code.replace(/^\s*```[^\n]*\n([\s\S]*?)\n```\s*$/u, "$1");
  const program = parse(source.replace(/\\[ \t]*(?=\r?\n|$)/gu, ""), { ecmaVersion: "latest", locations: true });
  const graph: Graph = { nodes: [], edges: [], variables: [] };
  const aliases = new Map<string, Expression>();
  const visualAliases = new Map<string, GraphNode>();
  const occupied = new Map<number, number>();
  let feedback: GraphNode | undefined;

  function add(kind: NodeKind, inputs: Inputs = {}) {
    if (graph.nodes.length >= 180) throw new Error("Hydra import is limited to 180 nodes.");
    const data: Record<string, Literal> = {};
    const connections: [string, GraphNode][] = [];
    for (const [input, value] of Object.entries(inputs)) {
      if (typeof value === "object" && "kind" in value) connections.push([input, value]);
      else data[input] = value;
    }
    const x = Math.max(56, ...connections.map(([, source]) => source.x + 242));
    const y = occupied.get(x) ?? 64;
    occupied.set(x, y + 320);
    const node = makeNode(kind, x, y, data);
    graph.nodes.push(node);
    for (const [input, from] of connections) graph.edges.push({ from: from.id, to: node.id, input });
    return node;
  }

  function math(mode: "add" | "subtract" | "multiply" | "divide" | "remainder", a: Value, b: Value): Value {
    if (typeof a === "number" && typeof b === "number") {
      const operations = { add: () => a + b, subtract: () => a - b, multiply: () => a * b,
        divide: () => a / b, remainder: () => a % b };
      const value = operations[mode]();
      if (!Number.isFinite(value)) throw new Error("Numeric arguments must be finite.");
      return value;
    }
    return add("expression", { mode, a, b });
  }

  function constant(node: Expression, depth: number): number {
    const value = number(node, depth);
    if (typeof value !== "number") return unsupported(node, "Use a fixed number here.");
    return value;
  }

  function array(node: Expression, depth = 0): { values: number[]; smooth: boolean; rate: number } {
    if (depth > 80) return unsupported(node, "Array expression is too deeply nested.");
    if (node.type === "Identifier" && aliases.has(node.name)) return array(aliases.get(node.name)!, depth + 1);
    if (node.type === "ArrayExpression" && node.elements.length && node.elements.length <= 64) {
      const values = node.elements.map(item => {
        if (!item || item.type === "SpreadElement") return unsupported(node, "Use a dense numeric array.");
        return constant(item, depth + 1);
      });
      return { values, smooth: false, rate: 1 };
    }
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
      const name = callName(node);
      const arg = expression(node, 0);
      if (node.arguments.length <= 1 && (name === "smooth" || name === "fast")) {
        const state = array(receiver(node.callee), depth + 1);
        const value = arg ? constant(arg, depth + 1) : 1;
        if (name === "smooth" && (value === 0 || value === 1)) return { ...state, smooth: value === 1 };
        if (name === "fast" && value > 0) return { ...state, rate: value };
        return unsupported(node, "Use .smooth(0), .smooth(1), or a positive .fast() rate.");
      }
    }
    return unsupported(node, "Use a numeric array with up to 64 values.");
  }

  function number(node: Expression, depth = 0): Value {
    if (depth > 80) return unsupported(node, "Numeric expression is too deeply nested.");
    if (node.type === "Literal" && typeof node.value === "number" && Number.isFinite(node.value)) return node.value;
    if (node.type === "Identifier" && aliases.has(node.name)) return number(aliases.get(node.name)!, depth + 1);
    if (node.type === "MemberExpression" && !node.computed && node.object.type === "Identifier" &&
        node.object.name === "Math" && node.property.type === "Identifier" && node.property.name === "PI") return Math.PI;
    if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
      return math("multiply", node.operator === "-" ? -1 : 1, number(node.argument, depth + 1));
    }
    if (node.type === "BinaryExpression" && node.left.type !== "PrivateIdentifier") {
      const modes = { "+": "add", "-": "subtract", "*": "multiply", "/": "divide", "%": "remainder" } as const;
      const mode = modes[node.operator as keyof typeof modes];
      if (mode) return math(mode, number(node.left, depth + 1), number(node.right, depth + 1));
    }
    if (node.type === "ArrayExpression" || node.type === "CallExpression" && node.callee.type === "MemberExpression") {
      const { values, smooth, rate } = array(node, depth + 1);
      if (values.length === 1) return values[0];
      let signal = add("numberPattern", { pattern: `<${values.map(value => value.toLocaleString("en-US", {
        useGrouping: false, maximumFractionDigits: 20,
      })).join(" ")}>` });
      if (smooth) signal = add("lerp", { signal });
      return rate === 1 ? signal : add("signalRate", { mode: "fast", signal, value: rate });
    }
    return unsupported(node, "Use a number, numeric array, or a supported arithmetic expression.");
  }

  function visual(node: Expression, depth = 0): GraphNode {
    if (depth > 80) return unsupported(node, "Hydra chain is too deeply nested.");
    if (node.type === "Identifier") {
      if (node.name === "o0") return feedback ??= add("previousFrame");
      const alias = aliases.get(node.name);
      if (alias) {
        const result = visualAliases.get(node.name) ?? visual(alias, depth + 1);
        visualAliases.set(node.name, result);
        return result;
      }
    }
    if (node.type !== "CallExpression" || node.optional) return unsupported(node, "Use a texture chain or o0.");
    const name = callName(node);
    const callee = node.callee.type === "MemberExpression" ? node.callee.property : node.callee;
    const max = (count: number) => {
      if (node.arguments.length > count) unsupported(callee, `${name}() imports up to ${count} arguments.`);
    };
    const arg = (index: number, fallback: number) => {
      const value = expression(node, index);
      return value ? number(value) : fallback;
    };
    const texture = (index: number) => {
      const value = expression(node, index);
      return value ? visual(value, depth + 1) : unsupported(node, `${name}() needs a texture input.`);
    };
    const args = (defaults: Record<string, number>, start = 0) =>
      Object.fromEntries(Object.entries(defaults).map(([key, fallback], index) => [key, arg(index + start, fallback)]));

    if (node.callee.type === "Identifier") {
      switch (name) {
        case "shape": {
          max(3);
          const softness = math("multiply", arg(2, 0.01), 0.25);
          return add("shape", { sides: arg(0, 3), radius: math("add", math("multiply", arg(1, 0.3), 0.5), softness), softness });
        }
        case "osc": {
          max(3);
          const frequency = arg(0, 60);
          return add("oscillator", { frequency: math("divide", frequency, tau),
            speed: math("divide", math("multiply", arg(1, 0.1), frequency), tau),
            offset: math("divide", arg(2, 0), tau) });
        }
        case "noise": max(2); return add("noise", args({ scale: 10, speed: 0.1 }));
        case "voronoi": max(2); return add("voronoi", args({ scale: 5, speed: 0.3 }));
        case "gradient": max(1); return add("gradient", args({ speed: 0 }));
        case "solid": {
          max(4);
          const white = add("screen", { pattern: "#fff" });
          return add("rgbaGain", { image: white, ...args({ red: 0, green: 0, blue: 0, alpha: 1 }) });
        }
        case "src": max(1); return texture(0);
        default: return unsupported(node, `Source ${name}() cannot be imported.`);
      }
    }

    if (node.callee.type !== "MemberExpression") return unsupported(node, "Use a Hydra texture method.");
    const image = visual(receiver(node.callee), depth + 1);
    switch (name) {
      case "scale": {
        max(3);
        const value = arg(0, 1.5);
        return add("textureScale", { image, x: math("multiply", value, arg(1, 1)), y: math("multiply", value, arg(2, 1)) });
      }
      case "rotate": {
        max(1);
        const source = add("renderLayer", { image });
        return add("rotate", { image: source, value: math("divide", arg(0, 10), tau) });
      }
      case "color": max(4); return add("rgbaGain", { image, ...args({ red: 1, green: 1, blue: 1, alpha: 1 }) });
      case "repeat": max(2); return add("tileTexture", { image, ...args({ columns: 3, rows: 3 }) });
      case "repeatX": max(1); return add("tileTexture", { image, columns: arg(0, 3), rows: 1 });
      case "repeatY": max(1); return add("tileTexture", { image, columns: 1, rows: arg(0, 3) });
      case "kaleid": max(1); return add("kaleidoscope", { image, value: arg(0, 4) });
      case "brightness": max(1); return add("brightness", { image, value: arg(0, 0.4) });
      case "contrast": max(1); return add("contrast", { image, value: arg(0, 1.6) });
      case "invert": max(1); return add("contrast", { image, value: math("subtract", 1, math("multiply", 2, arg(0, 1))) });
      case "posterize": max(2); return add("posterize", { image, ...args({ levels: 3, gamma: 0.6 }) });
      case "thresh": max(2); return add("threshold", { image, ...args({ level: 0.5, softness: 0.04 }) });
      case "modulateScale": {
        max(3);
        return add("modulate", { image, texture: texture(0), mode: "hydraScale", value: arg(1, 1), offset: arg(2, 1) });
      }
      case "modulate": case "modulateRotate": case "modulatePixelate": {
        max(2);
        const mode = name === "modulate" ? "displace" : name.slice("modulate".length).toLowerCase();
        return add("modulate", { image, texture: texture(0), mode, value: arg(1, mode === "displace" ? 0.1 : 1) });
      }
      case "add": {
        max(2);
        const second = texture(0);
        const value = arg(1, 1);
        return add("blend", { image, mode: "add", second: value === 1 ? second : add("alpha", { image: second, value }) });
      }
      case "blend": max(2); return add("mixAB", { a: image, b: texture(0), mix: arg(1, 0.5) });
      case "layer": max(1); return add("stack", { image, second: texture(0) });
      case "mask": max(1); return add("matte", { image, texture: texture(0) });
      default: return unsupported(callee, `Effect .${name}() cannot be imported.`);
    }
  }

  let output: GraphNode | undefined;
  for (const statement of program.body) {
    if (statement.type === "EmptyStatement") continue;
    if (statement.type === "VariableDeclaration" && statement.kind === "const" && !output) {
      for (const { id, init } of statement.declarations) {
        if (id.type !== "Identifier" || !init || id.name === "o0") unsupported(statement, "Use a named constant with a value.");
        aliases.set(id.name, init);
      }
      continue;
    }
    if (statement.type !== "ExpressionStatement") {
      return unsupported(statement, "Import one texture chain with an optional .out(o0).");
    }
    const chain = statement.expression;
    if (chain.type === "CallExpression" && chain.callee.type === "Identifier" && chain.callee.name === "render" &&
        (chain.arguments.length === 0 || chain.arguments.length === 1 &&
          chain.arguments[0].type === "Identifier" && chain.arguments[0].name === "o0")) continue;
    if (output) return unsupported(statement, "Import one texture chain with an optional .out(o0).");
    if (chain.type === "CallExpression" && chain.callee.type === "MemberExpression" && callName(chain) === "out") {
      const target = expression(chain, 0);
      if (chain.arguments.length > 1 || target && (target.type !== "Identifier" || target.name !== "o0")) {
        return unsupported(chain, "Only output o0 can be imported.");
      }
      output = visual(receiver(chain.callee));
    } else output = visual(chain);
  }
  if (!output) throw new Error("Paste a Hydra texture chain, for example osc().out().");
  add("output", { image: output });
  return graph;
}
