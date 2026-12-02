import { useEffect, useMemo, useState, type SetStateAction } from "react";
import { readWorkspaceMode, type WorkspaceMode } from "./workspace-mode.js";

interface Layout {
  railWidth: number;
  agentWidth: number;
  timelineHeight: number;
  showRail: boolean;
  showTimeline: boolean;
  showAgent: boolean;
}

function loadLayout(mode: WorkspaceMode): Layout {
  const fallback: Layout = {
    railWidth: mode === "ai" ? 240 : 300,
    agentWidth: mode === "ai" ? 440 : 430,
    timelineHeight: 300,
    showRail: window.innerWidth >= 1100,
    showTimeline: true,
    showAgent: false,
  };
  try {
    const saved = JSON.parse(
      localStorage.getItem(`ave.layout.${mode}.v1`) ?? "null",
    );
    if (!saved || typeof saved !== "object") return fallback;
    for (const key of ["showRail", "showTimeline", "showAgent"] as const)
      if (typeof saved[key] === "boolean") fallback[key] = saved[key];
    for (const [key, min, max] of [
      ["railWidth", 180, 420],
      ["agentWidth", 300, 720],
      ["timelineHeight", 170, 500],
    ] as const)
      if (Number.isFinite(saved[key]) && saved[key] >= min && saved[key] <= max)
        fallback[key] = saved[key];
  } catch {
    /* A browser may deny preferences; the workspace still works. */
  }
  return fallback;
}

/** View preferences stay separate from the single daemon-owned project. */
export function useWorkspaceLayout() {
  const [mode, setMode] = useState(readWorkspaceMode);
  const [layouts, setLayouts] = useState(() => ({
    ai: loadLayout("ai"),
    manual: loadLayout("manual"),
  }));
  const [tabSwitch, setTabSwitch] = useState(() => {
    try {
      return localStorage.getItem("ave.tabSwitch") !== "false";
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("ave.workspaceMode", mode);
      localStorage.setItem("ave.tabSwitch", String(tabSwitch));
      for (const key of ["ai", "manual"] as const)
        localStorage.setItem(
          `ave.layout.${key}.v1`,
          JSON.stringify(layouts[key]),
        );
    } catch {
      /* Preferences are optional. */
    }
  }, [mode, layouts, tabSwitch]);
  const controls = useMemo(() => {
    const update =
      <K extends keyof Layout>(key: K) =>
      (value: SetStateAction<Layout[K]>) =>
        setLayouts((previous) => {
          const current = previous[mode][key];
          const next = typeof value === "function" ? value(current) : value;
          if (next === current) return previous;
          return { ...previous, [mode]: { ...previous[mode], [key]: next } };
        });
    return {
      setRailWidth: update("railWidth"),
      setAgentWidth: update("agentWidth"),
      setTimelineHeight: update("timelineHeight"),
      setShowRail: update("showRail"),
      setShowTimeline: update("showTimeline"),
      setShowAgent: update("showAgent"),
    };
  }, [mode]);
  return {
    mode,
    setMode,
    tabSwitch,
    setTabSwitch,
    ...layouts[mode],
    ...controls,
  };
}
