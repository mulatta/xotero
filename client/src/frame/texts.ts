import { limits } from "../api/generated.ts";
import { count, verb, type Work, work } from "../ui/format.ts";
import { shared } from "../ui/texts.ts";

export const texts = {
  name: "xotero",

  account: (id: string) => `Account ${id.slice(-6)}`,

  starting: "Opening your libraries",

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
    staying: (n: number) =>
      `${count(n, "other tab")} stayed open with work that the question did not count. Look there before you close ${n === 1 ? "it" : "them"}.`,
    left: "You are signed out, but a copy of your libraries is still on this device. xotero tries again to delete it while this page is open. Close the other tabs of xotero. If this text stays, delete the data of this site in the settings of the browser.",
    lost: (lost: Work) =>
      `${work(lost)} had not reached the server and ${verb(lost, "is", "are")} lost.`,
  },

  lost: {
    title: "This place is gone",
    library: "The library of this address is not among yours. This is My library.",
    collection:
      "The collection of this address is in the trash or deleted. This is the whole library.",
    entry: "The entry of this address is in the trash or deleted.",
    restored: "The entry of this address is no longer in the trash.",
    outside: "The entry of this address is not in this list.",
    file: "The file of this address does not open in the reader.",
  },

  sidebar: {
    libraries: "Libraries",
    personal: "My library",
    group: (id: string) => `Group ${id}`,
    copied: { personal: "Your own library", group: "Group" },
    loading: (share: number | null) =>
      share === null ? "Loading" : `Loading, ${Math.floor(share * 100)}%`,
    halted: "Stopped",
    readOnly: "Read only",
    roles: { owner: "Owner", admin: "Admin", member: "Member" },
    newGroup: "New group",
    empty: "The list of your libraries has not arrived yet.",
    decide: "Changes to decide",
    device: "This device",
    switch: "Switch account",
    signOut: "Sign out",
  },

  device: {
    title: "This device",
    keep: "Keep the files that I add on this device",
    kept: "A file that you add here stays on this device and opens offline. When the disk is full, xotero removes from this device the files that were added or opened longest ago. “Keep offline” beside a file protects it.",
    notKept:
      "This device does not keep the files that you add here. Once the server has such a file, xotero may remove it from this device. To open it offline, press “Keep offline” beside the file.",
    later: "A change counts only for the files that you add after it.",
    failed: "The setting is not saved. Try again.",
    close: "Close",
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
    compared:
      "This group changed after you began to type. The fields have what you typed. Save puts it in place of what the group has now.",
    theirs: "The group has now:",
    empty: "nothing",
    notYours: "Only the owner and the admins of a group change its name and its rules.",
    members: "Members",
    noMembers: "The list of the members has not arrived.",
    you: (role: string) => `${role}, you`,
    nameless: "No name",
    pick: "Pick a member to change their role, to remove them or to make them the owner.",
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
      `This deletes the group ${name} with every item, note and file of its library, for all members. It cannot be undone.`,
    deleteCheck: "I want to delete this group and its library",
    deleteConfirm: "Delete permanently",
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
      tooLarge: `The group has more than ${limits.filesDeleted.toLocaleString("en")} different files, and the server deletes no group with more. Delete some of its files permanently first.`,
      failed: "The server failed. Try again later.",
      over: "This tab no longer works with the server. Reload the page.",
    },
  },

  content: {
    loading: "The entries appear when the library is loaded.",
    halted:
      "The server knows less about this library than this device does. xotero stopped its sync to protect your data. Ask the operator of the server.",
    decide: {
      none: "No change needs your decision.",
      some: (kept: Work) => `${work(kept)} ${verb(kept, "needs", "need")} your decision.`,
      why: "The text that the server did not take stays on this device until you decide.",
    },
  },

  decide: {
    lostLibrary: "A library that you no longer reach",
    made: (when: string) => `Made on ${when}`,
    mine: "Your version",
    now: "On the server now",
    nowUnknown: "This device does not have the present version.",
    nowComing: "The present text is on its way from the server.",
    waitsForNow:
      "You can keep either version once this device has the present one from the server.",
    waitsAside: "You can use your version once the server has answered your change that waits.",
    lostInRestore:
      "The server lost this change when it was restored from a backup, and this device sent it again.",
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
    waiting: {
      title: "Your later text that waits on this device. Using your version above takes its place.",
      copy: "Copy this text",
    },
    sure: "This deletes your version permanently.",
    confirm: "Delete my version",
    sureReplace:
      "Your change that waits on this device goes, and this version takes its place. Copy it first if you want to keep it.",
    confirmReplace: "Replace my change that waits",
    cancel: "Cancel",
    save: "Save the file to the disk",
    giveUpFile: "Give up this file",
    sureFile: "This deletes the file permanently. Save it first if you have no other copy.",
    confirmFile: "Delete the file",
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
      retag: (tag: string, to: string, entry: string) => `Tags “${tag}” and “${to}” on ${entry}`,
      collect: (entry: string, collection: string) => `${entry} in the collection ${collection}`,
      link: (entry: string, other: string) => `Relation between ${entry} and ${other}`,
      trash: (entry: string) => `Trash state of ${entry}`,
      move: (entry: string) => `Place of ${entry}`,
      purge: (entry: string) => `Permanent deletion of ${entry}`,
      color: (tag: string) => `Colour of the tag “${tag}”`,
      recolor: (tag: string, to: string) => `Colours of the tags “${tag}” and “${to}”`,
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
      renamed: (tag: string, to: string) => `“${to}” in place of “${tag}”`,
      moved: (color: string, tag: string, to: string) => `${color}, moved from “${tag}” to “${to}”`,
      each: (tag: string, of: string, to: string, ofTo: string) =>
        `“${tag}” ${of}, “${to}” ${ofTo}`,
      waits: (now: string, mine: string) => `${now} (your change that waits: ${mine})`,
      there: "there",
      notThere: "not there",
      trashed: "in the trash",
      notTrashed: "not in the trash",
      top: "below nothing",
      below: (entry: string) => `below ${entry}`,
      deleted: "deleted permanently",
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
      cells: `An entry holds at most ${limits.purgedCells.toLocaleString("en")} fields, tags, collections and relations together, and a removed tag, collection or relation still counts. This entry has no room for one more.`,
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
                : why === "invalid:parent"
                  ? "A note takes only images, and this file is none."
                  : `The server did not take the file (${why}).`,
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
    kept: {
      title: "You signed out in another tab",
      text: "This tab can no longer save anything. It stayed open because it holds text that the question there did not count. Copy that text before you reload or close the tab.",
    },
    stayed: {
      title: "This tab is still signed in",
      text: "You signed out in another tab. This tab holds work that the question there did not count, so it stayed. Sign out here when you no longer need that work.",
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
    late: {
      title: "The update has not started",
      text: "The browser still runs the old version. Reload the page. If the update has not come after a minute, quit the browser and start it again.",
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
    reload: shared.reload,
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
    texts: (n: number) => `${count(n, "text")} that could not be saved`,
    textsElsewhere: (n: number) => `${count(n, "text")} in other tabs that could not be saved`,
    silent: (n: number) =>
      `${count(n, "other tab")} did not answer. ${n === 1 ? "It" : "They"} may hold text that is not saved, and may stay signed in.`,
    others: (lost: Work) => `${work(lost)} in other tabs`,
    final: "Signing out deletes this work permanently, together with the copy on this device.",
    finalOnline: "Signing out deletes this work permanently.",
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
