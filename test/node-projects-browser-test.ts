import assert from "node:assert/strict";
import { startHarness } from "./harness";

const { page, close } = await startHarness({
  headless: true,
  viewport: { width: 1200, height: 800 },
  pinMediaToOrigin: true,
});

try {
  const tabs = page.getByRole("tablist", { name: "Projects" });
  const plus = page.locator('.nd-project-controls summary[aria-label="Add Project"]');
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
      const canvas = document.querySelector(".nd-viewport")!;
      const tabBounds = tab.getBoundingClientRect();
      const style = getComputedStyle(tab);
      return {
        inset: tabBounds.left - strip.getBoundingClientRect().left,
        plusGap: plus.getBoundingClientRect().left - tabBounds.right,
        canvasGap: canvas.getBoundingClientRect().top - tabBounds.bottom,
        topRadius: parseFloat(style.borderTopLeftRadius),
        bottomRadius: parseFloat(style.borderBottomLeftRadius),
        matchesCanvas: style.backgroundColor === getComputedStyle(canvas).backgroundColor,
      };
    });
    assert(layout.inset >= 0 && layout.inset <= 10, `Tabs should start near the left edge at ${width}px`);
    assert(layout.plusGap >= 0 && layout.plusGap <= 6, `Plus gap at ${width}px should be 0–6px, got ${layout.plusGap}px`);
    assert(Math.abs(layout.canvasGap) <= 1, `The selected tab should meet the canvas at ${width}px`);
    assert(layout.topRadius > 0 && layout.bottomRadius === 0);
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
  const savedProjects: { name: string; text: string }[] = [];
  await page.exposeFunction("recordProjectSave", (name: string, text: string) => { savedProjects.push({ name, text }); });
  await page.evaluate(`window.showSaveFilePicker = async ({ suggestedName }) => {
    if (!suggestedName.endsWith(".txt")) throw new Error("Expected a text project filename");
    return {
      name: "My project.txt",
      async createWritable() {
        return {
          async write(text) { await window.recordProjectSave(suggestedName, text); },
          async close() {},
        };
      },
    };
  };`);

  const waitColor = (channel: 0 | 2) => page.waitForFunction(channel => {
    (window as any).pdRenderAt(0, 0.5);
    const source = document.querySelector<HTMLCanvasElement>("#c")!;
    const sample = document.createElement("canvas");
    sample.width = sample.height = 1;
    const context = sample.getContext("2d")!;
    context.drawImage(source, source.width >> 1, source.height >> 1, 1, 1, 0, 0, 1, 1);
    const rgba = context.getImageData(0, 0, 1, 1).data;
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
  const pickProject = async (name: string, text: string, fromPlus: boolean) => {
    await (fromPlus ? plus : menu).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Load Project" }).click();
    await (await chooser).setFiles({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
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
  await page.getByRole("button", { name: "Save Project" }).click();
  const savedTab = tabs.getByRole("tab", { name: "My project", selected: true });
  const saveError = page.getByRole("alert").filter({ hasText: "Could not save project" });
  await savedTab.or(saveError).waitFor();
  if (await saveError.isVisible()) assert.fail(await saveError.innerText());
  assert.equal(savedProjects[0].name, "Blue.txt");
  const saved = JSON.parse(savedProjects[0].text);
  assert.equal(saved.draft.nodes[0].data.pattern, "blue");
  assert.equal(saved.view.zoom, 0.8);
  await pickProject("Copy.txt", savedProjects[0].text, true);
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
  await page.getByRole("alert").filter({ hasText: "Could not load project" }).waitFor();
  assert.equal(await tabs.getByRole("tab").count(), 4);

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
  console.log("Project tabs, independent output, .txt project round trip, reload and wheel scrolling passed.");
} finally {
  await close();
}
