import { Pattern } from "@strudel/core";

export interface FloatMemoryInputs {
  value?: number | Pattern;
  reset?: number | Pattern;
}

export type FloatInputs = ReadonlyMap<string, FloatMemoryInputs>;

/** Samples from the live timeline. Querying the held value is always read-only. */
export class FloatMemory {
  private inputs: FloatInputs = new Map();
  private sums = new Map<string, number>();
  private activeResets = new Set<string>();
  private manualResetCycles = new Map<string, number>();
  private updates = 60;
  private origin = 0;
  private tick = 0;
  private wall = 0;
  private cycle = 0;
  private sampledCycle = 0;

  value(id: string) { return this.sums.get(id) ?? 0; }

  add(id: string, value: number) {
    if (!this.inputs.has(id) || !Number.isFinite(value)) return;
    const sum = this.value(id) + value;
    if (Number.isFinite(sum)) this.sums.set(id, sum);
  }

  reset(id: string, cycle?: number) {
    this.sums.delete(id);
    if (cycle !== undefined) this.manualResetCycles.set(id, cycle);
  }

  bind(inputs: FloatInputs, updates: number, cycle: number, wall: number) {
    if (!this.inputs.size || updates !== this.updates) this.rebase(updates, cycle, wall);
    else this.advance(cycle, wall);
    this.inputs = inputs;
    for (const id of this.sums.keys()) if (!inputs.has(id)) this.sums.delete(id);
    for (const id of this.activeResets) if (!(inputs.get(id)?.reset instanceof Pattern)) this.activeResets.delete(id);
    for (const id of this.manualResetCycles.keys()) if (!inputs.has(id)) this.manualResetCycles.delete(id);
  }

  private rebase(updates: number, cycle: number, wall: number) {
    this.updates = updates;
    this.origin = this.wall = wall;
    this.tick = 0;
    this.sampledCycle = this.cycle = cycle;
    this.manualResetCycles.clear();
  }

  advance(cycle: number, wall: number) {
    if (!this.inputs.size) return;
    if (wall < this.wall || cycle < this.cycle || wall - this.wall > 1000) {
      // Seek or suspension. Resume at the new location without replaying unavailable input.
      this.rebase(this.updates, cycle, wall);
      return;
    }
    const end = Math.floor((wall - this.origin) * this.updates / 1000 + 1e-8);
    const interval = wall - this.wall;
    while (this.tick < end) {
      const time = this.origin + ++this.tick * 1000 / this.updates;
      const at = interval ? this.cycle + (cycle - this.cycle) * (time - this.wall) / interval : cycle;
      const contributions: [string, number][] = [];
      const resets: string[] = [];
      for (const [id, { value, reset }] of this.inputs) {
        let resetAt = -Infinity;
        if (reset instanceof Pattern) {
          if (at > this.sampledCycle) {
            for (const hap of reset.queryArc(this.sampledCycle, at)) {
              if (hap.hasOnset() && Number.isFinite(Number(hap.value))) {
                resetAt = Math.max(resetAt, Number(hap.whole.begin));
              }
            }
          }
          const active = reset.queryArc(at, at).some(hap => {
            const amount = Number(hap.value);
            return !hap.whole && Number.isFinite(amount) && amount !== 0;
          });
          if (active && !this.activeResets.has(id)) resetAt = at;
          if (active) this.activeResets.add(id);
          else this.activeResets.delete(id);
        }
        if (resetAt !== -Infinity) resets.push(id);
        // A confirmed Reset can occur between ticks, before the next batch of onsets is read.
        const manualResetAt = this.manualResetCycles.get(id) ?? -Infinity;
        if (at > manualResetAt) this.manualResetCycles.delete(id);
        const addAfter = Math.max(resetAt, manualResetAt);
        if (!(value instanceof Pattern) || at <= addAfter) continue;
        if (at > this.sampledCycle) {
          for (const hap of value.queryArc(this.sampledCycle, at)) {
            if (hap.hasOnset() && Number(hap.whole.begin) > addAfter) contributions.push([id, Number(hap.value)]);
          }
        }
        for (const hap of value.queryArc(at, at)) {
          if (!hap.whole) contributions.push([id, Number(hap.value)]);
        }
      }
      for (const id of resets) this.reset(id);
      for (const [id, value] of contributions) this.add(id, value);
      this.sampledCycle = at;
    }
    this.wall = wall;
    this.cycle = cycle;
  }
}

function keyName(key: string) {
  if (key === " " || /^(space|spacebar|leertaste)$/i.test(key.trim())) return " ";
  return key.trim().toLowerCase();
}

export class HeldKeys {
  private readonly pressed = new Map<string, string>();

  constructor(target: EventTarget) {
    target.addEventListener("keydown", event => {
      if (!(event instanceof KeyboardEvent) || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable ||
          event.target.closest("input, textarea, select, [role='textbox']"))) return;
      this.pressed.set(event.code || event.key, keyName(event.key));
    });
    target.addEventListener("keyup", event => {
      if (event instanceof KeyboardEvent) this.pressed.delete(event.code || event.key);
    });
    target.addEventListener("blur", () => this.pressed.clear());
  }

  value(key: string) {
    const name = keyName(key);
    if (!name) return 0;
    for (const pressed of this.pressed.values()) if (pressed === name) return 1;
    return 0;
  }
}

export interface LiveControls {
  floats: FloatMemory;
  keys: HeldKeys;
}
