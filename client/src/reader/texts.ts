const size = (bytes: number) =>
  bytes < 1_000_000
    ? `${Math.ceil(bytes / 1000).toLocaleString("en")} KB`
    : `${Math.round(bytes / 1_000_000).toLocaleString("en")} MB`;

export const texts = {
  close: "Close the file",
  opening: "Opening the file",
  openingStuck:
    "The server does not send this file. The reader tries again, and opens the file when it comes.",
  tryAgain: "Try again",
  page: (label: string) => `Page ${label}`,
  person: (id: string | null) => (id === null ? "Another member" : `Account ${id.slice(-6)}`),

  failed: {
    title: "The file did not open",
    "no file": "This attachment has no file.",
    missing:
      "The server has lost the bytes of this file. Somebody who has the file can add it again.",
    denied: "You may not read the files of this library.",
    "too old":
      "This file is not on this device, and this version is too old for the server to send it. Update it first.",
    "not reached": "This file is not on this device. It opens when you are connected.",
    replaced: "This file was replaced a moment ago. Open it again.",
    damaged: "The bytes of this file are not the ones that were stored. Nothing of it is shown.",
    "disk full": "The disk is full. Free some space on this device.",
    slow: "This file takes too long to read. It may be damaged.",
    heavy: "This file needs too much memory.",
    broken: "This file is no PDF that can be read.",
    failed: "Something went wrong on this device. Try again.",
    ended: "This tab can no longer read files. Reload the page.",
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
  colours: {
    "#f5c400": "Yellow",
    "#e5484d": "Red",
    "#30a46c": "Green",
    "#0b84d8": "Blue",
    "#8e4ec6": "Purple",
    "#7c7f88": "Grey",
  } as Readonly<Record<string, string>>,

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
    unread: (n: number) =>
      `${n === 1 ? "1 page" : `${n.toLocaleString("en")} pages`} could not be read.`,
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
      `This file has ${size(bytes)} and is read from the server in parts. Its bytes are not checked, and it does not open offline.`,
    keep: "Keep it on this device",
    keeping: "Loading the whole file",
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
    delete: "Delete",
    restore: "Restore",
    purge: "Delete for good",
    deleted: (n: number) => `Deleted, ${n.toLocaleString("en")}`,
    waits: "Not on the server yet",
    noPlace: "Its place cannot be read, so it is in this list only.",
    noPage: "This file has no such page.",
    other: "Made on another version of this file. It may be in the wrong place.",
    refused: (what: string) => `The server did not take your change of ${what}:`,
    refusedNew: "The server did not take this annotation. Its text is kept on this device.",
    gone: (what: string) =>
      `An annotation of this library was deleted for good before the server had your change of ${what}:`,
    unsaved: "The text is still in the field of this annotation.",
    waiting: (n: number) =>
      n === 1
        ? "1 change waits for your decision."
        : `${n.toLocaleString("en")} changes wait for your decision.`,
    decide: "Decide these changes",
    empties: "empty",
    fields: {
      comment: "the comment",
      color: "the colour",
      position: "the place",
      trashed: "the deletion",
    } as Readonly<Record<string, string>>,
  },

  notSaved: {
    "disk full": "The disk is full, so this was not saved. Free some space on this device.",
    tooLong: "This is too long for one annotation. Mark a shorter part.",
    limit: "This text is too long, so it was not saved.",
    other: "This was not saved. Reload the page and try again.",
    leave: "The text of an annotation is not saved. Leave it and lose the text?",
  },
};
