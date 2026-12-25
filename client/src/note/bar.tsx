import { texts } from "./texts.ts";

const STYLES = [
  ["paragraph", null],
  ["heading", 1],
  ["heading", 2],
  ["heading", 3],
  ["code_block", null],
] as const;

export const styleOptions = STYLES.map(([name, level]) => (
  <option key={`${name} ${level}`} value={`${name} ${level}`}>
    {name === "heading" ? texts.styles.heading(level) : texts.styles[name]}
  </option>
));

export function EarlyBar({ canAddPictures }: { canAddPictures: boolean }) {
  const { signs, link, blocks, picture, undo, redo } = texts;
  const others = [link, ...Object.values(blocks), ...(canAddPictures ? [picture] : []), undo, redo];
  return (
    <div className="note-bar" inert>
      <select aria-label={texts.style}>{styleOptions}</select>
      {Object.entries(signs).map(([name, sign]) => (
        <button key={name} type="button" disabled className={`note-tool note-tool-${name}`}>
          {sign}
        </button>
      ))}
      {others.map(({ button }) => (
        <button key={button} type="button" disabled className="note-tool">
          {button}
        </button>
      ))}
    </div>
  );
}
