import "./visual-controls";
import { setupEditor } from "./editor";
import "./shuffle-stack";
import { CYCLES_PER_SECOND, setRuntimeCps, MAX_FREE_VIDEO_ELEMENTS } from "./config";
import { CpsController } from "./cps-controller";
import { createMetrics, recordFrameMetrics } from "./frame-metrics";
import { resolveMedia, resolveMediaId, addMedia, clearAll as clearMediaRegistry, setDurationByUrl, loadVideo, loadImage, getAllEntries, importAll, initRegistry, addOnChange } from "./media-registry";
import { probeHealth, shouldAutoProbeOnStartup } from "./server-config";
import { initRegistry as initPatternRegistry, restoreRegistry, each, all } from "./pattern-registry";
import { loadFromUrl, saveToUrl, cancelUrlSave, setUrlWarnCallback, hashLooksCorrupt, persistableMedia, type UrlMediaEntry } from "./url-state";
import { initializeDesktopMedia, isDesktop } from "./desktop-media";
import { defaultCode } from "./editor";
import { pickAutostartCode } from "./examples";
import { createVideoPoolManager } from "./video-pool-manager";
import { slider as sliderWidget, fontPicker as fontPickerWidget } from "./widgets";
import { initFontList } from "./font-list";
import { repopulateFontDatalist } from "./editor-widgets";
import { warn, flushWarnings } from "./warnings";
import { warnOnMediaLoadError } from "./media-errors";
import { setupSidebar } from "./sidebar";
import { loadCamera, loadScreen } from "./stream-manager";
import { fft, updateFrame as fftUpdateFrame, applyFftConfig, getFftConfig, onFftConfigChange } from "./fft-audio";
import { WebGLRenderer } from "./webgl-renderer";
import { showFatalOverlay, rendererFailureMessage } from "./fatal-overlay";
import { FrameRenderer } from "./renderer";
import type { Renderer } from "./renderer-interface";
import { EvalController } from "./eval-controller";
import { graphTempoRate, graphTimeUpdates, isVariableSetter, signalGraph, starterGraph, variableFor, type Graph } from "./node-graph";
import { FloatMemory, HeldKeys, type FloatInputs } from "./node-live-controls";
import { NodeEditor } from "./node-editor";
import { compileLiveGraph, mediaUrl, NodePreviews, readLiveGraph, registerLiveGraph } from "./node-runtime";
import { NodeMotions, NodeTime, NodeTransport } from "./node-transport";
import { NodeProjection } from "./node-projection";
import { loadNodes, saveNodes, type NodeProject, type NodeSession, type OutputCycle } from "./node-session";
import { openTabFile, saveTabFile } from "./project-files";
import { prepareTabArchive, readTab } from "./tab-archive";
import { restoreTabMedia } from "./tab-media-store";
import { createExampleGraph } from "./node-examples";
import { loadExampleMedia } from "./media-loader";
import { loadTextureLibrary, onTextureLibraryChange } from "./texture-library";

import { Pattern, useRNG } from "@strudel/core";
useRNG('precise');
initPatternRegistry();
const textureLibraryReady = loadTextureLibrary();

const canvas = document.getElementById("c") as HTMLCanvasElement;

// The entire app is a WebGL2 canvas. If the context can't be created (no WebGL2,
// hardware acceleration disabled, blocklisted GPU), the WebGLRenderer constructor
// throws — catch it and show an explainer instead of a silent black page + dead
// editor (the throw would otherwise abort the whole module).
let activeRenderer: Renderer;
try {
  activeRenderer = new WebGLRenderer(canvas, {
    // Repeated unrecoverable context loss (e.g. a Windows GPU stuck resetting) —
    // stop flashing black and tell the user what to try.
    onUnrecoverable: () => showFatalOverlay(
      "NodesDevil lost the graphics context",
      "The GPU repeatedly dropped NodesDevil's graphics context and it couldn't recover. " +
      "This is usually an out-of-date graphics driver or the GPU running out of memory — " +
      "try updating your drivers, a simpler pattern, or a smaller window, then reload.",
    ),
  });
} catch (err) {
  // The throw sites (webgl-renderer.ts) already console.error the specifics; log
  // once more here with the error object (stack) so there's always a top-level
  // marker even if the overlay fails to render.
  console.error("[picodevil] renderer initialisation failed:", err);
  const { title, message } = rendererFailureMessage(err);
  showFatalOverlay(title, message);
  throw err;
}

