export type WorkspaceMode = "ai" | "manual";

export function readWorkspaceMode(): WorkspaceMode {
  try {
    return localStorage.getItem("ave.workspaceMode") === "manual"
      ? "manual"
      : "ai";
  } catch {
    return "ai";
  }
}

/** F6 changes layouts outside text, menus, dialogs and active gestures. */
export function shouldSwitchWorkspace(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "shiftKey"
    | "ctrlKey"
    | "metaKey"
    | "altKey"
    | "repeat"
    | "isComposing"
    | "defaultPrevented"
  >,
  protectedFocus: boolean,
  gestureActive: boolean,
): boolean {
  return (
    event.key === "F6" &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.repeat &&
    !event.isComposing &&
    !event.defaultPrevented &&
    !protectedFocus &&
    !gestureActive
  );
}

export function protectsWorkspaceKeys(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],dialog[open],' +
        '[role="dialog"],[role="menu"],[role="listbox"],[role="combobox"],[data-focus-scope="composer"],' +
        '[data-focus-scope="palette"],[data-focus-scope="navigation"],.ave-view-menu[open],.ave-edit-options[open],.ave-playback-settings[open]',
    ),
  );
}
