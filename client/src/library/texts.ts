import type { droppedFields } from "../api/generated.ts";
import { count, verb, type Work, work } from "../ui/format.ts";

const notTaken = (n: number) =>
  n === 1 ? "A change of yours was not taken" : `${count(n, "change")} of yours were not taken`;

export const texts = {
  rights: {
    records: "You may read this library and not change it.",
    recordsAdmins:
      "You may read this library and not change it. In this group only the owner and the admins change entries.",
    files: "You may not add or change files in this library.",
    filesAdmins:
      "You may not add or change files in this library. In this group only the owner and the admins do.",
    filesOff: "Nobody adds or changes files in this library. The rules of the group turn that off.",
  },

  list: {
    label: (scope: string) => `Entries in ${scope}`,
    title: "Title",
    creators: "Creator",
    year: "Year",
    added: "Added",
    untitled: "Untitled",
    waits: "Waits for the server",
    count: (total: number) => count(total, "entry", "entries"),
    selected: (n: number) => `${n.toLocaleString("en")} selected`,
    empty: {
      all: "This library is empty. Add an item, or drop a file here.",
      unfiled: "Every item is in a collection.",
      trash: "The trash is empty.",
      collection: "This collection is empty. Drag items here, or use “Add to collection”.",
      narrowed: "Nothing matches the words and tags.",
    },
    kinds: {
      item: "Item",
      note: "Note",
      attachment: "File or link",
      annotation: "Annotation",
      collection: "Collection",
    },
  },

  search: {
    label: "Search all fields, tags, notes and file names",
    hint: "Search",
    files: "Search in files",
    filesHint: "Search the text of all files of this library for these words",
    asking: "The server searches the files",
    found: (items: number, words: string) =>
      `${count(items, "entry", "entries")} with “${words}” in a file`,
    more: "More files match than the server names. Add a word.",
    close: "Back to the list",
    offline: "Searching in files needs a connection. This device has none.",
    "signed out": "Searching in files needs a sign-in. Sign in first.",
    "too old": "This version is too old for the server, so nothing was searched. Update it first.",
    "not reached": "The server did not answer. Searching in files needs a connection.",
    slow: "The search took too long or the server is busy. Try again, or use rarer words.",
    denied: "You may not read the files of this library, so the server did not search them.",
    failed: "Something went wrong on this device, so nothing was searched. Try again.",
    stopped: "This tab no longer has the library. Reload it.",
    long: "The server takes 256 bytes at most. Use fewer words.",
  },

  side: {
    all: "All entries",
    unfiled: "Unfiled",
    trash: "Trash",
    collections: "Collections",
    noCollections: "No collections",
    newCollection: "New collection",
    newBelow: "New collection inside",
    rename: "Rename",
    move: "Move to",
    remove: "Move to the trash",
    actions: (name: string) => `Actions for ${name}`,
    tags: "Tags",
    noTags: "No tags",
    filter: "Find a tag",
    clear: "Clear the tags",
    more: (n: number) => `${count(n, "more tag")}. Type a part of the name.`,
    tag: (tag: string, items: number) => `${tag}, ${count(items, "item")}`,
    deleteTag: "Delete the tag",
    noColour: "No colour",
  },

  act: {
    create: "New",
    createLabel: "New item or file",
    file: "File",
    link: "Link",
    collect: "Add to collection",
    uncollect: "Remove from this collection",
    trash: "Move to the trash",
    restore: "Restore",
    purge: "Delete permanently",
    tooMany: (n: number) => `Delete at most ${n.toLocaleString("en")} entries at once.`,
    onlyItems: "A file or a note without an item cannot be in a collection.",
    onlyItemsTag: "A file or a note without an item cannot have a tag.",
    duplicate: "Duplicate",
    onlyItemsDuplicate: "Only an item can be duplicated.",
    partial:
      "This device has only part of the latest changes of the library, so nothing was duplicated. Duplicate again once it has all of them.",
    actions: "Actions for the selection",
    refused: (n: number) =>
      `${notTaken(n)}. ${n === 1 ? "It is" : "They are"} kept under “Changes to decide”.`,
    done: {
      trash: (n: number) => `${count(n, "entry", "entries")} moved to the trash`,
      restore: (n: number) => `${count(n, "entry", "entries")} restored`,
      collect: (n: number, name: string) => `${count(n, "item")} added to ${name}`,
      uncollect: (n: number) => `${count(n, "item")} removed from the collection`,
      purge: (n: number) => `${count(n, "entry", "entries")} deleted permanently`,
      colour: (tag: string) => `The colour of ${tag} is changed`,
      tagged: (n: number, tag: string) =>
        `${count(n, "item")} now ${n === 1 ? "has" : "have"} the tag ${tag}`,
      untagged: (n: number, tag: string) => `The tag ${tag} is taken off ${count(n, "item")}`,
      files: (n: number) => `${count(n, "file")} added`,
    },
  },

  copy: {
    act: "Copy to library",
    confirm: "Copy",
    filter: "Library",
    done: (n: number, name: string) => `${count(n, "entry", "entries")} copied to ${name}`,
    there: (n: number) =>
      `${count(n, "entry", "entries")} ${n === 1 ? "was" : "were"} there already`,
    filesLeft: (n: number) =>
      `${count(n, "file")} left out, because you may not change files there`,
    notThere: "You may not change that library.",
    notLoaded: "A note has not loaded yet. Copy again in a moment.",
    partial:
      "This device has only part of the latest changes of the library, so nothing was copied. Copy again once it has all of them.",
    rightsChanged:
      "Your rights in that library changed meanwhile, so nothing was copied. Copy again to copy what you may.",
    notShown:
      "That library is loading on this device again, so nothing was copied. Copy again once it has loaded.",
    arrived: (name: string) =>
      `A copy of “${name}” got there meanwhile, so nothing was copied. Copy again to add the rest.`,
    undecided: (n: number) =>
      `${count(n, "entry", "entries")} copied there before ${n === 1 ? "has" : "have"} not reached the server and ${n === 1 ? "waits" : "wait"} under “Changes to decide”`,
    earlier: (name: string) =>
      `An earlier copy of “${name}” has not reached the server and waits under “Changes to decide”, so nothing was copied. Decide on it, then copy again.`,
    uploading: (n: number) =>
      `${count(n, "entry", "entries")} copied there before ${n === 1 ? "has a file that still waits" : "have files that still wait"} to upload`,
    earlierUploading: (name: string) =>
      `An earlier copy of “${name}” has a file that still waits to upload, so nothing was copied. Copy again once it has uploaded.`,
    notUp: "A file has not reached the server yet. Copy again once it has.",
    unresolved: (name: string) =>
      `“${name}” has an address and no file yet, and its address came after it was made, so its file may still be on its way from another device. Copy again once the file is there.`,
    notStored:
      "This tab keeps files only while it is open, so it copies none. Sign in with “Remember this device” to copy files.",
    fileNot: (why: string, name: string): string | undefined =>
      (
        ({
          "no file": `The server has no file of “${name}” any more, so nothing was copied.`,
          missing: `The server has lost the file of “${name}”, so nothing was copied.`,
          denied: `“${name}” is not on this device, and you may not read the files of its library, so nothing was copied.`,
          "too old": `“${name}” is not on this device, and this version is too old for the server to send it, so nothing was copied. Update it first.`,
          "not reached": `“${name}” is not on this device, and the server did not answer, so nothing was copied. Copy again when you are connected.`,
          damaged: `“${name}” arrived damaged, so nothing was copied. Copy again.`,
          "disk full": `The disk has no room for “${name}”, so nothing was copied. Free some space on this device.`,
          failed: `Something went wrong with “${name}” on this device, so nothing was copied. Copy again.`,
        }) as Readonly<Record<string, string>>
      )[why],
    fileRefused:
      "The server did not take a file of these entries. Decide on it first, then copy again.",
    pictureOutside: (picture: string) =>
      `A note shows the picture “${picture}”, but the entry that holds it is not chosen or is in the trash. Choose or restore that entry, then copy again.`,
    pictureNotYet: (note: string) =>
      `The note “${note}” shows a picture that has not reached this device yet, so nothing was copied. Copy again once the picture is there.`,
    pictureGoing: (note: string) =>
      `The note “${note}” shows a picture whose deletion has not reached the server yet, so nothing was copied. Copy again once it has.`,
    inTrash: (name: string) =>
      `“${name}” is in the trash now, so nothing was copied. Restore it or leave it out, then copy again.`,
    tooOften: (n: number) =>
      `${count(n, "entry", "entries")} ${n === 1 ? "was" : "were"} copied and deleted there too often`,
  },

  item: {
    label: "The selected entry",
    none: "Select an entry to see it here.",
    many: (n: number) => `${count(n, "entry", "entries")} selected`,
    gone: "This entry is no longer in the library.",
    inTrash: "This entry is in the trash. Restore it to change it.",
    back: (title: string) => `Back to ${title}`,
    type: "Type",
    noType: "No type",
    added: (day: string, who: string) => `Added on ${day} by ${who}`,
    addedHere: "Added on this device. The server has not confirmed it yet.",
    you: "you",
    waits: "waits",
    waitsLong: "This change is on this device and waits for the server",
    kept: notTaken,
    decide: "Decide",
    openUrl: "Open",
    openUrlLong: (address: string) => `Open ${address} in a new tab`,
    noUrl: "Not a web address, so it cannot be opened",
  },

  creators: {
    title: "Creators",
    add: "Add a creator",
    role: (n: number) => `Role of creator ${n}`,
    family: (n: number) => `Family name of creator ${n}`,
    given: (n: number) => `Given name of creator ${n}`,
    whole: (n: number) => `Name of creator ${n}`,
    familyHint: "Family name",
    givenHint: "Given name",
    wholeHint: "Name of a person or a group",
    actions: (n: number) => `Actions for creator ${n}`,
    one: "Use one name",
    two: "Use family and given name",
    up: "Move up",
    down: "Move down",
    remove: "Remove",
    nameless: "A creator with a given name also needs a family name.",
    all: (n: number) => `Show all ${n.toLocaleString("en")} creators`,
    roles: {
      author: "Author",
      contributor: "Contributor",
      editor: "Editor",
      translator: "Translator",
    },
  },

  tags: {
    title: "Tags",
    add: "Add a tag",
    remove: (tag: string) => `Remove the tag ${tag}`,
  },

  linked: {
    title: "Related items",
    add: "Relate an item",
    remove: (title: string) => `Remove the relation to ${title}`,
    find: "Find an item",
  },

  below: {
    title: "Files, links and notes",
    addFile: "Add files",
    addLink: "Add a link",
    open: (title: string) => `Show ${title}`,
    trash: (title: string) => `Move ${title} to the trash`,
  },

  parts: {
    label: "Parts of this entry",
    top: "Top",
    files: "Files and notes",
    tags: "Tags",
    related: "Related",
  },

  note: {
    title: "Note",
    label: "Text of the note",
    loading: "The text of this note is on its way from the server.",
    early: "The editor is loading. You can type.",
    saved: "Saved on this device",
    unsaved: "Not saved yet",
    nearLimit: (share: number) =>
      `This note fills ${Math.floor(share * 100)}% of the room that a note has. A longer one cannot be saved.`,
    tooLong:
      "This note is too long to be saved. Shorten it or move a part to a second note. Your text stays in this tab until then.",
    newer: "Another device changed this note. The text below is your version.",
    showNewer: "Show the newer version",
    overtaken:
      "Another device changed this note first, so the server did not take your text. It is kept under “Changes to decide”.",
    notTaken:
      "The server did not take your last text of this note. It is kept under “Changes to decide”.",
    lossy: "This note has parts that the editor cannot hold. They stay until you edit the note.",
    lossyParts: (parts: string) => `Editing removes: ${parts}.`,
    edit: "Edit without these parts",
    lossyEarly: "This text is not saved, because the note has parts that the editor cannot hold.",
    parts: {
      "<!--": "comments",
      "<": "the text after a tag that does not end",
      "too deep": "levels below the 64th",
      "too many": "elements beyond the 20,000th",
      address: "links that are no web address",
      image: "images of other sites",
      attribute: (name: string) => `the attribute ${name}`,
      element: (name: string) => `the element ${name}`,
      more: (n: number) => `${n} more`,
    },
    add: "Add a note",
    create: "Note",
    picture: {
      failed: (why: string) => `The image is not stored. ${why}`,
    },
  },

  file: {
    title: "File",
    here: "On this device",
    pinned: "On this device, kept for offline use",
    waits: "Waits for the server",
    away: "Only at the server",
    none: "No file",
    opening: "Loading the file",
    open: "Open",
    openOf: (name: string) => `Open ${name}`,
    download: "Download",
    downloadOf: (name: string) => `Download ${name}`,
    pin: "Keep offline",
    pinOf: (name: string) => `Keep offline: ${name}`,
    unpin: "Do not keep",
    unpinOf: (name: string) => `Do not keep: ${name}`,
    choose: "Choose a file",
    notReached:
      "This file is not on this device, and the server did not send it. Check the connection.",
  },

  collections: {
    title: "Collections",
    remove: (name: string) => `Remove from the collection ${name}`,
  },

  ask: {
    cancel: "Cancel",
    save: "Save",
    create: "Create",
    add: "Add",
    move: "Move",
    name: "Name",
    filter: "Find a collection",
    top: "Not inside another collection",
    noChoice: "Nothing matches.",
    link: {
      title: "Add a link",
      address: "Web address",
      name: "Title",
      wrong: "Type an address that begins with http:// or https://.",
    },
    type: {
      title: (type: string) => `Change the type to ${type}?`,
      text: "The new type has no place for these fields. They are hidden, and an export leaves them out. They come back when you change the type back.",
      confirm: "Change the type",
    },
    renameTag: {
      items: (tag: string, n: number) =>
        n === 0
          ? `When this dialog opened, no item had “${tag}”.`
          : `When this dialog opened, “${tag}” was on ${count(n, "item")}, counting the trash.`,
      done: (n: number, refused: number, left: number) =>
        [
          `${n.toLocaleString("en")} of them ${n === 1 ? "was" : "were"} changed by an earlier Save`,
          ...(refused === 0
            ? []
            : [
                `${refused.toLocaleString("en")} ${refused === 1 ? "was" : "were"} not taken and ${refused === 1 ? "is" : "are"} under “Changes to decide”`,
              ]),
          `and ${left.toLocaleString("en")} ${left === 1 ? "is" : "are"} left.`,
        ].join(", "),
      used: (next: string, n: number) =>
        `When this dialog opened, “${next}” was on ${count(n, "item")}, so the two tags become one.`,
      takes: (tag: string, n: number) => `Save takes “${tag}” off ${count(n, "item")}.`,
      gains: (next: string, n: number, of: number) =>
        n === 0
          ? `None of them gets “${next}”, which ${of === 1 ? "it has" : "they have"} already.`
          : `${n.toLocaleString("en")} of them ${n === 1 ? "gets" : "get"} “${next}”.`,
      colour: (tag: string, next: string, colour: string, was: string | null) =>
        `“${tag}” loses the colour ${colour}, and “${next}” ${
          was === null ? "gets it" : was === colour ? "keeps it" : `gets it in place of ${was}`
        }.`,
    },
    mergeTags: (tag: string, next: string, n: number) =>
      `Now “${next}” is already a tag, on ${count(n, "item")}. Press Save again and “${tag}” becomes one with it. That cannot be taken back.`,
    tagged: (tag: string) => `Looking for the items that have “${tag}”`,
    deleteTag: {
      title: "Delete the tag?",
      text: (tag: string, n: number) =>
        `“${tag}” is taken off ${count(n, "item")}, also in the trash. Its colour goes too.`,
      final: "Nothing remembers which items had it.",
    },
    uncollect: {
      title: (n: number, name: string) => `Remove ${count(n, "item")} from “${name}”?`,
      text: (n: number) =>
        n === 1
          ? "It stays in the library and in its other collections."
          : "They stay in the library and in their other collections.",
    },
    shelf: {
      title: (name: string) => `Move “${name}” to the trash?`,
      inside: (n: number) =>
        `${count(n, "collection")} inside it ${n === 1 ? "goes" : "go"} with it.`,
      items: "The items in it stay in the library.",
      hidden: (name: string) =>
        `“${name}” is no longer among the collections. Nothing went to the trash.`,
      changed: (name: string) =>
        `The collections inside “${name}” changed. Nothing went to the trash.`,
    },
    purge: {
      title: (n: number, title: string) =>
        n === 1
          ? `Delete “${title}” permanently?`
          : `Delete ${count(n, "entry", "entries")} permanently?`,
      asking: "Looking for what belongs to it",
      gone: "This is no longer in the trash.",
      also: "This goes with it:",
      parts: {
        item: (n: number) => count(n, "item"),
        note: (n: number) => count(n, "note"),
        attachment: (n: number) => count(n, "file or link", "files or links"),
        annotation: (n: number) => count(n, "annotation"),
        collection: (n: number) => count(n, "collection"),
      },
      shelves: "The items of a collection stay in the library.",
      inParts:
        "This is too large to delete at once, so a part can remain if another device changes something meanwhile.",
      final: "Nobody can bring it back, on any device.",
      confirm: "Delete permanently",
    },
  },

  incoming: {
    byIdentifier: "By DOI, ISBN, PMID or arXiv id",
    byFile: "From a RIS or BibTeX file",
    identifiers: "Identifiers, one on each line",
    keys: "Enter looks them up. Shift+Enter begins a new line.",
    lookUp: "Look up",
    lookingUp: (n: number, all: number) =>
      all === 1 ? "Looking it up" : `Looking up ${n} of ${all}`,
    waits: "Not looked up yet",
    nothing: "The service found nothing under this identifier.",
    choose: "Choose a file",
    drop: "You can also drop the file here.",
    several: "One file at a time. Drop them one after the other.",
    reading: (name: string) => `Reading ${name}`,
    noEntries: (name: string) => `${name} has no entries that the service could read.`,
    found: (n: number) => `${count(n, "item")} found. Nothing is added yet.`,
    list: "The items that were found",
    more: (n: number) => `${count(n, "more item")} not shown here`,
    andMore: (some: string, more: number) => (more === 0 ? some : `${some} and ${more} more`),
    tags: "Tags:",
    note: "Note:",
    moreNotes: (n: number) => `${n} more`,
    leavesOut: "This is left out:",
    left: {
      files: (n: number) =>
        `The service named ${count(n, "file")}, and xotero does not fetch ${n === 1 ? "it. Add it" : "them. Add them"} to the items by hand.`,
      parts: (parts: string) => `From the notes: ${parts}.`,
      unknown: (names: string) => `This version of xotero does not know: ${names}.`,
      fields: (names: string) => `xotero has no field for these: ${names}.`,
    },
    add: (n: number) => (n === 0 ? "Add" : `Add ${count(n, "item")}`),
    adding: "Adding the items",
    added: (n: number) => `${count(n, "item")} added`,
    partly: (n: number, why: string) =>
      n === 0 ? why : `${count(n, "item")} added, and the others not. ${why}`,
    noRight: "You may not add items to this library.",
    unread: {
      "too large": (name: string, size: string, most: string) =>
        `${name} has ${size}, and the server takes at most ${most} at once. Split the file.`,
      empty: (name: string) => `${name} is empty.`,
      encoding: (name: string) => `${name} is not stored as UTF-8. Export it again as UTF-8.`,
      format: (name: string) => `${name} is no RIS or BibTeX file.`,
      unread: (name: string) => `The browser could not read ${name}. Choose it again.`,
    },
  },

  outgoing: {
    open: "Export",
    title: "Export items",
    what: "Entries",
    chosen: (n: number) => `The selection (${count(n, "entry", "entries")})`,
    collection: (name: string) => `The collection ${name}`,
    library: "The whole library, without the trash",
    selectionName: "selection",
    format: "Format",
    formats: { ris: "RIS", bibtex: "BibTeX" },
    items: "The file has the items with their tags. It has no notes, files or links.",
    waiting: (waiting: Work) =>
      `${work(waiting)} ${verb(waiting, "has", "have")} not reached the server. The server writes the file, so it lacks them.`,
    begin: "Export",
    asking: (done: number, all: number) =>
      `${done.toLocaleString("en")} of ${count(all, "entry", "entries")}`,
    empty: "There is no item among these entries that the server knows, so there is no file.",
    entry: (title: string) => `The entry “${title}” is too large for the service. Leave it out.`,
    done: (name: string) => `The browser saves ${name}`,
  },

  trouble: {
    offline: "You are offline. This needs the server, and nothing is sent later by itself.",
    "not reached": "The server did not answer. Check the connection.",
    missing:
      "This server has no translation service, or the service is not running. The operator of the server can change this.",
    busy: (seconds: number) =>
      `The service is busy with other requests. Try again in ${count(seconds, "second")}.`,
    slow: "The service took too long.",
    signedOut: "You are signed out. Sign in, and do this again.",
    signedOutTyped:
      "You are signed out. Copy what you typed, because signing in loads this page again.",
    denied: "Your account may not use the translation service.",
    "no library": "You no longer reach this library.",
    "too old": "This version is too old for the server. Update it first.",
    failed: "The server failed on this. Nothing was added or changed.",
    over: "This tab can no longer ask the server. Reload the page.",
    identifier:
      "The service does not take this as a DOI, ISBN, PMID or arXiv id. If it is one, add the item by hand.",
    "too large": "This is too large for the server.",
    unreadable:
      "The service could not read this file. It is damaged, or it is no RIS or BibTeX file.",
    refused: {
      lookup: (rule: string) =>
        `xotero refused the answer of the service, because it was broken or unsafe (${rule}).`,
      convert: (rule: string) =>
        rule === "status" || rule === "broken"
          ? "The service failed on this file. The file may be damaged, or the service has a fault. Try again."
          : rule === "limit"
            ? "A value in this file is too long for xotero, so nothing of the file was read."
            : `xotero refused what the service made of this file, because it was broken or unsafe (${rule}).`,
      export: (rule: string) => `The service could not write the file (${rule}).`,
    },
  },

  dropped: {
    PMCID: "PMCID",
    applicationNumber: "Application number",
    archiveLocation: "Location in the archive",
    artworkMedium: "Medium of the artwork",
    artworkSize: "Size of the artwork",
    assignee: "Assignee",
    audioFileType: "Type of the audio file",
    audioRecordingFormat: "Format of the recording",
    code: "Code of law",
    codeNumber: "Number of the code",
    committee: "Committee",
    conferenceName: "Name of the conference",
    country: "Country",
    court: "Court",
    eventPlace: "Place of the event",
    filingDate: "Filing date",
    format: "Format",
    genre: "Genre",
    history: "History",
    interviewMedium: "Medium of the interview",
    issuingAuthority: "Issuing authority",
    journalAbbreviation: "Journal abbreviation",
    legalStatus: "Legal status",
    legislativeBody: "Legislative body",
    letterType: "Type of letter",
    libraryCatalog: "Library catalog",
    manuscriptType: "Type of manuscript",
    mapType: "Type of map",
    meetingName: "Name of the meeting",
    numPages: "Number of pages",
    numberOfVolumes: "Number of volumes",
    organization: "Organization",
    originalDate: "Original date",
    originalPlace: "Original place",
    originalPublisher: "Original publisher",
    partNumber: "Number of the part",
    partTitle: "Title of the part",
    postType: "Type of post",
    presentationType: "Type of presentation",
    priorityDate: "Priority date",
    priorityNumbers: "Priority numbers",
    programmingLanguage: "Programming language",
    references: "References",
    reportType: "Type of report",
    reporter: "Reporter",
    runningTime: "Running time",
    scale: "Scale",
    section: "Section",
    seriesNumber: "Number in the series",
    seriesText: "Text of the series",
    seriesTitle: "Title of the series",
    session: "Session",
    status: "Status",
    system: "System",
    thesisType: "Type of thesis",
    type: "Type",
    versionNumber: "Version",
    videoRecordingFormat: "Format of the video",
    websiteType: "Type of website",
  } satisfies Record<(typeof droppedFields)[number], string>,
};
