export interface Element {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly Node[];
}

export type Node = string | Element;

export interface Clean {
  readonly nodes: readonly Node[];
  readonly removed: ReadonlyMap<string, number>;
}

export const LIMITS = { depth: 64, elements: 20_000 };

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const INLINE = words(
  "a b br cite code del em i img ins kbd mark q s samp small strong sub sup u var",
);
const BLOCK = words(
  "blockquote caption dd div dl dt figcaption figure h1 h2 h3 h4 h5 h6 hr li ol p pre table tbody td tfoot th thead tr ul",
);
const HEADINGS = words("h1 h2 h3 h4 h5 h6");
const VOID = words("br hr img");
const WITH_CONTENT = words(
  "applet audio button canvas datalist frameset head iframe map math noembed noframes noscript object optgroup option plaintext script select style svg template textarea title video xmp",
);
const RAW = words("iframe noembed noframes noscript plaintext script style textarea title xmp");
const CELLS = words("td th");
const SECTIONS = words("tbody tfoot thead");
const WALLS = words("caption table td th");
const PARAGRAPH = words("p");
const NONE = words("");
const OF_TABLE = words("caption table tbody td tfoot th thead tr");

const INSIDE: Readonly<Record<string, ReadonlySet<string>>> = {
  li: words("ol ul"),
  dd: words("dl"),
  dt: words("dl"),
  figcaption: words("figure"),
  caption: words("table"),
  thead: words("table"),
  tbody: words("table"),
  tfoot: words("table"),
  tr: words("table tbody tfoot thead"),
  td: words("tr"),
  th: words("tr"),
};

const ENDS: Readonly<
  Record<string, readonly [ends: ReadonlySet<string>, until: ReadonlySet<string>]>
> = {
  li: [words("li"), words("ol ul")],
  dd: [words("dd dt"), words("dl")],
  dt: [words("dd dt"), words("dl")],
  tr: [words("tr"), words("table")],
  td: [CELLS, words("table tr")],
  th: [CELLS, words("table tr")],
  thead: [SECTIONS, words("table")],
  tbody: [SECTIONS, words("table")],
  tfoot: [SECTIONS, words("table")],
  a: [words("a"), WALLS],
};

const RENAMED: ReadonlyMap<string, string> = new Map([["strike", "s"]]);
const COMMENT_END = /--!?>/g;
const CARRIERS = words("font span");
const BOLD = words("b strong");

interface Forms {
  readonly tags: readonly string[];
  readonly hasMore: boolean;
}

function formsOf(style: string): Forms {
  const tags: string[] = [];
  let hasMore = false;
  for (const declaration of style.toLowerCase().split(";")) {
    const [property = "", value = ""] = declaration.split(":").map((part) => part.trim());
    const before = tags.length;
    if (property === "font-weight" && /^(bold|bolder|[6-9]00)$/.test(value)) {
      tags.push("strong");
    } else if (property === "font-style" && /^(italic|oblique)$/.test(value)) {
      tags.push("em");
    } else if (property === "text-decoration" || property === "text-decoration-line") {
      tags.push(...(value.includes("underline") ? ["u"] : []));
      tags.push(...(value.includes("line-through") ? ["s"] : []));
    } else if (property === "vertical-align" && (value === "super" || value === "sub")) {
      tags.push(value === "super" ? "sup" : "sub");
    }
    hasMore ||= tags.length === before && property !== "";
  }
  return { tags, hasMore };
}

const isLight = (style: string | undefined) =>
  style !== undefined && /font-weight\s*:\s*(normal|[1-4]00)/i.test(style);

const SCHEMES = words("http: https: mailto:");
const HOST = /^([a-z0-9.-]+|\[[0-9a-f:.]+\])$/i;
const ATTACHMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Check = (value: string) => string | null;

const whole =
  (least: number, most: number): Check =>
  (value) => {
    const number = /^-?\d{1,9}$/.test(value) ? Number(value) : Number.NaN;
    return number >= least && number <= most ? String(number) : null;
  };

