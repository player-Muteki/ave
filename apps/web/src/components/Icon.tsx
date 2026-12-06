import React from "react";

const paths = {
  home: "m3 10 9-7 9 7v10H3ZM9 20v-7h6v7",
  expand: "M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5",
  undo: "M9 5 4 10l5 5M4 10h10a6 6 0 0 1 0 12",
  redo: "m15 5 5 5-5 5m5-5H10a6 6 0 0 0 0 12",
  left: "M19 12H5m6-6-6 6 6 6",
  right: "M5 12h14m-6-6 6 6-6 6",
  clock: "M12 8v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0",
  send: "M12 19V5m-6 6 6-6 6 6",
  stop: "M7 7h10v10H7Z",
  play: "m8 5 11 7-11 7Z",
  pause: "M8 5v14M16 5v14",
  folder: "M3 7V5h6l2 2h10v13H3Z",
  film: "M4 4h16v16H4ZM8 4v16M16 4v16M4 8h4M4 16h4M16 8h4M16 16h4",
  plus: "M12 5v14M5 12h14",
  compose: "M13 5H5v14h14v-8M15 3l6 6M10 14l2-5 6-6 3 3-6 6Z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  pin: "m15 3 6 6-4 1-3 5-2 2-5-5 2-2 5-3ZM3 21l7-7",
  chat: "M21 11.5a8.5 8.5 0 0 1-12.5 7.4L3 21l1.7-5.4A8.5 8.5 0 1 1 21 11.5Z",
  account: "M20 21a8 8 0 0 0-16 0M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0",
  close: "m6 6 12 12M6 18 18 6",
  settings: "M4 7h16M4 17h16M9 4v6M15 14v6",
  export: "M12 15V3m-4 4 4-4 4 4M5 13v7h14v-7",
  previous: "M6 5v14m12-14-9 7 9 7Z",
  next: "M18 5v14M6 5l9 7-9 7Z",
  search: "M16 16l5 5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0",
  chevron: "m8 5 7 7-7 7",
  sparkle: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z",
  check: "m5 12 4 4L19 6",
  panels: "M3 4h18v16H3ZM8 4v16M16 4v16",
  sidebarLeft:
    "M6.75 4.5h10.5A3.25 3.25 0 0 1 20.5 7.75v8.5a3.25 3.25 0 0 1-3.25 3.25H6.75A3.25 3.25 0 0 1 3.5 16.25v-8.5A3.25 3.25 0 0 1 6.75 4.5ZM9.25 4.5v15",
  sidebarRight:
    "M6.75 4.5h10.5A3.25 3.25 0 0 1 20.5 7.75v8.5a3.25 3.25 0 0 1-3.25 3.25H6.75A3.25 3.25 0 0 1 3.5 16.25v-8.5A3.25 3.25 0 0 1 6.75 4.5ZM14.75 4.5v15",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Zm13 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
} as const;

export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      className="ave-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}
