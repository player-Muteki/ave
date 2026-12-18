import { marked, type Token } from "marked";
import type { Rate } from "@ave/contracts";

export function parseReply(text: string): Token[] {
  try {
    return marked.lexer(text, { gfm: true, breaks: true });
  } catch {
    // Keep malformed or deeply nested model output readable.
    return [{ type: "text", raw: text, text }];
  }
}

export function webLink(href: string) {
  if (!/^https?:\/\//i.test(href) || /[\s\\\u0000-\u001f]/.test(href)) return;
  try {
    const url = new URL(href);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch { return; }
}

// AVE's four-part timecodes use nominal frames, while short timestamps use seconds.
export function timestamps(text: string, rate: Rate, frames: number) {
  const parts: { text: string; frame?: number }[] = [];
  const pattern = /(^|[^\d:])(\d{1,2}:\d{2}(?::\d{2}){0,2})(?![\d:])/g;
  let start = 0;
  for (const m of text.matchAll(pattern)) {
    const fields = m[2].split(":").map(Number);
    const fps = Math.max(1, Math.round(rate.num / rate.den));
    const tail = fields.length === 4 ? fields.pop() : undefined;
    if (fields.slice(1).some(v => v >= 60) || (tail !== undefined && tail >= fps)) continue;
    const seconds = fields.reduce((s, v) => s * 60 + v, 0);
    const frame = tail === undefined ? Math.round(seconds * rate.num / rate.den) : seconds * fps + tail;
    if (frame >= frames) continue;
    const index = m.index + m[1].length;
    if (index > start) parts.push({ text: text.slice(start, index) });
    parts.push({ text: m[2], frame });
    start = index + m[2].length;
  }
  if (start < text.length) parts.push({ text: text.slice(start) });
  return parts;
}
