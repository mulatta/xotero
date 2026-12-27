import {
  baseKeymap,
  chainCommands,
  exitCode,
  lift,
  setBlockType,
  toggleMark,
  wrapIn,
} from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { Node as Doc, MarkType, NodeType, Slice } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { type Command, EditorState, Selection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
} from "react";
import type { Form } from "../ui/form.ts";
import { shared } from "../ui/texts.ts";
import { styleOptions } from "./bar.tsx";
import { isEmpty, schema, sliceOf, sliceOfPlain } from "./doc.ts";
import type { Early } from "./early.tsx";
import { fromData, type Picture, type Pictures, pictureOf, readType } from "./images.ts";
import { LinkField, type Linking } from "./link.tsx";
import { linkedOf, relink } from "./relink.ts";
import { texts } from "./texts.ts";
import { clean, linkOf } from "./tree.ts";

export interface Handle {
  replace(doc: Doc): void;
  hasFocus(): boolean;
}

export interface EditorProps {
  readonly doc: Doc;
  readonly label: string;
  readonly pictures: Pictures;
  readonly canAddPictures: boolean;
  readonly handle: RefObject<Handle | null>;
  readonly early: Early;
  readonly linking: Form<Linking | null>;
  onChange(doc: Doc): void;
  onLeave(): void;
  addPicture(file: Blob, name: string, type: Picture): string;
  say(text: string): void;
}

const { nodes, marks } = schema;

function isMarked(state: EditorState, type: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  return empty
    ? type.isInSet(state.storedMarks ?? $from.marks()) !== undefined
    : state.doc.rangeHasMark(from, to, type);
}

function isInside(state: EditorState, type: NodeType): boolean {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type === type) {
      return true;
    }
  }
  return false;
}

const inList =
  (type: NodeType): Command =>
  (state, dispatch) =>
    isInside(state, type)
      ? liftListItem(nodes.list_item)(state, dispatch)
      : wrapInList(type)(state, dispatch);

const inQuote: Command = (state, dispatch) =>
  isInside(state, nodes.blockquote)
    ? lift(state, dispatch)
    : wrapIn(nodes.blockquote)(state, dispatch);

const lineBreak: Command = chainCommands(exitCode, (state, dispatch) => {
  dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break.create()).scrollIntoView());
  return true;
});

function styleOf(state: EditorState): string {
  const { parent } = state.selection.$from;
  const level = parent.type === nodes.heading ? Math.min(3, Number(parent.attrs["level"])) : null;
  return `${parent.type.name} ${level}`;
}

function setStyle(value: string): Command {
  const [name, level] = value.split(" ");
  return name === "heading"
    ? setBlockType(nodes.heading, { level: Number(level) })
    : setBlockType(name === "code_block" ? nodes.code_block : nodes.paragraph);
}

function begin(view: EditorView, place: HTMLElement, early: Early): void {
  const { text, point, scroll, hasFocus } = early.take();
  place.scrollTop = scroll;
  if (hasFocus) {
    view.focus();
  }
  if (!hasFocus && text === "") {
    return;
  }
  const { left, top } = place.getBoundingClientRect();
  const at = point && view.posAtCoords({ left: left + point.x, top: top + point.y });
  const { tr } = view.state;
  if (at) {
    tr.setSelection(Selection.near(tr.doc.resolve(at.pos)));
  }
  if (text !== "") {
    tr.replaceSelection(sliceOfPlain(text)).scrollIntoView();
  }
  view.dispatch(tr);
}

