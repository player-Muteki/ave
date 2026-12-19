/** Validation for the desktop native-project picker; requestId and assets stay in main. */

function integer(value, label, min, max) {
  const number = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${label}须为 ${min}–${max} 的整数`);
  }
  return number;
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

/** Convert decimal fps text exactly, without a binary floating-point detour. */
export function fpsRatio(value) {
  const text = String(value).trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match || !(match[1] + (match[2] ?? "")).length || (match[1] + (match[2] ?? "")).length > 15) {
    throw new Error("帧率须为正的十进制数");
  }
  const fraction = match[2] ?? "";
  let numerator = Number(match[1] + fraction);
  let denominator = 10 ** fraction.length;
  if (!Number.isSafeInteger(numerator) || numerator <= 0 || !Number.isSafeInteger(denominator)) {
    throw new Error("帧率超出精确表示范围");
  }
  const divisor = gcd(numerator, denominator);
  numerator /= divisor;
  denominator /= divisor;
  return [numerator, denominator];
}

export function nativeCreateSettings(form) {
  const name = String(form.name ?? "").trim();
  if (!name || name.length > 180) throw new Error("工程名须为 1–180 个字符");
  return {
    name,
    size: [
      integer(form.width, "宽度", 16, 16384),
      integer(form.height, "高度", 16, 16384),
    ],
    fps: fpsRatio(form.fps),
    audioRate: integer(form.audioRate, "音频采样率", 1, 768000),
  };
}
