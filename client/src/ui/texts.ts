import { limits } from "../api/generated.ts";
import { sizeOf } from "./format.ts";

export const shared = {
  tryAgain: "Try again",
  reload: "Reload",
  notLoaded: {
    "not reached":
      "This part of xotero is not on this device, and the server did not answer. Try again when you are connected.",
    "another build":
      "The server has a newer version of xotero, and this part of the old one is gone. Reload the page to get the new version.",
    failed: "This part of xotero did not load. Try again.",
  },
  member: (id: string | null) => (id === null ? "another member" : `member ${id.slice(-6)}`),

  types: {
    article: "Article",
    book: "Book",
    chapter: "Chapter",
    conference: "Conference paper",
    dataset: "Dataset",
    document: "Document",
    manuscript: "Manuscript",
    patent: "Patent",
    preprint: "Preprint",
    presentation: "Presentation",
    report: "Report",
    software: "Software",
    thesis: "Thesis",
    webpage: "Web page",
  },

  fields: {
    DOI: "DOI",
    ISBN: "ISBN",
    ISSN: "ISSN",
    PMID: "PMID",
    abstract: "Abstract",
    accessed: "Accessed",
    archive: "Archive",
    callNumber: "Call number",
    citationKey: "Citation key",
    date: "Date",
    edition: "Edition",
    extra: "Extra",
    institution: "Institution",
    issue: "Issue",
    language: "Language",
    number: "Number",
    pages: "Pages",
    place: "Place",
    publication: "Publication",
    publisher: "Publisher",
    rights: "Rights",
    series: "Series",
    shortTitle: "Short title",
    title: "Title",
    url: "URL",
    volume: "Volume",
  },

  tagColours: {
    "#d92d20": "Red",
    "#dc6803": "Orange",
    "#ca8a04": "Yellow",
    "#16a34a": "Green",
    "#0891b2": "Teal",
    "#2563eb": "Blue",
    "#9333ea": "Purple",
    "#db2777": "Pink",
  } as Readonly<Record<string, string>>,
  colours: {
    "#f5c400": "Yellow",
    "#e5484d": "Red",
    "#30a46c": "Green",
    "#0b84d8": "Blue",
    "#8e4ec6": "Purple",
    "#7c7f88": "Grey",
  } as Readonly<Record<string, string>>,

  typed: {
    ask: "What you typed here is not saved.",
    asked: "A save is on its way and may still go through.",
    back: "Go back",
    discard: "Discard it",
  },

  notAdded: {
    empty: (name: string) => `${name} is empty or a folder, and was not added.`,
    "too large": (name: string) =>
      `${name} is larger than ${sizeOf(limits.fileBytes)}, and was not added.`,
    unread: (name: string) => `${name} could not be read, and was not added.`,
  },

  notOpened: {
    "no file": "This entry has no file.",
    missing: "The server has lost this file. Somebody who has it can add it again.",
    denied: "You may not read the files of this library.",
    "too old":
      "This file is not on this device, and this version is too old for the server to send it. Update it first.",
    damaged: "This file arrived damaged and was not kept. Try again.",
    "disk full": "The disk is full. Free some space on this device.",
    failed: "Something went wrong on this device. Try again.",
    over: "This tab can no longer read files. Reload the page.",
  },

  unsaved: {
    limit: "This is too long. The server does not take it.",
    value: "The server does not take this value.",
    field: "This name is empty or has a character that cannot be stored.",
    "disk full": "The disk is full, so this is not saved. Free some space on this device.",
    over: "This tab can no longer save. Copy the text and reload the page.",
    failed: "This is not saved, because something went wrong. Try again.",
  },
};