export function Editor({
  doc,
  label,
  pictures,
  canAddPictures,
  handle,
  early,
  linking,
  onChange,
  onLeave,
  addPicture,
  say,
}: EditorProps) {
  const mount = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const shown = useRef<EditorView | null>(null);
  const isPlaced = useRef(false);
  const chooser = useId();
  const address = useId();
  const [asked, askAgain] = useReducer((count: number) => count + 1, 0);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const hooks = useRef({ onChange, onLeave, addPicture, say, canAddPictures });
  hooks.current = { onChange, onLeave, addPicture, say, canAddPictures };

  const addFiles = async (files: readonly Blob[], at: number | null) => {
    const view = shown.current;
    if (view === null) {
      return;
    }
    if (!hooks.current.canAddPictures) {
      hooks.current.say(texts.picture.noRight);
      return;
    }
    for (const file of files) {
      const name = file instanceof File ? file.name : texts.picture.label;
      const type = await readType(file);
      if (type === null || type === "unread") {
        const { unread } = shared.notAdded;
        hooks.current.say((type === null ? texts.picture.refused : unread)(name));
        continue;
      }
      const attachment = hooks.current.addPicture(file, name, type);
      const image = nodes.image.create({ attachment });
      const { tr } = view.state;
      view.dispatch(
        (at === null ? tr.replaceSelectionWith(image) : tr.insert(at, image)).scrollIntoView(),
      );
    }
  };

  const take = (view: EditorView, data: DataTransfer, isPlain: boolean, at: number | null) => {
    const html = data.getData("text/html");
    const text = data.getData("text/plain");
    const put = (slice: Slice) => {
      const { tr } = view.state;
      view.dispatch(
        (at === null
          ? tr.replaceSelection(slice)
          : tr.replaceRange(at, at, slice)
        ).scrollIntoView(),
      );
    };
    if (view.state.selection.$from.parent.type.spec.code === true && text !== "") {
      view.dispatch(view.state.tr.insertText(text.replace(/\r\n?/g, "\n")).scrollIntoView());
      return;
    }
    if (html !== "" && !isPlain) {
      const { nodes: tree, removed } = clean(html, (source) => {
        const bytes = fromData(source);
        const type = bytes === null ? null : pictureOf(bytes);
        return bytes === null || type === null || !hooks.current.canAddPictures
          ? null
          : hooks.current.addPicture(new Blob([bytes]), texts.picture.label, type);
      });
      const slice = sliceOf(tree);
      if (slice.size > 0) {
        put(slice);
        const lacking = removed.get("image") ?? 0;
        if (lacking > 0) {
          hooks.current.say(texts.picture.left(lacking));
        }
        return;
      }
    }
    const images = [...data.files].filter(({ type }) => type.startsWith("image/"));
    if (images.length > 0) {
      void addFiles(images, at);
    } else if (text !== "") {
      put(sliceOfPlain(text));
    } else if (data.files.length > 0) {
      hooks.current.say(texts.picture.refused(data.files[0]?.name ?? ""));
    }
  };

  const ask = (view: EditorView) => {
    if (!linking.isOpen) {
      const href = linkedOf(view.state)?.href ?? "";
      linking.change({ first: href, href });
      isPlaced.current = true;
    }
    askAgain();
    return true;
  };

  useLayoutEffect(() => {
    const place = mount.current;
    if (place === null) {
      return;
    }
    let isShiftDown = false;
    const mark = (type: MarkType) => toggleMark(type);
    const view = new EditorView(place, {
      state: EditorState.create({
        doc,
        plugins: [
          history(),
          keymap({
            "Mod-z": undo,
            "Mod-y": redo,
            "Shift-Mod-z": redo,
            "Mod-b": mark(marks.strong),
            "Mod-i": mark(marks.em),
            "Mod-u": mark(marks.underline),
            "Mod-Shift-x": mark(marks.strike),
            "Mod-e": mark(marks.code),
            "Mod-,": mark(marks.sub),
            "Mod-.": mark(marks.sup),
            "Mod-Alt-0": setBlockType(nodes.paragraph),
            "Mod-Alt-1": setBlockType(nodes.heading, { level: 1 }),
            "Mod-Alt-2": setBlockType(nodes.heading, { level: 2 }),
            "Mod-Alt-3": setBlockType(nodes.heading, { level: 3 }),
            "Mod-Alt-c": setBlockType(nodes.code_block),
            "Mod-Shift-7": inList(nodes.ordered_list),
            "Mod-Shift-8": inList(nodes.bullet_list),
            "Mod-Shift-9": inQuote,
            "Mod-k": (_state, _dispatch, each) => each !== undefined && ask(each),
            Enter: splitListItem(nodes.list_item),
            Tab: sinkListItem(nodes.list_item),
            "Shift-Tab": liftListItem(nodes.list_item),
            "Shift-Enter": lineBreak,
            "Alt-F10": () => {
              bar.current?.querySelector<HTMLElement>("[tabindex='0']")?.focus();
              return true;
            },
          }),
          keymap(baseKeymap),
        ],
      }),
      attributes: (state) => ({
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": label,
        "data-placeholder": texts.placeholder,
        ...(isEmpty(state.doc) ? { "data-empty": "" } : {}),
      }),
      nodeViews: {
        image: (node) => {
          const dom = document.createElement("img");
          const attachment = String(node.attrs["attachment"]);
          const alt = String(node.attrs["alt"]);
          dom.className = "note-picture";
          dom.alt = alt || texts.picture.loading;
          for (const side of ["width", "height"] as const) {
            if (node.attrs[side] !== null) {
              dom[side] = Number(node.attrs[side]);
            }
          }
          const show = (shot: ReturnType<Pictures["get"]>) => {
            if (shot.state === "here") {
              dom.src = shot.address;
              dom.alt = alt;
            } else if (shot.state === "none") {
              dom.alt = alt || texts.picture.none[shot.why];
            }
          };
          show(pictures.get(attachment));
          void pictures.load(attachment).then(show);
          return { dom };
        },
      },
      dispatchTransaction: (tr) => {
        const state = view.state.apply(tr);
        view.updateState(state);
        if (tr.docChanged) {
          hooks.current.onChange(state.doc);
        }
        redraw();
      },
      handleDOMEvents: {
        focus: () => {
          isPlaced.current = true;
        },
        keydown: (_view, event) => {
          isShiftDown = event.shiftKey;
          return false;
        },
        keyup: (_view, event) => {
          isShiftDown = event.shiftKey;
          return false;
        },
        blur: () => {
          hooks.current.onLeave();
          return false;
        },
        paste: (each, event) => {
          event.preventDefault();
          if (event.clipboardData !== null) {
            take(each, event.clipboardData, isShiftDown, null);
          }
          return true;
        },
        drop: (each, event) => {
          if (each.dragging !== null || event.dataTransfer === null) {
            return false;
          }
          event.preventDefault();
          const found = each.posAtCoords({ left: event.clientX, top: event.clientY });
          take(each, event.dataTransfer, false, found?.pos ?? null);
          return true;
        },
      },
    });
    shown.current = view;
    handle.current = {
      replace: (next) => {
        view.updateState(EditorState.create({ doc: next, plugins: view.state.plugins }));
        isPlaced.current = false;
        redraw();
      },
      hasFocus: () => view.hasFocus() || bar.current?.contains(document.activeElement) === true,
    };
    begin(view, place, early);
    redraw();
    return () => {
      shown.current = null;
      handle.current = null;
      view.destroy();
    };
  }, []);

  useEffect(() => {
    if (asked > 0) {
      document.getElementById(address)?.focus();
    }
  }, [asked, address]);

  const view = shown.current;
  const state = view?.state;
  const run = (command: Command) => {
    if (view !== null && view !== undefined) {
      command(view.state, view.dispatch, view);
      view.focus();
    }
  };
  const can = (command: Command) => state !== undefined && command(state);
  const onBarKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const stops = [...(bar.current?.querySelectorAll<HTMLElement>("button, select") ?? [])].filter(
      (stop) => !(stop as HTMLButtonElement).disabled,
    );
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (event.key === "Escape") {
      event.stopPropagation();
      view?.focus();
    } else if (step !== 0 && at !== -1) {
      event.preventDefault();
      stops[(at + step + stops.length) % stops.length]?.focus();
    }
  };
  const toggles: readonly (readonly [keyof typeof texts.marks, MarkType])[] = [
    ["strong", marks.strong],
    ["em", marks.em],
    ["underline", marks.underline],
    ["strike", marks.strike],
    ["code", marks.code],
    ["sub", marks.sub],
    ["sup", marks.sup],
  ];
  const applyLink = (typed: string): string | null => {
    const href = typed === "" ? null : (linkOf(typed) ?? linkOf(`https://${typed}`));
    if (typed !== "" && href === null) {
      return texts.link.wrong;
    }
    if (view !== null && view !== undefined) {
      const done = isPlaced.current
        ? relink(view.state, href, linking.value?.first ?? "")
        : "place";
      if (typeof done === "string") {
        return texts.link[done];
      }
      view.dispatch(done.scrollIntoView());
      linking.cancel();
      view.focus();
    }
    return null;
  };

  return (
    <div className="note-editor">
      <div
        ref={bar}
        className="note-bar"
        role="toolbar"
        aria-label={texts.bar}
        aria-orientation="horizontal"
        onKeyDown={onBarKey}
      >
        <select
          aria-label={texts.style}
          tabIndex={0}
          value={state === undefined ? "paragraph null" : styleOf(state)}
          onChange={({ target }) => run(setStyle(target.value))}
        >
          {styleOptions}
        </select>
        {toggles.map(([name, type]) => (
          <button
            key={name}
            type="button"
            tabIndex={-1}
            className={`note-tool note-tool-${name}`}
            aria-pressed={state !== undefined && isMarked(state, type)}
            aria-label={texts.marks[name]}
            title={texts.marks[name]}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => run(toggleMark(type))}
          >
            {texts.signs[name]}
          </button>
        ))}
        <button
          type="button"
          tabIndex={-1}
          className="note-tool"
          aria-pressed={state !== undefined && linkedOf(state) !== null}
          title={texts.link.title}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => view !== null && view !== undefined && ask(view)}
        >
          {texts.link.button}
        </button>
        {(
          [
            ["bullets", inList(nodes.bullet_list), nodes.bullet_list],
            ["numbers", inList(nodes.ordered_list), nodes.ordered_list],
            ["quote", inQuote, nodes.blockquote],
          ] as const
        ).map(([name, command, type]) => (
          <button
            key={name}
            type="button"
            tabIndex={-1}
            className="note-tool"
            aria-pressed={state !== undefined && isInside(state, type)}
            title={texts.blocks[name].title}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => run(command)}
          >
            {texts.blocks[name].button}
          </button>
        ))}
        {canAddPictures && (
          <button
            type="button"
            tabIndex={-1}
            className="note-tool"
            title={texts.picture.title}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => document.getElementById(chooser)?.click()}
          >
            {texts.picture.button}
          </button>
        )}
        <button
          type="button"
          tabIndex={-1}
          className="note-tool"
          disabled={!can(undo)}
          title={texts.undo.title}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => run(undo)}
        >
          {texts.undo.button}
        </button>
        <button
          type="button"
          tabIndex={-1}
          className="note-tool"
          disabled={!can(redo)}
          title={texts.redo.title}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => run(redo)}
        >
          {texts.redo.button}
        </button>
        <input
          id={chooser}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          aria-label={texts.picture.title}
          onChange={({ target }) => {
            const files = [...(target.files ?? [])];
            target.value = "";
            void addFiles(files, null).then(() => view?.focus());
          }}
        />
      </div>
      <LinkField id={address} linking={linking} onApply={applyLink} onLeave={() => view?.focus()} />
      <div ref={mount} className="note-text" dir="auto" />
    </div>
  );
}
