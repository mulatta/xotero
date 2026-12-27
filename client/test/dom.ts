class Node extends EventTarget {
  parentNode: Node | null = null;
  readonly childNodes: Node[] = [];
  readonly ownerDocument: Document;
  readonly nodeType: number;
  readonly nodeName: string;
  nodeValue: string | null = null;

  constructor(owner: Document, type: number, name: string) {
    super();
    this.ownerDocument = owner;
    this.nodeType = type;
    this.nodeName = name;
  }

  get firstChild(): Node | null {
    return this.childNodes[0] ?? null;
  }

  get textContent(): string {
    return this.nodeValue ?? this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(text: string) {
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes.length = 0;
    if (text !== "") {
      this.appendChild(this.ownerDocument.createTextNode(text));
    }
  }

  appendChild(child: Node): Node {
    return this.insertBefore(child, null);
  }

  insertBefore(child: Node, before: Node | null): Node {
    child.parentNode?.removeChild(child);
    const at = before === null ? -1 : this.childNodes.indexOf(before);
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, child);
    child.parentNode = this;
    return child;
  }

  removeChild(child: Node): Node {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }

  override dispatchEvent(event: Event): boolean {
    const path: Node[] = [];
    for (let at: Node | null = this; at !== null; at = at.parentNode) {
      path.push(at);
    }
    const window = this.ownerDocument.defaultView;
    Object.defineProperty(event, "target", { value: this });
    for (const [phase, nodes] of [
      [true, [window, ...path.toReversed()]],
      [false, [...path, window]],
    ] as const) {
      for (const node of nodes) {
        Object.defineProperty(event, "currentTarget", { value: node, configurable: true });
        for (const listener of listenersOf(node, event.type, phase)) {
          listener.call(node, event);
        }
      }
    }
    return !event.defaultPrevented;
  }
}

const listening = new WeakMap<EventTarget, Map<string, Set<(event: Event) => void>>>();

function listenersOf(node: EventTarget, type: string, isCapture: boolean) {
  return [...(listening.get(node)?.get(`${type} ${isCapture}`) ?? [])];
}

function listen(node: EventTarget) {
  const own = new Map<string, Set<(event: Event) => void>>();
  listening.set(node, own);
  const key = (type: string, options?: boolean | AddEventListenerOptions) =>
    `${type} ${typeof options === "boolean" ? options : options?.capture === true}`;
  node.addEventListener = (type, listener, options) => {
    const each = typeof listener === "function" ? listener : listener?.handleEvent.bind(listener);
    if (each !== undefined) {
      own.set(key(type, options), (own.get(key(type, options)) ?? new Set()).add(each));
    }
  };
}

class Text extends Node {
  constructor(owner: Document, text: string) {
    super(owner, 3, "#text");
    this.nodeValue = text;
  }
}

class Element extends Node {
  readonly tagName: string;

  constructor(owner: Document, name: string) {
    super(owner, 1, name.toUpperCase());
    this.tagName = this.nodeName;
    listen(this);
  }

  setAttribute(): void {}

  removeAttribute(): void {}

  closest(selector: string): Element | null {
    const names = selector.split(",").map((name) => name.trim().toUpperCase());
    for (let at: Node | null = this; at !== null; at = at.parentNode) {
      if (at instanceof Element && names.includes(at.tagName)) {
        return at;
      }
    }
    return null;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  blur(): void {}
}

class Dialog extends Element {
  open = false;

  showModal(): void {
    this.open = true;
  }

  close(): void {
    if (this.open) {
      this.open = false;
      this.ownerDocument.closed.push(this);
    }
  }
}

class Document extends Node {
  readonly body: Element;
  readonly closed: Element[] = [];
  activeElement: Element | null = null;
  defaultView: EventTarget;

  constructor(window: EventTarget) {
    super(undefined as unknown as Document, 9, "#document");
    Object.defineProperty(this, "ownerDocument", { value: null });
    this.defaultView = window;
    listen(this);
    this.body = this.createElement("body");
    this.activeElement = this.body;
  }

  createElement(name: string): Element {
    return name === "dialog" ? new Dialog(this, name) : new Element(this, name);
  }

  createTextNode(text: string): Text {
    return new Text(this, text);
  }
}

export function page() {
  const window = new EventTarget();
  listen(window);
  const document = new Document(window);
  const kinds = { HTMLElement: Element, HTMLIFrameElement: class {} };
  Object.assign(window, { document, event: undefined, ...kinds });
  Object.assign(globalThis, {
    window,
    document,
    ...kinds,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  const root = document.createElement("div");
  document.body.appendChild(root);
  const all = (from: Node = document.body): Element[] =>
    from.childNodes.flatMap((child) => (child instanceof Element ? [child, ...all(child)] : []));
  const press = (target: Element, type: string) =>
    target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { button: 0 }));
  return {
    window,
    root,
    find: (name: string, text: string) => {
      const found = all().find(
        (each) => each.tagName === name.toUpperCase() && each.textContent.includes(text),
      );
      if (found === undefined) {
        throw new Error(`no ${name} says ${text}`);
      }
      return found;
    },
    dialog: () => all().find((each) => each instanceof Dialog && each.open)?.textContent ?? null,
    hearCloses: () => {
      for (const each of document.closed.splice(0)) {
        each.dispatchEvent(new Event("close"));
      }
    },
    press,
  };
}
