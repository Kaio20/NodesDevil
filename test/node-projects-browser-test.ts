import assert from "node:assert/strict";
import { TextWriter, Uint8ArrayReader, ZipReader } from "@zip.js/zip.js";
import { startHarness } from "./harness";

const { page, close } = await startHarness({
  headless: true,
  viewport: { width: 1200, height: 800 },
  pinMediaToOrigin: true,
});

try {
  const tabs = page.getByRole("tablist", { name: "Projects" });
  const plus = page.locator('.nd-project-controls summary[aria-label="Add Project"]');
  const cycleButton = page.locator(".nd-project-controls").getByRole("button", { name: "Cycle", exact: true });
  const menu = page.locator(".nd-brand summary");
  const run = page.locator(".nd-playback-controls").getByRole("button", { name: "Run", exact: true });
  const projection = page.locator(".nd-playback-controls").getByRole("button", { name: "Projection", exact: true });
  const output = page.locator(".nd-playback-controls").getByRole("button", { name: "Open Output", exact: true });
  const add = page.locator(".nd-edit-controls").getByRole("button", { name: "Add Node", exact: true });
  const variables = page.locator(".nd-edit-controls").getByRole("button", { name: "Variables", exact: true });
  const firstTab = tabs.getByRole("tab").first();
  await firstTab.waitFor();
  for (const width of [1850, 1200, 720]) {
    await page.setViewportSize({ width, height: 800 });
    // Let the sidebar ResizeObserver apply the new inset before reading the layout.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await firstTab.evaluate(tab => {
      const strip = tab.closest(".nd-project-controls")!;
      const plus = strip.querySelector("summary")!;
      const cycle = strip.querySelector(".nd-project-cycle-toggle")!;
      const canvas = document.querySelector(".nd-viewport")!;
      const toolbarButton = document.querySelector(".nd-edit-controls > button")!;
      const tabBounds = tab.getBoundingClientRect();
      const style = getComputedStyle(tab);
      return {
        inset: tabBounds.left - strip.getBoundingClientRect().left,
        plusGap: plus.getBoundingClientRect().left - tabBounds.right,
        cycleGap: cycle.getBoundingClientRect().left - plus.getBoundingClientRect().right,
        canvasGap: canvas.getBoundingClientRect().top - tabBounds.bottom,
        matchesButtonRadius: style.borderTopLeftRadius === getComputedStyle(toolbarButton).borderTopLeftRadius,
        bottomRadius: parseFloat(style.borderBottomLeftRadius),
        matchesCanvas: style.backgroundColor === getComputedStyle(canvas).backgroundColor,
      };
    });
    assert(layout.inset >= 0 && layout.inset <= 10, `Tabs should start near the left edge at ${width}px`);
    assert(layout.plusGap >= 0 && layout.plusGap <= 6, `Plus gap at ${width}px should be 0–6px, got ${layout.plusGap}px`);
    assert(layout.cycleGap >= 0 && layout.cycleGap <= 6, "Cycle belongs beside the add-project button");
    assert(Math.abs(layout.canvasGap) <= 1, `The selected tab should meet the canvas at ${width}px`);
    assert(layout.matchesButtonRadius && layout.bottomRadius === 0);
    assert(layout.matchesCanvas);
    const compact = await page.locator("#node-editor").evaluate(editor => editor.clientWidth <= 680);
    assert.equal((await add.innerText()).trim(), compact ? "Node" : "Add Node");
    for (const [control, label, icon] of [[run, "Run", "play"], [projection, "Projection", "projector-screen"],
      [output, "Open Output", "paper-plane-tilt"]] as const) {
      assert.equal((await control.innerText()).trim(), compact ? "" : label);
      assert(await control.locator(`.ph-${icon}`).isVisible());
    }
    await variables.click();
    await page.locator("#nd-variables").waitFor();
    await variables.click();
  }
  await page.setViewportSize({ width: 1200, height: 800 });
  const savedProjects: { name: string; bytes: Buffer }[] = [];
  await page.exposeFunction("recordProjectSave", (name: string, bytes: number[]) => {
    savedProjects.push({ name, bytes: Buffer.from(bytes) });
  });
  const savePicker = `window.showSaveFilePicker = async ({ suggestedName }) => {
    if (!suggestedName.endsWith(".zip")) throw new Error("Expected a tab ZIP filename");
    return {
      name: "My project.zip",
      async createWritable() {
        const chunks = [];
        return new WritableStream({
          write(bytes) { chunks.push(bytes.slice()); },
          async close() {
            const bytes = await new Blob(chunks).arrayBuffer();
            await window.recordProjectSave(suggestedName, [...new Uint8Array(bytes)]);
          },
        });
      },
    };
  };`;
  await page.addInitScript({ content: savePicker });
  await page.evaluate(savePicker);

  const waitColor = (channel: 0 | 2 | null) => page.waitForFunction(channel => {
    (window as any).pdRenderAt(0, 0.5);
    const source = document.querySelector<HTMLCanvasElement>("#c")!;
    const sample = document.createElement("canvas");
    sample.width = sample.height = 1;
    const context = sample.getContext("2d")!;
    context.drawImage(source, source.width >> 1, source.height >> 1, 1, 1, 0, 0, 1, 1);
    const rgba = context.getImageData(0, 0, 1, 1).data;
    if (channel === null) return rgba[0] < 20 && rgba[1] < 20 && rgba[2] < 20;
    return rgba[channel] > 220 && rgba[2 - channel] < 30;
  }, channel);
  const projectText = (color: "red" | "blue") => JSON.stringify({
    format: "nodesdevil-project",
    version: 1,
    draft: {
      nodes: [
        { id: "color", kind: "screen", x: 35, y: 120, data: { pattern: color } },
        { id: "output", kind: "output", x: 330, y: 120, data: {} },
      ],
      edges: [{ from: "color", to: "output", input: "image" }],
      variables: [],
    },
    view: { x: 40, y: 20, zoom: 0.8, previews: [] },
    media: [],
  });
  const pickProject = async (name: string, contents: string | Buffer, fromPlus: boolean) => {
    await (fromPlus ? plus : menu).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Import Tab" }).click();
    await (await chooser).setFiles({
      name, mimeType: name.endsWith(".zip") ? "application/zip" : "text/plain", buffer: Buffer.from(contents),
    });
  };
  const readManifest = async ({ bytes }: { bytes: Buffer }) => {
    const zip = new ZipReader(new Uint8ArrayReader(new Uint8Array(bytes)), { useWebWorkers: false });
    try {
      const entries = await zip.getEntries();
      const manifest = entries.find(entry => entry.filename === "tab.json");
      assert(manifest && !manifest.directory);
      return {
        manifest: JSON.parse(await manifest.getData(new TextWriter(), { checkSignature: true })),
        files: entries.map(entry => entry.filename),
      };
    } finally { await zip.close(); }
  };

  assert.equal(await page.getByRole("button", { name: /^(Code|Export Code)$/ }).count(), 0);
  const navigation = page.locator(".nd-navigation");
  assert.equal(await navigation.getByRole("button", { name: "Frame All" }).locator(".ph-frame-corners").count(), 1);
  await navigation.getByRole("button", { name: "Undo" }).waitFor();
  await navigation.getByRole("button", { name: "Redo" }).waitFor();

  await pickProject("Red.txt", projectText("red"), false);
  await tabs.getByRole("tab", { name: "Red", selected: true }).waitFor();
  await run.click();
  await waitColor(0);

  await pickProject("Blue.txt", projectText("blue"), true);
  const blue = tabs.getByRole("tab", { name: "Blue", exact: true });
  await blue.waitFor();
  assert.equal(await blue.getAttribute("aria-selected"), "true");
  await tabs.getByRole("tab", { name: "Red (in output)" }).waitFor();
  await waitColor(0);
  const screen = page.locator('[data-node-id="color"] input').first();
  await screen.fill("lime");
  await waitColor(0);
  await tabs.getByRole("tab", { name: "Red (in output)" }).click();
  assert.equal(await screen.inputValue(), "red");
  await blue.click();
  assert.equal(await screen.inputValue(), "lime");
  await navigation.getByRole("button", { name: "Undo" }).click();
  assert.equal(await screen.inputValue(), "blue");

  await menu.click();
  await page.getByRole("button", { name: "Save Tab" }).click();
  const savedTab = tabs.getByRole("tab", { name: "My project", selected: true });
  const saveError = page.getByRole("alert").filter({ hasText: "Could not save tab" });
  await savedTab.or(saveError).waitFor();
  if (await saveError.isVisible()) assert.fail(await saveError.innerText());
  assert.equal(savedProjects[0].name, "Blue.zip");
  const { manifest: saved } = await readManifest(savedProjects[0]);
  assert.equal(saved.draft.nodes[0].data.pattern, "blue");
  assert.equal(saved.view.zoom, 0.8);
  await pickProject("Copy.zip", savedProjects[0].bytes, true);
  await tabs.getByRole("tab", { name: "Copy", selected: true }).waitFor();
  assert.equal(await tabs.getByRole("tab").count(), 4);
  await waitColor(0);
  await run.click();
  await waitColor(2);
  await tabs.getByRole("tab", { name: "Red", exact: true }).click();
  await waitColor(2);
  await page.reload();
  await tabs.getByRole("tab", { name: "Red", selected: true }).waitFor();
  await tabs.getByRole("tab", { name: "Copy (in output)" }).waitFor();
  await waitColor(2);

  await pickProject("Broken.txt", "{}", true);
  await page.getByRole("alert").filter({ hasText: "Could not import tab" }).waitFor();
  assert.equal(await tabs.getByRole("tab").count(), 4);

  const closeTab = (name: string) => tabs.getByRole("button", { name: `Close ${name}`, exact: true });
  const confirmClose = page.getByRole("dialog", { name: /Save changes/ });
  await closeTab("My project").click();
  await closeTab("My project").waitFor({ state: "detached" });
  assert.equal(await tabs.getByRole("tab", { selected: true }).textContent(), "Red");

  await screen.fill("lime");
  await closeTab("Red").click();
  await confirmClose.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await screen.inputValue(), "lime");
  await page.reload();
  await closeTab("Red").click();
  await confirmClose.waitFor();
  await page.evaluate(`window.showSaveFilePicker = async () => { throw new DOMException("Canceled", "AbortError"); };`);
  await confirmClose.getByRole("button", { name: "Save Tab" }).click();
  await confirmClose.waitFor({ state: "hidden" });
  assert.equal(await screen.inputValue(), "lime");
  await page.evaluate(savePicker);
  await closeTab("Red").click();
  await confirmClose.getByRole("button", { name: "Save Tab" }).click();
  await closeTab("Red").waitFor({ state: "detached" });
  assert.equal(savedProjects[1].name, "Red.zip");
  assert.equal((await readManifest(savedProjects[1])).manifest.draft.nodes[0].data.pattern, "lime");
  await tabs.getByRole("tab", { name: "Copy (in output)", selected: true }).waitFor();
  await waitColor(2);

  await pickProject("Discard.txt", projectText("red"), true);
  await tabs.getByRole("tab", { name: "Discard", selected: true }).waitFor();
  await screen.fill("blue");
  await tabs.getByRole("tab", { name: "Copy (in output)" }).click();
  await closeTab("Discard").click();
  await confirmClose.getByRole("button", { name: "Discard Changes" }).click();
  await closeTab("Discard").waitFor({ state: "detached" });
  await waitColor(2);

  await closeTab("Copy").click();
  await closeTab("Copy").waitFor({ state: "detached" });
  await waitColor(null);
  await closeTab("Project 1").click();
  await closeTab("Project 1").waitFor({ state: "detached" });
  assert.equal(await tabs.getByRole("tab").count(), 1);
  await page.reload();
  await tabs.getByRole("tab", { selected: true }).waitFor();
  await waitColor(null);

  const emptyName = (await tabs.getByRole("tab", { selected: true }).textContent())!.trim();
  await pickProject("Cycle red.txt", projectText("red"), true);
  await tabs.getByRole("tab", { name: "Cycle red", selected: true }).waitFor();
  await closeTab(emptyName).click();
  await closeTab(emptyName).waitFor({ state: "detached" });
  await pickProject("Cycle blue.txt", projectText("blue"), true);
  await tabs.getByRole("tab", { name: "Cycle blue", selected: true }).waitFor();
  const cycleBlue = tabs.getByRole("tab", { name: "Cycle blue (in output)" });
  const cycleRed = tabs.getByRole("tab", { name: "Cycle red (in output)", selected: true });
  await run.click();
  await cycleBlue.waitFor();
  assert.equal(await cycleButton.count(), 1);
  assert.equal(await tabs.getByRole("button", { name: /^Cycle(?: |$)/ }).count(), 0);
  const openCycle = async () => {
    await cycleButton.click();
    const form = page.getByRole("form", { name: "Output Cycle", exact: true });
    await form.waitFor();
    return form;
  };
  const editingRed = tabs.getByRole("tab", { name: /^Cycle red(?: \(in output\))?$/, selected: true });
  await tabs.getByRole("tab", { name: "Cycle red", exact: true }).click();
  const firstCycle = await openCycle();
  const firstDuration = firstCycle.getByRole("textbox", { name: "Duration" });
  assert.equal(await firstDuration.inputValue(), "00:00:00");
  await firstCycle.getByRole("checkbox", { name: "Enable Cycle" }).check();
  await firstCycle.getByRole("button", { name: "Apply" }).click();
  assert(await firstCycle.isVisible(), "An enabled cycle needs a nonzero duration");
  await firstDuration.fill("00:00:02");
  await firstCycle.getByRole("button", { name: "Apply" }).click();
  await cycleRed.waitFor();
  await waitColor(0);
  await cycleBlue.waitFor();
  assert(await editingRed.isVisible(), "Cycle must leave the edited tab selected");
  assert.equal(await screen.inputValue(), "red");
  await waitColor(2);

  const retime = await openCycle();
  await retime.getByRole("textbox", { name: "Duration" }).fill("00:00:10");
  await retime.getByRole("button", { name: "Apply" }).click();
  await tabs.getByRole("tab", { name: /^Cycle blue(?: \(in output\))?$/ }).click();
  await run.click();
  await menu.click();
  await page.getByRole("button", { name: "Save Tab" }).click();
  await tabs.getByRole("tab", { name: "My project (in output)", selected: true }).waitFor();
  const { manifest: cycleTab } = await readManifest(savedProjects.at(-1)!);
  assert.equal(cycleTab.cycle, undefined, "Cycle is a workspace setting");
  await page.reload();
  const restoredCycle = await openCycle();
  assert(await restoredCycle.getByRole("checkbox", { name: "Enable Cycle" }).isChecked());
  assert.equal(await restoredCycle.getByRole("textbox", { name: "Duration" }).inputValue(), "00:00:10");
  await restoredCycle.getByRole("checkbox", { name: "Enable Cycle" }).uncheck();
  await restoredCycle.getByRole("button", { name: "Apply" }).click();
  await tabs.getByRole("tab", { name: "Cycle red", exact: true }).click();
  await waitColor(2);
  await run.click();
  await cycleRed.waitFor();
  await waitColor(0);
  await tabs.getByRole("tab", { name: "My project", exact: true }).click();
  await waitColor(0);
  await page.reload();
  await tabs.getByRole("tab", { name: "My project (in output)", selected: true }).waitFor();
  await waitColor(2);

  const invalidProject = JSON.parse(projectText("blue"));
  invalidProject.draft.edges = [];
  await pickProject("Invalid cycle.txt", JSON.stringify(invalidProject), true);
  await tabs.getByRole("tab", { name: "Invalid cycle", selected: true }).waitFor();
  await tabs.getByRole("tab", { name: "Cycle red", exact: true }).click();
  const retryCycle = await openCycle();
  await retryCycle.getByRole("checkbox", { name: "Enable Cycle" }).check();
  await retryCycle.getByRole("textbox", { name: "Duration" }).fill("00:00:01");
  await retryCycle.getByRole("button", { name: "Apply" }).click();
  await page.getByRole("alert").filter({ hasText: /Cycle could not run.*Invalid cycle/ }).waitFor();
  assert(await editingRed.isVisible());
  await waitColor(2);
  const stopCycle = await openCycle();
  await stopCycle.getByRole("checkbox", { name: "Enable Cycle" }).uncheck();
  await stopCycle.getByRole("button", { name: "Apply" }).click();
  await closeTab("Invalid cycle").click();
  await closeTab("Invalid cycle").waitFor({ state: "detached" });
  const legacyProject = { ...cycleTab, format: "nodesdevil-project", cycle: { enabled: true, seconds: 10 } };
  await pickProject("Imported legacy cycle.txt", JSON.stringify(legacyProject), true);
  await tabs.getByRole("tab", { name: "Imported legacy cycle", selected: true }).waitFor();
  const importedCycle = await openCycle();
  assert(!(await importedCycle.getByRole("checkbox", { name: "Enable Cycle" }).isChecked()));
  assert.equal(await importedCycle.getByRole("textbox", { name: "Duration" }).inputValue(), "00:00:01");
  await importedCycle.getByRole("button", { name: "Apply" }).click();

  for (let index = 0; index < 12; index++) {
    await plus.click();
    await page.getByRole("button", { name: "New Project" }).click();
  }
  await tabs.evaluate(list => { list.scrollLeft = 0; });
  await tabs.hover();
  await page.mouse.wheel(0, 300);
  await page.waitForFunction(() => document.querySelector(".nd-project-tabs")!.scrollLeft > 0);
  assert(await plus.isVisible());
  await waitColor(2);

  const asset = await page.evaluate(async () => {
    const [url, unused] = ["blue", "red"].map(color => URL.createObjectURL(new Blob(
      [`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${color}"/></svg>`],
      { type: "image/svg+xml" },
    )));
    const addMedia = (window as any).pdAddMedia;
    const first = addMedia(url, "personalBlue", "image", "textures", undefined, "blue.svg");
    const second = addMedia(url, "sameImage", "image", "textures", undefined, "blue.svg");
    addMedia(unused, "unusedImage", "image", "textures", undefined, "unused.svg");
    const clip = await (await fetch("/test-assets/blue.mp4")).blob();
    const video = addMedia(URL.createObjectURL(clip), "localVideo", "video", "videos", undefined, "blue.mp4");
    video.trim = { begin: 0.25, end: 0.75 };
    return { first: first.id, second: second.id, video: video.id };
  });
  const textureTab = JSON.parse(projectText("blue"));
  textureTab.draft.nodes[0] = { id: "color", kind: "texture", x: 35, y: 120, data: { media: asset.first } };
  textureTab.draft.nodes.push({ id: "extra", kind: "texture", x: 35, y: 360, data: { media: asset.second } });
  textureTab.draft.nodes.push({ id: "named", kind: "screen", x: 35, y: 600, data: { pattern: "[personalBlue red]" } });
  textureTab.draft.nodes.push({ id: "video", kind: "video", x: 350, y: 480, data: { "clip-1": asset.video } });
  await pickProject("Local textures.txt", JSON.stringify(textureTab), true);
  await tabs.getByRole("tab", { name: "Local textures", selected: true }).waitFor();
  await menu.click();
  await page.getByRole("button", { name: "Save Tab" }).click();
  await tabs.getByRole("tab", { name: "My project", exact: true, selected: true }).or(saveError).waitFor();
  if (await saveError.isVisible()) assert.fail(await saveError.innerText());
  const archive = savedProjects.at(-1)!;
  const { manifest: textureManifest, files } = await readManifest(archive);
  assert.deepEqual(files, ["assets/1.svg", "assets/2.mp4", "tab.json"]);
  assert.deepEqual(textureManifest.media.map((entry: { name: string }) => entry.name), ["personalBlue", "sameImage", "localVideo"]);
  assert.deepEqual(textureManifest.media[2].trim, { begin: 0.25, end: 0.75 });

  // Reload removes the original session's blob URLs. Import a different image under the same ID and name.
  await page.reload();
  const collision = JSON.parse(JSON.stringify(textureTab));
  collision.draft.nodes = collision.draft.nodes.slice(0, 2);
  collision.media = [{ id: asset.first, name: "personalBlue", type: "image", collection: "textures",
    url: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/></svg>' }];
  await pickProject("Existing asset.txt", JSON.stringify(collision), true);
  await tabs.getByRole("tab", { name: "Existing asset", selected: true }).waitFor();
  await run.click();
  await waitColor(0);

  await pickProject("Portable textures.zip", archive.bytes, true);
  await tabs.getByRole("tab", { name: "Portable textures", selected: true }).waitFor();
  const imported = await page.evaluate(() => JSON.parse(localStorage.getItem("nodesdevil-session-v1")!));
  assert.notEqual(imported.draft.nodes[0].data.media, asset.first);
  assert.equal(imported.draft.nodes.find((node: { id: string }) => node.id === "named").data.pattern, "[personalBlue2 red]");
  assert.equal(imported.draft.nodes.find((node: { id: string }) => node.id === "video").data["clip-1"], asset.video);
  assert.deepEqual(imported.media.find((entry: { id: string }) => entry.id === asset.video).trim, { begin: 0.25, end: 0.75 });
  await run.click();
  await waitColor(2);
  await page.reload();
  await tabs.getByRole("tab", { name: "Portable textures (in output)", selected: true }).waitFor();
  await waitColor(2);
  await tabs.getByRole("tab", { name: "Existing asset", selected: false }).click();
  await run.click();
  await waitColor(0);

  const videoTab = JSON.parse(projectText("blue"));
  videoTab.draft.nodes[0] = { id: "color", kind: "video", x: 35, y: 120,
    data: { "clip-1": asset.video, mode: "clipPerCycle" } };
  await pickProject("Imported video playback.txt", JSON.stringify(videoTab), true);
  await tabs.getByRole("tab", { name: "Imported video playback", selected: true }).waitFor();
  await run.click();
  await waitColor(2);

  const tabCount = await tabs.getByRole("tab").count();
  await pickProject("Corrupt.zip", archive.bytes.subarray(0, 30), true);
  await page.getByRole("alert").filter({ hasText: "Could not import tab" }).waitFor();
  assert.equal(await tabs.getByRole("tab").count(), tabCount);
  console.log("Tab ZIP round trip, legacy import, asset deduplication and conflicts, reload, and existing tab behavior passed.");
} finally {
  await close();
}
