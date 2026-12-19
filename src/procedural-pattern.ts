import { reify, type Pattern } from "@strudel/core";
import { colorFromCss, isColorValue, whiteColor } from "./color-value";

type Parameter = number | string | Pattern;
export type GeneratorKind = "noise" | "oscillator" | "shape" | "voronoi" | "gradient";

function generate(
  kind: GeneratorKind, first: Parameter, second: Parameter, third: Parameter, color?: unknown,
): Pattern {
  const parameters = reify(first).withValue((a: unknown) => (b: unknown) => (c: unknown) => [a, b, c])
    .appBoth(reify(second)).appBoth(reify(third));
  const event = (values: unknown[], shade?: unknown) => ({
    _type: "procedural",
    generator: { kind, parameters: values.map(value => Number.isFinite(Number(value)) ? Number(value) : 0) },
    shade: isColorValue(shade) ? shade : typeof shade === "string" ? colorFromCss(shade) ?? whiteColor : whiteColor,
  });
  return color === undefined ? parameters.withValue(event)
    : parameters.withValue((values: unknown[]) => (shade: unknown) => event(values, shade)).appBoth(reify(color));
}

/** Generate animated grayscale noise. Scale controls the size of the detail and Speed controls its motion. */
export function noise(scale: Parameter = 8, speed: Parameter = 0.4): Pattern {
  return generate("noise", scale, speed, 0);
}

/** Generate moving waves. Frequency controls the wave count, Speed controls the drift, and Offset separates the color channels. */
export function oscillator(frequency: Parameter = 3, speed: Parameter = 0.5, offset: Parameter = 0): Pattern {
  return generate("oscillator", frequency, speed, offset);
}

/** Draw a polygon on a transparent background. Increase Softness for a wider feathered edge. */
export function shape(sides: Parameter = 6, radius: Parameter = 0.32, softness: Parameter = 0.06, color?: unknown): Pattern {
  return generate("shape", sides, radius, softness, color);
}

/** Generate moving Voronoi cells. Set Speed to zero to hold the texture still. */
export function voronoi(scale: Parameter = 6, speed: Parameter = 0.3): Pattern {
  return generate("voronoi", scale, speed, 0);
}

/** Generate red and green coordinate ramps with a blue channel that varies with Speed. */
export function gradient(speed: Parameter = 0): Pattern {
  return generate("gradient", 0, speed, 0);
}
