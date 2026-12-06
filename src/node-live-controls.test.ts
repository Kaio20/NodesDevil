import { mini } from "@strudel/mini";
import { signal } from "@strudel/core";
import { expect, it } from "vitest";
import { FloatMemory, HeldKeys } from "./node-live-controls";

it("adds separate equal updates and keeps the held float across rebinding", () => {
  const memory = new FloatMemory();
  memory.bind(new Map([["counter", { value: mini("2 2 2") }]]), 60, 0, 0);
  expect(memory.value("counter")).toBe(0);
  memory.advance(1, 1000);
  expect(memory.value("counter")).toBe(6);
  memory.bind(new Map([["counter", { value: 2 }]]), 60, 1, 1000);
  memory.advance(2, 2000);
  expect(memory.value("counter")).toBe(6);
  memory.add("counter", -1);
  expect(memory.value("counter")).toBe(5);
  expect(new FloatMemory().value("counter")).toBe(0);
});

it("samples continuous inputs at graph ticks independent of render cadence", () => {
  function run(frames: number[]) {
    const memory = new FloatMemory();
    memory.bind(new Map([["counter", { value: signal(() => 0.5) }]]), 60, 0, 0);
    for (const ms of frames) memory.advance(ms / 1000, ms);
    return memory.value("counter");
  }
  expect(run([250, 500, 750, 1000])).toBe(30);
  expect(run([17, 44, 99, 233, 567, 1000])).toBe(30);
});

it("resets on a discrete zero and keeps only additions after that reset", () => {
  const memory = new FloatMemory();
  memory.bind(new Map([["counter", { value: mini("2 2 2 2"), reset: mini("~ 0 ~ ~") }]]), 1, 0, 0);
  memory.advance(1, 1000);
  expect(memory.value("counter")).toBe(4);
});

it("discards pending onsets from before a confirmed reset between ticks", () => {
  const memory = new FloatMemory();
  memory.bind(new Map([["counter", { value: mini("2 4 8 16") }]]), 2, 0, 0);
  memory.advance(0.2, 200);
  memory.reset("counter", 0.2);
  memory.advance(0.5, 500);
  expect(memory.value("counter")).toBe(4);
});

it("resets once per activation of a held signal and gives reset priority on that tick", () => {
  let pressed = false;
  const memory = new FloatMemory();
  memory.bind(new Map([["counter", { value: signal(() => 1), reset: signal(() => Number(pressed)) }]]), 10, 0, 0);
  memory.advance(0.1, 100);
  expect(memory.value("counter")).toBe(1);
  pressed = true;
  memory.advance(0.2, 200);
  expect(memory.value("counter")).toBe(0);
  memory.advance(0.3, 300);
  expect(memory.value("counter")).toBe(1);
  pressed = false;
  memory.advance(0.4, 400);
  expect(memory.value("counter")).toBe(2);
  pressed = true;
  memory.advance(0.5, 500);
  expect(memory.value("counter")).toBe(0);
});

it("holds the configured key from keydown to keyup and clears it on blur", () => {
  const target = new EventTarget();
  const keys = new HeldKeys(target);
  const press = (type: string, key: string) => target.dispatchEvent(new KeyboardEvent(type, { key, code: "KeyK" }));
  press("keydown", "K");
  expect(keys.value("k")).toBe(1);
  press("keyup", "k");
  expect(keys.value("K")).toBe(0);
  press("keydown", "k");
  target.dispatchEvent(new Event("blur"));
  expect(keys.value("K")).toBe(0);
});
