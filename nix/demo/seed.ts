import { createHash } from "node:crypto";
import { call, type Result, type Server } from "../../client/src/api/call.ts";
import {
  type Command,
  type CommandId,
  type Commands,
  type Creator,
  type GroupId,
  type ItemType,
  type LibraryId,
  limits,
  type RecordId,
  type Sha256,
  type UserId,
  type Values,
} from "../../client/src/api/generated.ts";
import { colours } from "../../client/src/reader/marks.ts";
import { drawing, type Marking, Paper, picture } from "./paper.ts";

export interface Account {
  readonly username: string;
  readonly password: string;
}

type Sent = { [T in keyof Commands]: { type: T } & Commands[T] }[keyof Commands];

const [yellow, red, green, blue] = colours;

function newId<Id extends RecordId | CommandId>(): Id {
  const time = Date.now().toString(16).padStart(12, "0");
  const rest = crypto.randomUUID().slice(14).replace(/^./, "7");
  return `${time.slice(0, 8)}-${time.slice(8)}-${rest}` as Id;
}

async function answer<A>(asked: Promise<Result<A>>): Promise<A> {
  const result = await asked;
  if (!result.ok) {
    throw new Error(`the server refused made-up data: ${JSON.stringify(result.failure)}`);
  }
  return result.answer;
}

class Writer {
  readonly #server: Server;
  readonly user: UserId;
  readonly #epoch: Awaited<ReturnType<typeof libraries>>["epoch"];
  readonly library: LibraryId;

  private constructor(server: Server, all: Awaited<ReturnType<typeof libraries>>, at: LibraryId) {
    this.#server = server;
    this.user = all.account;
    this.#epoch = all.epoch;
    this.library = at;
  }

  static async open(origin: string, { username, password }: Account): Promise<Writer> {
    const body = { username, password, remember: false };
    const { accessToken } = await answer(call({ origin, token: null }, "login", { body }));
    const server = { origin, token: accessToken };
    const all = await libraries(server);
    const own = all.libraries.find(({ kind }) => kind === "personal");
    if (own === undefined) {
      throw new Error(`the account ${username} has no library`);
    }
    return new Writer(server, all, own.id);
  }