// The project of the core compiles this module, and it has no types of the browser.
declare const URL: {
  parse(address: string): {
    readonly protocol: string;
    readonly hostname: string;
    readonly pathname: string;
    readonly href: string;
  } | null;
};

export function linkOf(value: string): string | null {
  const url = URL.parse(value);
  const isWhole =
    url !== null && (url.protocol === "mailto:" ? url.pathname !== "" : HOST.test(url.hostname));
  return url !== null && isWhole && SCHEMES.has(url.protocol) ? url.href : null;
}

const side = whole(1, 10_000);
const span = whole(1, 1_000);
const cell = { colspan: span, rowspan: span };

const ATTRIBUTES: Readonly<Record<string, Readonly<Record<string, Check>>>> = {
  a: { href: linkOf },
  img: {
    "data-attachment": (value) => (ATTACHMENT.test(value) ? value : null),
    alt: (value) => value.slice(0, 1_000),
    width: side,
    height: side,
  },
  ol: { start: whole(-999_999_999, 999_999_999) },
  td: cell,
  th: cell,
};

const NEEDED: Readonly<Record<string, readonly [attribute: string, lack: string]>> = {
  a: ["href", "address"],
  img: ["data-attachment", "image"],
};

const latin =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const greek =
  "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega - - - - - - - alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega";
const others =
  "quot:34 amp:38 apos:39 lt:60 gt:62 OElig:338 oelig:339 Scaron:352 scaron:353 Yuml:376 circ:710 tilde:732 ensp:8194 emsp:8195 thinsp:8201 zwnj:8204 zwj:8205 lrm:8206 rlm:8207 ndash:8211 mdash:8212 lsquo:8216 rsquo:8217 sbquo:8218 ldquo:8220 rdquo:8221 bdquo:8222 dagger:8224 Dagger:8225 bull:8226 hellip:8230 permil:8240 prime:8242 Prime:8243 lsaquo:8249 rsaquo:8250 oline:8254 frasl:8260 euro:8364 trade:8482 larr:8592 uarr:8593 rarr:8594 darr:8595 harr:8596 lArr:8656 rArr:8658 hArr:8660 forall:8704 part:8706 exist:8707 empty:8709 nabla:8711 isin:8712 notin:8713 prod:8719 sum:8721 minus:8722 radic:8730 infin:8734 and:8743 or:8744 cap:8745 cup:8746 int:8747 there4:8756 sim:8764 cong:8773 asymp:8776 ne:8800 equiv:8801 le:8804 ge:8805 sub:8834 sup:8835 sube:8838 supe:8839";

const REFERENCES: ReadonlyMap<string, string> = new Map([
  ...latin.split(" ").map((name, at) => [name, String.fromCodePoint(160 + at)] as const),
  ...greek.split(" ").map((name, at) => [name, String.fromCodePoint(913 + at)] as const),
  ...others.split(" ").map((pair) => {
    const [name = "", code] = pair.split(":");
    return [name, String.fromCodePoint(Number(code))] as const;
  }),
]);

function referred(whole: string, body: string): string {
  if (body.startsWith("#")) {
    const isHex = body[1] === "x" || body[1] === "X";
    const code = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    const isText = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return isText ? String.fromCodePoint(code) : "\ufffd";
  }
  return REFERENCES.get(body) ?? whole;
}

const decoded = (text: string): string =>
  text.includes("&")
    ? text.replace(/&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,8}|[a-zA-Z][a-zA-Z0-9]{1,9});/g, referred)
    : text;

const isSpace = (code: number) =>
  code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
const isLetter = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

interface Open {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: Node[];
}

const NO_ATTRIBUTES: ReadonlyMap<string, string> = new Map();

interface Tag {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly end: number;
}

