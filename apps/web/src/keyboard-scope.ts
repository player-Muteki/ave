export type FocusScope =
  | "palette"
  | "composer"
  | "editable"
  | "monitor"
  | "timeline"
  | "studio";

export function resolveFocusScope(
  target: EventTarget | null,
  paletteOpen: boolean,
): FocusScope {
  if (paletteOpen) return "palette";
  if (target && typeof target === "object" && "closest" in target) {
    const el = target as HTMLElement;
    if (el.closest('[data-focus-scope="palette"]')) return "palette";
    if (el.closest('[data-focus-scope="composer"]')) return "composer";
    const tag = el.tagName?.toUpperCase();
    if (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      el.isContentEditable
    ) {
      return "editable";
    }
    if (el.closest('[data-focus-scope="monitor"]')) return "monitor";
    if (el.closest('[data-focus-scope="timeline"]')) return "timeline";
  }
  return "studio";
}

export function shouldIgnoreSingleKeyShortcut(
  event: Pick<KeyboardEvent, "isComposing" | "key" | "metaKey" | "ctrlKey" | "altKey" | "target">,
  paletteOpen: boolean,
): boolean {
  if (event.isComposing || event.key === "Process") return true;
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  const scope = resolveFocusScope(event.target, paletteOpen);
  return scope === "palette" || scope === "composer" || scope === "editable";
}

export function nextShuttleSpeed(
  current: number,
  key: "j" | "k" | "l",
  shiftKey = false,
): number {
  if (key === "k") return 0;
  if (shiftKey) {
    return key === "l" ? 0.25 : -0.25;
  }
  if (key === "l") {
    if (current <= 0) return 1;
    if (current < 1) return 1;
    return Math.min(8, current * 2);
  }
  // key === "j"
  if (current >= 0) return -1;
  if (current > -1) return -1;
  return Math.max(-8, current * 2);
}

export function snapToTargets(
  sec: number,
  targets: number[],
  thresholdSec: number,
): { snapped: number; target: number | null } {
  let bestTarget: number | null = null;
  let bestDist = thresholdSec;
  for (const t of targets) {
    if (!Number.isFinite(t)) continue;
    const dist = Math.abs(sec - t);
    if (dist <= bestDist) {
      bestDist = dist;
      bestTarget = t;
    }
  }
  return bestTarget !== null
    ? { snapped: Number(bestTarget.toFixed(3)), target: bestTarget }
    : { snapped: Number(sec.toFixed(3)), target: null };
}
