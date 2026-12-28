import { count, sizeOf } from "../ui/format.ts";

export const texts = {
  close: "Close the file",
  opening: "Opening the file",
  openingStuck:
    "The server does not send this file. The reader tries again, and opens the file when it comes.",
  page: (label: string) => `Page ${label}`,
  by: (member: string) => `By ${member}`,

  failed: {
    title: "The file did not open",
    "not reached": "This file is not on this device. It opens when you are connected.",
    replaced: "This file was replaced a moment ago. Open it again.",
    slow: "This file takes too long to read. It may be damaged.",
    heavy: "This file needs too much memory.",
    broken: "This file is no PDF that can be read.",
  },

  locked: {
    title: "This file asks for a password",
    label: "Password of the file",
    wrong: "The file did not open with this password.",
    open: "Open",
    why: "The password stays in this tab.",
  },

  bar: {
    tools: "Tools",
    view: "View",
    back: "Back",
    previous: "Previous page",
    next: "Next page",
    number: "Page number",
    of: (pages: number) => `of ${pages.toLocaleString("en")}`,
    smaller: "Zoom out",
    larger: "Zoom in",
    zoom: "Zoom",
    width: "Fit width",
    whole: "Fit page",
    turn: "Turn the pages",
    cursor: "Text cursor for the keyboard",
    colour: "Colour",
    contents: "Contents and pages",
    list: "Annotations",
  },

  tool: {
    highlight: "Highlight",
    underline: "Underline",
    note: "Note",
    text: "Text",
    image: "Area",
    ink: "Draw",
  },
  unknownType: "Annotation of another kind",

  toNote: {
    label: "To a note",
    fresh: "New note",
    untitled: "Untitled",
    nth: (name: string, n: number) => `${name} (${n.toLocaleString("en")})`,
    added: (title: string) => `Added to “${title}”.`,
    made: "Added to a new note.",
    away: "This note is not on this device yet. Try again in a moment.",
    gone: (title: string) => `“${title}” is no longer a note of this item. Nothing was added.`,
    moved: "This file is no longer under the same item. Nothing was added.",
    kept: (title: string) =>
      `“${title}” changed in the meantime, so the quotation waits for your decision.`,
  },

  selection: {
    label: "The selected text",
    copy: "Copy",
    copied: "Copied",
    notCopied: "Not copied. The browser did not allow it.",
    unread:
      "The text of this page could not be read, so nothing was selected or marked. Try again.",
  },

  search: {
    label: "Search in this file",
    next: "Next match",
    previous: "Previous match",
    close: "End the search",
    at: (at: number, all: number, isDone: boolean) =>
      `${at.toLocaleString("en")} of ${all.toLocaleString("en")}${isDone ? "" : " so far"}`,
    none: "Nothing found",
    asking: "Searching",
    unread: (n: number) => `${count(n, "page")} could not be read.`,
  },

  panel: {
    outline: "Contents",
    pages: "Pages",
    noOutline: "This file has no table of contents.",
    unread: "The table of contents of this file could not be read.",
  },

  notDrawn: {
    slow: "This page takes too long to draw.",
    heavy: "This page needs too much memory, so it is not drawn.",
    broken: "This page cannot be drawn.",
    again: "Take more time",
  },

  said: {
    remote: (bytes: number) =>
      `This file has ${sizeOf(bytes)} and is read from the server in parts. Its bytes are not checked, and it does not open offline.`,
    keep: "Keep offline",
    keeping: "Loading the file",
    notKept: "The file could not be kept.",
    stuck: "The server does not answer. The pages that are missing appear when it does.",
    lost: "The rest of this file cannot be read any more. Open it again.",
    replaced: "Another version of this file is there. You still see the old one.",
    reopen: "Open the new version",
    readOnly: "You may read this library and not change it, so you cannot mark this file.",
  },

  list: {
    title: "Annotations",
    empty: "Nothing is marked yet.",
    hint: "Select text, or choose a tool.",
    comment: "Comment",
    onPage: "Text on the page",
    actions: "Actions for the selection",
    delete: "Move to the trash",
    deleted: (n: number) => `In the trash, ${n.toLocaleString("en")}`,
    deletedActions: "Actions for the selection in the trash",
    restore: "Restore",
    purge: "Delete permanently",
    ask: {
      title: (n: number) =>
        n === 1
          ? "Delete this annotation permanently?"
          : `Delete ${count(n, "annotation")} permanently?`,
      final: "Nobody can bring it back, on any device.",
      cancel: "Cancel",
    },
    done: {
      trash: "moved to the trash",
      restore: "restored",
      purge: "deleted permanently",
    },
    partly: (done: string, saved: number, left: number, why: string) =>
      `${count(saved, "annotation")} ${done}, and ${left.toLocaleString("en")} not. ${why}`,
    waits: "Waits for the server",
    noPlace: "Its place cannot be read, so it is in this list only.",
    noPage: "This file has no such page.",
    other: "Made on another version of this file. It may be in the wrong place.",
    refused: (what: string) => `The server did not take your change of ${what}:`,
    refusedNew: "The server did not take this annotation. Its text is kept on this device.",
    gone: (what: string) =>
      `An annotation of this library was deleted permanently before the server had your change of ${what}:`,
    unsaved: "The text is still in the field of this annotation.",
    waiting: (n: number) => `${count(n, "change")} ${n === 1 ? "needs" : "need"} your decision.`,
    decide: "Decide these changes",
    empties: "empty",
    fields: {
      comment: "the comment",
      color: "the colour",
      position: "the place",
      trashed: "the trash state",
    } as Readonly<Record<string, string>>,
  },

  notSaved: {
    tooLong: "This is too long for one annotation. Mark a shorter part.",
    leave: "The text of an annotation is not saved. Leave it and lose the text?",
  },
};