  async in(library: LibraryId): Promise<Writer> {
    return new Writer(this.#server, await libraries(this.#server), library);
  }

  async send(...sent: readonly Sent[]): Promise<void> {
    for (let from = 0; from < sent.length; from += limits.commands) {
      const commands = sent
        .slice(from, from + limits.commands)
        .map((command) => ({ ...command, id: newId<CommandId>() }) as Command);
      const { outcomes } = await answer(
        call(this.#server, "commands", {
          params: { library: this.library },
          body: { epoch: this.#epoch, commands },
        }),
      );
      const refused = outcomes.find(({ result }) => result !== "applied");
      if (refused !== undefined) {
        throw new Error(`the server did not apply made-up data: ${JSON.stringify(refused)}`);
      }
    }
  }

  async item(
    type: ItemType,
    title: string,
    creators: readonly Creator[],
    more: Omit<Values<"item">, "type" | "title" | "creators">,
    { tags = [], within = [] }: { tags?: readonly string[]; within?: readonly RecordId[] } = {},
  ): Promise<RecordId> {
    const item = newId<RecordId>();
    const values = { type, title, creators: [...creators], ...more };
    await this.send(
      { type: "item.create", item, values },
      ...tags.map((tag): Sent => ({ type: "item.tag", item, tag, present: true, base: null })),
      ...within.map(
        (collection): Sent => ({
          type: "item.collect",
          item,
          collection,
          present: true,
          base: null,
        }),
      ),
    );
    return item;
  }

  async collection(name: string, parent: RecordId | null = null): Promise<RecordId> {
    const collection = newId<RecordId>();
    await this.send({ type: "collection.create", collection, parent, values: { name } });
    return collection;
  }

  async note(parent: RecordId | null, text: string): Promise<RecordId> {
    const note = newId<RecordId>();
    await this.send({ type: "note.create", note, parent, values: { text } });
    return note;
  }

  async link(item: RecordId, other: RecordId): Promise<void> {
    await this.send({ type: "item.link", item, other, present: true, base: null });
  }

  async trash(record: RecordId): Promise<void> {
    await this.send({ type: "record.trash", record, trashed: true, base: null });
  }

  async file(
    parent: RecordId,
    filename: string,
    content_type: string,
    bytes: Uint8Array<ArrayBuffer>,
    words: string | null,
  ): Promise<{ attachment: RecordId; sha256: Sha256 }> {
    const params = { library: this.library };
    const sha256 = createHash("sha256").update(bytes).digest("hex") as Sha256;
    const size = bytes.length;
    const upload = await answer(
      call(this.#server, "askUpload", { params, body: { sha256, size } }),
    );
    if (!("present" in upload)) {
      const form = new FormData();
      for (const [name, value] of Object.entries(upload.form.fields)) {
        form.set(name, value);
      }
      form.set("file", new Blob([bytes]));
      const stored = await fetch(upload.form.url, { method: "POST", body: form });
      if (!stored.ok) {
        throw new Error(`the bucket refused a made-up file: ${stored.status}`);
      }
      const finished = { params: { ...params, upload: upload.upload } };
      await answer(call(this.#server, "finishUpload", finished));
    }
    const attachment = newId<RecordId>();
    const file = { attachment, sha256, size, filename, content_type, base: null };
    await this.send(
      { type: "attachment.create", attachment, parent, values: { title: filename } },
      { type: "attachment.set_file", ...file },
    );
    if (words !== null) {
      const of = { params: { ...params, attachment }, query: { sha256 }, body: words };
      await answer(call(this.#server, "fileText", of));
    }
    return { attachment, sha256 };
  }

  async marks(parent: RecordId, marks: readonly Marking[]): Promise<void> {
    await this.send(
      ...marks.map(
        (values): Sent => ({
          type: "annotation.create",
          annotation: newId<RecordId>(),
          parent,
          values,
        }),
      ),
    );
  }

  async share(name: string, description: string, member: UserId): Promise<LibraryId> {
    const rules = { libraryEditing: "members", fileEditing: "members" } as const;
    const groupID = crypto.randomUUID() as string as GroupId;
    const body = { groupID, name, description, ...rules };
    const { libraryID } = await answer(call(this.#server, "createGroup", { body }));
    const params = { id: groupID, userId: member };
    const asked = { params, version: 1, body: { role: "member" } } as const;
    await answer(call(this.#server, "setMember", asked));
    return libraryID;
  }
}

const libraries = (server: Server) => answer(call(server, "libraries", {}));

const author = (given: string, family: string): Creator => ({ role: "author", given, family });
const editor = (given: string, family: string): Creator => ({ role: "editor", given, family });
const tamsin = author("Tamsin", "Quillfeather");
const bodo = author("Bodo", "Marrowind");
const ilse = author("Ilse", "Fennimark");
const corvin = author("Corvin", "Oakhallow");
const office: Creator = { role: "author", name: "Verrin Water Office" };

const swing = (share: number) => Math.exp(-1.6 * share) * Math.cos(share * 9 * Math.PI);
const answerOf = (share: number) => -0.7 * swing(share);

function slowTides() {
  const paper = new Paper()
    .page()
    .title("Slow tides in a closed lake")
    .text("Tamsin Quillfeather, Bodo Marrowind")
    .text("This paper, its lake and its authors are made up for the demo of xotero.")
    .heading("Summary")
    .text(
      `Lake Verrin has no tide from the moon, and yet its water rises and falls by a hand's width
      several times a day. We read seven gauges for one winter. After a storm the whole lake swings
      from one end to the other and back in 71 minutes. The swing loses half of its height in five
      hours. A boat that waits for the second high water saves the walk to the lower jetty.`,
    )
    .heading("1. The lake")
    .text(
      `The lake is long, narrow and shallow at its northern end. Wind from the south pushes water
      into the shallow part. When the wind stops, the water runs back and does not stop in the
      middle. A person on the shore sees a slow tide where no tide should be.`,
    )
    .text(
      `Fishers knew this before we did. They call the first return of the water the long breath and
      do not cast a net until it is over.`,
    )
    .page()
    .heading("2. What the gauges show")
    .text(
      `Figure 1 shows the two gauges at the ends of the lake after the storm of the ninth week. One
      gauge is high when the other one is low, and the middle of the lake hardly moves.`,
    );
  const figure = paper.curves(
    [swing, answerOf],
    "Figure 1. Water level at the northern gauge (blue) and at the southern gauge (red).",
  );
  paper
    .text(
      `The time of one swing is the same after a weak storm and after a strong one. Only the height
      differs. This agrees with a lake that swings as a whole.`,
    )
    .heading("3. What we did not measure")
    .text(
      `Ice covered two gauges for eleven days. We left these days out and did not guess the levels.
      We have no gauge in the reeds, where the water may lag behind.`,
    )
    .page()
    .heading("4. Advice for the jetty")
    .text(
      `Put a mark on the post at the height of the first high water. When the water has passed the
      mark twice, the swing is small enough for a loaded boat.`,
    )
    .heading("References")
    .text("Fennimark, I. Water levels at seven gauges, Lake Verrin. Data set.")
    .text("Oakhallow, C. A keeper's guide to water gauges. Lantern Reach Press.");
  return { paper, figure };
}

function levels(width: number, height: number): Buffer {
  const line = (curve: (share: number) => number, x: number) =>
    height * (0.5 - 0.42 * curve(x / width));
  const isNear = (y: number, curve: (share: number) => number, x: number) => {
    const [here, next] = [line(curve, x), line(curve, x + 1)];
    return y > Math.min(here, next) - 1.5 && y < Math.max(here, next) + 1.5;
  };
  return picture(width, height, (x, y) => {
    if (isNear(y, swing, x)) {
      return [11, 132, 216];
    }
    if (isNear(y, answerOf, x)) {
      return [229, 72, 77];
    }
    return x % 60 === 0 || y % 40 === 0 ? [222, 226, 232] : [250, 251, 252];
  });
}

export async function seed(origin: string, reader: Account, colleague: Account): Promise<void> {
  const own = await Writer.open(origin, reader);
  const other = await Writer.open(origin, colleague);

  const lake = await own.collection("Lake Verrin");
  const gauges = await own.collection("Gauges", lake);
  const swings = await own.collection("Slow tides", lake);
  const next = await own.collection("To read next");
  await own.send(
    { type: "tag.color", tag: "to read", color: "#dc6803", base: null },
    { type: "tag.color", tag: "field work", color: "#16a34a", base: null },
  );

  const tides = await own.item(
    "article",
    "Slow tides in a closed lake",
    [tamsin, bodo],
    {
      publication: "Verrin Quarterly",
      volume: "12",
      issue: "3",
      pages: "41-43",
      date: "2024-05-14",
      DOI: "10.5555/verrin.2024.41",
      language: "en",
      abstract:
        "After a storm the whole lake swings from one end to the other and back in 71 minutes. Seven gauges show how the swing dies away.",
    },
    { tags: ["water level", "field work"], within: [swings] },
  );
  const levelData = await own.item(
    "dataset",
    "Water levels at seven gauges, Lake Verrin",
    [ilse],
    {
      publisher: "Verrin Water Office",
      date: "2024",
      edition: "2",
      url: "https://example.org/levels",
    },
    { tags: ["water level", "data"], within: [gauges, swings] },
  );
  const guide = await own.item(
    "book",
    "A keeper's guide to water gauges",
    [corvin],
    { publisher: "Lantern Reach Press", place: "Lantern Reach", date: "2019", edition: "3" },
    { tags: ["method"], within: [gauges] },
  );
  const lamplight = await own.item(
    "chapter",
    "Reading a gauge by lamplight",
    [bodo, editor("Corvin", "Oakhallow")],
    {
      publication: "Night work on the water",
      publisher: "Lantern Reach Press",
      pages: "88-102",
      date: "2021",
    },
    { tags: ["method", "field work"], within: [gauges] },
  );
  await own.item(
    "conference",
    "Counting waves with a bicycle lamp",
    [ilse, tamsin],
    {
      publication: "Meeting of the small lakes",
      place: "Oakhallow",
      date: "2022-09",
      pages: "7-12",
    },
    { tags: ["method", "to read"], within: [next] },
  );
  await own.item(
    "preprint",
    "Do reeds hear the wind first?",
    [tamsin],
    { url: "https://example.org/reeds", date: "2025-01-20" },
    { tags: ["to read"], within: [next, swings] },
  );
  await own.item(
    "report",
    "The state of the Verrin gauges",
    [office],
    { institution: "Verrin Water Office", number: "17", date: "2023-11" },
    { tags: ["water level"], within: [gauges] },
  );
  const gaugebook = await own.item(
    "software",
    "gaugebook",
    [ilse],
    { edition: "0.4", url: "https://example.org/gaugebook", date: "2024" },
    { tags: ["data"], within: [gauges] },
  );
  await own.item(
    "thesis",
    "Slow tides and the calendar of the fishers",
    [bodo],
    { institution: "University of Oakhallow", date: "2020", place: "Oakhallow" },
    { tags: ["to read"], within: [swings, next] },
  );
  await own.item(
    "webpage",
    "How to build a stilling well",
    [corvin],
    { url: "https://example.org/stilling-well", date: "2018", accessed: "2025-02-03" },
    { tags: ["method"], within: [gauges] },
  );
  await own.item("presentation", "Seven gauges, one winter", [tamsin], {
    date: "2024-10-02",
    place: "Lantern Reach",
  });

  await own.link(tides, levelData);
  await own.link(tides, gaugebook);
  await own.link(guide, lamplight);

  const { paper, figure } = slowTides();
  const pdf = await own.file(
    tides,
    "Slow tides.pdf",
    "application/pdf",
    paper.bytes(),
    paper.words(),
  );
  const [left, bottom, across, , , up] = figure;
  await own.marks(pdf.attachment, [
    paper.mark(
      "highlight",
      "swings from one end to the other and back in 71 minutes",
      pdf.sha256,
      yellow,
      "The main result.",
    ),
    paper.mark("underline", "the long breath", pdf.sha256, green),
    drawing(
      { type: "note", page: 0, point: [530, 640] },
      [530, 640],
      pdf.sha256,
      blue,
      "Ask the water office for the levels of the year before.",
    ),
    drawing(
      { type: "image", page: 1, box: figure },
      [left, bottom + up],
      pdf.sha256,
      blue,
      "The figure for the talk.",
    ),
    drawing(
      {
        type: "ink",
        page: 1,
        width: 2.5,
        paths: [
          Array.from({ length: 33 }, (_, step) => [
            left + across * 0.12 + 34 * Math.cos((step * Math.PI) / 16),
            bottom + up * 0.5 + 58 * Math.sin((step * Math.PI) / 16),
          ]).flat(),
        ],
      },
      [left, bottom + up * 0.9],
      pdf.sha256,
      red,
      "The first swing is the highest.",
    ),
    drawing(
      { type: "text", page: 2, box: [330, 460, 190, 0, 0, 34], size: 12 },
      [330, 494],
      pdf.sha256,
      red,
      "Try this at the lower jetty in spring.",
    ),
  ]);

  const chart = await own.file(
    tides,
    "Levels.png",
    "image/png",
    Uint8Array.from(levels(480, 240)),
    null,
  );
  await own.note(
    tides,
    `<h2>What to keep from this paper</h2>
<p>The lake swings <strong>as a whole</strong>. The two ends move against each other:</p>
<p><img data-attachment="${chart.attachment}" alt="Two curves that swing against each other and die away" width="480" height="240"></p>
<ul><li>One swing takes 71 minutes.</li><li>Half of the height is gone after five hours.</li><li>The reeds have no gauge.</li></ul>
<p>First high water: 31 cm at the northern gauge, 22 cm at the southern one.</p>
<p>The levels are at <a href="https://example.org/levels">example.org</a>.</p>`,
  );
  await own.note(
    null,
    `<h1>Plan for the spring survey</h1>
<ol><li>Clean the stilling wells.</li><li>Put a gauge into the reeds.</li><li>Read all gauges for one week at the same hour.</li></ol>
<blockquote><p>Do not cast a net until the long breath is over.</p></blockquote>`,
  );

  const list = await own.item("document", "Shopping list for the survey", [], { date: "2024-03" });
  await own.trash(list);
  await own.trash(await own.note(null, "<p>Rope, two lamps, dry socks.</p>"));

  const shared = await own.share(
    "Gauge readers",
    "A made-up group of two people who read water gauges.",
    other.user,
  );
  const [ours, theirs] = [await own.in(shared), await other.in(shared)];
  const survey = await ours.collection("Spring survey");
  const sharedTides = await ours.item(
    "article",
    "Slow tides in a closed lake",
    [tamsin, bodo],
    { publication: "Verrin Quarterly", volume: "12", issue: "3", date: "2024-05-14" },
    { tags: ["water level"], within: [survey] },
  );
  const copy = await ours.file(
    sharedTides,
    "Slow tides.pdf",
    "application/pdf",
    paper.bytes(),
    paper.words(),
  );
  await theirs.marks(copy.attachment, [
    paper.mark(
      "highlight",
      "We have no gauge in the reeds",
      copy.sha256,
      green,
      "I can put one there in April.",
    ),
  ]);
  await theirs.item(
    "manuscript",
    "Letter to the water office about the reeds",
    [ilse],
    { date: "2025-02" },
    { tags: ["to do"], within: [survey] },
  );
  await theirs.note(
    sharedTides,
    "<p>I read the northern gauge twice. Both times it agrees with figure 1.</p>",
  );
}