const projection = new NodeProjection(() => { resize(); scheduleFrame(); });
const keys = new HeldKeys(window);
const liveControls = { floats: new FloatMemory(), keys };
const codeControls = { floats: new FloatMemory(), keys };
const previews = new NodePreviews(liveControls);

function resize() {
  const output = projection.outputWindow ?? window;
  const width = Math.max(1, Math.round(output.innerWidth * output.devicePixelRatio));
  const height = Math.max(1, Math.round(output.innerHeight * output.devicePixelRatio));
  document.body.classList.toggle("nd-output-open", output !== window);
  if (canvas.width === width && canvas.height === height && canvas.dataset.sized) return;
  canvas.dataset.sized = "true";
  canvas.width = width;
  canvas.height = height;
  activeRenderer.resize(canvas.width, canvas.height);
}
window.addEventListener("resize", resize);
resize();

// --- performance metrics (exposed for stress testing) ---
const pdMetrics = createMetrics();
(window as any).pdMetrics = pdMetrics;
(window as any).pdPerfInfo = () => {
  const autoFBO = activeRenderer.getAutoFBOStats?.() ?? { count: 0, bytes: 0, pooled: 0 };
  return {
    naturalCount: pdMetrics.naturalCount,
    seekCount: pdMetrics.seekModeCount,
    screensCount: pdMetrics.screensCount,
    eventsPerFrame: pdMetrics.eventsPerFrame,
    seeksThisFrame: pdMetrics.seeksThisFrame,
    seeksPer300f: pdMetrics.seeksHistory.reduce((a, b) => a + b, 0),
    driftSeeksPer300f: pdMetrics.driftSeeksHistory.reduce((a, b) => a + b, 0),
    autoFBOCount: autoFBO.count,
    autoFBOBytes: autoFBO.bytes,
    // Cumulative zero-footprint-skip guard violations (internal footprint bugs).
    // frameRenderer is defined below; pdPerfInfo only runs after module init.
    modSkipViolations: frameRenderer.modSkipViolations,
  };
};

// --- video pool ---
const pool = createVideoPoolManager({
  resolveMediaUrl: mediaUrl,
  onDurationDiscovered: (srcUrl, duration) => {
    setDurationByUrl(srcUrl, duration);
  },
  createElement: () => {
    const el = document.createElement("video");
    el.crossOrigin = "anonymous";
    warnOnMediaLoadError(el); // surface a 404/decode failure instead of a silent black tile
    return el;
  },
  maxFreeTotal: MAX_FREE_VIDEO_ELEMENTS,
  // Free the GPU texture when the pool permanently evicts an element, so video
  // textures + detached elements don't accumulate over a long set.
  onDestroyElement: (el) => activeRenderer.releaseSource?.(el),
});

const frameRenderer = new FrameRenderer(activeRenderer, pool, pdMetrics);
const cpsController = new CpsController(CYCLES_PER_SECOND, performance.now());
const nodeTransport = new NodeTransport();
const liveTime = new NodeTime();
const previewTime = new NodeTime();
let liveMotions = new NodeMotions(liveTime);
let codeBindings: { inputs: FloatInputs; updates: number } | undefined;

/**
 * Sets the global cycles per second (tempo). Default is 0.5 (one cycle = 2 seconds).
 *
 * @param {number} cps cycles per second
 * @example
 * setCps(1)   // one cycle per second
 * setCps(0.25) // one cycle every 4 seconds
 *
 */
function setCps(cps: number | Pattern) {
  cpsController.setCps(cps, performance.now());
}

function setCpm(cpm: number | Pattern) {
  cpsController.setCpm(cpm, performance.now());
}

// Expose media registry for monkey tester
(window as any).pdAddMedia = addMedia;
(window as any).pdClearMedia = clearMediaRegistry;

function importNodeMedia(media: UrlMediaEntry[]) {
  const missing = media.filter(entry => !resolveMediaId(entry.id));
  if (missing.length) importAll(JSON.stringify(missing));
}

