import { type Matrix, toPage, toScreen } from "./layout.ts";
import type { Mark } from "./marks.ts";
import { type Box, cornersOf, type Part, type Path, type Place, type Point } from "./position.ts";

const NOTE = 22;

export const pointsOf = (box: Box) =>
  cornersOf(box)
    .map((corner) => corner.join(","))
    .join(" ");

const wayOf = (path: Path) => {
  const steps: string[] = [];
  for (let at = 0; at < path.length; at += 2) {
    steps.push(`${at === 0 ? "M" : "L"}${path[at]} ${path[at + 1]}`);
  }
  return steps.length === 1 ? `${steps[0]}l0 0` : steps.join("");
};

const boxesOn = (parts: readonly Part[], page: number) =>
  parts.filter((part) => part.page === page).flatMap(({ boxes }) => boxes);

const inBox = ([x, y, ux, uy, vx, vy]: Box) => {
  const [wide, high] = [Math.hypot(ux, uy) || 1, Math.hypot(vx, vy) || 1];
  return {
    wide,
    high,
    matrix: [ux / wide, uy / wide, -vx / high, -vy / high, x + vx, y + vy] as const,
  };
};

export function PlaceShape({
  place,
  page,
  colour,
  text,
  matrix,
}: {
  place: Place;
  page: number;
  colour: string;
  text: string;
  matrix: Matrix;
}) {
  const inPage = `matrix(${matrix.join(" ")})`;
  switch (place.type) {
    case "highlight":
      return (
        <g transform={inPage}>
          {boxesOn(place.parts, page).map((box, at) => (
            <polygon key={at} className="mark-fill" points={pointsOf(box)} fill={colour} />
          ))}
        </g>
      );
    case "underline":
      return (
        <g transform={inPage}>
          {boxesOn(place.parts, page).map((box, at) => {
            const [[x, y], [X, Y]] = cornersOf(box);
            return (
              <g key={at}>
                <polygon className="mark-hit" points={pointsOf(box)} />
                <line x1={x} y1={y} x2={X} y2={Y} stroke={colour} strokeWidth={1.4} />
              </g>
            );
          })}
        </g>
      );
    case "note": {
      const [x, y] = toScreen(matrix, place.point);
      const half = NOTE / 2;
      return (
        <path
          className="mark-note"
          transform={`translate(${x - half} ${y - half})`}
          d={`M1 1H${NOTE - 1}V${NOTE - 8}L${NOTE - 8} ${NOTE - 1}H1ZM5 7H${NOTE - 5}M5 11H${NOTE - 9}`}
          fill={colour}
        />
      );
    }
    case "text": {
      const { wide, high, matrix: inside } = inBox(place.box);
      return (
        <g transform={`${inPage} matrix(${inside.join(" ")})`}>
          <rect className="mark-hit" width={wide} height={high} />
          <foreignObject width={wide} height={high}>
            <div className="mark-text" style={{ color: colour, fontSize: `${place.size}px` }}>
              {text}
            </div>
          </foreignObject>
        </g>
      );
    }
    case "image":
      return (
        <polygon
          className="mark-area"
          transform={inPage}
          points={pointsOf(place.box)}
          stroke={colour}
        />
      );
    case "ink":
      return (
        <g transform={inPage}>
          {place.paths.map((path, at) => (
            <path
              key={at}
              className="mark-ink"
              d={wayOf(path)}
              stroke={colour}
              strokeWidth={place.width}
            />
          ))}
        </g>
      );
  }
}

export function boxOnScreen(matrix: Matrix, [x, y]: Point, [X, Y]: Point): Box {
  const [left, top, right, bottom] = [
    Math.min(x, X),
    Math.min(y, Y),
    Math.max(x, X),
    Math.max(y, Y),
  ];
  const from = toPage(matrix, [left, bottom]);
  const along = toPage(matrix, [right, bottom]);
  const up = toPage(matrix, [left, top]);
  return [...from, along[0] - from[0], along[1] - from[1], up[0] - from[0], up[1] - from[1]];
}

export function MarkShape({
  mark,
  place,
  page,
  matrix,
  isChosen,
  isOther,
}: {
  mark: Mark;
  place: Place;
  page: number;
  matrix: Matrix;
  isChosen: boolean;
  isOther: boolean;
}) {
  return (
    <g
      data-mark={mark.record}
      data-type={place.type}
      className={`mark${isChosen ? " mark-chosen" : ""}${isOther ? " mark-other" : ""}`}
    >
      <PlaceShape
        place={place}
        page={page}
        colour={mark.colour}
        text={mark.comment}
        matrix={matrix}
      />
    </g>
  );
}
