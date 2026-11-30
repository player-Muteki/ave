import React from "react";

const paths = {
  play: "m8 5 11 7-11 7Z",
  pause: "M8 5v14M16 5v14",
  folder: "M3 7V5h6l2 2h10v13H3Z",
  film: "M4 4h16v16H4ZM8 4v16M16 4v16M4 8h4M4 16h4M16 8h4M16 16h4",
  plus: "M12 5v14M5 12h14",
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