const evalController = new EvalController({
  clearActiveVideos: () => pool.clearVideos(frameRenderer.activeVideoEls.splice(0)),
  snapshotCps: () => cpsController.snapshot(),
  restoreCps: (snap) => cpsController.restore(snap),
  globals: {
    setCps, setCpm,
    loadVideo, loadImage, loadCamera, loadScreen,
    slider: sliderWidget,
    fontPicker: fontPickerWidget,
    each, all,
    fft,
    nodeGraph: (graph: Graph, media: UrlMediaEntry[] = []) => {
      importNodeMedia(media);
      setCpm(registerLiveGraph(graph, nodeTransport, codeControls, inputs => {
        codeBindings = { inputs, updates: graphTimeUpdates(graph) };
      }));
    },
    nodeGraphValues: (graph: Graph, media: UrlMediaEntry[] = []) => {
      importNodeMedia(media);
      return readLiveGraph(graph);
    },
  },
});

initFontList(repopulateFontDatalist);

// Probe the optional companion server in the background so server-gated flows
// (upload/download) know whether it's reachable. We deliberately DON'T probe a
// localhost server from the public site on first load — that fetch springs the
// browser's "access devices on your local network" permission prompt before the
// user has asked for anything. We only auto-probe when it wouldn't prompt (a
// remote server, or a localhost dev server) or once we've connected before (the
// prompt is already behind us). Otherwise the probe is deferred until the user
// opens the server box and closes it on a localhost URL (see server-settings-ui).
if (shouldAutoProbeOnStartup()) {
  probeHealth().catch(() => {/* status set internally */});
}

// called from editor on ctrl+enter
window.pdEval = (code) => {
  codeBindings = undefined;
  const result = evalController.eval(code);
  if (!result.error) {
    const now = performance.now();
    const bindings = codeBindings as { inputs: FloatInputs; updates: number } | undefined;
    codeControls.floats.bind(bindings?.inputs ?? new Map(), bindings?.updates ?? 60, cpsController.tick(now).cycle, now);
  }
  return result;
};

// Reset tempo to the default cps. Called when loading an example so a previous
// example's setCps()/setCpm() doesn't carry over into one that doesn't set it.
(window as any).pdResetCps = () => cpsController.reset(performance.now());

// --- render loop ---
let lastRafAbsTime = performance.now();
let rafPaused = false;
let scheduled: { host: Window; id: number } | undefined;

function scheduleFrame() {
  const output = projection.outputWindow;
  const host = output && !output.document.hidden ? output : window;
  if (scheduled?.host === host) return;
  if (scheduled) scheduled.host.cancelAnimationFrame(scheduled.id);
  scheduled = { host, id: host.requestAnimationFrame(() => {
    scheduled = undefined;
    frame();
  }) };
}

// Expose active video elements for testing/debugging
(window as any)._pdActiveVideoEls = frameRenderer.activeVideoEls;