function startTag(html: string, from: number): Tag | null {
  const length = html.length;
  let at = from;
  while (at < length && !isSpace(html.charCodeAt(at)) && html[at] !== "/" && html[at] !== ">") {
    at += 1;
  }
  const name = html.slice(from, at).toLowerCase();
  let attrs: Map<string, string> | null = null;
  for (;;) {
    while (at < length && (isSpace(html.charCodeAt(at)) || html[at] === "/")) {
      at += 1;
    }
    if (at >= length) {
      return null;
    }
    if (html[at] === ">") {
      return { name, attrs: attrs ?? NO_ATTRIBUTES, end: at + 1 };
    }
    const began = at;
    at += 1;
    while (
      at < length &&
      !isSpace(html.charCodeAt(at)) &&
      html[at] !== "/" &&
      html[at] !== ">" &&
      html[at] !== "="
    ) {
      at += 1;
    }
    const attribute = html.slice(began, at).toLowerCase();
    while (at < length && isSpace(html.charCodeAt(at))) {
      at += 1;
    }
    let value = "";
    if (html[at] === "=") {
      at += 1;
      while (at < length && isSpace(html.charCodeAt(at))) {
        at += 1;
      }
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, at + 1);
        if (close === -1) {
          return null;
        }
        value = html.slice(at + 1, close);
        at = close + 1;
      } else {
        const valueFrom = at;
        while (at < length && !isSpace(html.charCodeAt(at)) && html[at] !== ">") {
          at += 1;
        }
        value = html.slice(valueFrom, at);
      }
    }
    attrs ??= new Map();
    if (!attrs.has(attribute)) {
      attrs.set(attribute, decoded(value));
    }
  }
}

function endOf(html: string, name: string, from: number): number {
  let at = from;
  for (;;) {
    const found = html.indexOf("</", at);
    if (found === -1) {
      return html.length;
    }
    const after = found + 2 + name.length;
    const next = html[after];
    const isEnd =
      html.slice(found + 2, after).toLowerCase() === name &&
      (next === undefined || next === ">" || next === "/" || isSpace(next.charCodeAt(0)));
    if (isEnd) {
      const close = html.indexOf(">", after);
      return close === -1 ? html.length : close + 1;
    }
    at = found + 2;
  }
}

