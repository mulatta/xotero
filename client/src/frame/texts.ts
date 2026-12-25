import { type droppedFields, limits } from "../api/generated.ts";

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

  caught: {
    title: "This page stopped",
    text: "Something in xotero went wrong. What was saved is still there. Reload the page to go on. If it happens again, tell the operator of the server.",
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
    "signed out beside a copy":
      "You are signed out. The stored copy of this account stays on this device. To delete it, open it and sign out there.",
    deleted:
      "The copy on this device was deleted. That was ordered on the account page, or the account is disabled.",
    left: "You are signed out, but a copy of your libraries is still on this device. xotero tries again to delete it while this page is open. Close the other tabs of xotero. If this text stays, delete the data of this site in the settings of the browser.",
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
    roles: { owner: "Owner", admin: "Admin", member: "Member" },
    newGroup: "New group",
    empty: "The list of your libraries has not arrived yet.",
    decide: "Changes to decide",
    switch: "Switch account",
    signOut: "Sign out",
  },

  rights: {
    records: "You may read this library and not change it.",
    recordsAdmins:
      "You may read this library and not change it. In this group only the owner and the admins change entries.",
    files: "You may not add or change files in this library.",
    filesAdmins:
      "You may not add or change files in this library. In this group only the owner and the admins do.",
    filesOff: "Nobody adds or changes files in this library. The rules of the group turn that off.",
  },

  groups: {
    open: "Group",
    openLabel: (name: string) => `The group ${name}`,
    title: (name: string) => `The group ${name}`,
    waiting: "The details of this group have not arrived yet.",
    close: "Close",
    role: "Your role",
    offline: "A change of a group needs the server, and this device does not reach it.",
    signedOut: "A change of a group needs the server, and you are signed out.",
    working: "Asking the server",
    done: "The server took the change.",
    settings: "Name and rules",
    name: "Name",
    description: "Description",
    libraryEditing: "Who changes entries",
    fileEditing: "Who changes files",
    rules: {
      members: "Every member",
      admins: "Only the owner and the admins",
      none: "Nobody",
    },
    save: "Save",
    same: "Nothing differs from what the group has.",
    notYours: "Only the owner and the admins of a group change its name and its rules.",
    members: "Members",
    noMembers: "The list of the members has not arrived.",
    you: (role: string) => `${role}, you`,
    nameless: "No name",
    pick: "Pick a person to change their role, to remove them or to make them the owner.",
    roleOf: (name: string) => `Role of ${name}`,
    setRole: "Change the role",
    addTitle: "Add a person",
    addAbout: "Ask the person for their account id. They find it under New group.",
    yourId: "Your account id",
    user: "Account id of the person",
    memberRole: "Role",
    add: "Add to the group",
    remove: "Remove from the group",
    handOver: "Make the owner",
    handOverAsk: (name: string, id: string) =>
      `Make ${name} with the account ${id} the owner? You stay in the group as an admin.`,
    removeAsk: (name: string, id: string) =>
      `Remove ${name} with the account ${id}? The copies of this library on their devices are deleted at their next contact with the server.`,
    confirm: "Yes",
    cancel: "Cancel",
    onlyOwner: "Only the owner adds, removes and promotes members.",
    leave: "Leave the group",
    leaveAbout: (name: string) =>
      `Leave the group ${name}? The copies of its library on your devices are deleted at their next contact with the server. What you added stays in the library. Only the owner can add you again.`,
    leaveClean: "No change in this library waits on this device.",
    leaveWaiting: (waiting: Work, isStored: boolean) =>
      `${work(waiting)} in this library ${verb(waiting, "waits", "wait")} on this device and will not reach the server. You find ${verb(waiting, "it", "them")} under Changes to decide${isStored ? "" : " until you close this tab"}.`,
    leaveConfirm: "Leave",
    ownerStays: "The owner cannot leave. Make another member the owner first, or delete the group.",
    delete: "Delete the group",
    deleteAbout: (name: string) =>
      `This deletes the group ${name} with every entry, note and file of its library, for all members. It cannot be undone.`,
    deleteCheck: "I want to delete this group and its library",
    deleteConfirm: "Delete for good",
    create: {
      title: "New group",
      about: "You become its owner. Its library starts empty.",
      join: "To join a group of somebody else, send its owner your account id.",
      confirm: "Create",
      again:
        "The server has not said whether it made this group. Create asks for the same group again, so there is no second one.",
    },
    gone: (name: string) => `You no longer reach ${name}`,
    goneText:
      "The group was deleted, you left it, or you were removed from it. Its copy on this device is deleted. Changes that the server had not taken wait in Changes to decide.",
    wrong: {
      name: "A group needs a name.",
      nameLong: "The name is too long for the server.",
      descriptionLong: "The description is too long for the server.",
      user: "An account id has 36 characters, like 6f2a9c14-3b58-4e07-a1d6-9c4e2f7b5a83.",
    },
    why: {
      "signed out": "You are signed out. Sign in and try again.",
      "too old": "This version is too old for the server, so nothing was changed. Update it first.",
      unanswered:
        "No answer came from the server. If the change shows here in a moment, the server took it.",
      denied: "The server refused. Your role in this group does not allow this.",
      changed: "Somebody changed the group in the meantime. Look at it and try again.",
      unknown: "The server knows no such account, or the group is gone.",
      conflict:
        "The server refused. The owner cannot be changed or removed here, a new owner has to be a member first, and a disabled account cannot join.",
      "made before":
        "An earlier press already made this group, with the name that it had then. Look for it in your libraries. Create now makes another group.",
      invalid: "The server does not take these values.",
      tooLarge: `The group has more than ${limits.filesDeleted.toLocaleString("en")} different files, and the server deletes no group with more. Delete some of its files for good first.`,
      failed: "The server failed. Try again later.",
      over: "This tab no longer works with the server. Load the page again.",
    },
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
    "too old": "This version is too old for the server, so nothing was searched. Update it first.",
    "not reached": "The server did not answer. Searching in files needs a connection.",
    slow: "The search took too long or the server is busy. Try again, or use rarer words.",
    denied: "You may not read the files of this library, so the server did not search them.",
    failed: "Something went wrong on this device, so nothing was searched. Try again.",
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

  note: {
    title: "Note",
    label: "Text of the note",
    placeholder: "Write a note",
    loading: "The text of this note is on its way from the server.",
    bar: "Form of the text",
    style: "Kind of paragraph",
    styles: {
      paragraph: "Paragraph",
      heading: (level: number | null) => `Heading ${level}`,
      code_block: "Code",
    },
    marks: {
      strong: "Bold (Ctrl+B)",
      em: "Italic (Ctrl+I)",
      underline: "Underline (Ctrl+U)",
      strike: "Strike through (Ctrl+Shift+X)",
      code: "Code (Ctrl+E)",
      sub: "Subscript (Ctrl+,)",
      sup: "Superscript (Ctrl+.)",
    },
    signs: {
      strong: "B",
      em: "I",
      underline: "U",
      strike: "S",
      code: "</>",
      sub: "x₂",
      sup: "x²",
    },
    blocks: {
      bullets: { button: "• List", title: "List (Ctrl+Shift+8)" },
      numbers: { button: "1. List", title: "Numbered list (Ctrl+Shift+7)" },
      quote: { button: "Quote", title: "Quote (Ctrl+Shift+9)" },
    },
    link: {
      button: "Link",
      title: "Link (Ctrl+K)",
      address: "Address of the link",
      apply: "Set the link",
      remove: "Remove the link",
      wrong: "A link needs a web address, such as https://example.org.",
    },
    undo: { button: "Undo", title: "Undo (Ctrl+Z)" },
    redo: { button: "Redo", title: "Redo (Ctrl+Y)" },
    picture: {
      button: "Image",
      title: "Add an image",
      label: "Image",
      loading: "Image is loading",
      none: {
        "no file": "This image has no file yet",
        missing: "The file of this image is lost on the server",
        denied: "You may not read the files of this library",
        "too old": "This version is too old for the server to send this image. Update it first",
        "not reached": "This image is not on this device, and the server did not answer",
        damaged: "The file of this image is damaged",
        "disk full": "The disk is full, so this image cannot be loaded",
        failed: "This image could not be loaded",
        "no picture": "This file is not an image that xotero shows",
        "too large": "This image is too large to show",
        "another copy": "This tab can no longer load the image",
        "another build": "This tab can no longer load the image",
        "signing out": "This tab can no longer load the image",
        "deleted by order": "This tab can no longer load the image",
      },
      noRight: "You may not add files to this library, so the image is not added.",
      refused: (name: string) =>
        `${name} is not added. A note takes images as PNG, JPEG, GIF or WebP.`,
      left: (n: number) =>
        `${count(n, "image")} of another site ${n === 1 ? "is" : "are"} left out. xotero loads no image from other sites. Save the image and add it as a file.`,
      failed: (why: string) => `The image is not stored. ${why}`,
    },
    saving: "Saving",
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
  },

  decide: {
    lostLibrary: "A library that you no longer reach",
    edits: (n: number) => count(n, "change"),
    files: (n: number) => count(n, "file"),
    made: (when: string) => `Made on ${when}`,
    mine: "Your version",
    now: "On the server now",
    nowUnknown: "This device does not have the present version.",
    nowComing: "The present text is on its way from the server.",
    empty: "empty",
    equal: "Both versions have the same text.",
    unmarked: "The two versions differ in too many places to mark them.",
    marked: "The marked words are in one version only.",
    useMine: "Use my version",
    useTheirs: "Keep the version of the server",
    giveUp: "Give up my change",
    copy: "Copy my text",
    earlier: {
      title: "Your text before the server refused it. It goes with your decision.",
      copy: "Copy this text",
    },
    copied: "Your text is on the clipboard.",
    notCopied: "The browser did not let xotero copy. Select the text and copy it yourself.",
    sure: "This deletes your version for good.",
    confirm: "Delete my version",
    cancel: "Cancel",
    save: "Save the file to the disk",
    giveUpFile: "Give up this file",
    sureFile: "This removes the file from xotero. Save it first if you have no other copy.",
    confirmFile: "Remove the file",
    fileOf: (name: string, entry: string) => `File ${name} for ${entry}`,
    noFile: "xotero could not read this file from the device.",
    failed: (why: string) => `Your version was not saved. ${why}`,
    entry: (title: string) => `“${title}”`,
    unknownEntry: "an entry that is no longer on this device",
    untitled: "an entry without a title",
    annotation: (words: string | null, file: string) =>
      words === null ? `an annotation in ${file}` : `the annotation ${words} in ${file}`,
    unknownAnnotation: "an annotation that is no longer on this device",
    what: {
      field: (field: string, entry: string) => `${field} of ${entry}`,
      text: (entry: string) => `Text of the note ${entry}`,
      tag: (tag: string, entry: string) => `Tag “${tag}” on ${entry}`,
      collect: (entry: string, collection: string) => `${entry} in the collection ${collection}`,
      link: (entry: string, other: string) => `Link between ${entry} and ${other}`,
      trash: (entry: string) => `Trash state of ${entry}`,
      move: (entry: string) => `Place of ${entry}`,
      purge: (entry: string) => `Permanent deletion of ${entry}`,
      color: (tag: string) => `Colour of the tag “${tag}”`,
      file: (entry: string) => `File of ${entry}`,
      create: (kind: string, entry: string) => `New ${kind} ${entry}`,
      createIn: (kind: string, words: string | null, file: string) =>
        words === null ? `New ${kind} in ${file}` : `New ${kind} ${words} in ${file}`,
    },
    kinds: {
      item: "item",
      note: "note",
      attachment: "file or link",
      annotation: "annotation",
      collection: "collection",
    },
    fields: {
      name: "Name",
      comment: "Comment",
      text: "Text",
      color: "Colour",
      order: "Place in the list",
      page: "Page",
      position: "Place",
      type: "Type",
      creators: "Creators",
    },
    values: {
      added: "added",
      removed: "removed",
      there: "there",
      notThere: "not there",
      trashed: "in the trash",
      notTrashed: "not in the trash",
      top: "below nothing",
      below: (entry: string) => `below ${entry}`,
      deleted: "deleted for good",
      noColor: "no colour",
      place: "the place that you gave it",
      placeNow: "the place that it has on the server",
    },
    why: {
      conflict: "Another device changed it first.",
      gone: "The entry or the entry above it was deleted.",
      denied: "You may not change this library.",
      file_missing: "The server no longer has the file.",
      invalid: "The server does not take this value.",
      limit: "It is too long for the server.",
      device:
        "An earlier change of yours to the same place was still undecided, so xotero did not send this one.",
      behind: "It builds on a change of yours that the server has not taken.",
      "400": "The server could not read this change. xotero tries it again once a day.",
      "413": "This change is too large for the server. xotero tries it again once a day.",
      "500": "The server failed on this change. xotero tries it again.",
      expired: "It waited longer than 90 days, so the server no longer decides it.",
      lost: "You no longer reach its library, so it was not sent.",
    },
    fileWhy: (why: string) =>
      why === "lost"
        ? "You no longer reach its library, so it was not sent."
        : why === "denied"
          ? "You may not add files to this library."
          : why === "conflict"
            ? "Another device attached another file first."
            : why === "gone"
              ? "The entry of this file was deleted."
              : why === "file_too_large"
                ? "The file is too large for the server."
                : `The server did not take the file (${why}).`,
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
      "too old":
        "The file is not on this device, and this version is too old for the server to send it. Update it first.",
      "not reached":
        "The file is not on this device, and the server did not send it. Check the connection.",
      damaged: "The file arrived damaged and was not kept. Try again.",
      "disk full": "There is no room on this device for the file.",
      failed: "Something went wrong on this device. Try again.",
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
    title: "Export references",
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
    again: "Try again",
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
          ? "The service failed on this file. Try again. If it fails again, an entry of the file may be damaged."
          : rule === "limit"
            ? "A value in this file is too long for xotero, so nothing of the file was read."
            : `xotero refused what the service made of this file, because it was broken or unsafe (${rule}).`,
      export: (rule: string) => `The service could not write the file (${rule}).`,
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
    notOffline: "This device cannot start offline yet. Stay online and keep this page open.",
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
    copyStays:
      "This device also has a stored copy of this account. It stays, with a sign-in and changes of its own. To delete it, open it and sign out there.",
    more: "Something was added since the question. Look at the numbers again.",
    failed: "The sign-out did not work, and nothing was deleted. Try again.",
    cancel: "Cancel",
    confirm: "Sign out",
    confirmLoss: "Delete and sign out",
    going: "Signing out",
  },
};

export type Texts = typeof texts;
