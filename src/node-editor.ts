import {
  addOperandTypes, cableInput, cableType, definition, expressionInputType, fftBands, fontAxes, fontAxisFor, graphTempoRate, graphTimeUpdates, hasConnectedInput, inputType, inputsFor, insertNodeOnEdge, isCablePoint, isPixelOutput, isRenderable, isVariableSetter, isVariableValue, keepCompatibleEdges, listInputCount, listInputId, makeNode, MAX_LIST_INPUTS, migrateTempo, MIN_GRAPH_ZOOM, modeFor, nodeKinds, outputsFor, outputType,
  outputNodesInLayerOrder, previewType, pruneRoutingNodes, rampInterpolation, rampStops, sequenceCyclesId, valueTypes, variableFor, variableValue, VIDEO_TEST_CARD, withConvertedEdge, withEdge, type Graph, type GraphEdge, type GraphNode,
  type Literal, type NodeDrop, type NodeKind, type NodeMode, type ValueType, type VariableValue,
} from "./node-graph";
import { NodeInputError, type PreviewTarget, type TrimFramePreview } from "./node-runtime";
import { setSidebarDropReceiver, type SidebarDropOptions } from "./node-sidebar-drag";
import { getAllEntries, isTexture, mediaNodeDrop, type MediaEntry } from "./media-registry";
import { onVideoMetadata, videoDuration } from "./node-video";
import { catalogTexture, getTexturePacks, useCatalogTexture } from "./texture-library";
import { availableFonts, FONT_AXES } from "./font-list";
import { referenceForNode, type RefEntry } from "./reference";
import { setupNodeTooltip } from "./node-tooltip";
import { bindNumberDrag, trackPointerDrag } from "./node-number-input";
import { bindInputSelection } from "./node-input-selection";
import { videoTrimTimeline, type VideoTrimInput } from "./node-video-trim-input";
import { gradientField } from "./node-gradient-input";
import { clampUnit, colorFromCss, colorHex, isColorValue } from "./color-value";
import { MAX_FRAME_HISTORY, normalizeFrameOffset } from "./config";
import { colorField } from "./node-color-input";
import { colorPatternTokens } from "./node-color-pattern";
import { rgbInterpolations } from "./gradient";
import { nodeChoiceField, type SelectChoice } from "./node-choice-field";
import { phosphorIcon } from "./icons";
import { layoutNodes, type LayoutCard } from "./node-layout";
import type { NodeProject, OutputCycle } from "./node-session";
import { hydraExample, importHydra } from "./hydra-import";

export interface GraphView { x: number; y: number; zoom: number; previews: string[] }
interface Options {
  graph: Graph;
  view: GraphView;
  save(graph: Graph, view: GraphView): void;
  run(graph: Graph, restart: boolean, view: GraphView): Error | null;
  setMotionFactor(node: string, input: string, value: number): boolean;
  confirmNumber?(node: string, input: string, value: number, variableId?: string): void;
  projects?: {
    select(project: NodeProject): void;
    close(project: NodeProject): void;
    create(): void;
    save(): void;
    load(): void;
    importHydra?(graph: Graph): void;
    getCycle(): OutputCycle | undefined;
    setCycle(cycle: OutputCycle): void;
  };
  openReference(entry: RefEntry): void;
  openOutput(): void;
  bindProjectionToggle(button: HTMLButtonElement): void;
}
interface Point { x: number; y: number }
interface Port { node: string; input?: string; output?: string }
interface PendingCable { fixedPorts: Port[]; detached: GraphEdge[] }
interface Insertion { edge: GraphEdge; spliced: boolean; input?: string; output?: string; atPort?: boolean; padded?: boolean }
interface NodePlacement { node: string; point?: Point }
interface NodeBounds { left: number; top: number; right: number; bottom: number }
interface NodeAttachment { graph: Graph; edge?: GraphEdge }
type AttachNode = (graph: Graph, node: GraphNode) => NodeAttachment | undefined;
interface MenuVariant { drop: NodeDrop; label: string; search: string[] }
interface MenuChoice { drop: NodeDrop; name: string; category: string; search: string[]; variants?: MenuVariant[] }
const svgNamespace = "http://www.w3.org/2000/svg";
const portDropPadding = 10;
const alignedNodeGap = 24;
const pastedNodeOffset = 32;
const typeLabels: Record<ValueType, string> = { visual: "Image", textLayer: "Text", number: "Float", text: "String", boolean: "Boolean", color: "Color" };
const portColor = (type: ValueType) => `var(--nd-color-${type === "textLayer" ? "text" : type === "text" ? "string" : type})`;
const floatExpressionHelp = "Accepts Float values and signals, including per-pixel Floats. Images and text layers require an Image to Float conversion.";

function expressionPresentation(kind: NodeKind, mode?: NodeMode): { type?: ValueType; help: string } | undefined {
  const def = definition(kind);
  if (def.category !== "Expressions") return;
  const operandTypes = addOperandTypes.map(type => typeLabels[type]).join(", ");
  if (kind === "mixAB") return { help: `A and B accept ${operandTypes}. Use two Floats or two visual inputs. Mix accepts Float.` };
  if (kind === "expression" && mode?.id === "add") {
    return { help: `A and B accept ${operandTypes}. Use a uniform Float when adding to an Image, Text or Color.` };
  }
  if (kind === "convert") {
    const input = mode?.inputs?.[0];
    if (!input || !mode?.output) return { help: `Choose a conversion for ${valueTypes.map(type => typeLabels[type]).join(", ")}.` };
    const accepts = input.acceptsTextLayer ? "Image, Text, Color" : typeLabels[input.type];
    return { type: input.type, help: `Accepts ${accepts}. Produces ${typeLabels[mode.output]}.` };
  }
  return { type: "number", help: floatExpressionHelp };
}

const categoryIcons: Record<string, string> = {
  Sources: "film-strip", Signals: "waveform", Expressions: "function", Playback: "play",
  Layout: "grid-four", Image: "image", Text: "text-t", Variables: "brackets-curly",
  Output: "monitor", Routing: "path",
};
const fftBandLabels = ["Volume", "Bass", "Mid", "Treble", "Centroid", "Flatness", "Frequency Bin", "Chroma"];
const fftBandDescriptions = ["Overall audio level.", "Energy in the lowest frequency band.", "Energy in the middle frequency band.", "Energy in the highest frequency band.",
  "Where energy is concentrated across the spectrum.", "How noise-like the spectrum is.", "Energy in an individual frequency bin.", "Energy at a pitch class."];
const fftBandChoices: SelectChoice[] = fftBands.map((band, index) => [band, fftBandLabels[index], fftBandDescriptions[index]]);

