import { expect, it } from "vitest";
import { definition, modeFor, makeNode, nodeKinds } from "./node-graph";
import { referenceForNode, setupReference } from "./reference";

it("links every node and mode to documentation and lists each standalone node once", () => {
  const container = document.createElement("div");
  setupReference(container);
  for (const kind of nodeKinds) {
    const modes = definition(kind).modes ?? [undefined];
    for (const mode of modes) {
      const { entry } = referenceForNode(kind, mode);
      expect(entry, `${kind} (${mode?.id ?? "default"})`).toBeDefined();
      if (entry?.node) {
        const rows = container.querySelectorAll(`#ref-node-${kind}`);
        expect(rows, kind).toHaveLength(1);
        expect(rows[0].querySelector(".ref-entry-desc strong"), kind).not.toBeNull();
      }
    }
  }
});

it("finds the shared Expression entry by mode name or alias and explains both limits", () => {
  const container = document.createElement("div");
  setupReference(container);
  const search = container.querySelector<HTMLInputElement>(".ref-search")!;
  const expression = container.querySelector<HTMLElement>("#ref-node-expression")!;
  for (const term of ["Minimum", "Maximum", "Modulo"]) {
    search.value = term;
    search.dispatchEvent(new Event("input"));
    expect(expression.hidden, term).toBe(false);
  }

  const minimum = referenceForNode("expression", modeFor(makeNode("expression", 0, 0, { mode: "min" })));
  const maximum = referenceForNode("expression", modeFor(makeNode("expression", 0, 0, { mode: "max" })));
  expect(minimum.entry).toBe(maximum.entry);
  expect(minimum.summary).toContain("upper limit");
  expect(maximum.summary).toContain("lower limit");
  expect(expression.textContent).toContain("0.2 0.6");
  expect(expression.textContent).toContain("0.6 0.8");
});