export function clean(html: string, picture?: (address: string) => string | null): Clean {
  const removed = new Map<string, number>();
  const took = (what: string) => removed.set(what, (removed.get(what) ?? 0) + 1);
  const root: Open = { tag: "", attrs: {}, children: [] };
  const stack: Open[] = [root];
  const closedBy: string[] = [""];
  const unclosed: number[] = [0];
  const length = html.length;
  let made = 0;
  let inside = null as { readonly name: string; depth: number } | null;

  const top = () => stack[stack.length - 1] ?? root;
  const text = (raw: string) => {
    if (inside !== null || raw === "") {
      return;
    }
    const { children } = top();
    const value = decoded(raw);
    const last = children.length - 1;
    const before = children[last];
    if (typeof before === "string") {
      children[last] = before + value;
    } else {
      children.push(value);
    }
  };
  const openTags = new Map<string, number>();
  const openEnds = new Map<string, number>();
  const count = (counts: Map<string, number>, name: string, by: number) =>
    counts.set(name, (counts.get(name) ?? 0) + by);
  const closeTo = (index: number) => {
    for (let at = index; at < stack.length; at += 1) {
      count(openTags, stack[at]?.tag ?? "", -1);
      count(openEnds, closedBy[at] ?? "", -1);
    }
    stack.length = index;
    closedBy.length = index;
    unclosed.length = index;
  };
  const isOpen = (among: ReadonlySet<string> | string): boolean => {
    if (typeof among === "string") {
      return (openEnds.get(among) ?? 0) > 0;
    }
    for (const tag of among) {
      if ((openTags.get(tag) ?? 0) > 0) {
        return true;
      }
    }
    return false;
  };
  const nearest = (among: ReadonlySet<string> | string, until: ReadonlySet<string>): number => {
    if (!isOpen(among)) {
      return -1;
    }
    for (let at = stack.length - 1; at > 0; at -= 1) {
      const tag = stack[at]?.tag ?? "";
      if (typeof among === "string" ? among === closedBy[at] : among.has(tag)) {
        return at;
      }
      if (until.has(tag)) {
        return -1;
      }
    }
    return -1;
  };
  const implied = (name: string) => {
    if (BLOCK.has(name)) {
      const paragraph = nearest(PARAGRAPH, WALLS);
      if (paragraph !== -1) {
        closeTo(paragraph);
      }
    }
    if (HEADINGS.has(name) && HEADINGS.has(top().tag)) {
      closeTo(stack.length - 1);
    }
    const ends = ENDS[name];
    if (ends !== undefined) {
      const open = nearest(ends[0], ends[1]);
      if (open !== -1) {
        closeTo(open);
      }
    }
  };
  const open = (tag: string, attrs: Record<string, string>, end: string) => {
    if (stack.length > LIMITS.depth) {
      took("too deep");
      return;
    }
    if (made >= LIMITS.elements) {
      took("too many");
      return;
    }
    made += 1;
    const element: Open = { tag, attrs, children: [] };
    top().children.push(element);
    if (!VOID.has(tag)) {
      stack.push(element);
      closedBy.push(end);
      unclosed.push(0);
      count(openTags, tag, 1);
      count(openEnds, end, 1);
    }
  };
  const start = ({ name, attrs }: Tag) => {
    if (inside !== null) {
      inside.depth += name === inside.name ? 1 : 0;
      return;
    }
    if (WITH_CONTENT.has(name)) {
      took(name);
      inside = { name, depth: 1 };
      return;
    }
    const style = attrs.get("style");
    if (CARRIERS.has(name) && style !== undefined) {
      const { tags, hasMore } = formsOf(style);
      if (tags.length > 0) {
        if (hasMore) {
          took("style=");
        }
        tags.forEach((tag, at) => {
          open(tag, {}, at === 0 ? name : "");
        });
        return;
      }
    }
    if ((!INLINE.has(name) && !BLOCK.has(name)) || (BOLD.has(name) && isLight(style))) {
      took(name);
      const outer = CARRIERS.has(name) ? nearest(name, WALLS) : -1;
      if (outer !== -1) {
        unclosed[outer] = (unclosed[outer] ?? 0) + 1;
      }
      return;
    }
    implied(name);
    const within = INSIDE[name];
    if (within !== undefined && !within.has(top().tag)) {
      took(name);
      return;
    }
    const checks = ATTRIBUTES[name] ?? {};
    const needed = NEEDED[name];
    const kept: Record<string, string> = {};
    for (const [attribute, value] of attrs) {
      const checked = Object.hasOwn(checks, attribute) ? checks[attribute]?.(value) : undefined;
      if (checked !== undefined && checked !== null) {
        kept[attribute] = checked;
      } else if (attribute !== needed?.[0]) {
        took(`${attribute}=`);
      }
    }
    if (name === "img" && kept["data-attachment"] === undefined && picture !== undefined) {
      const attachment = picture(attrs.get("src") ?? "");
      if (attachment !== null && ATTACHMENT.test(attachment)) {
        kept["data-attachment"] = attachment;
      }
    }
    if (needed !== undefined && kept[needed[0]] === undefined) {
      took(needed[1]);
      return;
    }
    open(name, kept, name);
  };
  const end = (name: string) => {
    if (inside !== null) {
      if (name === inside.name) {
        inside.depth -= 1;
        if (inside.depth === 0) {
          inside = null;
        }
      }
      return;
    }
    const found = nearest(name, OF_TABLE.has(name) ? NONE : WALLS);
    const inner = unclosed[found] ?? 0;
    if (inner > 0) {
      unclosed[found] = inner - 1;
    } else if (found !== -1) {
      closeTo(found);
    }
  };

  const outside = (what: string) => {
    if (inside === null) {
      took(what);
    }
  };

  let at = 0;
  while (at < length) {
    const less = html.indexOf("<", at);
    if (less === -1) {
      text(html.slice(at));
      break;
    }
    text(html.slice(at, less));
    const next = html.charCodeAt(less + 1);
    if (isLetter(next)) {
      const read = startTag(html, less + 1);
      if (read === null) {
        outside("<");
        break;
      }
      const renamed = RENAMED.get(read.name);
      const tag = renamed === undefined ? read : { ...read, name: renamed };
      at = tag.end;
      const outer: typeof inside = inside;
      start(tag);
      if (RAW.has(tag.name)) {
        at = tag.name === "plaintext" ? length : endOf(html, tag.name, at);
        inside = outer;
      }
    } else if (html[less + 1] === "/" && isLetter(html.charCodeAt(less + 2))) {
      let nameEnd = less + 2;
      while (
        nameEnd < length &&
        !isSpace(html.charCodeAt(nameEnd)) &&
        html[nameEnd] !== "/" &&
        html[nameEnd] !== ">"
      ) {
        nameEnd += 1;
      }
      const close = html.indexOf(">", nameEnd);
      if (close === -1) {
        outside("<");
        break;
      }
      const name = html.slice(less + 2, nameEnd).toLowerCase();
      end(RENAMED.get(name) ?? name);
      at = close + 1;
    } else if (html.startsWith("<!--", less)) {
      COMMENT_END.lastIndex = less + 4;
      const close = COMMENT_END.exec(html);
      outside("<!--");
      at = close === null ? length : close.index + close[0].length;
    } else if (html[less + 1] === "!" || html[less + 1] === "?" || html[less + 1] === "/") {
      const close = html.indexOf(">", less + 1);
      outside("<!--");
      at = close === -1 ? length : close + 1;
    } else {
      text("<");
      at = less + 1;
    }
  }
  return { nodes: root.children, removed };
}

