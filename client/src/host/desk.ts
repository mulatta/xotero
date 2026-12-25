import type { Words } from "./glyphs.ts";
import {
  type Contents,
  type Drawing,
  type Heading,
  Heavy,
  type Link,
  Locked,
  Paper,
  type Shape,
} from "./paper.ts";
import { Ranges } from "./ranges.ts";

export type { Words } from "./glyphs.ts";
export { PAGES } from "./paper.ts";
export type { Contents, Drawing, Goal, Heading, Link, Shape, Turn } from "./paper.ts";

export interface Works {
  open: {
    given: {
      readonly source: { readonly file: Blob } | { readonly size: number; readonly url: string };
      readonly password?: string;
    };
    answer: Contents;
  };
  shape: { given: { readonly page: number }; answer: Shape };
  links: { given: { readonly page: number }; answer: readonly Link[] };
  words: { given: { readonly page: number }; answer: Words };
  text: { given: { readonly page: number }; answer: string };
  draw: { given: { readonly page: number; readonly drawing: Drawing }; answer: ImageBitmap };
  outline: { given: Record<never, never>; answer: readonly Heading[] };
}
export type WorkName = keyof Works;

export type Asked = {
  [W in WorkName]: { readonly do: W; readonly id: number } & Works[W]["given"];
}[WorkName];
export type ToDesk = Asked | { readonly do: "renew"; readonly url: string };

export type FromDesk =
  | { readonly is: "answer"; readonly id: number; readonly answer: Works[WorkName]["answer"] }
  | {
      readonly is: "failure";
      readonly id: number;
      readonly why: "locked" | "broken" | "heavy";
      readonly text: string;
    }
  | { readonly is: "fetching"; readonly now: boolean }
  | { readonly is: "stuck"; readonly now: boolean }
  | { readonly is: "wants address" };

export function desk(post: (message: FromDesk, transfer?: Transferable[]) => void) {
  let paper: Paper | null = null;
  let ranges: Ranges | null = null;

  const open = async ({ source, password }: Works["open"]["given"]): Promise<Contents> => {
    if ("file" in source) {
      paper = await Paper.open(source, password);
    } else {
      ranges = new Ranges(source.url, {
        fetching: (now) => post({ is: "fetching", now }),
        stuck: (now) => post({ is: "stuck", now }),
        wantAddress: () => post({ is: "wants address" }),
      });
      paper = await Paper.open({ size: source.size, read: ranges.read }, password);
    }
    return paper.contents();
  };

  const work = async (asked: Asked): Promise<Works[WorkName]["answer"]> => {
    if (asked.do === "open") {
      return open(asked);
    }
    if (paper === null) {
      throw new Error("no file is open");
    }
    switch (asked.do) {
      case "shape":
        return paper.shape(asked.page);
      case "links":
        return paper.links(asked.page);
      case "words":
        return paper.words(asked.page);
      case "text":
        return paper.text(asked.page);
      case "draw":
        return paper.draw(asked.page, asked.drawing);
      case "outline":
        return paper.outline();
    }
  };

  return async (message: ToDesk): Promise<void> => {
    if (message.do === "renew") {
      ranges?.renew(message.url);
      return;
    }
    const { id } = message;
    try {
      const answer = await work(message);
      const isPicture = message.do === "draw";
      post({ is: "answer", id, answer }, isPicture ? [answer as ImageBitmap] : []);
    } catch (failure) {
      const why =
        failure instanceof Locked ? "locked" : failure instanceof Heavy ? "heavy" : "broken";
      if (why === "broken") {
        console.warn(failure);
      }
      post({ is: "failure", id, why, text: String(failure) });
    }
  };
}
