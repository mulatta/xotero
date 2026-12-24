import { vi } from "vitest";

export interface Post {
  readonly url: string;
  readonly body: FormData;
  readonly aborted: boolean;
  move(): void;
  answer(status: number): void;
}

export const bucket = {
  posts: [] as Post[],
  respond: (_: Post): void => {},
};

class Request {
  readonly upload: { onprogress: (() => void) | null } = { onprogress: null };
  onloadend: (() => void) | null = null;
  status = 0;
  #url = "";
  #aborted = false;

  open(_: "POST", url: string): void {
    this.#url = url;
  }

  send(body: FormData): void {
    const request = this;
    const post: Post = {
      url: this.#url,
      body,
      get aborted() {
        return request.#aborted;
      },
      move: () => this.upload.onprogress?.(),
      answer: (status) => {
        this.status = status;
        this.onloadend?.();
      },
    };
    bucket.posts.push(post);
    bucket.respond(post);
  }

  abort(): void {
    this.#aborted = true;
    this.onloadend?.();
  }
}

export function openBucket(respond: (post: Post) => void = () => {}): void {
  bucket.posts = [];
  bucket.respond = respond;
  vi.stubGlobal("XMLHttpRequest", Request);
}
