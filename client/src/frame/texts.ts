const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

export interface Work {
  readonly changes: number;
  readonly files: number;
}

const work = ({ changes, files }: Work) =>
  [changes > 0 && count(changes, "change"), files > 0 && count(files, "file")]
    .filter((part) => part !== false)
    .join(" and ");
const verb = ({ changes, files }: Work, one: string, many: string) =>
  changes + files === 1 ? one : many;

export const texts = {
  name: "xotero",
  account: (id: string) => `Account ${id.slice(-6)}`,

  starting: "Opening your libraries",
  tryAgain: "Try again",

  notSetUp: {
    title: "This client is not set up",
    missing: "It found no address of a server. The operator writes it into the file config.json.",
    "not reached": "The client did not reach its own site. Check the connection and try again.",
  },

  shut: {
    title: "The libraries did not open",
    text: "Nothing on this device was changed. Try again. If it happens again, free some space on the disk or restart the browser.",
    newer: "A newer version of xotero is open in another tab. Reload this page to get it.",
    reason: "The browser says:",
  },

  signIn: {
    title: "Sign in to xotero",
    text: "You type your password on the page of your server and come back here.",
    box: "That page has the box “Remember this device”.",
    ticked:
      "With it, this browser keeps a copy of your libraries. You can work offline, and you stay signed in for 30 days.",
    unticked:
      "Without it, nothing is stored on this device. You work online only, and each start loads your libraries again.",
    risk: "Anyone who can use this browser profile or this computer account can read the copy. xotero does not encrypt it. Tick the box only on a device of your own.",
    noCopy:
      "This window cannot store a copy, as is usual in a private window. You work online only, also if you tick the box “Remember this device”.",
    button: "Sign in",
    other: "Sign in with another account",
  },

  choose: {
    title: "Choose an account",
    text: "This device has a copy of the libraries of these accounts.",
  },

  news: {
    refused: "The sign-in did not work. Start it again.",
    "not reached": "The server did not answer, so you are not signed in. Try again.",
    "signed out": "You are signed out. The copy on this device is deleted.",
    "signed out of the tab": "You are signed out.",
    deleted: "The copy on this device was deleted, as ordered on the account page.",
    lost: (lost: Work) =>
      `${work(lost)} had not reached the server and ${verb(lost, "is", "are")} lost.`,
  },

  sidebar: {
    libraries: "Libraries",
    personal: "My library",
    group: (id: string) => `Group ${id}`,
    loading: (share: number | null) =>
      share === null ? "Loading" : `Loading, ${Math.floor(share * 100)}%`,
    halted: "Stopped",
    readOnly: "Read only",
    empty: "The list of your libraries has not arrived yet.",
    decide: "Changes to decide",
    switch: "Switch account",
    signOut: "Sign out",
  },

  content: {
    loading: "The items appear when the library is loaded.",
    halted:
      "The server knows less about this library than this device does. xotero stopped its sync to protect your data. Ask the operator of the server.",
    decide: {
      none: "No change waits for a decision.",
      some: (kept: Work) => `${work(kept)} ${verb(kept, "needs", "need")} your decision.`,
      why: "The text that the server did not take stays on this device until you decide.",
    },
  },

  list: {
    label: (scope: string) => `Items in ${scope}`,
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
    label: "Search the title, creators, tags and numbers",
    hint: "Search",
    files: "Search in files",
    filesHint: "Search the text of all files of this library for these words",
    asking: "The server searches the files",
    found: (items: number, words: string) =>
      `${count(items, "entry", "entries")} with “${words}” in a file`,
    more: "More files match than the server names. Add a word.",
    close: "Back to the list",
    offline: "Searching in files needs a connection. This device has none.",
    "signed out": "Searching in files needs a login. Sign in first.",
    "not reached": "The server did not answer. Searching in files needs a connection.",
    slow: "The search took too long or the server is busy. Try again, or use rarer words.",
    denied: "You may not read the files of this library, so the server did not search them.",
    stopped: "This tab no longer has the library. Reload it.",
    long: "The server takes 256 bytes at most. Use fewer words.",
  },

  side: {
    all: "All items",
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
    colour: (tag: string) => `Colour of ${tag}`,
    noColour: "No colour",
    colours: {
      "#d92d20": "Red",
      "#dc6803": "Orange",
      "#ca8a04": "Yellow",
      "#16a34a": "Green",
      "#0891b2": "Teal",
      "#2563eb": "Blue",
      "#9333ea": "Purple",
      "#db2777": "Pink",
    },
  },

  act: {
    create: "New",
    createLabel: "New item or file",
    file: "File",
    link: "Web address",
    collect: "Add to collection",
    uncollect: "Remove from this collection",
    trash: "Move to the trash",
    restore: "Restore",
    purge: "Delete permanently",
    tooMany: (n: number) => `Delete at most ${n.toLocaleString("en")} entries at once.`,
    onlyItems: "A file or a note without an item cannot be in a collection.",
    actions: "Actions for the selection",
    done: {
      trash: (n: number) => `${count(n, "entry", "entries")} moved to the trash`,
      restore: (n: number) => `${count(n, "entry", "entries")} restored`,
      collect: (n: number, name: string) => `${count(n, "item")} added to ${name}`,
      uncollect: (n: number) => `${count(n, "item")} removed from the collection`,
      purge: (n: number) => `${count(n, "entry", "entries")} deleted permanently`,
      colour: (tag: string) => `The colour of ${tag} is changed`,
      files: (n: number) => `${count(n, "file")} added`,
    },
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
    member: (id: string) => `member ${id.slice(-6)}`,
    waits: "waits",
    waitsLong: "This change is on this device and waits for the server",
    kept: (n: number) =>
      n === 1 ? "A change of yours was not taken" : `${n} changes of yours were not taken`,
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
    addLink: "Add a web address",
    open: (title: string) => `Show ${title}`,
    trash: (title: string) => `Move ${title} to the trash`,
  },

  file: {
    title: "File",
    name: "Name",
    size: "Size",
    here: "On this device",
    pinned: "On this device, kept for offline use",
    waits: "On its way to the server",
    away: "Only at the server",
    none: "No file",
    opening: "Fetching the file",
    open: "Open",
    openOf: (name: string) => `Open ${name}`,
    download: "Download",
    downloadOf: (name: string) => `Download ${name}`,
    pin: "Keep offline",
    pinOf: (name: string) => `Keep offline: ${name}`,
    unpin: "Do not keep",
    unpinOf: (name: string) => `Do not keep: ${name}`,
    choose: "Choose a file",
    why: {
      "no file": "This entry has no file.",
      missing: "The server has lost this file. Add it again.",
      denied: "You may not read the files of this library.",
      "not reached":
        "The file is not on this device, and the server did not send it. Check the connection.",
      damaged: "The file arrived damaged and was not kept. Try again.",
      "disk full": "There is no room on this device for the file.",
    },
    refused: {
      empty: (name: string) => `${name} is empty or a folder, and was not added.`,
      "too large": (name: string) => `${name} is larger than 4 GB, and was not added.`,
      unread: (name: string) => `${name} could not be read, and was not added.`,
    },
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
      title: "Add a web address",
      address: "Address",
      name: "Title",
      wrong: "Type an address that begins with http:// or https://.",
    },
    type: {
      title: (type: string) => `Change the type to ${type}?`,
      text: "The new type has no place for these fields. They are hidden, and an export leaves them out. They come back when you change the type back.",
      confirm: "Change the type",
    },
    purge: {
      title: (n: number, title: string) =>
        n === 1 ? `Delete “${title}” permanently?` : `Delete ${n} entries permanently?`,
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
      final: "Nobody can bring it back, on any device.",
      confirm: "Delete permanently",
    },
  },

  unsaved: {
    limit: "This is too long. The server does not take it.",
    value: "The server does not take this value.",
    field: "This name is empty or has a character that cannot be stored.",
    "disk full": "The disk is full, so this is not saved. Free some space.",
    over: "This tab can no longer save. Copy the text and reload the page.",
    failed: "This is not saved, because something went wrong. Try again.",
  },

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

  sync: {
    label: "State of the sync",
    tooOld: "Stopped until the update",
    replaced: "Stopped in this tab",
    full: "Stopped, the disk is full",
    ended: "Signed out",
    offline: "Offline",
    loading: "Loading",
    waiting: (waiting: Work) => `${work(waiting)} ${verb(waiting, "waits", "wait")} for the server`,
    done: "Nothing waits for the server",
  },

  notices: {
    hide: "Hide",
    offline: {
      title: "You are offline",
      text: "Your changes are saved on this device. They go out when the connection is back.",
      online: "Your changes are only in this tab. Keep it open until the connection is back.",
    },
    ended: {
      title: "You are signed out",
      waits: (waiting: Work) =>
        `You are signed out, and ${work(waiting)} ${verb(waiting, "waits", "wait")}`,
      text: "The copy on this device still opens. Sign in to sync it.",
      stays:
        "They stay on this device. To send them, sign in with the same account and tick “Remember this device”.",
      lost: "They are only in this tab. The sign-in loads this page again, and they are lost then.",
    },
    onlineOnly: {
      title: "This device is not remembered",
      text: "Nothing is stored here. A change is saved when the server has answered. The browser warns you if you close the tab before that.",
    },
    tooOld: {
      title: "This version is too old for the server",
      text: "You can go on, and your changes stay on this device. They go out after the update.",
      online: "Reload the page to get the new version. Changes that are only in this tab are lost.",
      looking: "The new version is not here yet.",
    },
    update: {
      title: "An update is ready",
      text: "The page loads again, and your changes stay.",
      online: "The page loads again, and you sign in again.",
    },
    taking: {
      title: "Updating",
      text: "The page loads again once your last change is saved.",
    },
    replaced: {
      title: "A newer version runs in another tab",
      text: "This tab can no longer save anything. Reload it to go on.",
    },
    diskFull: {
      title: "The disk is full",
      text: "New changes cannot be saved. Free some space on this device. xotero tries again by itself.",
    },
    unprotected: {
      title: "The browser may delete the copy on this device",
      text: "It has not agreed to keep the copy when the disk gets full. Changes that have not reached the server would be lost. Allow this site to store data permanently in the settings of the browser.",
    },
    expiring: {
      title: (days: number) =>
        days === 0
          ? "Your oldest change expires today"
          : `Your oldest change expires in ${count(days, "day")}`,
      text: "The server takes a change for 90 days. Connect and sign in, so that it goes out in time.",
    },
    clock: {
      title: "The clock of this device is wrong",
      text: "The server does not take some changes yet, because their time is in the future. Set the clock. xotero tries again by itself.",
    },
  },

  actions: {
    "sign in": "Sign in",
    update: "Update now",
    reload: "Reload",
    look: "Look for the update",
  },

  signOut: {
    title: "Sign out?",
    asking: "Looking for changes that have not reached the server",
    clean: "Everything is on the server. The copy on this device is deleted, in all tabs.",
    cleanOnline: "Everything is on the server.",
    lose: (lost: Work) => `Sign out and lose ${work(lost)}?`,
    changes: (n: number) => `${count(n, "change")} that the server did not take`,
    files: (n: number) => `${count(n, "file")} that did not reach the server`,
    others: (lost: Work) => `${work(lost)} in other tabs`,
    final: "Signing out deletes this work for good, together with the copy on this device.",
    finalOnline: "Signing out deletes this work for good.",
    more: "Something was added since the question. Look at the numbers again.",
    failed: "The sign-out did not work, and nothing was deleted. Try again.",
    cancel: "Cancel",
    confirm: "Sign out",
    confirmLoss: "Delete and sign out",
    going: "Signing out",
  },
};

export type Texts = typeof texts;