function frame() {
  scheduleFrame();
  if (rafPaused) return;
  // Skip rendering while the GPU context is lost — issuing GL calls into a dead
  // context spews errors and can starve the browser's chance to restore it.
  if (activeRenderer.isContextLost?.()) return;
  const rafAbsNow = performance.now();
  const interFrameGap = rafAbsNow - lastRafAbsTime;
  lastRafAbsTime = rafAbsNow;

  const { cps, cycle, t } = cpsController.tick(rafAbsNow);
  setRuntimeCps(cps);
  nodeTransport.advance(cycle, cps, rafAbsNow);
  if (mode === "nodes") {
    liveTime.advance(cycle, cps, rafAbsNow);
    previewTime.advance(cycle, cps, rafAbsNow);
    liveMotions.advance(cycle);
  }
  fftUpdateFrame();
  (mode === "nodes" ? liveControls : codeControls).floats.advance(cycle, rafAbsNow);

  frameRenderer.render(evalController.screens, evalController.namedScreens, t, cps, cycle, rafAbsNow);
  projection.presentOutput(canvas);

  // Test hook: expose the live loop's current frame coordinates so a capture
  // harness can phase-sample the running render (re-render the exact live cycle
  // for readback) instead of driving its own competing cycle.
  (window as any).pdLiveFrame = { cycle, cps, wall: rafAbsNow, elapsed: liveTime.position,
    timeRate: liveTime.currentRate, timeUpdates: liveTime.currentUpdates };

  const frameDuration = performance.now() - rafAbsNow;
  const perfMem = (performance as any).memory;
  recordFrameMetrics(
    pdMetrics, frameDuration, interFrameGap,
    frameRenderer.activeVideoEls, pool.freeVideoPool,
    evalController.screens.length, frameRenderer.lastEventCount,
    perfMem ? perfMem.usedJSHeapSize : undefined,
  );

  flushWarnings();
  const graph = nodeEditor.previewGraph;
  const ratio = canvas.width / canvas.height;
  const projected = projection.previewVisible ? projection.selectedPreview(nodeEditor.selectedPreview(graph), ratio) : undefined;
  if (projected || !nodeEditor.isMovingGraph) {
    previews.draw(graph, () => nodeEditor.isMovingGraph ? [] : nodeEditor.visiblePreviews(), rafAbsNow, cycle, cps, previewTime,
      ratio, nodeEditor.previewNode, projected, nodeEditor.previewTrimFrame, canvas);
  }
}
document.addEventListener("visibilitychange", scheduleFrame);

// Test-only deterministic-render hooks. Used by golden-render harness and
// future visual regression tests. pdRenderAt synchronously renders one frame
// at a caller-supplied cycle position; pdPauseRaf stops the running rAF loop
// so subsequent captures aren't overwritten before being read.
(window as any).pdPauseRaf = () => { rafPaused = true; };
(window as any).pdResumeRaf = () => { rafPaused = false; };
// `wallMs`, when supplied, pins the wall-clock time handed to the renderer
// instead of `performance.now()`. Wall-clock-driven playback (sync()/rolling())
// otherwise advances between two renders at the same cycle, so a settle loop
// never stabilizes; pinning it lets warm video renders be reproducible.
(window as any).pdRenderAt = (cycle: number, cps = 0.5, wallMs?: number) => {
  const t = Math.floor(cycle) + (cycle % 1);
  setRuntimeCps(cps);
  const wall = wallMs ?? performance.now();
  nodeTransport.advance(cycle, cps, wall);
  frameRenderer.render(evalController.screens, evalController.namedScreens, t, cps, cycle, wall);
  projection.presentOutput(canvas);
};

// --- URL state ---
let currentCode = defaultCode;
export function getCurrentCode(): string { return currentCode; }

await textureLibraryReady;
await initializeDesktopMedia().catch(error => warn(`The local media library could not be opened: ${String(error)}`));
const urlState = loadFromUrl();
const desktopCodeKey = "nodesdevil-desktop-code";
const desktopModeKey = "nodesdevil-desktop-mode";
const savedNodes = loadNodes();
await restoreTabMedia((urlState?.media ?? savedNodes?.media ?? []).map(entry => entry.url))
  .catch(error => warn(`Tab media could not be restored: ${String(error)}`));
const savedProjectContents = new WeakMap<NodeProject, string>();
function projectContent({ draft }: NodeProject) {
  return JSON.stringify(draft);
}
function setProjectSaved(project: NodeProject, saved?: string) {
  const content = projectContent(project);
  savedProjectContents.set(project, saved ?? content);
  project.dirty = saved !== undefined && content !== saved;
}

