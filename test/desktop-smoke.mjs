import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

const args = process.argv.slice(2);
const executable = path.resolve(args.find(arg => arg !== "--benchmark") ?? "src-tauri/target/release/nodesdevil.exe");
const benchmark = args.includes("--benchmark");
const temp = await realpath(tmpdir());
const profile = await realpath(await mkdtemp(path.join(temp, "nodesdevil-smoke-")));
assert.equal(path.dirname(profile), temp);
const clip = path.join(profile, "local-show-clip.mp4");
const source = path.resolve("public/test-assets/hXJaBfcdCKM.mp4");
const appErrors = [];

async function localPort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

let app;
let browser;
async function launch() {
  const port = await localPort();
  const started = performance.now();
  app = spawn(executable, [], {
    windowsHide: true,
    env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: path.join(profile, "webview"),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: [
        `--remote-debugging-port=${port}`,
        ...(benchmark ? ["--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"] : []),
      ].join(" "),
      NODESDEVIL_DATA_DIR: path.join(profile, "media") },
  });
  let spawnError;
  app.on("error", error => { spawnError = error; });
  const endpoint = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (spawnError) throw spawnError;
    if (app.exitCode !== null) throw new Error(`Desktop app exited with code ${app.exitCode}`);
    if (await fetch(`${endpoint}/json/version`).then(response => response.ok).catch(() => false)) break;
    if (attempt === 119) throw new Error("WebView2 did not start");
    await delay(250);
  }
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? await context.waitForEvent("page", { timeout: 10000 });
  page.on("pageerror", error => appErrors.push(error.message));
  await context.route(/^https?:\/\/(?![^/]*\.localhost[/:]|127\.0\.0\.1[/:])/, route => route.abort());
  await page.waitForFunction(() => typeof window.pdSetCode === "function" && document.querySelector("#tab-videos input[type=file]"));
  return { page, context, readyMs: Math.round(performance.now() - started) };
}

async function stop() {
  await browser?.close().catch(() => undefined);
  browser = undefined;
  if (app?.pid && app.exitCode === null) {
    const exited = once(app, "exit");
    app.kill();
    await exited;
  }
  app = undefined;
}

