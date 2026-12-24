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
    empty: "Your items will appear here.",
    loading: "The items appear when the library is loaded.",
    halted:
      "The server knows less about this library than this device does. xotero stopped its sync to protect your data. Ask the operator of the server.",
    decide: {
      none: "No change waits for a decision.",
      some: (kept: Work) => `${work(kept)} ${verb(kept, "needs", "need")} your decision.`,
      why: "The text that the server did not take stays on this device until you decide.",
    },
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