function newProject(name: string): NodeProject {
  const draft = starterGraph();
  const project = { id: crypto.randomUUID(), name, draft, dirty: false, view: { x: 0, y: 0, zoom: 1, previews: [draft.nodes[0].id] } };
  setProjectSaved(project);
  return project;
}
const initialProject = savedNodes?.active ?? newProject("Project 1");
const session: NodeSession = savedNodes ?? {
  projects: [initialProject],
  active: initialProject,
  media: [],
};
for (const project of savedNodes?.projects ?? []) {
  if (!project.dirty) setProjectSaved(project);
}
let confirmedFloatGraph: Graph | undefined;
function timeNodeIds(...graphs: (Graph | null | undefined)[]) {
  return new Set(graphs.flatMap(graph => graph?.nodes.filter(node => node.kind === "time").map(node => node.id) ?? []));
}
function syncPreviewTime(now: number, restart = false) {
  const { active, output, live } = session;
  previewTime.configure(graphTempoRate(active.draft), graphTimeUpdates(active.draft), now, restart);
  previewTime.trackNodes(timeNodeIds(active.draft, active === output ? live : undefined), now);
}
const timeStart = performance.now();
const timeGraph = session.live ?? initialProject.draft;
liveTime.configure(graphTempoRate(timeGraph), graphTimeUpdates(timeGraph), timeStart, true);
liveTime.trackNodes(timeNodeIds(session.live), timeStart);
syncPreviewTime(timeStart, true);
let mode: "nodes" | "code" = urlState || (isDesktop && localStorage.getItem(desktopModeKey) === "code") ? "code" : "nodes";
if (!urlState && hashLooksCorrupt(window.location.hash)) {
  // The link carried a v1 state envelope that didn't decode (truncated by a chat
  // app/proxy, hand-edited, etc.). Tell the user their work was dropped instead of
  // silently opening a fresh session.
  warn("This shared link looks corrupted or truncated — couldn't restore it, starting a fresh session instead.");
}
if (urlState) {
  initRegistry(urlState.media);
  currentCode = urlState.code;
  if (urlState.fft) applyFftConfig(urlState.fft);
} else {
  // Fresh session: greet the visitor with a random autostart-eligible example,
  // paired with the CDN defaults the media loader auto-pulls. Flashing examples
  // are excluded via `autostart: false`. Source names resolve at query time, so
  // it renders once the async defaults land — no re-eval needed.
  currentCode = (isDesktop ? localStorage.getItem(desktopCodeKey) : null) ?? (pickAutostartCode() || defaultCode);
  if (savedNodes) {
    initRegistry(savedNodes.media);
    if (savedNodes.fft) applyFftConfig(savedNodes.fft);
  }
}

setUrlWarnCallback((msg) => { if (msg) warn(msg); });
function saveWorkspace() {
  if (mode === "nodes" || isDesktop) {
    session.media = persistableMedia(getAllEntries());
    session.fft = getFftConfig();
    saveNodes(session);
  } else saveToUrl(currentCode, getAllEntries(), getFftConfig());
  if (isDesktop) {
    try { localStorage.setItem(desktopCodeKey, currentCode); }
    catch { /* The code remains available in the editor. */ }
  }
}

// --- editor ---
const codeEditor = setupEditor(
  document.getElementById("editor-wrap")!,
  currentCode,
  (code) => {
    currentCode = code;
    saveWorkspace();
  },
  mode === "code",
);

const nodeHost = document.getElementById("node-editor")!;
const codeBar = document.getElementById("nd-code-bar")!;
function refreshProjectTabs(focus = false) {
  nodeEditor.showProjectTabs(session.projects, session.active, session.output, focus);
}

function activateProject(project: NodeProject) {
  nodeEditor.showProject(project);
  session.active = project;
  const now = performance.now();
  syncPreviewTime(now, true);
  if (project === session.output) previewTime.alignNodes(timeNodeIds(session.live), liveTime, now);
}

function selectProject(project: NodeProject) {
  if (project === session.active) return;
  activateProject(project);
  refreshProjectTabs(true);
  saveWorkspace();
}

function addProject(project: NodeProject) {
  session.projects.push(project);
  selectProject(project);
  scheduleProjectCycle();
}

let nextProjectNumber = 2;
function untitledProject() {
  while (session.projects.some(project => project.name === `Project ${nextProjectNumber}`)) nextProjectNumber++;
  return newProject(`Project ${nextProjectNumber++}`);
}

let projectDialogOpen = false;
let closingProject = false;
let cycleTimer: number | undefined;

