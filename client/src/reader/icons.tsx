const paths = {
  back: "M15 5l-7 7 7 7",
  left: "M19 12H5M11 6l-6 6 6 6",
  up: "M6 15l6-6 6 6",
  down: "M6 9l6 6 6-6",
  minus: "M6 12h12",
  plus: "M6 12h12M12 6v12",
  turn: "M19 12a7 7 0 1 1-2.3-5.2M19 4v4h-4",
  cursor: "M9 5h6M9 19h6M12 5v14",
  highlight: "M5 19h14M8 15l8-9 2.5 2.2L10.5 17H8z",
  underline: "M7 5v6a5 5 0 0 0 10 0V5M6 19h12",
  note: "M5 5h14v9l-5 5H5zM14 19v-5h5",
  text: "M6 7V5h12v2M12 5v14M9.5 19h5",
  image: "M5 8V5h3M16 5h3v3M19 16v3h-3M8 19H5v-3",
  ink: "M4 17c3-9 6-10 6-5s-2 7 1 6 3-6 5-6 1 4 4 3",
  search: "M10.5 5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM15 15l4.5 4.5",
  close: "M6 6l12 12M18 6L6 18",
  contents: "M5 6h14M5 12h14M5 18h9",
  list: "M5 5h14v14H5zM14 5v14",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5",
  restore: "M5 9h9.5a5 5 0 0 1 0 10H9M5 9l4-4M5 9l4 4",
} as const;
export type IconName = keyof typeof paths;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={paths[name]} />
  </svg>
);
