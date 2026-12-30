/** Small line icons (24×24, stroke = currentColor) used instead of emoji so the UI looks the same everywhere. */
const PATHS = {
  film: "M3 4h18v16H3z M3 8h18 M6 4l3 4 M12 4l3 4 M10 11l5 3-5 3z",
  kid: "M21 13a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 4c-1.6-1.4.4-3.2 2-1.8 M8 11.6q1-1.1 2 0 M14 11.6q1-1.1 2 0 M8.6 15.2q3.4 3.6 6.8 0",
  pin: "M14 3l7 7-3 1-4 4v3l-2 2-8-8 2-2h3l4-4z M8 16l-5 5",
  programs: "M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z",
  photo: "M4 5h16v14H4z M4 16l5-5 4 4 2-2 5 5 M15 9h1",
  calendar: "M4 6h16v15H4z M4 10h16 M8 3v5 M16 3v5 M8 14h2 M14 14h2 M8 17h2",
  home: "M3 10l9-7 9 7v10h-6v-6H9v6H3z",
  bell: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4",
  message: "M20 4H4v12h4v4l5-4h7z M8 8h8 M8 12h5",
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z M19 11a7 7 0 0 1-14 0 M12 18v3",
  library: "M4 4h4v16H4z M10 4h4v16h-4z M16.5 4.6l3.8 1 -3.9 15.4 -3.8-1",
  download: "M12 4v11 M7 10l5 5 5-5 M5 20h14",
  settings: "M4 7h10 M18 7h2 M4 17h4 M12 17h8 M14 4.5v5 M8 14.5v5",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
  file: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z M14 3v5h5 M9 13h6 M9 17h4",
  pencil: "M4 20h4L19 9l-4-4L4 16Z M13.5 6.5l4 4",
  trash: "M4 7h16 M10 11v6 M14 11v6 M6 7l1 13h10l1-13 M9 7V4h6v3",
  plus: "M12 5v14 M5 12h14",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z M20 20l-4-4",
  star: "M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9Z",
  pause: "M8 5v14 M16 5v14",
  play: "M7 4.5v15l12-7.5Z",
  stop: "M6 6h12v12H6z",
  speaker: "M4 9.5h3.5L12 5v14l-4.5-4.5H4Z M16 9a4 4 0 0 1 0 6 M18.5 6.5a7.5 7.5 0 0 1 0 11",
  logout: "M10 4H4v16h6 M9 12h11 M16 8l4 4-4 4",
  check: "M5 12.5l4.5 4.5L19 7",
  sparkles: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z M19 15l.7 2.3L22 18l-2.3.7L19 21l-.7-2.3L16 18l2.3-.7Z",
  arrowLeft: "M19 12H5 M11 6l-6 6 6 6",
  arrowDown: "M12 5v14 M6 13l6 6 6-6",
  chevronDown: "M6 9l6 6 6-6",
  chevronRight: "M9 6l6 6-6 6",
  chevronLeft: "M15 6l-6 6 6 6",
  panelRight: "M4 5h16v14H4z M15 5v14",
  record: "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Z",
  expand: "M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5",
  shrink: "M9 4v5H4 M15 4v5h5 M9 20v-5H4 M15 20v-5h5",
  panelLeft: "M4 5h16v14H4z M9 5v14",
  cursor: "M5 3v15.5l4.2-4 3 6.5 2.6-1.2-3-6.4H18Z",
  highlighter: "M15 3l6 6-8.5 8.5-6-6Z M6.5 11.5L4 17l3 3 5.5-2.5 M3 21h7",
  eraser: "M8 20h12 M4.6 15.4l9.5-9.5a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L12 18.2H7.4Z M9.5 10.5l5 5",
  undo: "M9 14L4 9l5-5 M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
  redo: "M15 14l5-5-5-5 M20 9H9.5a5.5 5.5 0 0 0 0 11H13",
  notePlus: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z M14 3v5h5 M12 11v6 M9 14h6",
  zoomIn: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z M20 20l-4-4 M8 11h6 M11 8v6",
  zoomOut: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z M20 20l-4-4 M8 11h6",
  lasso: "M12 4c4.4 0 8 2.2 8 5s-3.6 5-8 5-8-2.2-8-5 3.6-5 8-5Z M7 13c-1.5 1.5-1.2 3.5.5 4.2 1.6.6 2.5 1.8 1.5 3.8",
  text: "M5 7V5h14v2 M12 5v14 M9 19h6",
  laptop: "M5 5h14v10H5z M3 19h18",
  tablet: "M6 3h12v18H6z M11 18h2",
  ruler: "M3 17L17 3l4 4L7 21Z M7.5 12.5l2 2 M10.5 9.5l2 2 M13.5 6.5l2 2",
} as const;

export type IconName = keyof typeof PATHS;
const FILLED: IconName[] = ["play", "stop", "record"];

export function Icon({ name, size = 16, className = "" }: { name: IconName; size?: number; className?: string }) {
  const filled = FILLED.includes(name);
  return (
    <svg className={`icon ${className}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
      fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth={filled ? 0 : 1.8}
      strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name]} />
    </svg>
  );
}