function menuOptionLabel(value: string) {
  if (value === "tilecenter") return "Tile Center";
  return value.split(/[-_ ]+/).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

const expressionSymbols = new Map([
  ["+", "add"],
  ["-", "subtract"], ["−", "subtract"],
  ["*", "multiply"], ["×", "multiply"], ["·", "multiply"], ["⋅", "multiply"],
  ["/", "divide"], [":", "divide"], ["÷", "divide"], ["∶", "divide"],
  ["%", "remainder"],
]);

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = "") {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function button(label: string, action: (event: MouseEvent) => void, className = "nd-button") {
  const el = element("button", className, label);
  el.type = "button";
  el.addEventListener("click", action);
  return el;
}

function iconButton(icon: string, label: string, action: () => void, className = "nd-button") {
  const el = button("", action, className);
  el.append(phosphorIcon(icon));
  el.setAttribute("aria-label", label);
  return el;
}

const fontAxisChoices: SelectChoice[] = fontAxes.map(({ tag, label }) => {
  if (tag === "italic") return [tag, label, "Switch between italic and upright."];
  const sample = Object.entries(FONT_AXES).find(([, axes]) => axes.some(axis => axis.tag === tag))?.[0];
  const hint = tag === "slnt" ? "0° is upright. Negative values lean right."
    : sample ? `Use a font like ${sample}.` : "Requires a font with this axis.";
  return [tag, label, `OpenType axis: ${tag}\n${hint}`];
});

function searchWords(text: string) {
  return text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").normalize("NFD").replace(/\p{M}/gu, "")
    .toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function oneEdit(a: string, b: string) {
  if (a.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  if (b.length > a.length) return a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

function matchNode(query: string[], text: string) {
  const words = searchWords(text);
  const joined = words.join("");
  const key = query.join("");
  if (joined === key) return 100;
  if (joined.startsWith(key)) return 85;
  if (query.every(part => words.some(word => word.startsWith(part)))) return 75;
  if (joined.includes(key)) return 65;
  if (query.every(part => words.some(word => word.includes(part) || oneEdit(part, word)))) return 40;
  return 0;
}

function createNodeMenu(choices: MenuChoice[], choose: (drop: NodeDrop) => void) {
  const hoverDelay = 160;
  const hoverTolerance = 5;
  const browser = element("div", "nd-menu-browser");
  const left = element("div", "nd-menu-panel nd-menu-categories");
  const search = element("input", "nd-search");
  search.type = "search";
  search.placeholder = "Search nodes…";
  search.setAttribute("aria-label", "Search nodes");
  const categories = element("div", "nd-menu-category-list");
  categories.setAttribute("role", "group");
  categories.setAttribute("aria-label", "Node categories");
  left.append(search, categories);
  const results = element("section", "nd-menu-panel nd-menu-results");
  const heading = element("h2", "nd-menu-heading");
  const list = element("div", "nd-menu-list");
  results.id = "nd-node-menu-results";
  heading.id = "nd-node-menu-heading";
  results.setAttribute("aria-labelledby", heading.id);
  results.append(heading, list);
  browser.append(left, results);

  let query: string[] = [];
  let active: string | undefined;
  let hover: { point: Point; timer: number } | undefined;
  const tabs = new Map<string, HTMLButtonElement>();
  function cancelHover() {
    if (!hover) return;
    window.clearTimeout(hover.timer);
    hover = undefined;
  }
  function show(category?: string) {
    cancelHover();
    active = category;
    for (const [name, tab] of tabs) tab.setAttribute("aria-expanded", String(name === active));
    results.hidden = !active && !query.length;
    if (active) heading.dataset.category = active;
    else delete heading.dataset.category;
    heading.textContent = active ?? "Search results";
    list.replaceChildren();
    if (results.hidden) return;

    const operator = expressionSymbols.get(query[0]);
    const terms = operator ? [operator] : query;
    const matches = choices.flatMap(choice => {
      if (!query.length && choice.category !== active) return [];
      const exactOperator = operator && choice.drop.kind === "expression" && choice.drop.data?.mode === operator;
      const nameScore = exactOperator ? 110 : terms.length ? Math.max(...choice.search.map(text => matchNode(terms, text))) : 0;
      const variants = terms.length ? choice.variants?.flatMap(variant => {
        const score = Math.max(...variant.search.map(text => matchNode(terms, text)));
        const exactLabel = matchNode(terms, variant.search[0]) === 100;
        return score > nameScore ? [{ name: variant.label, drop: variant.drop, category: choice.category, score, exactLabel }] : [];
      }) : undefined;
      if (variants?.length) return variants;
      const score = nameScore || (terms.length ? matchNode(terms, choice.category) / 4 : 0);
      const exactLabel = terms.length > 0 && matchNode(terms, choice.name) === 100;
      return !terms.length || score ? [{ name: choice.name, drop: choice.drop, category: choice.category, score, exactLabel }] : [];
    });
    if (query.length) matches.sort((a, b) => b.score - a.score || Number(b.exactLabel) - Number(a.exactLabel));
    else if (active === "Playback" || active === "Layout" || active === "Signals") {
      matches.sort((a, b) => a.name.localeCompare(b.name, "en"));
    }
    for (const item of matches) {
      const row = button(item.name, () => choose(item.drop), "nd-menu-item");
      row.dataset.category = item.category;
      row.dataset.tooltip = item.name;
      if (item.category === "Expressions") {
        const { kind, data } = item.drop;
        const def = definition(kind);
        const genericConversion = kind === "convert" && item.name === def.label;
        const mode = genericConversion ? undefined : def.modes?.find(mode => mode.id === data?.mode);
        const expression = expressionPresentation(kind, mode);
        if (expression?.type) row.dataset.type = expression.type;
        if (expression) row.dataset.tooltip = [item.name, mode?.help, expression.help].filter(Boolean).join("\n");
      }
      if (query.length) {
        const label = element("span", "nd-menu-result-category", item.category);
        label.setAttribute("aria-hidden", "true");
        row.append(label);
      }
      list.append(row);
    }
    if (!matches.length) list.append(element("p", "nd-menu-empty", query.length ? "No matching nodes" : "No compatible nodes"));
  }

  const names = [...new Set(choices.map(choice => choice.category))];
  const outputCategory = names.indexOf("Output");
  if (outputCategory >= 0 && names.includes("Variables")) {
    names.splice(outputCategory, 1);
    names.splice(names.indexOf("Variables"), 0, "Output");
  }
  for (const category of names) {
    const tab = button(category, () => {}, "nd-menu-category");
    tab.dataset.category = category;
    tab.setAttribute("aria-controls", results.id);
    tab.prepend(phosphorIcon(categoryIcons[category], "nd-menu-icon"));
    const arrow = phosphorIcon("caret-right", "nd-menu-arrow");
    tab.append(arrow);
    const trackHover = (event: PointerEvent) => {
      if (query.length || event.buttons !== 0 || event.pointerType === "touch" || category === active || event.target === arrow) {
        cancelHover();
        return;
      }
      const { left, width } = tab.getBoundingClientRect();
      if (event.clientX < left + width * 0.75) {
        show(category);
        return;
      }
      const point = { x: event.clientX, y: event.clientY };
      if (hover && Math.hypot(point.x - hover.point.x, point.y - hover.point.y) <= hoverTolerance) return;
      cancelHover();
      hover = { point, timer: window.setTimeout(() => {
        hover = undefined;
        if (tab.isConnected && tab.matches(":hover") && !arrow.matches(":hover")) show(category);
      }, hoverDelay) };
    };
    tab.addEventListener("pointermove", trackHover);
    arrow.addEventListener("pointerenter", cancelHover);
    tab.addEventListener("pointerleave", cancelHover);
    tab.addEventListener("pointerdown", cancelHover);
    tab.addEventListener("pointercancel", cancelHover);
    tab.addEventListener("click", event => {
      const collapse = event instanceof PointerEvent && event.pointerType === "touch" && category === active;
      search.value = "";
      query = [];
      show(collapse ? undefined : category);
      if (event.detail === 0) list.querySelector("button")?.focus();
    });
    tabs.set(category, tab);
    categories.append(tab);
  }
  if (!choices.length) categories.append(element("p", "nd-menu-empty", "No compatible nodes"));
  browser.addEventListener("pointerleave", event => {
    if (!query.length && event.pointerType !== "touch" && !results.contains(document.activeElement)) show();
  });
  search.addEventListener("pointerenter", () => { if (!query.length && active) show(); });
  search.addEventListener("input", () => {
    const value = search.value.trim();
    query = expressionSymbols.has(value) ? [value] : searchWords(value);
    show();
  });
  search.addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const first = list.querySelector("button");
    if (event.key === "Enter" && query.length) first?.click();
    else (first ?? categories.querySelector("button"))?.focus();
  });
  browser.addEventListener("keydown", event => {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const tab = event.target.closest<HTMLButtonElement>(".nd-menu-category");
    if (event.key === "ArrowRight" && tab) {
      event.preventDefault();
      tab.click();
    } else if (event.key === "ArrowLeft" && !tab) {
      event.preventDefault();
      (tabs.get(active ?? "") ?? search).focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const rows = Array.from((tab ? categories : list).querySelectorAll("button"));
      const next = rows[rows.indexOf(event.target) + (event.key === "ArrowDown" ? 1 : -1)];
      (next ?? (event.key === "ArrowUp" ? search : event.target)).focus();
    }
  });
  show();
  return { browser, search };
}

export class NodeEditor {
  private graph: Graph;
  // Layout edits share the same preview and Run state as the graph they reposition.
  private layoutSources = new WeakMap<Graph, Graph>();
  private view: GraphView;
  private histories = new WeakMap<GraphView, { past: Graph[]; future: Graph[] }>();
  private past: Graph[] = [];
  private future: Graph[] = [];
  private selected = new Set<string>();
  private clipboard?: { graph: Graph; offset: number };
  private lastSelectedNodeId?: string;
  private selectedEdge?: GraphEdge;
  private nodeZIndices = new Map<string, number>();
  private lastNodeZIndex = 0;
  private viewport = element("div", "nd-viewport");
  private world = element("div", "nd-world");
  private wires = document.createElementNS(svgNamespace, "svg");
  private selectionBox = element("div", "nd-selection-box");
  private menu = element("div", "nd-menu");
  private menuAnchor?: Point;
  private dismissMenu?: () => void;
  private variables = element("div", "nd-variables");
  private variablesButton = button("Variables", () => this.setVariablesOpen(this.variables.hidden));
  private variableFields = new Map<string, (value: VariableValue) => void>();
  private ghost = element("div", "nd-drop-ghost");
  private insertHint = button("", () => this.commitInsertion(), "nd-button nd-insert-hint");
  private status = element("span", "nd-status");
  private projectTabs = element("div", "nd-project-tabs");
  private projectError = element("div", "nd-project-error");
  private inputError?: NodeInputError;
  private inputErrorOverlay?: HTMLElement;
  private undoButton: HTMLButtonElement;
  private redoButton: HTMLButtonElement;
  private zoomLabel = element("span", "nd-zoom", "100%");
  private previews: PreviewTarget[] = [];
  private mediaPreview?: { content: Graph; graph: Graph };
  private choicePreview?: { graph: Graph; id: string; original?: PreviewTarget; alternate?: PreviewTarget };
  private trimPreview?: { frame: TrimFramePreview; temporary?: PreviewTarget };
  private sourcePickers = new Map<string, ReturnType<typeof nodeChoiceField<string>>>();
  private videoRows = new Map<string, { input: string; picker: ReturnType<typeof nodeChoiceField<string>>; status: HTMLElement }[]>();
  private timeRateFields = new Set<HTMLInputElement>();
  private cards = new Map<string, HTMLElement>();
  private edgePaths: { edge: GraphEdge; path: SVGPathElement; hit: SVGPathElement; insertHit: SVGPathElement }[] = [];
  private wireDrag?: { ports: Port[]; point: Point; detached: GraphEdge[]; menuAnchor?: Point; insertEdge?: GraphEdge };
  private dragPaths: SVGPathElement[] = [];
  private cancelDrag?: () => void;
  private movingGraph = false;
  private insertion?: Insertion & { point: Point };
  private applied?: Graph;
  private appliedView?: GraphView;
  private mediaSignature = "";
  private dismissTooltip: () => void;

  constructor(private host: HTMLElement, private options: Options) {
    this.graph = options.graph;
    this.view = options.view;
    this.viewport.tabIndex = 0;
    this.viewport.setAttribute("aria-label", "Node graph");
    this.wires.classList.add("nd-wires");
    this.selectionBox.hidden = true;
    this.selectionBox.setAttribute("aria-hidden", "true");
    this.menu.hidden = this.variables.hidden = this.ghost.hidden = this.insertHint.hidden = true;
    this.variables.id = "nd-variables";
    this.variablesButton.setAttribute("aria-controls", this.variables.id);
    this.variablesButton.setAttribute("aria-expanded", "false");
    this.variablesButton.append(" ", phosphorIcon("caret-down"));
    const variablesControl = element("div", "nd-variables-control");
    variablesControl.append(this.variablesButton, this.variables);
    this.status.id = "nd-run-status";
    this.status.setAttribute("role", "status");
    this.projectError.hidden = true;
    this.projectError.setAttribute("role", "alert");
    const top = element("div", "nd-toolbar");
    const projects = options.projects;
    const projectActions: [string, () => void][] = projects ? [["Save Tab", projects.save], ["Import Tab", projects.load]] : [];
    if (projects?.importHydra) projectActions.push(["Import Hydra Code", () => this.openHydraImport()]);
    const brand = projects
      ? this.projectMenu("NodesDevil", "", projectActions)
      : element("strong", "nd-brand", "NodesDevil");
    brand.classList.add("nd-brand");
    const add = iconButton("plus", "Add Node", () => this.openMenu({ x: 26, y: 22 }));
    add.append(" ", element("span", "nd-wide-label", "Add "), "Node");
    add.dataset.tooltip = "Add Node";
    this.undoButton = iconButton("arrow-u-up-left", "Undo", () => this.undo());
    this.undoButton.dataset.tooltip = "Undo";
    this.redoButton = iconButton("arrow-u-up-right", "Redo", () => this.redo());
    this.redoButton.dataset.tooltip = "Redo";
    const projection = element("button", "nd-button");
    projection.type = "button";
    projection.setAttribute("aria-label", "Projection");
    projection.append(phosphorIcon("projector-screen"), " ", element("span", "nd-wide-label", "Projection"));
    projection.dataset.tooltip = "Projection";
    options.bindProjectionToggle(projection);
    const output = iconButton("paper-plane-tilt", "Open Output", options.openOutput);
    output.append(" ", element("span", "nd-wide-label", "Open Output"));
    output.dataset.tooltip = "Open Output";
    const editing = element("div", "nd-edit-controls");
    editing.append(brand, add, variablesControl);
    const projectControls = element("div", "nd-project-controls");
    this.projectTabs.setAttribute("role", "tablist");
    this.projectTabs.setAttribute("aria-label", "Projects");
    this.projectTabs.addEventListener("wheel", event => {
      if (this.projectTabs.scrollWidth <= this.projectTabs.clientWidth) return;
      event.preventDefault();
      const step = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? this.projectTabs.clientWidth : 1;
      this.projectTabs.scrollLeft += (event.deltaX || event.deltaY) * step;
    }, { passive: false });
    projectControls.append(this.projectTabs);
    if (projects) {
      this.viewport.id = "nd-project-panel";
      this.viewport.setAttribute("role", "tabpanel");
      projectControls.append(this.projectMenu("Add Project", "plus", [["New Project", projects.create], ["Import Tab", projects.load]]));
      projectControls.append(...this.outputCycleControl(projects));
      projectControls.addEventListener("keydown", event => {
        const tabs = Array.from(this.projectTabs.querySelectorAll<HTMLButtonElement>("[role=tab]"));
        const index = tabs.findIndex(tab => tab === event.target);
        const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (index < 0 || (!offset && event.key !== "Home" && event.key !== "End")) return;
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + offset + tabs.length) % tabs.length;
        tabs[next].click();
      });
    }
    const playback = element("div", "nd-playback-controls");
    playback.append(this.status, this.makeRunButton(), projection, output);
    top.append(editing, projectControls, playback, this.projectError);
    const navigation = element("div", "nd-navigation");
    navigation.append(iconButton("minus", "Zoom out", () => this.centerZoom(1 / 1.2)), this.zoomLabel,
      iconButton("plus", "Zoom in", () => this.centerZoom(1.2)), iconButton("frame-corners", "Frame All", () => this.frameAll()),
      this.undoButton, this.redoButton);
    this.viewport.append(this.wires, this.world, this.selectionBox, this.ghost, this.insertHint, navigation, this.menu);
    host.append(top, this.viewport);
    this.dismissTooltip = setupNodeTooltip(host);
    this.viewport.addEventListener("pointerdown", event => this.startCanvasGesture(event));
    this.insertHint.addEventListener("pointerdown", event => event.stopPropagation());
    this.viewport.addEventListener("pointermove", event => this.hoverInsertion(event));
    this.viewport.addEventListener("pointerleave", () => {
      if (!this.cancelDrag) this.showInsertion();
    });
    this.viewport.addEventListener("contextmenu", event => {
      if ((event.target as Element).closest(".nd-node, .nd-menu, .nd-variables, .nd-navigation")) return;
      event.preventDefault();
      this.openMenu(this.local(event.clientX, event.clientY));
    });
    this.viewport.addEventListener("wheel", event => {
      if ((event.target as Element).closest(".nd-menu, .nd-variables, .nd-color-popover, .nd-choice-field, input, select")) return;
      this.world.querySelector<HTMLElement>(".nd-color-popover:popover-open")?.hidePopover();
      event.preventDefault();
      this.zoom(Math.exp(-event.deltaY * 0.0017), this.local(event.clientX, event.clientY));
      this.save();
    }, { passive: false });
    // A click from releasing a cable must leave the menu it just opened visible.
    let pressedMenu: Element | null = null;
    document.addEventListener("pointerdown", () => {
      pressedMenu = this.menu.hidden ? null : this.menu.firstElementChild;
    }, { capture: true });
    document.addEventListener("click", event => {
      const alreadyOpen = pressedMenu === this.menu.firstElementChild;
      pressedMenu = null;
      if (!this.menu.hidden && (alreadyOpen || event.detail === 0) && !this.menu.contains(event.target as Node)) this.closeMenu();
      if (!this.variables.hidden && !variablesControl.contains(event.target as Node)) this.setVariablesOpen(false);
    }, { capture: true });
    document.addEventListener("keydown", event => this.keydown(event));
    new ResizeObserver(() => {
      this.updateWirePositions();
      this.positionMenu();
    }).observe(this.viewport);
    setSidebarDropReceiver((drop, x, y, commit, options) => this.receive(drop, x, y, commit, options));
    onVideoMetadata(() => this.updateVideoRows());
    this.render();
  }

  private projectMenu(label: string, icon: string, actions: [string, () => void][]) {
    const menu = element("details", "nd-project-menu");
    const toggle = element("summary", "nd-button", icon ? "" : label);
    if (icon) {
      toggle.append(phosphorIcon(icon));
      toggle.setAttribute("aria-label", label);
    } else toggle.append(" ", phosphorIcon("caret-down"));
    const items = element("div", "nd-project-menu-items");
    for (const [name, action] of actions) {
      items.append(button(name, () => {
        menu.open = false;
        toggle.focus();
        action();
      }, "nd-menu-item"));
    }
    menu.append(toggle, items);
    document.addEventListener("click", event => {
      if (menu.open && !menu.contains(event.target as Node)) menu.open = false;
    }, { capture: true });
    menu.addEventListener("keydown", event => {
      if (event.key !== "Escape" || !menu.open) return;
      menu.open = false;
      toggle.focus();
      event.stopPropagation();
    });
    return menu;
  }

  showProjectError(message: string, source: "file" | "cycle" = "file") {
    this.projectError.dataset.source = source;
    this.projectError.hidden = false;
    this.projectError.textContent = message;
  }

  clearProjectError(source?: "file" | "cycle") {
    if (source && this.projectError.dataset.source !== source) return;
    this.projectError.hidden = true;
    this.projectError.textContent = "";
  }

  private outputCycleControl(actions: NonNullable<Options["projects"]>) {
    const menu = element("form", "nd-project-cycle-menu");
    menu.popover = "auto";
    menu.setAttribute("aria-label", "Output Cycle");
    const trigger = element("button", "nd-button nd-project-cycle-toggle");
    trigger.type = "button";
    trigger.classList.toggle("is-enabled", actions.getCycle()?.enabled === true);
    trigger.append(phosphorIcon("arrows-clockwise"), " Cycle");
    trigger.popoverTargetElement = menu;

    const enabled = element("input", "");
    enabled.type = "checkbox";
    const enableLabel = element("label", "");
    enableLabel.append(enabled, "Enable Cycle");
    const duration = element("input", "nd-field nd-project-cycle-duration");
    duration.required = true;
    duration.maxLength = 8;
    duration.placeholder = "HH:MM:SS";
    duration.pattern = "[0-9]{2}:[0-5][0-9]:[0-5][0-9]";
    const durationLabel = element("label", "", "Duration");
    durationLabel.append(duration);
    const apply = element("button", "nd-button", "Apply");
    apply.type = "submit";
    menu.append(enableLabel, durationLabel, apply);
    duration.addEventListener("input", () => duration.setCustomValidity(""));
    enabled.addEventListener("change", () => duration.setCustomValidity(""));
    menu.addEventListener("submit", event => {
      event.preventDefault();
      const [hours, minutes, seconds] = duration.value.split(":").map(Number);
      const total = hours * 3600 + minutes * 60 + seconds;
      if (enabled.checked && total === 0) {
        duration.setCustomValidity("Set a duration greater than 00:00:00.");
        duration.reportValidity();
        return;
      }
      menu.hidePopover();
      trigger.focus({ preventScroll: true });
      actions.setCycle({ enabled: enabled.checked, seconds: total });
      trigger.classList.toggle("is-enabled", enabled.checked);
    });

    menu.addEventListener("beforetoggle", event => {
      if (event.newState !== "open") return;
      const cycle = actions.getCycle();
      const total = cycle?.seconds ?? 0;
      enabled.checked = cycle?.enabled ?? false;
      duration.value = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
        .map(part => String(part).padStart(2, "0")).join(":");
      duration.setCustomValidity("");
      const bounds = trigger.getBoundingClientRect();
      const width = Math.min(210, innerWidth - 16);
      menu.style.width = `${width}px`;
      menu.style.left = `${Math.max(8, Math.min(bounds.right - width, innerWidth - width - 8))}px`;
      menu.style.top = `${bounds.bottom + 5}px`;
    });
    return [trigger, menu];
  }

  updateProjectOutput(output?: NodeProject) {
    for (const tab of this.projectTabs.querySelectorAll<HTMLButtonElement>(".nd-project-tab")) {
      const running = tab.dataset.projectId === output?.id;
      const name = tab.textContent ?? "";
      tab.classList.toggle("in-output", running);
      tab.title = running ? `${name} (in output)` : name;
      tab.setAttribute("aria-label", tab.title);
    }
  }

  showProjectTabs(projects: NodeProject[], active: NodeProject, output?: NodeProject, focus = false) {
    const actions = this.options.projects;
    if (!actions) return;
    focus ||= this.projectTabs.contains(document.activeElement);
    const items = projects.map((project, index) => {
      const tab = button(project.name, () => actions.select(project), "nd-button nd-project-tab");
      tab.id = `nd-project-tab-${index}`;
      tab.dataset.projectId = project.id;
      tab.prepend(phosphorIcon("monitor-play", "nd-project-tab-monitor"));
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", this.viewport.id);
      tab.setAttribute("aria-selected", String(project === active));
      tab.tabIndex = project === active ? 0 : -1;
      const item = element("div", "nd-project-tab-item");
      item.setAttribute("role", "presentation");
      const label = `Close ${project.name}`;
      const close = iconButton("x", label, () => actions.close(project), "nd-button nd-project-tab-close");
      close.title = label;
      item.append(tab, close);
      return item;
    });
    this.projectTabs.replaceChildren(...items);
    this.updateProjectOutput(output);
    const selected = items[projects.indexOf(active)].querySelector<HTMLButtonElement>(".nd-project-tab")!;
    this.viewport.setAttribute("aria-labelledby", selected.id);
    if (focus) selected.focus({ preventScroll: true });
    selected.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  confirmProjectClose(name: string): Promise<"save" | "discard" | "cancel"> {
    return new Promise(resolve => {
      const dialog = element("dialog", "nd-project-close-dialog");
      const title = element("h2", "", `Save changes to “${name}”?`);
      title.id = "nd-close-project-title";
      dialog.setAttribute("aria-labelledby", title.id);
      const finish = (choice: "save" | "discard" | "cancel") => {
        dialog.close();
        dialog.remove();
        resolve(choice);
      };
      const controls = element("div", "nd-project-close-actions");
      const cancel = button("Cancel", () => finish("cancel"));
      controls.append(cancel, button("Discard Changes", () => finish("discard")), button("Save Tab", () => finish("save")));
      dialog.append(title, controls);
      dialog.addEventListener("cancel", event => {
        event.preventDefault();
        finish("cancel");
      });
      this.host.append(dialog);
      dialog.showModal();
      cancel.focus();
    });
  }

  private openHydraImport() {
    const dialog = element("dialog", "nd-project-close-dialog nd-hydra-import");
    const title = element("h2", "", "Import Hydra Code");
    title.id = "nd-hydra-import-title";
    dialog.setAttribute("aria-labelledby", title.id);
    const field = element("textarea", "nd-field nd-hydra-code");
    field.setAttribute("aria-label", "Hydra code");
    field.placeholder = "Paste Hydra code here";
    field.spellcheck = false;
    field.maxLength = 32_000;
    field.rows = 10;
    const error = element("p", "nd-hydra-error");
    error.setAttribute("role", "alert");
    error.hidden = true;
    const actions = element("div", "nd-project-close-actions");
    const dismiss = () => dialog.close();
    const example = button("Load Example", () => {
      field.value = hydraExample;
      error.hidden = true;
      field.focus();
    });
    const importButton = button("Import as Nodes", () => {
      let graph: Graph;
      try { graph = importHydra(field.value); }
      catch (cause) {
        error.hidden = false;
        error.textContent = cause instanceof Error ? cause.message : String(cause);
        return;
      }
      dismiss();
      this.options.projects?.importHydra?.(graph);
    });
    actions.append(example, button("Cancel", dismiss), importButton);
    dialog.append(title, element("p", "", "Import one Hydra output chain into a new tab. Some effects use the closest NodesDevil equivalent."),
      field, error, actions);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    this.host.append(dialog);
    dialog.showModal();
    field.focus();
  }

  clearOutput() {
    this.applied = undefined;
    this.appliedView = undefined;
    this.status.textContent = "Changes ready to run";
    this.status.classList.remove("error");
    this.clearInputError();
    this.refreshHistory();
  }

  showProject({ draft, view }: NodeProject) {
    if (view === this.view) return;
    if (this.viewport.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    this.cancelDrag?.();
    this.closeMenu();
    this.setVariablesOpen(false);
    this.receive(null, 0, 0, false);
    this.clearInputError();
    this.selected.clear();
    this.lastSelectedNodeId = undefined;
    this.selectedEdge = undefined;
    this.nodeZIndices.clear();
    this.lastNodeZIndex = 0;
    this.previews = [];
    this.mediaPreview = undefined;
    this.histories.set(this.view, { past: this.past, future: this.future });
    const history = this.histories.get(view);
    this.past = history?.past ?? [];
    this.future = history?.future ?? [];
    this.graph = draft;
    this.view = view;
    this.status.textContent = this.hasPendingChanges ? "Changes ready to run" : "Running";
    this.status.classList.remove("error");
    this.render();
  }

  get visible() { return !this.host.hidden; }
  get isMovingGraph() { return this.movingGraph; }
  get previewGraph() {
    const content = this.contentGraph(this.graph);
    return this.choicePreview?.graph ?? (this.mediaPreview?.content === content ? this.mediaPreview.graph : content);
  }
  get previewNode() { return this.trimPreview?.frame.id ?? this.choicePreview?.id; }
  get previewTrimFrame() { return this.trimPreview?.frame; }

  selectedPreview(graph: Graph) {
    const id = this.selected.size ? this.singleSelectedNode?.id : this.lastSelectedNodeId;
    const node = id && graph.nodes.find(item => item.id === id);
    if (!node) return;
    const label = node.kind === "variable" ? variableFor(graph, node)?.name ?? definition(node.kind).label : definition(node.kind).label;
    return { id: node.id, label, type: isCablePoint(node) ? undefined : previewType(graph, node) };
  }

  private contentGraph(graph: Graph) { return this.layoutSources.get(graph) ?? graph; }

  visiblePreviews(): PreviewTarget[] {
    if (!this.visible || document.hidden) return [];
    const viewport = this.viewport.getBoundingClientRect();
    const { original, alternate } = this.choicePreview ?? {};
    const temporary = this.trimPreview?.temporary;
    const targets = temporary ? [...this.previews, temporary] : this.previews;
    return targets.map(target => target === original && alternate ? alternate : target).filter(({ element }) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom && rect.right > viewport.left && rect.left < viewport.right;
    });
  }

  mediaChanged() {
    const entries = getAllEntries();
    const sources = entries.map(({ id, name, url, type, collection, unavailable }) => [id, name, url, type, collection, unavailable]);
    const signature = JSON.stringify([getTexturePacks().length, sources]);
    if (this.mediaSignature === signature) { this.updateVideoRows(); return; }
    this.mediaSignature = signature;
    this.dismissTooltip();
    const content = this.contentGraph(this.graph);
    this.mediaPreview = { content, graph: { ...content } };
    for (const node of this.graph.nodes) {
      const card = this.cards.get(node.id);
      if ((node.kind === "media" || node.kind === "texture") && card) this.updateMediaCard(card, node, entries);
    }
    this.updateVideoRows(entries);
  }

  private makeTimeRateField() {
    const field = element("input", "nd-field nd-time-rate");
    field.type = "number";
    field.min = "0";
    field.step = "0.1";
    field.value = String(graphTempoRate(this.graph));
    field.setAttribute("aria-label", "Global Rate multiplier");
    field.dataset.tooltip = "Global speed multiplier. Changes preview immediately. Run to apply to the output.";
    this.timeRateFields.add(field);

    let editing = false;
    field.addEventListener("input", () => {
      const rate = field.valueAsNumber;
      if (!Number.isFinite(rate) || rate < 0 || rate === graphTempoRate(this.graph)) return;
      this.change({ ...this.graph, tempo: undefined, tempoRate: rate }, false, !editing);
      editing = true;
    });
    field.addEventListener("blur", () => {
      editing = false;
      field.value = String(graphTempoRate(this.graph));
    });
    return field;
  }

  refresh() { this.render(); }

  loadExample(graph: Graph, run = true) {
    graph = migrateTempo(graph);
    this.closeMenu();
    this.setVariablesOpen(false);
    this.selectNodes();
    this.change(graph);
    this.frameAll();
    if (run) this.run(graph, true);
  }

  run(graph = this.graph, restart = false, view = this.view) {
    const error = this.options.run(graph, restart, view);
    if (!error) {
      this.applied = graph;
      this.appliedView = view;
    }
    if (view === this.view || (!error && !this.status.classList.contains("error"))) {
      this.status.textContent = error?.message ?? (view === this.view ? "Running" : "Changes ready to run");
      this.status.classList.toggle("error", Boolean(error));
      this.clearInputError();
      if (error instanceof NodeInputError) {
        this.inputError = error;
        this.highlightInputError(true);
      }
    }
    this.refreshHistory();
    return error;
  }

  private clearInputError() {
    if (!this.inputError) return;
    this.inputError = undefined;
    this.clearInputErrorOverlay();
    const port = this.world.querySelector(".nd-port-error");
    port?.classList.remove("nd-port-error");
    port?.removeAttribute("aria-describedby");
  }

  private highlightInputError(pulse = false) {
    const error = this.inputError;
    if (!error) return;
    const port = this.cards.get(error.nodeId)?.querySelector<HTMLElement>(`.nd-port[data-input="${CSS.escape(error.inputId)}"]`);
    if (!port) return;
    port.classList.add("nd-port-error");
    port.setAttribute("aria-describedby", this.status.id);
    if (!pulse || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    this.showInputErrorOverlay(port);
  }

  private clearInputErrorOverlay() {
    this.inputErrorOverlay?.remove();
    this.inputErrorOverlay = undefined;
  }

  private showInputErrorOverlay(port: HTMLElement) {
    const viewport = this.viewport.getBoundingClientRect();
    if (!viewport.width || !viewport.height) return;
    const socket = port.getBoundingClientRect();
    const row = port.closest(".nd-port-row")?.getBoundingClientRect() ?? socket;
    // Start at the nearest edge when the socket is outside the viewport.
    const x = Math.min(viewport.width, Math.max(0, socket.left + socket.width / 2 - viewport.left));
    const y = Math.min(viewport.height, Math.max(0, socket.top + socket.height / 2 - viewport.top));
    const halfWidth = Math.max(x, viewport.width - x) + 12;
    const halfHeight = Math.max(y, viewport.height - y) + 12;

    const overlay = element("div", "nd-error-effects");
    overlay.setAttribute("aria-hidden", "true");
    const wave = element("div", "nd-error-wave");
    Object.assign(wave.style, {
      left: `${x - halfWidth}px`, top: `${y - halfHeight}px`,
      width: `${2 * halfWidth}px`, height: `${2 * halfHeight}px`,
    });
    const pulse = element("div", "nd-error-pulse");
    Object.assign(pulse.style, {
      left: `${row.left - viewport.left - 2}px`, top: `${row.top - viewport.top - 2}px`,
      width: `${row.width + 4}px`, height: `${row.height + 4}px`,
    });
    const clear = () => {
      if (this.inputErrorOverlay === overlay) this.clearInputErrorOverlay();
    };
    wave.addEventListener("animationend", clear, { once: true });
    wave.addEventListener("animationcancel", clear, { once: true });
    overlay.append(wave, pulse);
    this.inputErrorOverlay = overlay;
    this.viewport.append(overlay);
  }

  private makeRunButton() {
    const run = iconButton("play", "Run", () => this.run(), "nd-button nd-run");
    run.append(" ", element("span", "nd-wide-label", "Run"));
    run.dataset.tooltip = "Run graph\nCtrl/Cmd+Enter";
    return run;
  }

  private change(graph: Graph, layoutOnly = false, recordHistory = true, placement?: NodePlacement) {
    const previous = this.graph;
    if (recordHistory) {
      this.past.push(previous);
      if (this.past.length > 75) this.past.shift();
    }
    this.future.length = 0;
    this.graph = layoutOnly ? graph : pruneRoutingNodes(graph);
    if (layoutOnly) this.layoutSources.set(graph, this.contentGraph(previous));
    this.graphChanged(previous, placement);
  }

  private undo() {
    const graph = this.past.pop();
    if (!graph) return;
    const previous = this.graph;
    this.future.push(previous);
    this.graph = graph;
    this.restoreMotionFactors(previous);
    this.graphChanged(previous);
  }

  private redo() {
    const graph = this.future.pop();
    if (!graph) return;
    const previous = this.graph;
    this.past.push(previous);
    this.graph = graph;
    this.restoreMotionFactors(previous);
    this.graphChanged(previous);
  }

  private get hasPendingChanges() {
    if (!this.applied || this.appliedView !== this.view) return true;
    const applied = this.contentGraph(this.applied);
    const draft = this.contentGraph(this.graph);
    return applied.nodes !== draft.nodes || applied.edges !== draft.edges || applied.variables !== draft.variables ||
      graphTempoRate(applied) !== graphTempoRate(draft) || graphTimeUpdates(applied) !== graphTimeUpdates(draft);
  }

  private restoreMotionFactors(previous: Graph) {
    if (previous.edges !== this.graph.edges) return;
    let changed = false;
    this.graph.nodes.forEach((node, index) => {
      const before = previous.nodes[index];
      if (!before || before === node || before.id !== node.id || before.data.mode !== node.data.mode ||
          (node.kind !== "constant" && node.kind !== "expression")) return;
      for (const socket of inputsFor(this.graph, node)) {
        const value = node.data[socket.id] ?? socket.default;
        if (typeof value === "number" && value !== (before.data[socket.id] ?? socket.default)) {
          changed = this.options.setMotionFactor(node.id, socket.id, value) || changed;
        }
      }
    });
    if (changed && this.applied && this.contentGraph(this.applied) === this.contentGraph(previous)) this.applied = this.graph;
  }

  private graphChanged(previous: Graph, placement?: NodePlacement) {
    const rate = graphTempoRate(this.graph);
    const updates = graphTimeUpdates(this.graph);
    const timingOnly = previous.nodes === this.graph.nodes && previous.edges === this.graph.edges &&
      previous.variables === this.graph.variables &&
      (graphTempoRate(previous) !== rate || graphTimeUpdates(previous) !== updates);
    const layoutOnly = this.contentGraph(previous) === this.contentGraph(this.graph);
    if (!layoutOnly) {
      this.status.textContent = this.hasPendingChanges ? "Changes ready to run" : "Running";
      this.status.classList.remove("error");
      this.clearInputError();
    }
    if (placement) this.render(placement);
    this.save();
    if (placement) return;
    if (timingOnly) {
      for (const field of this.timeRateFields) {
        if (field.valueAsNumber !== rate) field.value = String(rate);
      }
      this.refreshHistory();
      return;
    }
    if (layoutOnly) {
      const moving = new Set<string>();
      this.graph.nodes.forEach((node, index) => {
        if (node === previous.nodes[index]) return;
        moving.add(node.id);
        this.positionCard(node);
      });
      this.updateWirePositions(moving);
      this.refreshHistory();
      return;
    }
    const { nodes, edges, variables } = this.graph;
    const added = nodes.at(-1);
    // When a disconnected node is appended the existing cards and sockets have the same inputs.
    if (added && added.kind !== "output" && edges === previous.edges && variables === previous.variables &&
        nodes.length === previous.nodes.length + 1 && previous.nodes.every((node, i) => node === nodes[i])) {
      this.clearChoicePreview();
      this.dismissTooltip();
      this.renderNode(added);
      this.refreshHistory();
      return;
    }
    this.render();
  }

  private refreshHistory() {
    this.undoButton.disabled = !this.past.length;
    this.redoButton.disabled = !this.future.length;
    for (const run of this.host.querySelectorAll(".nd-run")) {
      run.classList.toggle("pending", this.hasPendingChanges);
    }
  }

  private save() { this.options.save(this.graph, this.view); }

  private render(placement?: NodePlacement) {
    this.clearChoicePreview();
    this.clearTrimPreview();
    this.dismissTooltip();
    const existing = new Map(this.previews.filter(target => !target.showRamp && !target.sourceDuration).map(target => [target.id, target]));
    this.previews = [];
    this.world.replaceChildren();
    this.cards.clear();
    this.variableFields.clear();
    this.sourcePickers.clear();
    this.videoRows.clear();
    this.timeRateFields.clear();
    for (const node of this.graph.nodes) this.renderNode(node, existing.get(node.id));
    this.highlightInputError();
    for (const id of this.selected) {
      if (!this.cards.has(id)) this.selected.delete(id);
    }
    if (this.selected.size === 1) this.lastSelectedNodeId = this.selected.values().next().value;
    else if (this.lastSelectedNodeId && !this.cards.has(this.lastSelectedNodeId)) this.lastSelectedNodeId = undefined;
    if (this.selectedEdge && !this.graph.edges.includes(this.selectedEdge)) this.selectedEdge = undefined;
    this.transform(false);
    if (placement) this.placeInsertedNode(placement);
    this.drawWires();
    this.refreshHistory();
    if (!this.variables.hidden) this.renderVariables();
  }

  private positionCard(node: GraphNode, dx = 0, dy = 0) {
    const card = this.cards.get(node.id);
    if (!card) return;
    card.style.left = `${node.x + dx}px`;
    card.style.top = `${node.y + dy}px`;
  }

  private renderNode(node: GraphNode, previous?: PreviewTarget) {
    const def = definition(node.kind);
    const variableSetter = node.kind === "variable" && (node.data.mode === "set" || isVariableSetter(this.graph, node));
    const variable = node.kind === "variable" ? variableFor(this.graph, node) : undefined;
    const variableName = variable?.name;
    const name = variableName ?? def.label;
    const label = node.kind === "variable" && node.data.mode !== "get" ? `Set ${name}` : name;
    const card = element("article", "nd-node");
    card.dataset.nodeId = node.id;
    card.dataset.kind = node.kind;
    card.dataset.category = def.category;
    card.classList.toggle("is-selected", this.selected.has(node.id));
    const zIndex = this.nodeZIndices.get(node.id);
    if (zIndex !== undefined) card.style.zIndex = String(zIndex);
    card.style.left = `${node.x}px`;
    card.style.top = `${node.y}px`;
    if (isCablePoint(node) || node.kind === "convert") {
      const input = inputsFor(this.graph, node)[0];
      const output = outputType(this.graph, node);
      const converter = node.kind === "convert";
      const wiredInput = input && inputType(this.graph, node, input.id);
      const conversion = converter && wiredInput && output ? modeFor(node) : undefined;
      card.classList.add("nd-cable-point");
      const type = cableType(node);
      if (type) card.dataset.type = type;
      const handle = button("", () => {}, "nd-cable-handle");
      const loose = node.kind === "cableEnd";
      if (converter) {
        const icon = phosphorIcon("bandaids");
        if (wiredInput) handle.dataset.type = wiredInput;
        if (output) icon.dataset.type = output;
        handle.append(icon);
      }
      const name = conversion?.label ?? (loose ? `Loose ${node.data.side === "source" ? "output" : "input"} end`
        : converter && wiredInput ? `${input.label} Conversion` : converter && output ? `Conversion to ${typeLabels[output]}` : def.label);
      handle.setAttribute("aria-label", name);
      handle.dataset.tooltip = [name, conversion?.help, converter && expressionPresentation(node.kind, conversion)?.help,
        loose ? "Drag to move or reconnect" : "Drag to move"].filter(Boolean).join("\n");
      handle.addEventListener("focus", () => this.selectNode(node.id));
      handle.addEventListener("pointerdown", event => this.startNodeMove(event, node.id));
      card.append(handle);
      if (!loose && input) card.append(this.port(node, wiredInput, { input: input.id }));
      if (!loose && (converter || output)) card.append(this.port(node, output, {}));
      card.addEventListener("contextmenu", event => {
        event.preventDefault();
        this.openActions(node.id, this.local(event.clientX, event.clientY));
      });
      this.world.append(card);
      this.cards.set(node.id, card);
      return;
    }
    const header = element("header", "nd-node-head");
    const hasSourcePicker = node.kind === "media" || node.kind === "texture";
    const entries = hasSourcePicker ? getAllEntries() : [];
    const activeMode = modeFor(node);
    const expression = expressionPresentation(node.kind, activeMode);
    const openCrossfade = node.kind === "mixAB" && !this.graph.edges.some(edge => edge.from === node.id ||
      (edge.to === node.id && (edge.input === "a" || edge.input === "b")));
    const { entry, summary } = referenceForNode(node.kind, activeMode);
    const title = entry
      ? button(label, event => {
        if (!event.shiftKey || event.detail === 0) this.options.openReference(entry);
      }, "nd-node-title")
      : element("span", "nd-node-title", label);
    if (variableName && variableName.length > 3) {
      title.classList.add("nd-variable-title");
      title.replaceChildren(element("span", "nd-variable-title-start", label.slice(0, -3)), element("span", "nd-variable-title-end", label.slice(-3)));
    }
    if (entry) title.setAttribute("aria-label", `${label} reference`);
    title.dataset.tooltip = [activeMode ? `${label} · ${activeMode.label}` : label, summary, expression?.help,
      entry && "Open Reference"].filter(Boolean).join("\n");
    header.append(title);
    header.addEventListener("pointerdown", event => this.startNodeMove(event, node.id));
    const type = previewType(this.graph, node);
    if (type) {
      const open = this.view.previews.includes(node.id);
      const toggle = iconButton(open ? "caret-down" : "caret-right", `Preview ${label}`, () => {
        this.view.previews = open ? this.view.previews.filter(id => id !== node.id) : [...this.view.previews, node.id];
        this.save();
        this.render();
        this.cards.get(node.id)?.querySelector<HTMLButtonElement>(".nd-preview-toggle")?.focus();
      }, "nd-preview-toggle");
      toggle.setAttribute("aria-expanded", String(open));
      header.append(toggle);
    }
    card.append(header);
    const body = element("div", "nd-node-body");
    const video = node.kind === "video";
    let playbackPicker: HTMLElement | undefined;
    if (def.modes && (!video || listInputCount(node) > 1)) {
      const choices: SelectChoice[] = def.modes.map(item => {
        const expression = expressionPresentation(node.kind, item);
        const description = [referenceForNode(node.kind, item).summary, expression?.help].filter(Boolean).join("\n");
        return [item.id, item.label, description, undefined,
          node.kind === "constant" ? item.inputs?.[0]?.type : expression?.type ?? item.output];
      });
      const mode = this.choiceField(node, "mode", choices, activeMode?.id ?? "", video ? "Video playback" : "Mode", value => {
        this.setData(node, "mode", value);
        const setting = video ? ".nd-video-controls" : ".nd-node-mode";
        this.cards.get(node.id)?.querySelector<HTMLElement>(`${setting} .nd-choice-trigger`)?.focus();
      }, !video);
      if (video) playbackPicker = mode;
      else {
        const setting = element("div", "nd-node-mode", "Mode");
        setting.append(mode);
        body.append(setting);
      }
    }
    if (hasSourcePicker) {
      const picker = nodeChoiceField([], "", def.label, (value: string) => {
        const texture = node.kind === "texture" ? catalogTexture(value) : undefined;
        this.setData(node, "media", texture ? useCatalogTexture(texture).id : value);
        this.cards.get(node.id)?.querySelector<HTMLElement>(".nd-choice-trigger")?.focus();
      }, value => this.previewData(node.id, "media", value));
      this.sourcePickers.set(node.id, picker);
      body.append(picker.field);
      body.append(element("small", "nd-node-error", `${def.label} unavailable`));
    }
    if (node.kind === "fft") {
      const band = fftBands.find(band => band === node.data.band) ?? "bass";
      body.append(this.choiceField(node, "band", fftBandChoices,
        band, "FFT band", value => this.setData(node, "band", value)));
    }
    if (node.kind === "variable") {
      const choices = this.graph.variables.filter(variable => !variableSetter || !this.graph.nodes.some(other =>
        other !== node && other.data.variable === variable.id && isVariableSetter(this.graph, other)));
      const options: SelectChoice[] = choices.map(item => [item.id, item.name, typeLabels[item.type], undefined, item.type]);
      body.append(this.choiceField(node, "variable", [["", "Choose variable…"], ...options], String(node.data.variable ?? ""),
        "Variable", value => this.setData(node, "variable", value), true));
    }
    if (node.kind === "createVariable") body.append(this.makeVariableForm(node));
    const outputRows = document.createDocumentFragment();
    const outputs = node.kind === "createVariable" ? [] : outputsFor(this.graph, node);
    const shownOutputs = openCrossfade || (!outputs.length && node.kind === "expression")
      ? [{ id: undefined, type: expression?.type, label: "Value" }] : outputs;
    for (const output of shownOutputs) {
      const row = element("div", "nd-port-row nd-port-out");
      if (output.type) row.dataset.type = output.type;
      const label = output.label ?? (output.type && (isRenderable(output.type) || output.type === "color") ? typeLabels[output.type] : "Value");
      row.append(element("span", "", label));
      row.append(this.port(node, output.type, { output: output.id }, output.label));
      outputRows.append(row);
    }
    if (!video) body.append(outputRows);
    if (node.kind === "time") {
      const rate = element("label", "nd-port-row", "Global Rate");
      rate.append(this.makeTimeRateField());
      body.append(rate);
    }
    const inputs = node.kind === "createVariable" ? [] : inputsFor(this.graph, node);
    const trimMode = node.kind === "videoTrim" && (activeMode?.id === "range" || activeMode?.id === "duration") ? activeMode.id : undefined;
    const trimLimit = trimMode === "duration" ? "duration" : "end";
    const trimFields: Partial<Record<VideoTrimInput, HTMLInputElement>> = {};
    const trimValue = (input: VideoTrimInput, source = node) => {
      const literal = source.data[input];
      return typeof literal === "number" && Number.isFinite(literal) ? clampUnit(literal)
        : Number(inputs.find(socket => socket.id === input)?.default ?? 0);
    };
    const trimText = (value: number) => String(Number((trimMode === "range" ? value * 100 : value).toFixed(2)));
    const timeline = trimMode && videoTrimTimeline(trimMode, trimValue("begin"), trimValue(trimLimit), {
      begin: hasConnectedInput(this.graph, node.id, "begin"),
      limit: hasConnectedInput(this.graph, node.id, trimLimit),
    }, (input, value, commit, position) => {
      const field = trimFields[input];
      if (field) field.value = trimText(value);
      if (commit) this.editLiteral(node.id, input, value, true);
      if (position !== undefined) this.showTrimFrame(node.id, input === "begin" ? "begin" : "end", position);
      else if (this.trimPreview?.frame.id === node.id) this.clearTrimPreview();
    }, (start, move, finish) => this.track(start, move, finish));
    const colorPattern = node.kind === "color" && activeMode?.id === "pattern";
    let ramp: ReturnType<typeof gradientField> | undefined;
    if (node.kind === "colorRamp") {
      card.classList.add("nd-gradient-node");
      const colors = new Map(inputs.flatMap(socket => {
        if (socket.type !== "color" || !isColorValue(socket.default)) return [];
        const color = node.data[socket.id];
        return [[socket.id, isColorValue(color) ? color : socket.default] as const];
      }));
      ramp = gradientField(rampStops(node), colors, rampInterpolation(node), (stops, active, added) => {
        const current = this.graph.nodes.find(item => item.id === node.id);
        if (!current) return;
        const data: GraphNode["data"] = { ...current.data, stops };
        const removed = rampStops(current).find(stop => !stops.some(next => next.id === stop.id));
        if (removed) delete data[removed.id];
        if (added) data[active] = added;
        this.change({
          ...this.graph,
          nodes: this.graph.nodes.map(item => item === current ? { ...item, data } : item),
          edges: removed ? this.graph.edges.filter(edge => edge.to !== node.id || edge.input !== removed.id) : this.graph.edges,
        });
        this.cards.get(node.id)?.querySelector<HTMLButtonElement>(`[data-ramp-stop="${active}"]`)?.focus();
      }, value => this.editLiteral(node.id, "interpolation", value, true), value => this.previewData(node.id, "interpolation", value));
      body.append(ramp.field);
      const wired = new Set([...colors.keys()].filter(input => hasConnectedInput(this.graph, node.id, input)));
      if (wired.size) {
        const status = element("span", "nd-preview-status");
        ramp.field.append(status);
        const showRamp = ramp.showGradient;
        this.previews.push({ id: node.id, element: ramp.field, status, samples: [], showRamp: value => showRamp(wired, value) });
      }
    }
    for (const [index, socket] of inputs.entries()) {
      const fontAxis = node.kind === "fontAxis" && socket.id === "tag";
      const fontFamily = node.kind === "textStyle" && socket.id === "family";
      const row = element(fontAxis || fontFamily || socket.type === "color" ? "div" : "label", "nd-port-row");
      const shownType = node.kind === "expression" || node.kind === "mixAB"
        ? expressionInputType(this.graph, node, socket.id) ?? (socket.acceptedTypes ? undefined : socket.type)
        : socket.type;
      if (shownType) row.dataset.type = shownType;
      const connected = hasConnectedInput(this.graph, node.id, socket.id);
      const trimInput = timeline && (socket.id === "begin" || socket.id === trimLimit) ? socket.id : undefined;
      const trimBoundary = !connected && trimMode === "range" && trimInput !== "duration" ? trimInput : undefined;
      const label = trimBoundary === "begin" ? "From Start (%)" : trimBoundary === "end" ? "End (%)" : socket.label;
      row.classList.toggle("nd-connected", connected);
      if (!connected && node.kind !== "variable" && !socket.optional && socket.default === undefined) row.classList.add("nd-required");
      row.append(this.port(node, shownType, { input: socket.id }), element("span", "", label));
      if (trimMode && socket.id === "image" && connected) {
        const status = element("span", "nd-video-status nd-trim-source-duration");
        status.dataset.tooltip = "Source video duration";
        row.append(status);
        this.previews.push({ id: node.id, element: row, status, samples: [], sourceDuration: true });
      }
      if (colorPattern && socket.id === "pattern") {
        body.append(row);
        continue;
      }
      if (video) {
        if (!connected) this.renderVideoRow(node, socket.id, socket.label, row);
      } else if (!connected && socket.type === "color" && (socket.optional || socket.default !== undefined)) {
        const value = variable ? socket.default : node.data[socket.id] ?? socket.default;
        const color = isColorValue(value) ? value : typeof value === "string" ? colorFromCss(value) : undefined;
        const { field, setColor } = colorField(color, socket.label, value => {
          const saved = colorPattern ? this.graph.nodes.find(item => item.id === node.id)?.data.pattern : undefined;
          if (value && typeof saved === "string") {
            const token = colorPatternTokens(saved)[index];
            const hex = colorHex(value);
            this.editLiteral(node.id, "pattern", token ? saved.slice(0, token.start) + hex + saved.slice(token.end) : hex, true);
            return;
          }
          this.editLiteral(node.id, socket.id, value, true);
          if (value) ramp?.setColor(socket.id, value);
        }, { optional: socket.optional, isSet: value !== undefined, rgbOnly: socket.rgbOnly });
        row.append(field);
        if (variable) this.variableFields.set(node.id, value => { if (isColorValue(value)) setColor(value); });
      } else if (fontAxis && !connected) {
        row.append(this.fontAxisField(node, String(node.data.tag ?? socket.default)));
      } else if (fontFamily && !connected) {
        const value = String(node.data.family ?? "");
        const choices: SelectChoice[] = [["", "Inherit"], ...availableFonts.map(({ family }): SelectChoice => [family, family])];
        if (!choices.some(([family]) => family === value)) choices.push([value, value]);
        row.append(nodeChoiceField(choices, value, socket.label,
          family => this.editLiteral(node.id, socket.id, family || undefined, true)).field);
      } else if (!connected && node.kind === "keyButton" && socket.id === "key") {
        const field = element("input", "nd-field");
        const keys = element("datalist");
        keys.id = `nd-keys-${node.id}`;
        for (const key of ["Space", "Enter", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
          ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`)]) {
          const option = element("option");
          option.value = key;
          keys.append(option);
        }
        field.type = "text";
        field.value = String(node.data.key ?? socket.default);
        field.setAttribute("list", keys.id);
        field.setAttribute("aria-label", label);
        field.addEventListener("change", () => this.editLiteral(node.id, socket.id, field.value.trim(), true));
        row.append(field, keys);
      } else if (!connected && socket.choices) {
        const value = String(node.data[socket.id] ?? socket.default ?? "");
        const choices = socket.choices.map<SelectChoice>(choice => [choice, choice]);
        // Keep values saved before this socket offered a dropdown.
        if (!socket.choices.includes(value)) choices.push([value, value || "(empty)"]);
        row.append(this.choiceField(node, socket.id, choices, value, socket.label, selected => this.editLiteral(node.id, socket.id, selected, true)));
      } else if (!connected && (socket.type === "number" || socket.type === "boolean" || socket.type === "text") &&
          (socket.optional || socket.default !== undefined)) {
        const input = element("input", "nd-field");
        const frameOffset = node.kind === "previousFrame" && socket.id === "framesAgo";
        input.type = socket.type === "boolean" ? "checkbox" : socket.type === "number" ? "number" : "text";
        input.step = frameOffset ? "1" : "any";
        if (frameOffset) {
          input.min = "1";
          input.max = String(MAX_FRAME_HISTORY);
        }
        const unitValue = (value: number) => clampUnit(trimBoundary ? value / 100 : value);
        if (socket.unitInterval) {
          input.min = "0";
          input.max = trimBoundary ? "100" : "1";
          input.addEventListener("change", () => {
            if (input.validity.rangeUnderflow || input.validity.rangeOverflow) {
              const max = Number(input.max);
              input.value = String(Math.max(0, Math.min(max, input.valueAsNumber)));
            }
            if (trimInput && Number.isFinite(input.valueAsNumber)) input.value = trimText(unitValue(input.valueAsNumber));
          });
        }
        input.setAttribute("aria-label", label);
        const literal = variable ? socket.default : node.data[socket.id] ?? socket.default;
        const position = frameOffset ? normalizeFrameOffset(literal)
          : socket.unitInterval && typeof literal === "number" ? clampUnit(literal) : literal;
        input.value = trimInput && typeof position === "number" ? trimText(position) : String(position ?? "");
        if (trimInput) trimFields[trimInput] = input;
        if (socket.optional) {
          const usesUniformScale = node.kind === "scale" || (node.kind === "transform" && socket.id.startsWith("scale"));
          input.placeholder = usesUniformScale ? "Uniform" : node.kind === "grid" ? "Auto" : "—";
        }
        input.checked = literal === true;
        if (variable) this.variableFields.set(node.id, value => {
          if (input.type === "checkbox") input.checked = value === true;
          else input.value = String(value);
        });
        if (input.type !== "checkbox") bindInputSelection(input);
        let editing = false;
        if (trimBoundary) input.addEventListener("focus", () => this.showTrimFrame(node.id, trimBoundary));
        input.addEventListener("blur", () => {
          editing = false;
          if (variable && input.type === "number" && !Number.isFinite(input.valueAsNumber)) {
            input.value = String(variableValue(variableFor(this.graph, node) ?? variable));
          }
          if (frameOffset && Number.isFinite(input.valueAsNumber)) input.value = String(normalizeFrameOffset(input.valueAsNumber));
          if (trimBoundary && !input.classList.contains("nd-number-dragging")) this.clearTrimPreview();
        });
        input.addEventListener("input", () => {
          if (input.validity.badInput) return;
          const value = input.type === "checkbox" ? input.checked
            : socket.optional && input.value === "" ? undefined
            : input.type === "number" ? input.valueAsNumber : input.value;
          if (typeof value === "number" && !Number.isFinite(value)) return;
          const normalized = typeof value !== "number" ? value
            : frameOffset ? normalizeFrameOffset(value) : socket.unitInterval ? unitValue(value) : value;
          this.editLiteral(node.id, socket.id, normalized, !editing);
          if (timeline && trimInput && typeof normalized === "number") timeline.update(trimInput, normalized);
          editing = true;
        });
        if (input.type === "number") {
          let confirming = false;
          const confirm = (value: number) => {
            if (!Number.isFinite(value)) return;
            const normalized = frameOffset ? normalizeFrameOffset(value) : socket.unitInterval ? unitValue(value) : value;
            this.options.confirmNumber?.(node.id, socket.id, normalized, variable?.id);
          };
          input.addEventListener("change", () => { if (!confirming) confirm(input.valueAsNumber); });
          input.addEventListener("keydown", event => {
            if (event.key !== "Enter" || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
            event.preventDefault();
            confirming = true;
            confirm(input.valueAsNumber);
            input.blur();
            confirming = false;
          });
          bindNumberDrag(input, trimBoundary ? 1 : socket.dragStep, value => {
            this.editLiteral(node.id, socket.id, trimInput ? unitValue(value) : value, true);
            confirm(value);
            editing = false;
          }, (start, move, finish) => this.track(start, move, finish), timeline && trimInput ? value => {
            const position = value === undefined ? trimValue(trimInput, this.graph.nodes.find(item => item.id === node.id)) : unitValue(value);
            timeline.update(trimInput, position);
            if (trimBoundary) {
              if (value !== undefined) this.showTrimFrame(node.id, trimBoundary, position);
              else if (document.activeElement === input) this.showTrimFrame(node.id, trimBoundary);
              else if (this.trimPreview?.frame.id === node.id) this.clearTrimPreview();
            }
          } : undefined);
        }
        row.append(input);
      }
      if (fontAxis) body.prepend(row);
      else if (ramp && socket.id === "image") body.insertBefore(row, ramp.field);
      else body.append(row);
      if (node.kind === "index" && socket.id === listInputId("index", listInputCount(node) - 1)) {
        body.append(this.renderListControls(node));
      }
    }
    if (timeline) body.append(timeline.field);
    if (colorPattern && inputs[0]?.type === "color") body.append(this.renderListControls(node));
    if (node.kind === "sequence") body.append(this.renderListControls(node));
    if (video) {
      const controls = element("div", "nd-video-controls");
      controls.append(this.renderListControls(node));
      if (playbackPicker) controls.append(playbackPicker);
      body.append(outputRows, controls);
    }
    if (node.kind === "output") {
      const outputs = outputNodesInLayerOrder(this.graph);
      if (outputs.length > 1) {
        const order = outputs.findIndex(item => item.id === node.id);
        const { field } = nodeChoiceField(outputs.map((_, i) => [String(i), `Layer ${i + 1}`]),
          String(order), "Layer order", value => this.reorderOutput(node, Number(value)));
        body.append(field);
      }
      body.append(this.makeRunButton());
    }
    card.append(body);
    if (type && this.view.previews.includes(node.id)) {
      const preview = previous?.element.dataset.type === type ? previous : this.makePreview(node.id, type);
      card.append(preview.element);
      this.previews.push(preview);
    }
    card.addEventListener("contextmenu", event => {
      event.preventDefault();
      this.openActions(node.id, this.local(event.clientX, event.clientY));
    });
    this.world.append(card);
    this.cards.set(node.id, card);
    if (hasSourcePicker) this.updateMediaCard(card, node, entries);
    if (video) this.updateVideoRows(getAllEntries(), node.id);
  }

  private fontAxisField(node: GraphNode, tag: string) {
    const field = element("div", "nd-font-axis-field");
    const axis = fontAxisFor(tag);
    const customDescription = (value: string) => value ? `OpenType axis: ${value}` : "Enter an OpenType axis tag.";
    const choices: SelectChoice[] = [...fontAxisChoices, ["", "Custom tag…", customDescription(axis ? "" : tag)]];
    const picker = this.choiceField(node, "tag", choices, axis?.tag ?? "", "Font axis", value => {
      this.setData(node, "tag", value);
      this.cards.get(node.id)?.querySelector<HTMLElement>(value ? ".nd-font-axis-field .nd-choice-trigger" : ".nd-font-axis-field input")?.focus();
    }, true);
    field.append(picker);
    if (!axis) {
      const custom = element("input", "nd-field");
      custom.setAttribute("aria-label", "Custom axis tag");
      custom.placeholder = "Axis tag";
      custom.value = tag;
      bindInputSelection(custom);
      let editing = false;
      custom.addEventListener("blur", () => { editing = false; });
      custom.addEventListener("input", () => {
        const tag = custom.value.trim();
        this.editLiteral(node.id, "tag", tag, !editing);
        picker.querySelector<HTMLElement>(".nd-choice-trigger")!.dataset.tooltip = `Custom tag…\n${customDescription(tag)}`;
        editing = true;
      });
      field.append(custom);
    }
    return field;
  }

  private updateMediaCard(card: HTMLElement, node: GraphNode, entries: MediaEntry[]) {
    const texture = node.kind === "texture";
    const sources = texture ? entries.filter(isTexture) : entries;
    const media = sources.find(item => item.id === node.data.media);
    const picker = this.sourcePickers.get(node.id)!;
    if (texture) {
      this.updateTexturePicker(picker, sources, media);
    } else {
      const mediaTypes = { video: "Video", image: "Image", stream: "Live stream" };
      picker.setChoices([["", "Choose media…"], ...sources.map(({ id, name, type }): SelectChoice => [id, name, mediaTypes[type]])], media?.id ?? "");
    }
    card.querySelector(".nd-preview-toggle")?.setAttribute("aria-label", `Preview ${media?.name ?? definition(node.kind).label}`);
    card.querySelector<HTMLElement>(".nd-node-error")!.hidden = Boolean(media && !media.unavailable) ||
      (texture && (!node.data.media || node.data.media === VIDEO_TEST_CARD));
  }

  private updateTexturePicker(picker: ReturnType<typeof nodeChoiceField<string>>, entries: MediaEntry[], selected?: MediaEntry) {
    const registered = new Map<string, MediaEntry>();
    const local: MediaEntry[] = [];
    for (const entry of entries) {
      if (catalogTexture(entry.url) && !registered.has(entry.url)) registered.set(entry.url, entry);
      else local.push(entry);
    }
    const choices: SelectChoice[] = [[VIDEO_TEST_CARD, "Test Card"], ...local.map(({ id, name }): SelectChoice => [id, name, undefined, "My textures"])];
    for (const pack of getTexturePacks()) {
      for (const texture of pack.textures) {
        const name = registered.get(texture.url)?.name;
        choices.push([texture.url, name && name !== texture.name ? name : texture.label, undefined, pack.label]);
      }
    }
    picker.setChoices(choices, selected && registered.get(selected.url)?.id === selected.id ? selected.url : selected?.id ?? VIDEO_TEST_CARD);
  }

  private renderVideoRow(node: GraphNode, input: string, label: string, row: HTMLElement) {
    const picker = nodeChoiceField([], "", label, value => {
      this.setData(node, input, value);
      this.cards.get(node.id)?.querySelector<HTMLElement>(`[data-video-input="${input}"] .nd-choice-trigger`)?.focus();
    });
    const status = element("span", "nd-video-status");
    status.setAttribute("aria-live", "polite");
    const field = element("div", "nd-video-source");
    field.dataset.videoInput = input;
    field.append(picker.field, status);
    row.append(field);
    const rows = this.videoRows.get(node.id) ?? [];
    rows.push({ input, picker, status });
    this.videoRows.set(node.id, rows);
  }

  private updateVideoRows(entries?: MediaEntry[], id?: string) {
    const choices: SelectChoice[] | undefined = entries && [
      ["", "Choose video…"], ...entries.filter(entry => entry.type === "video").map(({ id, name }): SelectChoice => [id, name, "Video"]),
    ];
    const nodes = id ? this.graph.nodes.filter(node => node.id === id) : this.graph.nodes;
    for (const node of nodes) {
      for (const { input, picker, status } of this.videoRows.get(node.id) ?? []) {
        const selected = String(node.data[input] ?? "");
        if (choices) picker.setChoices(choices.some(([id]) => id === selected) ? choices : [...choices, [selected, selected]], selected);
        const unavailable = modeFor(node)?.id === "clipEnd" && videoDuration(selected) === "unavailable";
        const label = unavailable ? "Video unavailable" : "";
        status.hidden = !label;
        if (status.textContent !== label) status.textContent = label;
      }
      if (node.kind === "video") {
        const first = String(node.data[listInputId("video", 0)] ?? "");
        const name = entries?.find(entry => entry.id === first)?.name;
        if (entries) this.cards.get(node.id)?.querySelector(".nd-preview-toggle")?.setAttribute("aria-label", `Preview ${name ?? "Video"}`);
      }
    }
  }

  private renderListControls(node: GraphNode) {
    const kind = node.kind === "video" || node.kind === "color" || node.kind === "sequence" ? node.kind : "index";
    const noun = kind === "index" || kind === "sequence" ? "image" : kind;
    const count = (node: GraphNode) => kind === "color" ? inputsFor(this.graph, node).length : listInputCount(node);
    const controls = element("div", "nd-list-controls");
    const update = (delta: number) => {
      const current = this.graph.nodes.find(item => item.id === node.id);
      if (!current) return;
      const inputCount = count(current) + delta;
      if (inputCount < 1 || (delta > 0 && inputCount > MAX_LIST_INPUTS)) return;
      const input = listInputId(kind, inputCount);
      const data = { ...current.data, inputCount };
      if (kind === "color" && typeof current.data.pattern === "string") {
        const colors = inputsFor(this.graph, current).slice(0, inputCount);
        data.mode = "pattern";
        // Keep all remaining colors when shrinking a saved pattern that exceeds the row limit.
        if (inputCount > MAX_LIST_INPUTS) {
          data.pattern = colors.flatMap(socket => isColorValue(socket.default) ? [colorHex(socket.default)] : []).join(" ");
        } else {
          for (const { id, default: value } of colors) if (value !== undefined) data[id] ??= value;
          delete data.pattern;
        }
      }
      const removed = kind === "sequence" ? [input, sequenceCyclesId(inputCount)] : [input];
      if (delta < 0) for (const id of removed) delete data[id];
      this.change({ ...this.graph,
        nodes: this.graph.nodes.map(item => item === current ? { ...item, data } : item),
        edges: delta > 0 ? this.graph.edges : this.graph.edges.filter(edge => edge.to !== node.id || !removed.includes(edge.input)),
      });
      const keepRemoving = kind === "color" && delta < 0 && inputCount > 1;
      this.cards.get(node.id)?.querySelector<HTMLButtonElement>(keepRemoving ? ".nd-list-remove" : ".nd-list-add:not(:disabled), .nd-list-remove")?.focus();
    };
    const add = iconButton("plus", `Add ${noun}`, () => update(1), "nd-button nd-list-add");
    add.dataset.tooltip = `Add ${noun}`;
    const size = count(node);
    add.disabled = size >= MAX_LIST_INPUTS;
    controls.append(add);
    if (size > 1 || kind === "color") {
      const remove = iconButton("minus", `Remove last ${noun}`, () => update(-1), "nd-button nd-list-remove");
      remove.dataset.tooltip = `Remove last ${noun}`;
      remove.disabled = size <= 1;
      controls.append(remove);
    }
    return controls;
  }

  private makePreview(id: string, type: ValueType): PreviewTarget {
    const wrap = element("div", "nd-preview");
    wrap.dataset.type = type;
    const status = element("span", "nd-preview-status", "Loading…");
    const renderable = isRenderable(type);
    const canvas = renderable || type === "number" || type === "color" || type === "boolean" ? element("canvas", "nd-thumbnail") : undefined;
    if (canvas) {
      canvas.width = type === "color" ? 1 : 200;
      canvas.height = type === "color" ? 1 : renderable ? 112 : 36;
      wrap.append(canvas);
    }
    wrap.append(status);
    return { id, element: wrap, canvas, status, samples: [] };
  }

  private showTrimFrame(id: string, boundary: TrimFramePreview["boundary"], position?: number) {
    const card = this.cards.get(id);
    if (!card) return;
    if (this.trimPreview?.frame.id !== id) {
      this.clearChoicePreview();
      this.clearTrimPreview();
      const temporary = this.view.previews.includes(id) ? undefined : this.makePreview(id, "visual");
      if (temporary) card.append(temporary.element);
      this.trimPreview = { frame: { id, boundary, position }, temporary };
      this.selectNode(id);
    } else {
      this.trimPreview.frame = { id, boundary, position };
    }
  }

  private clearTrimPreview() {
    this.trimPreview?.temporary?.element.remove();
    this.trimPreview = undefined;
  }

  private port(node: GraphNode, type: ValueType | undefined, connection: Omit<Port, "node">, outputLabel?: string) {
    const { input, output } = connection;
    const port = { node: node.id, ...connection };
    const def = definition(node.kind);
    const socket = button("", () => {}, "nd-port");
    socket.dataset.port = node.id;
    if (type) socket.dataset.type = type;
    socket.dataset.input = input ?? "";
    if (output !== undefined) socket.dataset.output = output;
    const inputSocket = input ? inputsFor(this.graph, node).find(item => item.id === input) : undefined;
    const inputLabel = !type && node.kind === "convert" ? "Input" : inputSocket?.label;
    const label = input ? inputLabel ?? "Input" : outputLabel ?? "Output";
    const types = !type ? "Connect to choose a type" : inputSocket?.acceptsTextLayer ? "Image, Text or Color"
      : !input && isPixelOutput(this.graph, node, output) ? `${typeLabels[type]} per pixel` : typeLabels[type];
    const edges = this.edgesAt(port);
    if (input && edges.length) {
      const edge = edges[0];
      const source = this.graph.nodes.find(item => item.id === edge.from);
      const sourceType = source && outputType(this.graph, source, edge.output);
      if (sourceType && sourceType !== type) socket.style.setProperty("--nd-port-color", portColor(sourceType));
    }
    const connected = edges.length > 0;
    const expressionHelp = input && def.category === "Expressions" && node.kind !== "convert" && (node.kind !== "mixAB" || input !== "mix")
      ? expressionPresentation(node.kind, modeFor(node))?.help : undefined;
    socket.dataset.tooltip = [`${label} · ${types}`, expressionHelp, connected && "Alt-click to disconnect"].filter(Boolean).join("\n");
    const useInputLabel = node.kind === "variable" || node.kind === "createVariable" || node.kind === "junction" ||
      (node.kind === "colorRamp" && inputSocket?.type === "color");
    const inputName = input && !type ? "input" : useInputLabel ? inputSocket?.label : input;
    socket.setAttribute("aria-label", `${def.label} ${inputName ?? (outputLabel ? outputLabel + " output" : "output")} (${type ?? "unassigned"})`);
    socket.addEventListener("pointerdown", event => this.startWire(event, port));
    socket.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      this.openMenu(this.portPosition(port)!, port);
    });
    socket.addEventListener("contextmenu", event => {
      if (!input) return;
      event.stopPropagation();
      event.preventDefault();
      const [edge] = this.edgesAt(port);
      if (edge) this.removeEdge(edge);
    });
    return socket;
  }

  private choiceField(node: GraphNode, key: string, choices: SelectChoice[], value: string, label: string,
    onChange: (value: string) => void, updateSockets = false,
  ) {
    return nodeChoiceField(choices, value, label, onChange, value => this.previewData(node.id, key, value, updateSockets)).field;
  }

  private clearChoicePreview() {
    const preview = this.choicePreview;
    this.choicePreview = undefined;
    if (!preview?.original) return;
    preview.alternate?.element.remove();
    preview.original.element.hidden = false;
  }

  private previewData(id: string, key: string, value?: string, updateSockets = false) {
    this.clearChoicePreview();
    if (value === undefined) return;
    const node = this.graph.nodes.find(item => item.id === id);
    if (!node || node.data[key] === value) return;
    const graph = this.graphWithData(node, key, value);
    const next = updateSockets ? keepCompatibleEdges(graph) : graph;
    const candidate = next.nodes.find(item => item.id === id);
    if (!candidate) return;
    this.choicePreview = { graph: next, id };
    const original = this.previews.find(target => target.id === id && !target.showRamp && !target.sourceDuration);
    if (!original) return;
    const type = previewType(next, candidate);
    if (!type || type === original.element.dataset.type) return;
    const alternate = this.makePreview(id, type);
    original.element.after(alternate.element);
    original.element.hidden = true;
    Object.assign(this.choicePreview, { original, alternate });
  }

  private graphWithData(node: GraphNode, key: string, value: Literal) {
    const data = { ...node.data, [key]: value };
    if (node.kind === "fontAxis" && key === "tag") {
      const axis = fontAxisFor(value);
      if (typeof axis?.value === "number") data.value = axis.value;
    }
    return { ...this.graph, nodes: this.graph.nodes.map(item => item.id === node.id ? { ...item, data } : item) };
  }

  private setData(node: GraphNode, key: string, value: Literal) {
    const current = this.graph.nodes.find(item => item.id === node.id);
    if (!current || current.data[key] === value) return;
    this.change(keepCompatibleEdges(this.graphWithData(current, key, value)));
  }

  private editLiteral(id: string, key: string, value: Literal | undefined, first: boolean) {
    const current = this.graph.nodes.find(item => item.id === id);
    if (!current) return;
    const previous = this.graph;
    let next: Graph;
    if (current.kind === "variable" && key === "value") {
      const variable = variableFor(previous, current);
      if (!variable || current.data.mode === "get" || isVariableSetter(previous, current) ||
          !isVariableValue(variable.type, value) || variableValue(variable) === value) return;
      next = { ...previous, variables: previous.variables.map(item => item === variable ? { ...item, value } : item) };
      for (const node of next.nodes) {
        if (node !== current && node.kind === "variable" && node.data.variable === variable.id) this.variableFields.get(node.id)?.(value);
      }
    } else {
      if (current.data[key] === value) return;
      const data = { ...current.data };
      if (value === undefined) delete data[key];
      else data[key] = value;
      next = { ...previous, nodes: previous.nodes.map(item => item === current ? { ...item, data } : item) };
    }
    if (first) {
      this.past.push(previous);
      if (this.past.length > 75) this.past.shift();
      this.future.length = 0;
    }
    this.graph = next;
    const changed = typeof value === "number" && (current.kind === "expression" || current.kind === "constant") &&
      this.options.setMotionFactor(id, key, value);
    if (changed && this.contentGraph(previous) === this.applied) this.applied = this.graph;
    this.status.textContent = this.hasPendingChanges ? "Changes ready to run" : "Running";
    this.status.classList.remove("error");
    this.clearInputError();
    this.refreshHistory();
    this.save();
  }

  private reorderOutput(node: GraphNode, index: number) {
    const outputs = outputNodesInLayerOrder(this.graph);
    const [current] = outputs.splice(outputs.findIndex(item => item.id === node.id), 1);
    outputs.splice(index, 0, current);
    this.change({ ...this.graph, nodes: this.graph.nodes.map(item => item.kind === "output" ? outputs.pop()! : item) });
  }

  private local(x: number, y: number): Point {
    const rect = this.viewport.getBoundingClientRect();
    return { x: x - rect.left, y: y - rect.top };
  }

  private worldPoint(point: Point): Point {
    return { x: (point.x - this.view.x) / this.view.zoom, y: (point.y - this.view.y) / this.view.zoom };
  }

  private viewportPoint(point: Point): Point {
    return { x: point.x * this.view.zoom + this.view.x, y: point.y * this.view.zoom + this.view.y };
  }

  private transform(updateWires = true) {
    this.clearInputErrorOverlay();
    this.world.querySelector<HTMLElement>(".nd-choice-list:popover-open")?.hidePopover();
    this.showInsertion();
    const { x, y, zoom } = this.view;
    this.world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    this.viewport.style.backgroundPosition = `${x}px ${y}px`;
    this.viewport.style.backgroundSize = `${Math.max(10, 20 * zoom)}px ${Math.max(10, 20 * zoom)}px`;
    this.zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    if (updateWires) this.updateWirePositions();
    if (this.wireDrag?.menuAnchor) this.positionMenu();
  }

  private zoom(factor: number, at: Point) {
    const anchor = this.worldPoint(at);
    this.view.zoom = Math.max(MIN_GRAPH_ZOOM, Math.min(2.5, this.view.zoom * factor));
    this.view.x = at.x - anchor.x * this.view.zoom;
    this.view.y = at.y - anchor.y * this.view.zoom;
    this.transform();
  }

  private centerZoom(factor: number) {
    this.zoom(factor, { x: this.viewport.clientWidth / 2, y: this.viewport.clientHeight / 2 });
    this.save();
  }

  frameAll() {
    if (!this.graph.nodes.length) return;
    const left = Math.min(...this.graph.nodes.map(node => node.x));
    const top = Math.min(...this.graph.nodes.map(node => node.y));
    const right = Math.max(...this.graph.nodes.map(node => node.x + (this.cards.get(node.id)?.offsetWidth ?? 200)));
    const bottom = Math.max(...this.graph.nodes.map(node => node.y + (this.cards.get(node.id)?.offsetHeight ?? 100)));
    this.view.zoom = Math.max(MIN_GRAPH_ZOOM, Math.min(1, (this.viewport.clientWidth - 80) / (right - left), (this.viewport.clientHeight - 105) / (bottom - top)));
    this.view.x = (this.viewport.clientWidth - (right - left) * this.view.zoom) / 2 - left * this.view.zoom;
    this.view.y = (this.viewport.clientHeight - (bottom - top) * this.view.zoom) / 2 - top * this.view.zoom;
    this.transform();
    this.save();
  }

  private portPosition(port: Port, viewport = this.viewport.getBoundingClientRect()): Point | undefined {
    const selector = port.input ? `[data-input="${port.input}"]` : port.output
      ? `[data-output="${port.output}"]` : '[data-input=""]:not([data-output])';
    const card = this.cards.get(port.node);
    const socket = card?.querySelector<HTMLElement>(card.dataset.kind === "cableEnd" ? ".nd-cable-handle" : selector);
    if (!socket) return;
    const rect = socket.getBoundingClientRect();
    return { x: rect.left + rect.width / 2 - viewport.left, y: rect.top + rect.height / 2 - viewport.top };
  }

  private wireCurve(start: Point, end: Point) {
    const bend = Math.max(34, Math.abs(end.x - start.x) * 0.45);
    return `M${start.x},${start.y} C${start.x + bend},${start.y} ${end.x - bend},${end.y} ${end.x},${end.y}`;
  }

  private edgeCurve(edge: GraphEdge, viewport: DOMRect) {
    const from = this.portPosition({ node: edge.from, output: edge.output }, viewport);
    const to = this.portPosition({ node: edge.to, input: edge.input }, viewport);
    return from && to ? this.wireCurve(from, to) : undefined;
  }

  private updateWirePositions(moving?: ReadonlySet<string>) {
    if (!this.edgePaths.length && !this.wireDrag) return;
    const viewport = this.viewport.getBoundingClientRect();
    const updates = [];
    for (const wire of this.edgePaths) {
      const { edge } = wire;
      if (moving && !moving.has(edge.from) && !moving.has(edge.to)) continue;
      const curve = this.edgeCurve(edge, viewport);
      if (curve && curve !== wire.path.getAttribute("d")) updates.push({ wire, curve });
    }
    for (const { wire, curve } of updates) {
      wire.path.setAttribute("d", curve);
      wire.hit.setAttribute("d", curve);
      wire.insertHit.setAttribute("d", curve);
    }
    this.updateDragPaths(viewport);
  }

  private drawWires() {
    const viewport = this.viewport.getBoundingClientRect();
    const nodes = new Map(this.graph.nodes.map(node => [node.id, node]));
    const paths = document.createDocumentFragment();
    this.edgePaths = [];
    for (const edge of this.graph.edges) {
      const curve = this.edgeCurve(edge, viewport);
      const node = nodes.get(edge.from);
      if (!curve || !node) continue;
      const path = document.createElementNS(svgNamespace, "path");
      path.setAttribute("d", curve);
      const type = outputType(this.graph, node, edge.output);
      if (type) path.dataset.type = type;
      const hit = path.cloneNode() as SVGPathElement;
      hit.classList.add("nd-wire-hit");
      const insertHit = path.cloneNode() as SVGPathElement;
      insertHit.classList.add("nd-wire-insert-hit");
      path.classList.toggle("nd-wire-selected", edge === this.selectedEdge);
      hit.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.stopPropagation();
        this.viewport.focus();
        this.selectNodes();
        if (event.altKey) {
          event.preventDefault();
          this.removeEdge(edge);
          return;
        }
        this.selectedEdge = edge;
        path.classList.add("nd-wire-selected");
      });
      hit.addEventListener("dblclick", event => {
        event.preventDefault();
        event.stopPropagation();
        if (event.button !== 0 || this.cancelDrag || !this.graph.edges.includes(edge)) return;
        this.closeMenu();
        const point = this.worldPoint(this.local(event.clientX, event.clientY));
        const type = outputType(this.graph, node, edge.output);
        if (!type) return;
        const junction = makeNode("junction", point.x, point.y, { type });
        const edges = this.graph.edges.flatMap(item => item === edge ? [
          { from: edge.from, output: edge.output, to: junction.id, input: cableInput },
          { ...edge, from: junction.id, output: undefined },
        ] : [item]);
        this.selectNode(junction.id);
        this.change({ ...this.graph, nodes: [...this.graph.nodes, junction], edges });
      });
      hit.addEventListener("contextmenu", event => {
        event.preventDefault(); event.stopPropagation();
        const pos = this.local(event.clientX, event.clientY);
        this.showMenu(pos, [
          button("Add Node", () => this.openMenu(pos, { node: edge.from, output: edge.output }, undefined, [edge]), "nd-menu-item"),
          button("Disconnect", () => { this.closeMenu(); this.removeEdge(edge); }, "nd-menu-item"),
        ]);
      });
      paths.append(path, hit, insertHit);
      this.edgePaths.push({ edge, path, hit, insertHit });
    }
    this.wires.replaceChildren(paths);
    this.syncWireDrag();
  }

  private syncWireDrag() {
    for (const { edge, path } of this.edgePaths) {
      path.classList.toggle("nd-wire-muted", this.wireDrag?.detached.includes(edge) ?? false);
      path.classList.toggle("nd-wire-inserting", edge === this.insertion?.edge || edge === this.wireDrag?.insertEdge);
    }
    for (const path of this.dragPaths) path.remove();
    this.dragPaths = this.wireDrag?.ports.map(port => {
      const node = this.graph.nodes.find(item => item.id === port.node);
      const type = node && (port.input ? inputType(this.graph, node, port.input) : outputType(this.graph, node, port.output));
      const path = document.createElementNS(svgNamespace, "path");
      if (type) path.dataset.type = type;
      path.classList.add("nd-wire-drag");
      return path;
    }) ?? [];
    this.updateDragPaths();
    this.wires.append(...this.dragPaths);
  }

  private updateDragPaths(viewport?: DOMRect) {
    if (!this.wireDrag) return;
    const { ports, point, menuAnchor } = this.wireDrag;
    const end = menuAnchor ? this.viewportPoint(menuAnchor) : point;
    const curves = ports.map(port => {
      const fixed = this.portPosition(port, viewport);
      return fixed ? (port.input ? this.wireCurve(end, fixed) : this.wireCurve(fixed, end)) : "";
    });
    this.dragPaths.forEach((path, i) => path.setAttribute("d", curves[i]));
  }

  private clearWireDrag() {
    this.wireDrag = undefined;
    this.syncWireDrag();
  }

  private selectNodes(ids: Iterable<string> = []) {
    this.showInsertion();
    const next = new Set(ids);
    for (const id of this.selected) if (!next.has(id)) this.cards.get(id)?.classList.remove("is-selected");
    for (const id of next) if (!this.selected.has(id)) this.cards.get(id)?.classList.add("is-selected");
    this.selected = next;
    if (next.size === 1) this.lastSelectedNodeId = next.values().next().value;
    if (this.selectedEdge) {
      this.edgePaths.find(item => item.edge === this.selectedEdge)?.path.classList.remove("nd-wire-selected");
      this.selectedEdge = undefined;
    }
  }

  private get singleSelectedNode() {
    if (this.selected.size !== 1) return;
    const [id] = this.selected;
    return this.graph.nodes.find(node => node.id === id);
  }

  private selectNode(id: string, keepSelection = false) {
    if (!keepSelection || !this.selected.has(id)) this.selectNodes([id]);
    const zIndex = ++this.lastNodeZIndex;
    this.nodeZIndices.set(id, zIndex);
    const card = this.cards.get(id);
    if (card) card.style.zIndex = String(zIndex);
  }

  private copySelectedNodes() {
    const nodes = this.graph.nodes.filter(node => this.selected.has(node.id));
    if (!nodes.length) return false;
    const edges = this.graph.edges.filter(edge => this.selected.has(edge.from) && this.selected.has(edge.to));
    const references = new Set(nodes.filter(node => node.kind === "variable").map(node => node.data.variable));
    const variables = this.graph.variables.filter(variable => references.has(variable.id));
    const graph = keepCompatibleEdges({ nodes, edges, variables });
    if (!graph.nodes.length) return false;
    this.clipboard = { graph, offset: 0 };
    return true;
  }

  private pasteNodes() {
    if (!this.clipboard) return;
    const { graph } = this.clipboard;
    this.clipboard.offset += pastedNodeOffset;
    const { offset } = this.clipboard;
    const nodes = graph.nodes.map(node => makeNode(node.kind, node.x + offset, node.y + offset, { ...node.data }));
    const ids = new Map(graph.nodes.map((node, index) => [node.id, nodes[index].id]));
    const edges = graph.edges.map(edge => ({ ...edge, from: ids.get(edge.from)!, to: ids.get(edge.to)! }));

    // A pasted Set with its input needs its own variable. A Get by itself can still read the original.
    const setters = new Set(graph.nodes.filter(node => isVariableSetter(graph, node)).map(node => node.data.variable));
    const variables = [...this.graph.variables];
    const names = new Set(variables.map(variable => variable.name));
    const variableIds = new Map<string, string>();
    for (const variable of graph.variables) {
      if (!setters.has(variable.id) && variables.some(item => item.id === variable.id && item.type === variable.type)) continue;
      let name = variable.name;
      for (let suffix = 2; names.has(name); suffix++) name = `${variable.name} ${suffix}`;
      const id = crypto.randomUUID();
      names.add(name);
      variables.push({ ...variable, id, name });
      variableIds.set(variable.id, id);
    }
    for (const node of nodes) {
      if (node.kind === "variable" && typeof node.data.variable === "string") {
        node.data.variable = variableIds.get(node.data.variable) ?? node.data.variable;
      }
      if (node.kind === "createVariable" && typeof node.data.targetNode === "string") {
        const target = ids.get(node.data.targetNode);
        if (target) node.data.targetNode = target;
        else {
          delete node.data.targetNode;
          delete node.data.targetInput;
        }
      }
    }

    this.selectNodes(ids.values());
    for (const node of nodes) this.selectNode(node.id, true);
    this.change({
      ...this.graph,
      nodes: [...this.graph.nodes, ...nodes],
      edges: edges.length ? [...this.graph.edges, ...edges] : this.graph.edges,
      variables: variableIds.size ? variables : this.graph.variables,
    });
    this.viewport.focus();
  }

  private alignSelectedNodes() {
    const nodes = this.graph.nodes.filter(node => this.selected.has(node.id)).sort((a, b) => a.x - b.x || a.y - b.y);
    if (nodes.length < 2) return;
    const { x: start, y } = nodes[0];
    const moved = new Map<string, GraphNode>();
    let nextX = start;
    for (const node of nodes) {
      const x = Math.max(node.x, nextX);
      const width = this.cards.get(node.id)?.offsetWidth ?? 0;
      nextX = x + width + alignedNodeGap;
      if (node.x !== x || node.y !== y) moved.set(node.id, { ...node, x, y });
    }
    if (!moved.size) return;
    this.viewport.focus();
    this.change({ ...this.graph, nodes: this.graph.nodes.map(node => moved.get(node.id) ?? node) }, true);
  }

  private layoutGraphNodes() {
    const bounds = new Map<string, LayoutCard>();
    for (const { id, x, y } of this.graph.nodes) {
      const card = this.cards.get(id);
      if (!card || !card.offsetWidth || !card.offsetHeight) continue;
      const { offsetWidth: width, offsetHeight: height } = card;
      const centered = card.classList.contains("nd-cable-point");
      bounds.set(id, { id, x: x - (centered ? width / 2 : 0), y: y - (centered ? height / 2 : 0), width, height });
    }
    if (bounds.size < 2) return;

    const viewport = this.viewport.getBoundingClientRect();
    const socketY = (port: Port) => {
      const position = this.portPosition(port, viewport);
      const card = bounds.get(port.node);
      if (position && card) return Math.round((this.worldPoint(position).y - card.y) * 8) / 8;
    };
    const cables = this.graph.edges.map(edge => ({
      from: edge.from, to: edge.to,
      outputY: socketY({ node: edge.from, output: edge.output }),
      inputY: socketY({ node: edge.to, input: edge.input }),
    }));
    const positions = layoutNodes([...bounds.values()], cables, this.selected, alignedNodeGap);
    const nodes = this.graph.nodes.map(node => {
      const next = positions.get(node.id);
      const before = bounds.get(node.id);
      if (!next || !before || (next.x === before.x && next.y === before.y)) return node;
      return { ...node, x: node.x + (next.x - before.x), y: node.y + (next.y - before.y) };
    });
    if (nodes.every((node, index) => node === this.graph.nodes[index])) return;
    this.showInsertion();
    this.viewport.focus();
    this.change({ ...this.graph, nodes }, true);
  }

  private track(start: PointerEvent, move: (event: PointerEvent) => void, finish: (event?: PointerEvent) => void) {
    this.cancelDrag?.();
    this.cancelDrag = trackPointerDrag(start, move, event => {
      this.cancelDrag = undefined;
      finish(event);
    });
  }

  private trackGraphDrag(start: PointerEvent, move: (event: PointerEvent) => void, finish: (event?: PointerEvent) => void) {
    let frame: number | undefined;
    let latest: PointerEvent;
    this.track(start, event => {
      latest = event;
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        move(latest);
      });
    }, event => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      this.movingGraph = false;
      finish(event);
    });
    this.movingGraph = true;
  }

  private startCanvasGesture(event: PointerEvent) {
    if (!event.isPrimary || (event.button !== 0 && event.button !== 1)) return;
    if (event.button === 0 && (event.target as Element).closest(".nd-node, .nd-wire-hit, .nd-menu, .nd-variables, .nd-navigation")) return;
    event.preventDefault();
    this.cancelDrag?.();
    this.viewport.focus();
    this.closeMenu();
    this.setVariablesOpen(false);
    this.showInsertion();
    if (event.button === 1 || event.pointerType === "touch") {
      if (event.pointerType === "touch") this.selectNodes();
      this.startPan(event);
    } else {
      this.startBoxSelection(event);
    }
  }

  private startPan(event: PointerEvent) {
    const origin = { x: this.view.x, y: this.view.y };
    const update = (move: PointerEvent) => {
      this.view.x = origin.x + move.clientX - event.clientX;
      this.view.y = origin.y + move.clientY - event.clientY;
      this.transform();
    };
    this.trackGraphDrag(event, update, end => {
      if (end) update(end);
      else { Object.assign(this.view, origin); this.transform(); }
      this.save();
    });
  }

  private startBoxSelection(event: PointerEvent) {
    const start = this.local(event.clientX, event.clientY);
    const previous = this.selected;
    const previousEdge = this.selectedEdge;
    let dragged = false;
    const update = (move: PointerEvent) => {
      dragged ||= Math.hypot(move.clientX - event.clientX, move.clientY - event.clientY) > 4;
      if (!dragged) return;
      const viewport = this.viewport.getBoundingClientRect();
      const x = Math.max(0, Math.min(move.clientX - viewport.left, viewport.width));
      const y = Math.max(0, Math.min(move.clientY - viewport.top, viewport.height));
      const left = Math.min(start.x, x), right = Math.max(start.x, x);
      const top = Math.min(start.y, y), bottom = Math.max(start.y, y);
      const ids: string[] = [];
      for (const [id, card] of this.cards) {
        const bounds = card.getBoundingClientRect();
        if (bounds.right > viewport.left + left && bounds.left < viewport.left + right &&
            bounds.bottom > viewport.top + top && bounds.top < viewport.top + bottom) ids.push(id);
      }
      Object.assign(this.selectionBox.style, {
        left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px`,
      });
      this.selectionBox.hidden = false;
      this.selectNodes(ids);
    };
    this.trackGraphDrag(event, update, end => {
      if (end) {
        update(end);
        if (!dragged) this.selectNodes();
      } else if (dragged) {
        this.selectNodes([...previous].filter(id => this.cards.has(id)));
        if (previousEdge && this.graph.edges.includes(previousEdge)) {
          this.selectedEdge = previousEdge;
          this.edgePaths.find(item => item.edge === previousEdge)?.path.classList.add("nd-wire-selected");
        }
      }
      this.selectionBox.hidden = true;
    });
  }

  private startNodeMove(event: PointerEvent, id: string) {
    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest(".nd-preview-toggle")) return;
    event.preventDefault();
    this.cancelDrag?.();
    this.viewport.focus();
    this.closeMenu();
    const node = this.graph.nodes.find(item => item.id === id);
    const card = this.cards.get(id);
    if (!node || !card) return;
    if (event.shiftKey) {
      const next = new Set(this.selected);
      if (!next.delete(id)) next.add(id);
      this.selectNodes(next);
      if (next.has(id)) this.selectNode(id, true);
      return;
    }
    this.selectNode(id, true);
    const moving = this.selected;
    const nodes = this.graph.nodes.filter(item => moving.has(item.id));
    const looseEnd = node.kind === "cableEnd" && nodes.length === 1;
    const reconnect = (port: Port) => this.reconnectCableEnd(node, port);
    let dx = 0, dy = 0;
    let moved = false;
    const moveNode = (move: PointerEvent) => {
      const pixelsX = move.clientX - event.clientX;
      const pixelsY = move.clientY - event.clientY;
      if (!moved) {
        if (Math.hypot(pixelsX, pixelsY) <= 4) return;
        moved = true;
        if (looseEnd) this.highlight(port => Boolean(reconnect(port)));
      }
      dx = pixelsX / this.view.zoom;
      dy = pixelsY / this.view.zoom;
      for (const item of nodes) this.positionCard(item, dx, dy);
      this.updateWirePositions(moving);
      const insertion = nodes.length === 1 && !isCablePoint(node) ? this.insertionAtCard(node, card) : undefined;
      this.showInsertion(insertion, insertion?.point, true);
    };
    this.trackGraphDrag(event, moveNode, end => {
      if (end) moveNode(end);
      const insertion = this.insertion;
      this.showInsertion();
      if (looseEnd) this.highlight(() => false);
      if (!moved) return;
      if (!end || (dx === 0 && dy === 0)) {
        for (const item of nodes) this.positionCard(item);
        this.updateWirePositions(moving);
        return;
      }
      if (looseEnd) {
        const under = document.elementsFromPoint(end.clientX, end.clientY).find(item => !card.contains(item)) ?? null;
        const target = this.dropPortAt(end.clientX, end.clientY, under, port => Boolean(reconnect(port)), card);
        const next = target && reconnect(target);
        if (next) { this.change(next); return; }
      }
      const next = insertion ? insertNodeOnEdge(this.graph, node, insertion.edge, insertion.input, insertion.output)?.graph ?? this.graph : this.graph;
      const placement = next !== this.graph ? { node: id } : undefined;
      this.change({ ...next, nodes: next.nodes.map(item => moving.has(item.id) ? { ...item, x: item.x + dx, y: item.y + dy } : item) },
        next === this.graph, true, placement);
    });
  }

  private insertionAtCard(node: GraphNode, card: HTMLElement) {
    if (!this.edgePaths.length || node.kind === "convert") return;
    const anchors: { element: HTMLElement; port?: Port }[] = [{ element: card }];
    for (const socket of card.querySelectorAll<HTMLElement>("[data-port]")) {
      anchors.push({ element: socket, port: this.portFrom(socket) });
    }
    let nearby: (Insertion & { point: Point }) | undefined;
    for (const { element, port } of anchors) {
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const under = document.elementsFromPoint(x, y).find(item => !card.contains(item));
      const point = this.local(x, y);
      const insertion = this.insertionAt(node, point, under, port);
      if (!insertion) continue;
      const proposal = { ...insertion, point };
      if (!insertion.padded) return proposal;
      nearby ??= proposal;
    }
    return nearby;
  }

  private insertionAt(node: GraphNode, point: Point, under?: Element, movingPort?: Port, graph = this.graph): Insertion | undefined {
    if (isCablePoint(node) || node.kind === "convert" || !under || !this.viewport.contains(under) || under.closest(".nd-navigation,.nd-menu,.nd-variables")) return;
    const resolve = (edge: GraphEdge): Insertion | undefined => {
      const output = movingPort && !movingPort.input ? movingPort.output ?? "" : undefined;
      const result = insertNodeOnEdge(graph, node, edge, movingPort?.input, output);
      if (result && (!movingPort || movingPort.input || result.spliced)) {
        return { edge, spliced: result.spliced, input: movingPort?.input, output };
      }
    };
    const row = under.closest(".nd-port-row");
    const port = this.portFrom(row?.querySelector(".nd-port") ?? under);
    if (port) {
      const edges = this.edgesAt(port);
      for (const { edge } of this.edgePaths) {
        if (!edges.includes(edge)) continue;
        const insertion = resolve(edge);
        if (insertion) return { ...insertion, atPort: true, padded: !under.closest(".nd-port") };
      }
      return;
    }
    if (under.closest(".nd-node")) return;
    const location = new DOMPoint(point.x, point.y);
    for (const area of ["hit", "insertHit"] as const) {
      for (const candidate of this.edgePaths) {
        if (!candidate[area].isPointInStroke(location)) continue;
        const insertion = resolve(candidate.edge);
        if (insertion) return { ...insertion, padded: area === "insertHit" };
      }
    }
  }

  private hoverInsertion(event: PointerEvent) {
    if (this.cancelDrag || !this.ghost.hidden || event.target === this.insertHint) return;
    const node = this.singleSelectedNode;
    const point = this.local(event.clientX, event.clientY);
    const insertion = node && event.buttons === 0 && event.pointerType !== "touch" && this.menu.hidden
      ? this.insertionAt(node, point, event.target as Element) : undefined;
    this.showInsertion(insertion, point);
  }

  private showInsertion(insertion?: Insertion, point?: Point, preview = false) {
    const previous = this.insertion;
    if (!insertion && !previous) return;
    if (insertion && point && previous?.edge === insertion.edge && previous.spliced === insertion.spliced && previous.atPort === insertion.atPort &&
        previous.input === insertion.input && previous.output === insertion.output &&
        !preview && !this.insertHint.disabled && Math.hypot(point.x - previous.point.x, point.y - previous.point.y) < 24) return;
    this.insertion = insertion && point ? { ...insertion, point } : undefined;
    if (previous) this.edgePaths.find(item => item.edge === previous.edge)?.path.classList.remove("nd-wire-inserting");
    this.insertHint.hidden = !this.insertion;
    if (!this.insertion) return;
    this.edgePaths.find(item => item.edge === this.insertion?.edge)?.path.classList.add("nd-wire-inserting");
    this.insertHint.textContent = this.insertion.spliced ? "Insert node here" : "Connect as branch";
    this.insertHint.disabled = preview;
    const width = this.insertHint.offsetWidth;
    const height = this.insertHint.offsetHeight;
    const anchor = this.insertion.point;
    this.insertHint.style.left = `${Math.max(4, Math.min(anchor.x - width / 2, this.viewport.clientWidth - width - 4))}px`;
    this.insertHint.style.top = `${anchor.y + height + 12 < this.viewport.clientHeight ? anchor.y + 8 : anchor.y - height - 8}px`;
  }

  private commitInsertion() {
    const insertion = this.insertion;
    const node = this.singleSelectedNode;
    if (!insertion || !node) return;
    const result = insertNodeOnEdge(this.graph, node, insertion.edge, insertion.input, insertion.output);
    if (!result) { this.showInsertion(); return; }
    this.change(result.graph, false, true, { node: node.id, point: this.worldPoint(insertion.point) });
    this.viewport.focus();
  }

  private placeInsertedNode({ node: id, point }: NodePlacement) {
    const node = this.graph.nodes.find(item => item.id === id);
    const card = this.cards.get(id);
    if (!node || !card) return;
    const viewport = this.viewport.getBoundingClientRect();
    const { left, top, width, height } = card.getBoundingClientRect();
    let x = left;
    let y = top;
    if (point) {
      const anchor = this.viewportPoint(point);
      const input = this.graph.edges.find(connection => connection.to === id)?.input;
      const socket = input && this.portPosition({ node: id, input }, viewport);
      x = viewport.left + anchor.x - width / 2;
      y += anchor.y - (socket ? socket.y : top - viewport.top + height / 2);
    }

    const gap = alignedNodeGap * this.view.zoom;
    const maxDistance = Math.max(width + gap, 2 * gap);
    // Keep nearby placements in view, allowing for cards already clipped at the requested position.
    const minX = Math.max(x - maxDistance, Math.min(x, viewport.left));
    const maxX = Math.min(x + maxDistance, Math.max(x, viewport.right - width));
    const minY = Math.max(y - maxDistance, Math.min(y, viewport.top));
    const maxY = Math.min(y + maxDistance, Math.max(y, viewport.bottom - height));
    const candidatesX = new Set([x]);
    const candidatesY = new Set([y]);
    const blocked: NodeBounds[] = [];
    for (const [other, element] of this.cards) {
      if (other === id) continue;
      const rect = element.getBoundingClientRect();
      // Express each obstacle as the positions where the new card's top left cannot land.
      const bounds = { left: rect.left - width - gap, right: rect.right + gap, top: rect.top - height - gap, bottom: rect.bottom + gap };
      if (bounds.left >= maxX || bounds.right <= minX || bounds.top >= maxY || bounds.bottom <= minY) continue;
      blocked.push(bounds);
      for (const value of [bounds.left, bounds.right]) if (value >= minX && value <= maxX) candidatesX.add(value);
      for (const value of [bounds.top, bounds.bottom]) if (value >= minY && value <= maxY) candidatesY.add(value);
    }

    // A closest free position is at the anchor or on an edge or corner of the blocked area.
    let best = { x, y };
    let nearest = Infinity;
    for (const candidateX of candidatesX) {
      const distanceX = (candidateX - x) ** 2;
      if (distanceX >= nearest) continue;
      for (const candidateY of candidatesY) {
        const distance = distanceX + (candidateY - y) ** 2;
        if (distance >= nearest || distance > maxDistance ** 2) continue;
        if (blocked.some(rect => candidateX > rect.left && candidateX < rect.right &&
            candidateY > rect.top && candidateY < rect.bottom)) continue;
        best = { x: candidateX, y: candidateY };
        nearest = distance;
      }
    }

    if (best.x === left && best.y === top) return;
    const moved = { ...node, x: node.x + (best.x - left) / this.view.zoom, y: node.y + (best.y - top) / this.view.zoom };
    this.graph = { ...this.graph, nodes: this.graph.nodes.map(item => item === node ? moved : item) };
    this.positionCard(moved);
  }

  private routedOutputEdges(port: Port) {
    const routes = new Map<GraphEdge, GraphEdge | undefined>();
    if (port.input) return routes;
    for (const edge of this.edgesAt(port)) routes.set(edge, undefined);
    for (const edge of routes.keys()) {
      const target = this.graph.nodes.find(node => node.id === edge.to);
      if (target?.kind !== "junction" && target?.kind !== "convert") continue;
      const outgoing = this.edgesAt({ node: target.id });
      // Searching upstream for a compatible socket must preserve other branches.
      const previous = outgoing.length === 1 ? edge : undefined;
      for (const wire of outgoing) if (!routes.has(wire)) routes.set(wire, previous);
    }
    return routes;
  }

  private outputEdgeAt(routes: ReadonlyMap<GraphEdge, GraphEdge | undefined>, point: Point, under: Element | null) {
    if (!routes.size || !under || !this.viewport.contains(under) || under.closest(".nd-node,.nd-navigation,.nd-menu,.nd-variables")) return;
    const location = new DOMPoint(point.x, point.y);
    for (const area of ["hit", "insertHit"] as const) {
      const wire = this.edgePaths.find(({ edge, [area]: path }) => routes.has(edge) && path.isPointInStroke(location));
      if (wire) return wire.edge;
    }
  }

  private closestOutputEdge(routes: ReadonlyMap<GraphEdge, GraphEdge | undefined>, point: Point) {
    let closest: GraphEdge | undefined;
    let distance = Infinity;
    for (const wire of this.edgePaths) {
      if (!routes.has(wire.edge)) continue;
      const end = wire.path.getPointAtLength(wire.path.getTotalLength());
      const candidate = Math.hypot(point.x - end.x, point.y - end.y);
      if (candidate >= distance) continue;
      closest = wire.edge;
      distance = candidate;
    }
    return closest;
  }

  private startWire(event: PointerEvent, port: Port) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    this.cancelDrag?.();
    this.viewport.focus();
    this.closeMenu();
    this.selectNode(port.node);
    if (event.altKey) {
      const connected = this.edgesAt(port);
      if (connected.length) this.disconnectEdges(connected);
      return;
    }
    const graph = this.graph;
    const routes = this.routedOutputEdges(port);
    const existing = port.input ? this.edgesAt(port) : [];
    const detached = existing;
    const fixedPorts = existing.length ? existing.map(edge => ({ node: edge.from, output: edge.output })) : [port];
    const base = detached.length ? { ...graph, edges: graph.edges.filter(edge => !detached.includes(edge)) } : graph;
    const resolveDrop = (target: Port) => {
      if (!detached.length) return this.connect(graph, port, target, true);
      if (target.node === port.node && target.input === port.input) return graph;
      return fixedPorts.reduce<Graph | undefined>((next, fixed) => next && this.connect(next, fixed, target, true), base);
    };
    const acceptsDrop = (target: Port) => Boolean(resolveDrop(target));
    this.wireDrag = { ports: fixedPorts, point: this.local(event.clientX, event.clientY), detached };
    this.highlight(acceptsDrop);
    this.syncWireDrag();
    this.trackGraphDrag(event, move => {
      const under = document.elementFromPoint(move.clientX, move.clientY);
      const target = this.dropPortAt(move.clientX, move.clientY, under, acceptsDrop);
      const snap = target && acceptsDrop(target) ? this.portPosition(target) : undefined;
      const point = this.local(move.clientX, move.clientY);
      const edge = !target ? this.outputEdgeAt(routes, point, under) : undefined;
      const drag = this.wireDrag!;
      drag.point = snap ?? point;
      if (drag.insertEdge === edge) this.updateDragPaths();
      else {
        drag.insertEdge = edge;
        this.syncWireDrag();
      }
    }, end => {
      this.highlight(() => false);
      if (!end || this.graph !== graph || Math.hypot(end.clientX - event.clientX, end.clientY - event.clientY) < 5) {
        this.clearWireDrag();
        return;
      }
      const under = document.elementFromPoint(end.clientX, end.clientY);
      const target = this.dropPortAt(end.clientX, end.clientY, under, acceptsDrop);
      const point = this.local(end.clientX, end.clientY);
      const hitEdge = !target ? this.outputEdgeAt(routes, point, under) : undefined;
      if (!target && under && this.viewport.contains(under) && !under.closest(".nd-node,.nd-navigation,.nd-menu,.nd-variables") &&
          (hitEdge || !under.closest(".nd-wire-hit"))) {
        const edge = hitEdge ?? this.closestOutputEdge(routes, point);
        const insertionEdges: GraphEdge[] = [];
        for (let candidate = edge; candidate; candidate = routes.get(candidate)) insertionEdges.push(candidate);
        if (!hitEdge) insertionEdges.reverse();
        this.openMenu(point, port, detached.length ? { fixedPorts, detached } : undefined, insertionEdges);
        this.wireDrag!.insertEdge = edge;
        this.wireDrag!.menuAnchor = this.worldPoint(point);
        this.syncWireDrag();
        this.positionMenu();
        return;
      }
      this.clearWireDrag();
      const next = (target && resolveDrop(target)) ?? base;
      if (next !== graph) this.change(next);
    });
  }

  private edgesAt(port: Port) {
    return this.graph.edges.filter(edge => port.input
      ? edge.to === port.node && edge.input === port.input
      : edge.from === port.node && edge.output === port.output);
  }

  private connect(graph: Graph, first: Port, second: Port, convert = false): Graph | undefined {
    const [from, to] = first.input ? [second, first] : [first, second];
    if (from.input || !to.input) return;
    if (graph.edges.some(edge => edge.from === from.node && edge.output === from.output && edge.to === to.node && edge.input === to.input)) return graph;
    const edge = { from: from.node, to: to.node, input: to.input, ...(from.output && { output: from.output }) };
    return convert ? this.completeWire(graph, edge) : withEdge(graph, edge);
  }

  private completeWire(graph: Graph, edge: GraphEdge) {
    return withConvertedEdge(graph, edge, () => {
      const source = this.portPosition({ node: edge.from, output: edge.output });
      const target = this.portPosition({ node: edge.to, input: edge.input });
      if (source && target) return this.worldPoint({ x: (source.x + target.x) / 2, y: (source.y + target.y) / 2 });
    });
  }

  private reconnectCableEnd(node: GraphNode, port: Port): Graph | undefined {
    const graph = this.graph;
    const source = node.data.side === "source";
    if (port.node === node.id || Boolean(port.input) === source) return;
    const edge = graph.edges.find(item => (source ? item.from : item.to) === node.id);
    if (!edge) return;
    const base = { ...graph, nodes: graph.nodes.filter(item => item !== node), edges: graph.edges.filter(item => item !== edge) };
    const replacement = source ? { ...edge, from: port.node, output: port.output }
      : { from: edge.from, output: edge.output, to: port.node, input: port.input! };
    return this.completeWire(base, replacement);
  }

  private highlight(matches: (port: Port) => boolean) {
    for (const port of this.world.querySelectorAll<HTMLElement>("[data-port]")) port.classList.toggle("nd-port-compatible", matches(this.portFrom(port)!));
  }

  private portFrom(under: Element | null): Port | undefined {
    const port = under?.closest<HTMLElement>("[data-port]");
    if (port?.dataset.port && this.world.contains(port)) return { node: port.dataset.port, input: port.dataset.input || undefined, output: port.dataset.output };
  }

  private dropPortAt(x: number, y: number, under: Element | null, accepts: (port: Port) => boolean, moving?: HTMLElement): Port | undefined {
    if (!under || !this.viewport.contains(under) || under.closest(".nd-menu,.nd-variables,.nd-navigation,.nd-insert-hint")) return;
    const direct = this.portFrom(under);
    if (direct) return direct;

    const card = under.closest(".nd-node");
    let nearest: Port | undefined;
    let nearestDistance = Infinity;
    for (const socket of (card ?? this.world).querySelectorAll<HTMLElement>("[data-port]")) {
      const rect = socket.getBoundingClientRect();
      const dx = Math.max(rect.left - x, x - rect.right, 0);
      const dy = Math.max(rect.top - y, y - rect.bottom, 0);
      if (Math.hypot(dx, dy) > portDropPadding) continue;
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const distance = Math.hypot(centerX - x, centerY - y);
      if (distance >= nearestDistance) continue;
      const hit = moving ? document.elementsFromPoint(centerX, centerY).find(item => !moving.contains(item)) : document.elementFromPoint(centerX, centerY);
      if (hit !== socket) continue;
      const port = this.portFrom(socket)!;
      if (!accepts(port)) continue;
      nearest = port;
      nearestDistance = distance;
    }
    return nearest;
  }

  private receive(drop: NodeDrop | null, x: number, y: number, commit: boolean, options?: SidebarDropOptions): boolean {
    this.ghost.hidden = true;
    this.highlight(() => false);
    if (!drop || !this.visible) return false;
    const under = document.elementFromPoint(x, y);
    if (!under || !this.viewport.contains(under) || under.closest(".nd-menu,.nd-variables,.nd-navigation")) return false;
    const local = this.local(x, y);
    const point = this.worldPoint(local);
    const node: GraphNode = { id: "sidebar-drag", kind: drop.kind, x: point.x, y: point.y, data: drop.data ?? {} };
    const graph = { ...this.graph, nodes: [...this.graph.nodes, node] };
    const isFree = (port: Port) => !port.input || !graph.edges.some(edge => edge.to === port.node && edge.input === port.input);
    const acceptsDrop = (port: Port) => isFree(port) && Boolean(this.attach(graph, node, port));
    const target = this.dropPortAt(x, y, under, acceptsDrop);
    const insertion = !target ? this.insertionAt(node, local, under, undefined, graph) : undefined;
    if (target) {
      // Leave room beside the target card for an automatically attached node.
      point.x += target.input ? -234 : 50;
      point.y -= 34;
    }
    const canPlace = target ? acceptsDrop(target) : Boolean(insertion) || !under.closest(".nd-node,.nd-wire-hit");
    if (commit) {
      if (canPlace) this.addAt(options?.prepare?.() ?? drop, point, (graph, node) => {
        if (insertion) {
          const result = insertNodeOnEdge(graph, node, insertion.edge, insertion.input, insertion.output);
          return result && { graph: result.graph, edge: insertion.edge };
        }
        const connected = target ? this.attach(graph, node, target) : graph;
        return connected && { graph: connected };
      });
    } else {
      this.highlight(acceptsDrop);
      if (!options?.hasThumbnail) {
        const item = definition(drop.kind);
        this.ghost.dataset.category = item.category;
        this.ghost.textContent = item.label;
        this.ghost.classList.toggle("blocked", !canPlace);
        this.ghost.style.left = `${local.x + 10}px`;
        this.ghost.style.top = `${local.y + 10}px`;
        this.ghost.hidden = false;
      }
    }
    return true;
  }

  addMedia(entry: MediaEntry) {
    const point = this.worldPoint({ x: this.viewport.clientWidth * 0.35, y: this.viewport.clientHeight * 0.35 });
    this.addAt(mediaNodeDrop(entry), point);
  }

  private attach(graph: Graph, node: GraphNode, port: Port, allowConversion = true): Graph | undefined {
    const candidates = port.input
      ? node.kind === "convert" || node.kind === "expression" ? [{ node: node.id }] : outputsFor(graph, node).map(output => ({ node: node.id, output: output.id }))
      : inputsFor(graph, node).map(socket => ({ node: node.id, input: socket.id }));
    for (const convert of allowConversion ? [false, true] : [false]) {
      for (const candidate of candidates) {
        const next = this.connect(graph, port, candidate, convert);
        if (next) return next;
      }
    }
  }

  private connectCreatedVariable(graph: Graph, id: string, target: Port): Graph | undefined {
    const destination = graph.nodes.find(node => node.id === target.node);
    if (!destination || !inputsFor(graph, destination).some(socket => socket.id === target.input)) return;
    const incoming = graph.edges.find(edge => edge.to === target.node && edge.input === target.input);
    const next = incoming ? this.connect({ ...graph, edges: graph.edges.filter(edge => edge !== incoming) },
      { node: incoming.from, output: incoming.output }, { node: id, input: "value" }) : graph;
    return next && this.connect(next, { node: id }, target);
  }

  private variableTypesFor(node: GraphNode, target?: Port) {
    const destination = target && this.graph.nodes.find(item => item.id === target.node);
    const socket = target && destination && inputsFor(this.graph, destination).find(socket => socket.id === target.input);
    if (target && !socket) return [];
    const incoming = target && this.edgesAt(target)[0];
    const source = incoming && this.graph.nodes.find(item => item.id === incoming.from);
    const preferred = (incoming && source && outputType(this.graph, source, incoming.output)) ?? socket?.type;
    const otherNodes = this.graph.nodes.filter(item => item.id !== node.id);
    const ordered = preferred ? [preferred, ...valueTypes.filter(type => type !== preferred)] : valueTypes;
    return ordered.filter(type => {
      const candidate = { ...node, data: { ...node.data, type } };
      const graph = { ...this.graph, nodes: [...otherNodes, candidate] };
      return target ? this.connectCreatedVariable(graph, node.id, target) !== undefined
        : keepCompatibleEdges(graph).edges.length === graph.edges.length;
    });
  }

  private addAt(drop: NodeDrop, point: Point, attach?: AttachNode) {
    const data = drop.kind === "createVariable" ? { type: "text", ...drop.data } : drop.data;
    const node = makeNode(drop.kind, point.x, point.y, data);
    const graph = { ...this.graph, nodes: [...this.graph.nodes, node] };
    const next: NodeAttachment | undefined = attach ? attach(graph, node) : { graph };
    if (!next) return false;
    this.selectNode(node.id);
    const { edge } = next;
    this.change(next.graph, false, true, { node: node.id, point: edge ? point : undefined });
    const nameInput = node.kind === "createVariable" && this.cards.get(node.id)?.querySelector<HTMLInputElement>("input");
    (nameInput || this.viewport).focus();
    return true;
  }

  private openMenu(point: Point, port?: Port, cable?: PendingCable, insertionEdges: readonly GraphEdge[] = []) {
    this.closeMenu();
    this.setVariablesOpen(false);
    const position = this.worldPoint(point);
    const base = this.graph;
    const attach = port && ((graph: Graph, node: GraphNode, allowConversion = true): NodeAttachment | undefined => {
      if (!cable) {
        let branch: NodeAttachment | undefined;
        for (const edge of insertionEdges) {
          const result = insertNodeOnEdge(graph, node, edge);
          if (result?.spliced) return { graph: result.graph, edge };
          if (result) branch ??= { graph: result.graph, edge };
        }
        if (branch) return branch;
        const connected = this.attach(graph, node, port, allowConversion);
        const edge = insertionEdges.find(candidate => candidate.from === port.node);
        return connected && { graph: connected, edge };
      }
      const loose = { ...graph, edges: graph.edges.filter(edge => !cable.detached.includes(edge)) };
      const connected = cable.fixedPorts.reduce<Graph | undefined>((next, fixed) => next && this.attach(next, node, fixed, allowConversion), loose);
      return connected && { graph: this.attach(connected, node, port, allowConversion) ?? connected };
    });
    const choices: MenuChoice[] = [];
    for (const kind of nodeKinds) {
      if (port && kind === "output") continue;
      const def = definition(kind);
      if (def.hidden) continue;
      if (port && kind === "createVariable") {
        if (!port.input) continue;
        const [type] = this.variableTypesFor(makeNode(kind, position.x, position.y), port);
        if (type) choices.push({
          drop: { kind, data: { type } },
          name: def.label, category: def.category, search: [def.label, kind],
        });
        continue;
      }
      const menuModes = def.modes;
      const options = kind === "variable" ? (["get", "set"] as const).flatMap(mode => {
        const action = mode === "get" ? "Get" : "Set";
        const available = mode === "get" ? base.variables : base.variables.filter(variable => !base.nodes.some(node =>
          node.data.variable === variable.id && isVariableSetter(base, node)));
        if (port) return available.map(variable => ({ name: `${action} ${variable.name}`, data: { mode, variable: variable.id } }));
        return [{ name: `${action} Variables`, data: { mode, variable: available.length === 1 ? available[0].id : "" } }];
      }) : [{ name: def.label, data: undefined }];
      for (const option of options) {
        const node: GraphNode = { id: "menu-node", kind, ...position, data: option.data ?? {} };
        const compatible = (candidate: GraphNode, allowConversion = true, literalInput?: string) => {
          if (!attach) return true;
          const next = attach({ ...base, nodes: [...base.nodes, candidate] }, candidate, allowConversion);
          return Boolean(next &&
            (kind !== "convert" || next.graph.nodes.find(node => node.id === candidate.id)?.data.mode === candidate.data.mode) &&
            (literalInput === undefined || !hasConnectedInput(next.graph, candidate.id, literalInput)));
        };
        const direct: NodeMode[] = [];
        const converted: NodeMode[] = [];
        for (const mode of menuModes ?? []) {
          const candidate = { ...node, data: { ...node.data, mode: mode.id } };
          if (compatible(candidate, false)) direct.push(mode);
          else if (compatible(candidate)) converted.push(mode);
        }
        const modes = menuModes && [...direct, ...converted];
        if (modes ? modes.length === 0 : !compatible(node)) continue;
        const search = [option.name, kind, ...(def.reference ?? []), ...(kind === "variable" ? [] : def.aliases ?? [])];
        if (kind === "expression" && modes) {
          for (const mode of modes) {
            choices.push({
              drop: { kind, data: { ...option.data, mode: mode.id } }, name: mode.label, category: def.category,
              search: [...search, `${option.name} ${mode.label}`, mode.label, ...(mode.reference ?? []), ...(mode.aliases ?? [])],
            });
          }
          continue;
        }
        const mode = modes?.[0];
        const data = mode ? { ...node.data, mode: mode.id } : option.data;
        const name = mode && mode !== menuModes?.[0] ? `${option.name} · ${mode.label}` : option.name;
        const variant = (key: string, value: string, label: string, aliases: string[]) => ({
          drop: { kind, data: { ...data, [key]: value } },
          label: `${option.name} · ${label}`,
          search: [label, `${option.name} ${label}`, ...aliases],
        });
        const variants = (modes ?? []).map(mode => variant("mode", mode.id, mode.label, [...(mode.reference ?? []), ...(mode.aliases ?? [])]));
        const addVariant = (key: string, value: string, label: string, aliases = [value]) => {
          const choice = variant(key, value, label, aliases);
          if (compatible({ ...node, data: choice.drop.data }, true, key)) variants.push(choice);
        };
        for (const socket of [...def.inputs, ...(mode?.inputs ?? [])]) {
          for (const value of socket.choices ?? []) {
            const aliases = kind === "fit" && value === "fill" ? [value, "stretch", `${option.name} stretch`] : [value];
            addVariant(socket.id, value, menuOptionLabel(value), aliases);
          }
        }
        if (kind === "fft") for (const [value, label] of fftBandChoices) addVariant("band", value, label);
        if (kind === "colorRamp") for (const value of rgbInterpolations) addVariant("interpolation", value, value);
        choices.push({ drop: { kind, data }, name, category: def.category, variants, search });
      }
    }
    const { browser, search } = createNodeMenu(choices, drop => {
      const connect = drop.kind === "createVariable" && port ? (graph: Graph, node: GraphNode) => {
        const connected = this.connectCreatedVariable(graph, node.id, port);
        return connected && { graph: connected };
      } : attach;
      if (this.addAt(drop, position, connect)) this.closeMenu(false);
    });
    this.showMenu(point, [browser], cable && (() => this.disconnectEdges(cable.detached)), true);
    search.focus();
  }

  private showMenu(point: Point, children: HTMLElement[], dismiss?: () => void, catalog = false) {
    this.closeMenu();
    this.showInsertion();
    this.dismissMenu = dismiss;
    this.menu.replaceChildren(...children);
    this.menu.classList.toggle("nd-catalog-menu", catalog);
    this.menuAnchor = point;
    this.menu.hidden = false;
    if (catalog && typeof this.menu.showPopover === "function") {
      this.menu.setAttribute("popover", "manual");
      this.menu.showPopover();
    }
    this.positionMenu();
  }

  private positionMenu() {
    const cable = this.wireDrag?.menuAnchor;
    const point = cable ? this.viewportPoint(cable) : this.menuAnchor;
    if (!point) return;
    const catalog = this.menu.classList.contains("nd-catalog-menu");
    const fixed = this.menu.hasAttribute("popover");
    const bounds = this.viewport.getBoundingClientRect();
    const panelHeight = Math.min(420, Math.max(0, this.viewport.clientHeight - 8));
    this.menu.style.setProperty("--nd-menu-height", `${panelHeight}px`);
    this.menu.style.setProperty("--nd-menu-width", `${Math.min(536, Math.max(0, this.viewport.clientWidth - 8))}px`);
    const width = this.menu.offsetWidth;
    const height = catalog ? panelHeight : this.menu.offsetHeight;
    const maxX = this.viewport.clientWidth - width - 4;
    const maxY = this.viewport.clientHeight - height - 4;
    let { x, y } = point;
    if (cable) {
      // Prefer placing the menu beside the loose end, with a vertical fallback for narrow views.
      const gap = 12;
      if (x + gap <= maxX) x += gap;
      else if (x - width - gap >= 4) x -= width + gap;
      else if (y + gap <= maxY) y += gap;
      else y -= height + gap;
    }
    x = Math.max(4, Math.min(x, maxX));
    y = Math.max(4, Math.min(y, maxY));
    this.menu.style.left = `${x + (fixed ? bounds.left : 0)}px`;
    this.menu.style.top = `${y + (fixed ? bounds.top : 0)}px`;
  }

  private closeMenu(dismiss = true) {
    const action = this.dismissMenu;
    this.dismissMenu = undefined;
    this.menuAnchor = undefined;
    if (!this.menu.hidden) this.dismissTooltip();
    if (this.menu.hasAttribute("popover")) {
      this.menu.hidePopover();
      this.menu.removeAttribute("popover");
    }
    this.menu.hidden = true;
    if (this.wireDrag?.menuAnchor) this.clearWireDrag();
    if (dismiss) action?.();
  }

  private openActions(id: string, point: Point) {
    const node = this.graph.nodes.find(item => item.id === id);
    if (!node) return;
    this.closeMenu();
    this.selectNode(node.id, true);
    if (this.selected.size > 1) {
      this.showMenu(point, [button("Delete selected nodes", () => this.removeNodes(this.selected), "nd-menu-item")]);
      return;
    }
    const choices: HTMLButtonElement[] = [];
    if (node.kind === "output") {
      choices.push(button("Duplicate node", () => { this.closeMenu(); this.duplicateOutput(node); }, "nd-menu-item"));
    }
    if (this.canRemoveNode(node)) {
      const label = node.kind === "junction" ? "Delete junction" : node.kind === "cableEnd" ? "Delete cable end"
        : node.kind === "convert" ? "Delete conversion" : "Delete node";
      const ids = new Set([node.id]);
      choices.push(button(label, () => this.removeNodes(ids), "nd-menu-item"));
      if (node.kind === "junction") {
        choices.push(button("Delete junction and keep cable ends", () => this.removeNodes(ids, { keepCableEnds: true }), "nd-menu-item"));
      }
    }
    if (isCablePoint(node) || node.kind === "convert") { this.showMenu(point, choices); return; }
    const input = this.graph.edges.find(edge => edge.to === node.id && edge.input === inputsFor(this.graph, node)[0]?.id);
    const outgoing = this.graph.edges.filter(edge => edge.from === node.id);
    if (input && outgoing.length) {
      const base = { ...this.graph, edges: this.graph.edges.filter(edge => edge !== input && edge.from !== node.id) };
      let next: Graph | undefined = base;
      for (const edge of outgoing) next = next && withEdge(next, { ...input, to: edge.to, input: edge.input });
      if (next) {
        const graph = next;
        choices.unshift(button("Detach from chain", () => { this.closeMenu(); this.change(graph); }, "nd-menu-item"));
      }
    }
    this.showMenu(point, choices);
  }

  private duplicateOutput(node: GraphNode) {
    const card = this.cards.get(node.id);
    if (!card) return;
    const gap = 16;
    const width = card.offsetWidth;
    // Duplicating the only output adds a layer selector to both cards.
    const height = card.offsetHeight + (this.canRemoveNode(node) ? 0 : 32);
    let y = node.y + height + gap;
    const neighbors = [...this.graph.nodes].sort((a, b) => a.y - b.y);
    for (const other of neighbors) {
      const neighbor = this.cards.get(other.id);
      if (!neighbor || other.x + neighbor.offsetWidth <= node.x || other.x >= node.x + width) continue;
      const bottom = other.y + neighbor.offsetHeight + gap;
      if (y < bottom && y + height + gap > other.y) y = bottom;
    }
    this.addAt({ kind: "output", data: { ...node.data } }, { x: node.x, y });
  }

  private canRemoveNode(node: GraphNode) {
    return node.kind !== "output" || this.graph.nodes.some(item => item.kind === "output" && item.id !== node.id);
  }

  private removeNodes(ids: ReadonlySet<string>, { keepCableEnds = false } = {}) {
    const outputs = this.graph.nodes.filter(node => node.kind === "output");
    const retainedOutput = outputs.every(node => ids.has(node.id)) ? outputs[0]?.id : undefined;
    const removed = new Set(this.graph.nodes.filter(node => ids.has(node.id) && node.id !== retainedOutput).map(node => node.id));
    if (!removed.size) return;
    this.closeMenu();
    this.view.previews = this.view.previews.filter(id => !removed.has(id));
    this.selectNodes();
    const graph = this.graph;
    const nodes = graph.nodes.filter(node => !removed.has(node.id));
    const junctions = new Map(graph.nodes.filter(node => keepCableEnds && node.kind === "junction" && removed.has(node.id))
      .map(node => [node.id, node]));
    const branches = new Map<string, GraphEdge[]>();
    for (const edge of graph.edges) {
      if (junctions.has(edge.from) && !removed.has(edge.to)) {
        const outgoing = branches.get(edge.from) ?? [];
        outgoing.push(edge);
        branches.set(edge.from, outgoing);
      }
    }
    const edges = graph.edges.flatMap(edge => {
      const missingSource = removed.has(edge.from);
      const missingTarget = removed.has(edge.to);
      if (!missingSource && !missingTarget) return [edge];
      if (missingSource && missingTarget) return [];
      const junction = junctions.get(missingSource ? edge.from : edge.to);
      if (!junction) return [];
      const type = cableType(junction);
      if (!type) return [];
      const outgoing = branches.get(junction.id);
      const offset = missingSource && outgoing ? (outgoing.indexOf(edge) - (outgoing.length - 1) / 2) * 24 : 0;
      const end = makeNode("cableEnd", junction.x + (missingSource ? 30 : -30), junction.y + offset, {
        type, side: missingSource ? "source" : "target",
      });
      nodes.push(end);
      return [missingSource ? { ...edge, from: end.id, output: undefined } : { ...edge, to: end.id, input: cableInput }];
    });
    this.change({ ...graph, nodes, edges });
    this.viewport.focus();
  }

  private removeEdge(edge: GraphEdge) {
    this.disconnectEdges([edge]);
  }

  private disconnectEdges(detached: GraphEdge[]) {
    const edges = this.graph.edges.filter(edge => !detached.includes(edge));
    if (edges.length === this.graph.edges.length) return;
    if (this.selectedEdge && detached.includes(this.selectedEdge)) this.selectedEdge = undefined;
    this.change({ ...this.graph, edges });
  }

  private setVariablesOpen(open: boolean) {
    if (open) this.closeMenu();
    this.variables.hidden = !open;
    this.variablesButton.setAttribute("aria-expanded", String(open));
    if (open) this.renderVariables();
  }

  private makeVariableForm(node?: GraphNode) {
    const form = element("form", node ? "nd-variable-form nd-create-variable-form" : "nd-variable-form");
    const input = element("input", "nd-field");
    input.placeholder = "Variable name";
    input.required = true;
    input.value = String(node?.data.name ?? "");
    if (node) bindInputSelection(input);
    input.setAttribute("aria-label", "Variable name");
    const target = typeof node?.data.targetNode === "string" && typeof node.data.targetInput === "string"
      ? { node: node.data.targetNode, input: node.data.targetInput } : undefined;
    const currentType = node ? outputType(this.graph, node)! : "number";
    const wired = node && this.graph.edges.some(edge => edge.from === node.id || edge.to === node.id);
    const compatible = node && (wired || target) ? this.variableTypesFor(node, target) : [];
    const types = compatible.length ? compatible : wired ? [currentType] : valueTypes;
    let kind = types.includes(currentType) ? currentType : types[0];
    const kinds = nodeChoiceField<ValueType>(types.map(type => [type, typeLabels[type], undefined, undefined, type]),
      kind, "Variable type", type => {
        kind = type;
        if (node) {
          this.setData(node, "type", type);
          this.cards.get(node.id)?.querySelector<HTMLElement>(".nd-choice-trigger")?.focus();
        }
      });
    let editing = false;
    input.addEventListener("input", () => {
      input.setCustomValidity("");
      if (node) this.editLiteral(node.id, "name", input.value, !editing);
      editing = true;
    });
    input.addEventListener("blur", () => { editing = false; });
    form.addEventListener("submit", event => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name || this.graph.variables.some(variable => variable.name === name)) {
        input.setCustomValidity(name ? "A variable with this name already exists." : "Enter a variable name.");
        input.reportValidity();
        return;
      }
      const variable = { id: crypto.randomUUID(), name, type: kind };
      const nodes = node ? this.graph.nodes.map(item => item.id === node.id
        ? { ...item, kind: "variable" as const, data: { variable: variable.id } } : item)
        : this.graph.nodes;
      const graph = { ...this.graph, nodes, variables: [variable, ...this.graph.variables] };
      const connected = node && target && this.connectCreatedVariable(graph, node.id, target);
      this.change(connected || graph);
      if (node) this.setVariablesOpen(true);
      this.variablesButton.focus();
    });
    const submit = element("button", "nd-button", node ? "Create" : "Add");
    submit.type = "submit";
    form.append(input);
    if (node) {
      const row = element("div", "nd-port-row nd-variable-type-row");
      const set = { input: "value" };
      if (this.edgesAt({ node: node.id, ...set }).length) row.append(this.port(node, currentType, set));
      const output = this.port(node, currentType, {}, "Get Value");
      row.append(kinds.field, output);
      form.append(row);
    } else form.append(kinds.field);
    form.append(submit);
    return form;
  }

  private renderVariables() {
    this.variables.replaceChildren(element("strong", "", "Variables"));
    for (const variable of this.graph.variables) {
      const line = element("div", "nd-variable-row");
      const rename = element("input", "nd-field");
      rename.value = variable.name;
      rename.setAttribute("aria-label", "Rename variable");
      rename.addEventListener("change", () => {
        const name = rename.value.trim();
        if (!name || this.graph.variables.some(item => item.id !== variable.id && item.name === name)) { rename.value = variable.name; return; }
        this.change({ ...this.graph, variables: this.graph.variables.map(item => item.id === variable.id ? { ...item, name } : item) });
      });
      const type = element("span", "", typeLabels[variable.type]);
      type.dataset.type = variable.type;
      line.append(rename, type);
      this.variables.append(line);
    }
    this.variables.append(this.makeVariableForm());
  }

  private keydown(event: KeyboardEvent) {
    if (!this.visible || !(event.target instanceof Element)) return;
    const target = event.target;
    if (target.closest(".nd-project-close-dialog, .nd-project-cycle-menu")) return;
    if (event.key === "Escape") {
      this.cancelDrag?.();
      if (document.activeElement === this.insertHint) this.viewport.focus();
      this.showInsertion();
      if (!this.menu.hidden) {
        this.closeMenu();
        this.viewport.focus();
      }
      if (!this.variables.hidden) {
        this.setVariablesOpen(false);
        this.variablesButton.focus();
      }
      this.receive(null, 0, 0, false);
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      if (target.matches("input,select")) (target as HTMLElement).blur();
      this.run();
    }
    if (target.closest("input,select,textarea,.nd-color-popover,.nd-choice-field") || !this.host.contains(target)) return;
    const key = event.key.toLowerCase();
    const command = event.ctrlKey || event.metaKey;
    if (command && !event.shiftKey && !event.altKey && !event.defaultPrevented && !event.isComposing &&
        !this.cancelDrag && this.menu.hidden && this.viewport.contains(target) &&
        !target.closest("[contenteditable], .nd-navigation")) {
      if (key === "c" && !event.repeat && this.copySelectedNodes()) event.preventDefault();
      if (key === "v" && this.clipboard) {
        event.preventDefault();
        if (!event.repeat) this.pasteNodes();
      }
    }
    if (command && (key === "z" || key === "y")) {
      event.preventDefault();
      this.cancelDrag?.();
      if (event.shiftKey || key === "y") this.redo(); else this.undo();
    }
    if (key === "q" && !command && !event.altKey && !event.shiftKey &&
        !event.defaultPrevented && !event.isComposing && !this.cancelDrag && this.menu.hidden && this.selected.size > 1) {
      event.preventDefault();
      this.alignSelectedNodes();
    }
    if (key === "l" && !command && !event.altKey && !event.shiftKey &&
        !event.defaultPrevented && !event.isComposing && !this.cancelDrag && this.menu.hidden &&
        this.viewport.contains(target) && !target.closest("[contenteditable], [role='textbox'], .nd-navigation")) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) this.layoutGraphNodes();
    }
    if (event.key === "Delete" && !this.cancelDrag && !target.closest(".nd-gradient, .nd-color-field, .nd-trim-timeline")) {
      if (this.selectedEdge) this.removeEdge(this.selectedEdge);
      else if (this.selected.size) this.removeNodes(this.selected);
    }
  }
}
