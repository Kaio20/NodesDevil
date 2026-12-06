import type { Gradient } from "./gradient";

export type PixelOperator = "add" | "subtract" | "multiply" | "divide" | "remainder" | "min" | "max";

export type PixelExpression =
  | number
  | { kind: "image"; layer: string; channel: "luma" | "alpha" }
  | { kind: "gradientAlpha"; gradient: Gradient }
  | { kind: "math"; operator: PixelOperator; a: PixelExpression; b: PixelExpression }
  | { kind: "clamp" | "boolean" | "round"; value: PixelExpression }
  | { kind: "rampAlpha"; value: PixelExpression; gradient: Gradient };

/** What to draw into a hidden framebuffer when a Float field needs rasterizing. */
export interface PixelRaster {
  value: PixelExpression;
  gradient?: Gradient;
}

/** Latest completed readback for one field shared by its uniform consumers. */
export interface PixelSample {
  value?: number;
}