function scheduleProjectCycle(restart = false) {
  const { output, projects } = session;
  const cycle = mode === "nodes" && projects.length > 1 ? session.outputCycle : undefined;
  if (restart || !cycle?.enabled) {
    window.clearTimeout(cycleTimer);
    cycleTimer = undefined;
  }
  if (!output || !cycle?.enabled || cycleTimer !== undefined) return;
  cycleTimer = window.setTimeout(() => {
    cycleTimer = undefined;
    const next = projects[(projects.indexOf(output) + 1) % projects.length];
    const error = nodeEditor.run(next.draft, false, next.view);
    if (error) nodeEditor.showProjectError(`Cycle could not run “${next.name}”. ${error.message}`, "cycle");
  }, cycle.seconds * 1000);
}

function setOutputCycle(cycle: OutputCycle) {
  const previous = session.outputCycle;
  session.outputCycle = cycle;
  nodeEditor.clearProjectError("cycle");
  saveWorkspace();
  if (previous?.enabled !== cycle.enabled || previous?.seconds !== cycle.seconds) {
    scheduleProjectCycle(true);
  }
}

function projectName(filename: string) {
  return filename.replace(/\.(zip|txt)$/i, "").trim() || "Tab";
}

async function saveProject(project = session.active) {
  if (projectDialogOpen) return false;
  projectDialogOpen = true;
  try {
    nodeEditor.clearProjectError();
    const snapshot = projectContent(project);
    const file = await saveTabFile(project.name, prepareTabArchive(project));
    if (!file) return false;
    project.name = projectName(file);
    setProjectSaved(project, snapshot);
    refreshProjectTabs();
    saveWorkspace();
    return true;
  } catch (error) {
    nodeEditor.showProjectError(`Could not save tab. ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally { projectDialogOpen = false; }
}

async function closeProject(project: NodeProject) {
  if (closingProject || projectDialogOpen) return;
  closingProject = true;
  try {
    if (project.dirty) {
      const choice = await nodeEditor.confirmProjectClose(project.name);
      if (choice === "cancel") return;
      if (choice === "save" && (!(await saveProject(project)) || project.dirty)) return;
    }

    const index = session.projects.indexOf(project);
    if (session.active === project) {
      if (session.projects.length === 1) session.projects.push(untitledProject());
      activateProject(session.projects[index + 1] ?? session.projects[index - 1]);
    }
    session.projects.splice(index, 1);
    if (session.output === project) {
      session.output = undefined;
      session.live = null;
      confirmedFloatGraph = undefined;
      evalController.hush();
      const now = performance.now();
      liveControls.floats.bind(new Map(), graphTimeUpdates(session.active.draft), 0, now);
      liveTime.trackNodes(new Set(), now);
      liveMotions = new NodeMotions(liveTime);
      previews.refreshSceneSnapshot();
      syncPreviewTime(now);
      nodeEditor.clearOutput();
    }
    refreshProjectTabs(true);
    saveWorkspace();
  } finally {
    closingProject = false;
    scheduleProjectCycle();
  }
}

async function importTab() {
  if (projectDialogOpen) return;
  projectDialogOpen = true;
  try {
    nodeEditor.clearProjectError();
    const file = await openTabFile();
    if (!file) return;
    const document = await readTab(file).finally(() => file.close?.().catch(() => undefined));
    const loaded = { id: crypto.randomUUID(), name: projectName(file.name), dirty: false, ...document };
    setProjectSaved(loaded);
    addProject(loaded);
  } catch (error) {
    nodeEditor.showProjectError(`Could not import tab. ${error instanceof Error ? error.message : String(error)}`);
  } finally { projectDialogOpen = false; }
}

function showWorkspace(next: typeof mode) {
  const switched = mode !== next;
  mode = next;
  if (isDesktop) {
    try { localStorage.setItem(desktopModeKey, mode); }
    catch { /* The selected workspace remains active. */ }
  }
  document.body.classList.toggle("nd-mode", next === "nodes");
  nodeHost.hidden = next !== "nodes";
  codeBar.hidden = next !== "code";
  projection.setWorkspace(next === "nodes");
  if (next === "nodes") {
    cancelUrlSave();
    nodeEditor.refresh();
    // A code share hash opens the text workspace. Clear it when explicitly switching to nodes.
    if (loadFromUrl()) history.replaceState(null, "", location.pathname + location.search);
  } else {
    codeEditor.requestMeasure();
    codeEditor.focus();
  }
  measureSidebar();
  if (switched) scheduleProjectCycle();
}

const nodeEditor = new NodeEditor(nodeHost, {
  graph: session.active.draft,
  view: session.active.view,
  save: (graph, view) => {
    const project = session.projects.find(project => project.view === view)!;
    if (project.draft !== graph) {
      project.draft = graph;
      project.dirty = projectContent(project) !== savedProjectContents.get(project);
    }
    if (project === session.active) syncPreviewTime(performance.now());
    saveWorkspace();
  },
  setMotionFactor: (id, input, value) => {
    if (!session.live || session.active !== session.output) return false;
    const cycle = cpsController.tick(performance.now()).cycle;
    if (!liveMotions.setFactor(id, input, cycle, value)) return false;
    const live = session.live;
    session.live = { ...live, nodes: live.nodes.map(node => node.id === id ? { ...node, data: { ...node.data, [input]: value } } : node) };
    return true;
  },
  confirmNumber: (id, input, value, variableId) => {
    if (session.active !== session.output) return;
    const live = confirmedFloatGraph;
    if (!live || !live.nodes.some(node => node.kind === "floatMemory")) return;
    const graph = signalGraph(live);
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    const sourceNode = nodes.get(id);
    if (!sourceNode) return;
    const variable = sourceNode.kind === "variable" ? variableFor(graph, sourceNode) : undefined;
    if (sourceNode.kind === "variable" && (!variable || variable.id !== variableId || variable.type !== "number" ||
        graph.nodes.some(node => node.data.variable === variable.id && isVariableSetter(graph, node)))) return;
    const affected = new Set([id]);
    for (const source of affected) {
      const node = nodes.get(source);
      if (node?.kind === "floatMemory") continue;
      for (const edge of graph.edges) if (edge.from === source) affected.add(edge.to);
      if (node?.kind === "variable") {
        for (const other of graph.nodes) {
          if (other.kind === "variable" && other.data.variable === node.data.variable) affected.add(other.id);
        }
      }
    }
    const memories = graph.nodes.filter(node => node.kind === "floatMemory" && affected.has(node.id));
    if (!memories.length) return;
    const candidate = variable
      ? { ...live, variables: live.variables.map(item => item.id === variable.id ? { ...item, value } : item) }
      : { ...live, nodes: live.nodes.map(node => node.id === id ? { ...node, data: { ...node.data, [input]: value } } : node) };
    const now = performance.now();
    const cycle = cpsController.tick(now).cycle;
    try {
      const { floatInputs } = compileLiveGraph(candidate, nodeTransport, new NodeMotions(liveTime, liveMotions, cycle), liveControls);
      liveControls.floats.advance(cycle, now);
      const steps = memories.map(node => {
        const bindings = floatInputs.get(node.id);
        const updatedValue = (port: "value" | "reset") => {
          const updated = node.id === id ? port === input : graph.edges.some(edge =>
            edge.to === node.id && edge.input === port && affected.has(edge.from) && nodes.get(edge.from)?.kind !== "floatMemory");
          if (!updated) return NaN;
          const source = bindings?.[port];
          return Number(source instanceof Pattern ? source.queryArc(cycle, cycle)[0]?.value : source);
        };
        return { id: node.id, reset: Number.isFinite(updatedValue("reset")), value: updatedValue("value") };
      });
      for (const step of steps) {
        if (step.reset) liveControls.floats.reset(step.id, cycle);
        else liveControls.floats.add(step.id, step.value);
      }
      confirmedFloatGraph = candidate;
    } catch (error) {
      warn(error instanceof Error ? error.message : String(error));
    }
  },
  run: (graph, restart, view) => {
    const project = session.projects.find(project => project.view === view)!;
    restart ||= session.output !== project;
    try {
      const now = performance.now();
      const phase = cpsController.tick(now);
      liveTime.advance(phase.cycle, phase.cps, now);
      const motions = new NodeMotions(liveTime, restart ? undefined : liveMotions, restart ? 0 : phase.cycle);
      const next = compileLiveGraph(graph, nodeTransport, motions, liveControls);
      if (restart) {
        cpsController.reset(now);
        nodeTransport.reset(now);
      } else nodeTransport.advance(phase.cycle, phase.cps, now);
      liveMotions = motions;
      restoreRegistry(next.registry);
      if (graph.nodes.some(node => node.kind === "tempo")) cpsController.setCpm(next.tempo, now);
      else if (cpsController.cpsPattern || cpsController.cyclesPerSecond !== CYCLES_PER_SECOND) cpsController.setCps(CYCLES_PER_SECOND, now);
      liveTime.configure(graphTempoRate(graph), graphTimeUpdates(graph), now, restart);
      const activeTimeNodes = timeNodeIds(graph);
      liveTime.trackNodes(activeTimeNodes, now, restart ? undefined : previewTime);
      const playback = cpsController.tick(now);
      if (session.output && session.output !== project) liveControls.floats.bind(new Map(), graphTimeUpdates(graph), playback.cycle, now);
      liveControls.floats.bind(next.floatInputs, graphTimeUpdates(graph), playback.cycle, now);
      liveTime.advance(playback.cycle, playback.cps, now);
      previewTime.advance(playback.cycle, playback.cps, now);
      evalController.screens = next.screens;
      evalController.namedScreens = next.namedScreens;
      previews.refreshSceneSnapshot();
      session.live = graph;
      confirmedFloatGraph = graph;
      if (session.output !== project) {
        session.output = project;
        nodeEditor.updateProjectOutput(project);
      }
      syncPreviewTime(now, restart && session.active === project);
      if (session.active === project) previewTime.alignNodes(activeTimeNodes, liveTime, now);
      nodeEditor.clearProjectError("cycle");
      saveWorkspace();
      scheduleProjectCycle(true);
      return null;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  },
  projects: {
    select: selectProject, close: closeProject, create: () => addProject(untitledProject()), save: saveProject, load: importTab,
    importHydra: graph => {
      const project = newProject("Hydra Import");
      project.draft = graph;
      project.dirty = true;
      project.view.previews = [];
      addProject(project);
      nodeEditor.frameAll();
    },
    getCycle: () => session.outputCycle, setCycle: setOutputCycle,
  },
  openReference: entry => sidebarControls.openReference(entry),
  openOutput: () => projection.open(),
  bindProjectionToggle: button => projection.bindToggle(button),
});

document.getElementById("nd-show-nodes")!.addEventListener("click", () => showWorkspace("nodes"));
document.getElementById("nd-code-output")!.addEventListener("click", () => projection.open());

const setCode = window.pdSetCode;
window.pdSetCode = (code, evaluate) => { showWorkspace("code"); setCode(code, evaluate); };
const insertCode = window.pdInsertAtCursor;
window.pdInsertAtCursor = name => {
  const medium = mode === "nodes" ? resolveMedia(name) : undefined;
  if (medium) nodeEditor.addMedia(medium);
  else if (mode === "code") insertCode(name);
};

const sidebar = document.getElementById("sidebar-panel")!;
function measureSidebar() {
  const inset = sidebar.classList.contains("open") && innerWidth > 680 ? sidebar.offsetWidth + 24 : 24;
  document.body.style.setProperty("--nd-sidebar", `${inset}px`);
}
new ResizeObserver(measureSidebar).observe(sidebar);
new MutationObserver(measureSidebar).observe(sidebar, { attributes: true, attributeFilter: ["class"] });
const sidebarControls = setupSidebar(!urlState && !savedNodes, mode === "nodes" ? "videos" : undefined, example => {
  showWorkspace("nodes");
  nodeEditor.loadExample(createExampleGraph(example.name), !session.output || session.active === session.output);
  void loadExampleMedia(example.media ?? []);
});
addOnChange(() => { nodeEditor.mediaChanged(); saveWorkspace(); });
onTextureLibraryChange(() => nodeEditor.mediaChanged());
onFftConfigChange(saveWorkspace);
showWorkspace(mode);
refreshProjectTabs();
if (mode === "nodes") {
  if (session.live === null) nodeEditor.clearOutput();
  else if (session.outputCycle?.enabled === false && session.output !== session.active) nodeEditor.run();
  else nodeEditor.run(session.live ?? (savedNodes ? starterGraph() : initialProject.draft), false, session.output?.view);
}
window.addEventListener("pagehide", () => previews.dispose());
scheduleFrame();