const inText = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\u00a0", "&nbsp;");
const inValue = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("\u00a0", "&nbsp;");

interface Walk {
  text(text: string): void;
  open(element: Element): void;
  close(element: Element): void;
}

function walk(nodes: readonly Node[], { text, open, close }: Walk): void {
  const levels: { nodes: readonly Node[]; at: number; of: Element | null }[] = [
    { nodes, at: 0, of: null },
  ];
  for (let level = levels.at(-1); level !== undefined; level = levels.at(-1)) {
    const node = level.nodes[level.at];
    level.at += 1;
    if (node === undefined) {
      levels.pop();
      if (level.of !== null) {
        close(level.of);
      }
    } else if (typeof node === "string") {
      text(node);
    } else {
      open(node);
      levels.push({ nodes: node.children, at: 0, of: node });
    }
  }
}

export function htmlOf(nodes: readonly Node[]): string {
  const parts: string[] = [];
  walk(nodes, {
    text: (text) => parts.push(inText(text)),
    open: ({ tag, attrs }) => {
      parts.push(`<${tag}`);
      for (const [name, value] of Object.entries(attrs)) {
        parts.push(` ${name}="${inValue(value)}"`);
      }
      parts.push(">");
    },
    close: ({ tag }) => {
      if (!VOID.has(tag)) {
        parts.push(`</${tag}>`);
      }
    },
  });
  return parts.join("").toWellFormed();
}

export function imagesIn(html: string): ReadonlySet<string> {
  const found = new Set<string>();
  walk(clean(html).nodes, {
    text: () => {},
    open: ({ tag, attrs }) => {
      const attachment = attrs["data-attachment"];
      if (tag === "img" && attachment !== undefined) {
        found.add(attachment);
      }
    },
    close: () => {},
  });
  return found;
}

export function plainOf(nodes: readonly Node[], picture = ""): string {
  const parts: string[] = [];
  const line = () => {
    if (parts.length > 0 && parts.at(-1) !== "\n") {
      parts.push("\n");
    }
  };
  walk(nodes, {
    text: (text) => parts.push(text),
    open: ({ tag }) => {
      if (BLOCK.has(tag) || tag === "br") {
        line();
      } else if (tag === "img" && picture !== "") {
        parts.push(picture);
      }
    },
    close: ({ tag }) => {
      if (BLOCK.has(tag)) {
        line();
      }
    },
  });
  return parts.join("").trim();
}

export const isBlock = (tag: string): boolean => BLOCK.has(tag);