async function workingSetMiB() {
  try {
    const session = await browser.newBrowserCDPSession();
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    await session.detach();
    const pids = [...new Set([app.pid, ...processInfo.map(process => process.id)])].filter(Number.isSafeInteger);
    const { stdout } = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum`,
    ], { windowsHide: true, encoding: "utf8" });
    const bytes = Number(stdout?.trim());
    return bytes > 0 ? Math.round(bytes / (1024 * 1024)) : null;
  } catch {
    return null;
  }
}

async function checkLiveControls(page) {
  const clips = ["red", "blue"].map(color => path.join(profile, `live-control-${color}.mp4`));
  await Promise.all(["red", "blue"].map((color, i) => cp(path.resolve(`public/test-assets/${color}.mp4`), clips[i])));
  await page.locator("#tab-videos input[type=file]").setInputFiles(clips);
  const imported = await page.waitForFunction(() => {
    const media = JSON.parse(localStorage.getItem("nodesdevil-session-v1")).media;
    const clips = ["red", "blue"].map(color => media.find(entry => entry.name === `live-control-${color}`));
    return clips.every(Boolean) && clips;
  });
  const [red, blue] = await imported.jsonValue();
  const graph = {
    nodes: [
      { id: "memory", kind: "floatMemory", x: 40, y: 80, data: {} },
      { id: "sum", kind: "expression", x: 295, y: 80, data: { mode: "add", b: 10 } },
      { id: "button", kind: "keyButton", x: 40, y: 275, data: {} },
      { id: "a", kind: "media", x: 40, y: 430, data: { media: red.id } },
      { id: "b", kind: "media", x: 40, y: 565, data: { media: blue.id } },
      { id: "mix", kind: "mixAB", x: 295, y: 430, data: {} },
      { id: "out", kind: "output", x: 550, y: 430, data: {} },
    ],
    edges: [
      { from: "memory", to: "sum", input: "a" },
      { from: "a", to: "mix", input: "a" },
      { from: "b", to: "mix", input: "b" },
      { from: "button", to: "mix", input: "mix" },
      { from: "mix", to: "out", input: "image" },
    ],
    variables: [],
  };
  const session = await page.evaluate(graph => ({
    ...JSON.parse(localStorage.getItem("nodesdevil-session-v1")),
    draft: graph, live: graph, view: { x: 0, y: 0, zoom: 0.75, previews: ["memory", "sum", "button"] },
  }), graph);
  // Seed the new document after the old workspace has finished saving.
  await page.context().addInitScript(({ origin, session }) => {
    if (location.origin !== origin || sessionStorage.getItem("nodesdevil-smoke-seeded")) return;
    sessionStorage.setItem("nodesdevil-smoke-seeded", "1");
    localStorage.setItem("nodesdevil-session-v1", JSON.stringify(session));
    localStorage.setItem("nodesdevil-desktop-mode", "nodes");
  }, { origin: new URL(page.url()).origin, session });
  await page.reload();
  const waitValue = (id, value) => page.waitForFunction(({ id, value }) =>
    document.querySelector(`[data-node-id="${id}"] .nd-preview-status`)?.textContent === String(value), { id, value });
  const memory = page.locator('[data-node-id="memory"]');
  const field = memory.getByRole("spinbutton", { name: "Input", exact: true });
  try {
    await waitValue("memory", 0);
  } catch (error) {
    const state = await page.evaluate(() => ({
      cards: [...document.querySelectorAll(".nd-node")].map(node => [node.dataset.nodeId, node.querySelector(".nd-preview-status")?.textContent]),
      mode: localStorage.getItem("nodesdevil-desktop-mode"),
      graph: JSON.parse(localStorage.getItem("nodesdevil-session-v1")).draft.nodes.map(({ id, kind }) => [id, kind]),
    }));
    throw new Error(`The live graph did not reopen: ${JSON.stringify({ ...state, appErrors })}`, { cause: error });
  }
  await field.fill("2");
  for (const value of [2, 4, 6]) {
    await field.press("Enter");
    await waitValue("memory", value);
  }
  await field.fill("-1");
  await field.press("Enter");
  await waitValue("sum", 15);
  const reset = memory.getByRole("spinbutton", { name: "Reset", exact: true });
  await reset.fill("0");
  await reset.press("Enter");
  await waitValue("memory", 0);
  await waitValue("sum", 10);
  await field.fill("2");
  await field.press("Enter");
  await waitValue("memory", 2);
  await reset.press("Enter");
  await waitValue("memory", 0);
  await field.fill("5");
  await field.press("Enter");
  await waitValue("memory", 5);
  const key = page.locator('[data-node-id="button"] input[list]');
  const suggestions = await key.getAttribute("list");
  assert.ok(await page.locator(`[id="${suggestions}"] option[value="P"]`).count());
  await key.fill("p");
  await key.press("Tab");
  await page.locator(".nd-toolbar .nd-run").click();
  await waitValue("memory", 5);
  await page.reload();
  await waitValue("memory", 0);
  assert.equal(await key.inputValue(), "p");

  await page.evaluate(() => {
    const open = window.open.bind(window);
    window.open = (...args) => window.testProjection = open(...args);
  });
  await page.getByRole("button", { name: "Open Output", exact: true }).filter({ visible: true }).click();
  const waitImage = channel => page.waitForFunction(channel => {
    const canvas = window.testProjection?.document.querySelector("canvas");
    if (!canvas) return false;
    const pixel = canvas.getContext("2d").getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data;
    return pixel[channel] > 200 && pixel[2 - channel] < 30;
  }, channel);
  await page.bringToFront();
  await waitImage(0);
  await page.keyboard.down("p");
  await waitValue("button", 1);
  await waitImage(2);
  await page.keyboard.up("p");
  await waitValue("button", 0);
  await waitImage(0);

  await page.evaluate(() => {
    const { draft, media } = JSON.parse(localStorage.getItem("nodesdevil-session-v1"));
    window.pdSetCode(`nodeGraph(${JSON.stringify(draft)}, ${JSON.stringify(media)})`, true);
    document.activeElement?.blur();
  });
  await waitImage(0);
  await page.keyboard.down("p");
  await waitImage(2);
  await page.keyboard.up("p");
  await waitImage(0);
  await page.evaluate(() => window.testProjection.close());
}

function entryOnDisk(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("nodesdevil-session-v1"))?.media.find(entry => entry.name === "local-show-clip"));
}

async function videoSize(page, directory, file) {
  return page.evaluate(async ({ directory, file }) => {
    const { invoke, convertFileSrc } = window.__TAURI__.core;
    const { root } = await invoke("media_library");
    const video = document.createElement("video");
    video.muted = true;
    video.crossOrigin = "anonymous";
    video.src = convertFileSrc(`${root}/${directory}/${file}`);
    await new Promise((resolve, reject) => {
      video.onloadeddata = resolve;
      video.onerror = () => reject(new Error(`Could not load ${video.src} (${video.error?.message})`));
      setTimeout(() => reject(new Error(`Timed out loading ${video.src}`)), 12000);
    });
    return [video.videoWidth, video.videoHeight];
  }, { directory, file });
}

async function benchmarkLiveOutput(page) {
  const sources = await Promise.all(Array.from({ length: 4 }, async (_, index) => {
    const name = `livebench${index}`;
    const file = path.join(profile, `${name}.mp4`);
    const encoder = spawn(process.env.NODESDEVIL_FFMPEG ?? "ffmpeg", [
      "-hide_banner", "-v", "error", "-filter_threads", "1", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=60:d=3",
      "-vf", `hue=h=${index * 70}`, "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2", "-pix_fmt", "yuv420p", file,
    ], { windowsHide: true, stdio: "inherit" });
    const [exit] = await once(encoder, "exit");
    assert.equal(exit, 0, `Could not create fixture ${name}`);
    return { name, file };
  }));
  await page.locator("#tab-videos input[type=file]").setInputFiles(sources.map(source => source.file));
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("nodesdevil-session-v1"))?.media.filter(entry => entry.name.startsWith("livebench")).length === 4, undefined, { timeout: 60000 });
  const scene = sources.map(({ name }, index) =>
    `s('${name}').barrel(.15).huerot(.3).render().pixelate(6).grid(2, 2, ${index}).scale(.8)`).join(", ");
  await page.evaluate(scene => window.pdSetCode(`$: stack(${scene})`, true), scene);
  await page.waitForFunction(() => window._pdActiveVideoEls?.length === 4 && window._pdActiveVideoEls.every(video => video.readyState >= 2), undefined, { timeout: 20000 });

  return page.evaluate(async scene => {
    const output = window.testProjection;
    output.resizeTo(1920 / output.devicePixelRatio + output.outerWidth - output.innerWidth,
      1080 / output.devicePixelRatio + output.outerHeight - output.innerHeight);
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const p95 = values => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * .95) - 1] : null;
    const target = output.document.querySelector("canvas");
    const probe = new OffscreenCanvas(1, 1);
    const pixels = probe.getContext("2d", { willReadFrequently: true });
    const metrics = window.pdMetrics.interFrameTimes;
    const library = JSON.parse(localStorage.getItem("nodesdevil-session-v1")).media.filter(entry => entry.name.startsWith("livebench"));
    const measurements = [];
    await pause(10000);
    for (let run = 0; run < 3; run++) {
      const gaps = [];
      const updates = [];
      const push = metrics.push;
      let preparedEncoder = null;
      let preparationMs = null;
      const prepareStart = performance.now();
      const job = run === 0 ? Promise.resolve() : window.__TAURI__.core.invoke("prepare_media", {
        key: library[run].url.slice("local-media:".length),
      }).then(encoder => { preparedEncoder = encoder; preparationMs = Math.round(performance.now() - prepareStart); });
      metrics.push = (...values) => { gaps.push(...values); return push.apply(metrics, values); };
      const until = performance.now() + 60000;
      try {
        let red = true;
        while (performance.now() < until) {
          const color = red ? "#ff0000" : "#00ff00";
          const sent = performance.now();
          window.pdEval(`$: stack(${scene},color('${color}').width(.05).height(.05).x(.5).y(.5))`);
          let timestamp = null;
          for (let attempt = 0; attempt < 8; attempt++) {
            await Promise.race([new Promise(resolve => output.requestAnimationFrame(resolve)), pause(200)]);
            pixels.drawImage(target, target.width >> 1, target.height >> 1, 1, 1, 0, 0, 1, 1);
            const rgba = pixels.getImageData(0, 0, 1, 1).data;
            if (red ? rgba[0] > 240 && rgba[1] < 16 : rgba[1] > 240 && rgba[0] < 16) {
              timestamp = performance.now() - sent;
              break;
            }
          }
          updates.push(timestamp);
          red = !red;
          await pause(1000);
        }
        await job;
      } finally {
        metrics.push = push;
      }
      const missedSlots = gaps.reduce((total, ms) => total + Math.max(0, Math.round(ms / (1000 / 60)) - 1), 0);
      measurements.push({ run: run + 1, framesDrawn: gaps.length, p95DrawGapMs: p95(gaps),
        estimatedMissed60HzPercent: missedSlots / (gaps.length + missedSlots) * 100,
        p95UpdateToOutputCanvasMs: p95(updates.filter(value => value !== null)), missingUpdates: updates.filter(value => value === null).length,
        preparedEncoder, preparationMs });
    }
    return { output: [target.width, target.height], input: [1920, 1080], metrics: measurements };
  }, scene);
}

try {
  await cp(source, clip);
  let { page, readyMs } = await launch();
  const idleWorkingSetMiB = await workingSetMiB();
  await page.locator('.nd-node[data-kind="texture"] .nd-node-head').click({ position: { x: 4, y: 8 } });
  await page.getByText("Preview: Texture", { exact: true }).waitFor();
  await page.locator('.nd-node[data-kind="output"] .nd-node-head').click({ position: { x: 4, y: 8 } });
  await page.getByText("Preview: Output", { exact: true }).waitFor();
  await page.locator("#tab-videos input[type=file]").setInputFiles(clip);
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("nodesdevil-session-v1"))?.media.some(entry => entry.name === "local-show-clip"));
  const entry = await entryOnDisk(page);
  assert.match(entry.url, /^local-media:/);
  const file = entry.url.slice("local-media:".length);
  assert.deepEqual(await readFile(path.join(profile, "media", "library", file)), await readFile(source));
  const originalSize = await videoSize(page, "library", file);
  assert.ok(originalSize[0] > 0);

  const videos = page.locator("#tab-videos");
  if (!await videos.isVisible()) await page.locator("#sidebar-toggle").click();
  await videos.getByRole("button", { name: "Switch to edit view" }).click();
  const row = videos.locator(`[data-entry-id="${entry.id}"]`);
  await row.locator(".vid-url").focus();
  await videos.getByRole("searchbox").focus();
  assert.equal((await entryOnDisk(page)).url, entry.url);
  await row.getByRole("button", { name: "Prepare", exact: true }).click();
  await page.waitForFunction(id => JSON.parse(localStorage.getItem("nodesdevil-session-v1"))?.media
    .find(entry => entry.id === id)?.url.startsWith("local-media:prepared/"), entry.id, { timeout: 30000 });
  const preparationStatus = await page.locator(".pd-toast").filter({ hasText: /Prepared with/ }).textContent();
  assert.deepEqual(await videoSize(page, "prepared", `${file}.mp4`), originalSize.map(n => n + n % 2));
  const renderer = await page.evaluate(() => {
    const gl = document.getElementById("c").getContext("webgl2");
    const extension = gl.getExtension("WEBGL_debug_renderer_info");
    return extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  });

  await page.evaluate(() => {
    const open = window.open.bind(window);
    window.open = (...args) => window.testProjection = open(...args);
  });
  await page.getByRole("button", { name: "Open Output", exact: true }).filter({ visible: true }).click();
  await page.waitForFunction(() => window.testProjection && !window.testProjection.closed &&
    window.testProjection.document.querySelector('canvas[aria-label^="NodesDevil live output"]'), undefined, { timeout: 10000 });
  await page.evaluate(() => window.pdSetCode("$: color('#ff00ff')", true));
  await page.waitForFunction(() => {
    const canvas = window.testProjection.document.querySelector("canvas");
    const [red, green, blue] = canvas.getContext("2d").getImageData(1, 1, 1, 1).data;
    return red > 230 && green < 20 && blue > 230;
  });
  if (benchmark) console.log(JSON.stringify({ liveBenchmark: await benchmarkLiveOutput(page) }));
  await page.evaluate(() => window.testProjection.close());

  await checkLiveControls(page);
  const savedCode = "$: s('local-show-clip').huerot(0.2)";
  await page.evaluate(code => window.pdSetCode(code, true), savedCode);
  await page.waitForFunction(code => localStorage.getItem("nodesdevil-desktop-code") === code, savedCode);
  await rename(clip, path.join(profile, "moved-source.mp4"));
  await stop();
  await unlink(path.join(profile, "media", "prepared", `${file}.mp4`));
  ({ page } = await launch());
  assert.equal((await entryOnDisk(page))?.id, entry.id);
  assert.deepEqual(await videoSize(page, "library", file), originalSize);
  assert.equal(await page.locator(".cm-content").textContent(), savedCode);
  await page.waitForFunction(() => window._pdActiveVideoEls?.some(video =>
    video.readyState >= 2 && decodeURIComponent(video.src).replaceAll("\\", "/").includes("/library/")));
  assert.deepEqual(appErrors, []);
  console.log(JSON.stringify({ executable, readyMs, idleWorkingSetMiB, renderer, preparationStatus, decodedVideo: originalSize, copiedAndPrepared: true, previewTitle: true, projectionWindow: true, liveControls: true, offlineRestart: true }));
} finally {
  await stop();
  await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
}
