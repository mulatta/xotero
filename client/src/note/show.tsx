import { createElement, memo, type ReactNode, useEffect, useState } from "react";
import { texts } from "../frame/texts.ts";
import type { Pictures, Shot } from "./images.ts";
import type { Node } from "./tree.ts";

const size = (text: string | undefined) => (text === undefined ? undefined : Number(text));

export function PictureOf({
  pictures,
  attachment,
  alt,
  width,
  height,
  isOther = false,
}: {
  pictures: Pictures;
  attachment: string;
  alt: string;
  width?: number | undefined;
  height?: number | undefined;
  isOther?: boolean;
}) {
  const [shot, setShot] = useState<Shot>(() => pictures.get(attachment));
  useEffect(() => {
    let isShown = true;
    setShot(pictures.get(attachment));
    void pictures.load(attachment).then((loaded) => {
      if (isShown) {
        setShot(loaded);
      }
    });
    return () => {
      isShown = false;
    };
  }, [pictures, attachment]);
  const { picture } = texts.note;
  const name = `note-picture${isOther ? " differs" : ""}`;
  if (shot.state === "here") {
    return <img className={name} src={shot.address} alt={alt} width={width} height={height} />;
  }
  return (
    <span className={`${name} note-picture-none`} role="img" aria-label={alt || picture.label}>
      {shot.state === "loading" ? picture.loading : picture.none[shot.why]}
    </span>
  );
}

function shown(nodes: readonly Node[], pictures: Pictures): ReactNode[] {
  return nodes.map((node, at) => {
    if (typeof node === "string") {
      return node;
    }
    const { tag, attrs, children } = node;
    const differs = attrs["differs"] === undefined ? undefined : "differs";
    const key = String(at);
    if (tag === "img") {
      return (
        <PictureOf
          key={key}
          pictures={pictures}
          attachment={attrs["data-attachment"] ?? ""}
          alt={attrs["alt"] ?? ""}
          width={size(attrs["width"])}
          height={size(attrs["height"])}
          isOther={differs !== undefined}
        />
      );
    }
    if (tag === "a") {
      return (
        <a key={key} href={attrs["href"]} target="_blank" rel="noopener noreferrer">
          {shown(children, pictures)}
        </a>
      );
    }
    const props = {
      key,
      className: differs,
      start: tag === "ol" ? size(attrs["start"]) : undefined,
      colSpan: size(attrs["colspan"]),
      rowSpan: size(attrs["rowspan"]),
    };
    return children.length === 0
      ? createElement(tag, props)
      : createElement(tag, props, shown(children, pictures));
  });
}

export const Shown = memo(function Shown({
  nodes,
  pictures,
}: {
  nodes: readonly Node[];
  pictures: Pictures;
}) {
  return (
    <div className="note-text" dir="auto">
      {shown(nodes, pictures)}
    </div>
  );
});
