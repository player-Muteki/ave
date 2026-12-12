import { z } from "zod";

/** Expressions operate on normalized RGB and coordinates, and track time in seconds. */
export const PIXEL_FUNCTION_ARITIES = {
  min: 2, max: 2, abs: 1, sin: 1, cos: 1, floor: 1, lt: 2, gt: 2,
  between: 3, if: 3, mix: 3, sampleR: 2, sampleG: 2, sampleB: 2,
} as const;
type PixelFunction = keyof typeof PIXEL_FUNCTION_ARITIES;
type PixelChannels = { red: string; green: string; blue: string };
const VARIABLES = { x: "(X/max(1,W-1))", y: "(Y/max(1,H-1))", t: "T",
  r: "(r(X,Y)/255)", g: "(g(X,Y)/255)", b: "(b(X,Y)/255)" } as const;
type Variable = keyof typeof VARIABLES;
type Operator = "+" | "-" | "*" | "/";
type Expression =
  | { kind: "number"; value: number }
  | { kind: "variable"; name: Variable }
  | { kind: "negate"; argument: Expression }
  | { kind: "binary"; operator: Operator; left: Expression; right: Expression }
  | { kind: "call"; name: PixelFunction; args: Expression[] };

const MAX_CHARS = 512;
const MAX_NODES = 96;
const MAX_NESTING = 16;
const NUMBER = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

// geq has its own expression stack. A normalized source sample wraps each
// coordinate in several native operations, so shallow-looking nested samples
// can exhaust that stack even when the source syntax and node count fit.
function rendererDepth(node: Expression): number {
  switch (node.kind) {
    case "number": return 0;
    case "variable": return 2;
    case "negate": return 1 + rendererDepth(node.argument);
    case "binary": return 1 + Math.max(rendererDepth(node.left), rendererDepth(node.right));
    case "call": return (node.name.startsWith("sample") ? 7 : 1) + Math.max(...node.args.map(rendererDepth));
  }
}

function parseExpression(text: string): Expression {
  if (typeof text !== "string" || text.length > MAX_CHARS) throw new Error("Pixel expression exceeds its size limit");
  // The last alternative captures every remaining non-whitespace character so
  // invalid tokens cannot disappear between two otherwise legal fragments.
  const tokens = text.match(/[a-zA-Z_][a-zA-Z0-9_]*|[0-9]+(?:\.[0-9]*)?|\.[0-9]+|\S/g) ?? [];
  let cursor = 0;
  let nodes = 0;

  function node(value: Expression): Expression {
    if (++nodes > MAX_NODES) throw new Error("Pixel expression is too complex");
    return value;
  }
  function expect(token: string): void {
    if (tokens[cursor++] !== token) throw new Error(`Expected '${token}' in pixel expression`);
  }
  function primary(depth: number): Expression {
    if (depth > MAX_NESTING) throw new Error("Pixel expression is nested too deeply");
    const token = tokens[cursor++];
    if (token === undefined) throw new Error("Expected a pixel expression");
    if (token === "-") return node({ kind: "negate", argument: primary(depth + 1) });
    if (token === "+") return primary(depth + 1);
    if (token === "(") {
      const inner = sum(depth + 1);
      expect(")");
      return inner;
    }
    if (NUMBER.test(token)) {
      const value = Number(token);
      if (!Number.isFinite(value)) throw new Error("Pixel literal must be finite");
      return node({ kind: "number", value });
    }
    if (Object.hasOwn(VARIABLES, token)) return node({ kind: "variable", name: token as Variable });
    if (!Object.hasOwn(PIXEL_FUNCTION_ARITIES, token)) throw new Error("Unknown pixel variable or function");
    const name = token as PixelFunction;
    expect("(");
    const args: Expression[] = [];
    for (let i = 0; i < PIXEL_FUNCTION_ARITIES[name]; i++) {
      if (i > 0) expect(",");
      args.push(sum(depth + 1));
    }
    expect(")");
    return node({ kind: "call", name, args });
  }
  function product(depth: number): Expression {
    let left = primary(depth);
    while (tokens[cursor] === "*" || tokens[cursor] === "/") {
      const operator = tokens[cursor++] as Operator;
      left = node({ kind: "binary", operator, left, right: primary(depth) });
    }
    return left;
  }
  function sum(depth: number): Expression {
    let left = product(depth);
    while (tokens[cursor] === "+" || tokens[cursor] === "-") {
      const operator = tokens[cursor++] as Operator;
      left = node({ kind: "binary", operator, left, right: product(depth) });
    }
    return left;
  }
  const expression = sum(0);
  if (cursor !== tokens.length) throw new Error("Unexpected trailing pixel expression");
  if (rendererDepth(expression) > 64) throw new Error("Pixel expression exceeds the renderer stack limit");
  return expression;
}

export const pixelExpressionSchema = z.string().min(1).max(MAX_CHARS).superRefine((text, ctx) => {
  try {
    parseExpression(text);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid pixel expression" });
  }
});

// The argument order also maps NaN to zero in av_expr, e.g. an undefined
// source lookup coordinate cannot escape the frame.
const unit = (value: string) => `min(1,max(${value},0))`;

function emit(node: Expression, start: number): string {
  switch (node.kind) {
    case "number": return String(node.value);
    case "variable": return node.name === "t" ? `(T+${start})` : VARIABLES[node.name];
    case "negate": return `(-${emit(node.argument, start)})`;
    case "binary": return `(${emit(node.left, start)}${node.operator}${emit(node.right, start)})`;
    case "call": {
      const args = node.args.map(arg => emit(arg, start));
      if (node.name === "sampleR" || node.name === "sampleG" || node.name === "sampleB") {
        const channel = node.name.slice(-1).toLowerCase();
        return `(${channel}(round(${unit(args[0])}*(W-1)),round(${unit(args[1])}*(H-1)))/255)`;
      }
      // av_expr's lerp consumes each argument once, including nested mixes.
      const name = node.name === "mix" ? "lerp" : node.name;
      return `${name}(${args.join(",")})`;
    }
  }
}

/** Compile validated expressions into 8-bit planar RGB geq channels using nearest sampling. */
export function compilePixelProgram(program: PixelChannels, recordStartSeconds: number): PixelChannels {
  if (!Number.isFinite(recordStartSeconds) || recordStartSeconds < 0) throw new Error("Invalid pixel program track start");
  const channel = (text: string) => `round(255*${unit(emit(parseExpression(text), recordStartSeconds))})`;
  return { red: channel(program.red), green: channel(program.green), blue: channel(program.blue) };
}
