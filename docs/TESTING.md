# xotero testing

## Purpose

Test the server against its production-shaped Linux environment. Sandbox
integration tests and NixOS checks verify the backend over HTTP.

## Verification tiers

### Tier 0. Source and documentation checks

Run before every code commit:

- `cargo test`
- `cargo clippy --all-targets --all-features -- -D warnings`, also run by
  `checks.x86_64-linux.clippy`
- `cargo fmt --check`
- treefmt/flake formatting check
- shellcheck for changed scripts

`checks.x86_64-linux.links` follows every relative link of `README.md`, `AGENTS.md` and `docs/`
to its file and its heading.

`checks.x86_64-linux.rust-dependencies` runs `cargo deny check advisories
licenses` on the crates that the workspace builds, with [deny.toml](../deny.toml).
It fails on a crate with an advisory in the pinned RustSec database, and on a
license that `deny.toml` does not accept. The same check runs both parts on
`nix/checks/rust-dependencies/refused`, which locks `smallvec` 1.6.0 and is
under the GPL, and fails unless each part reports it.

The build has no network, so the database is the flake input `advisory-db`.
The check knows no advisory that is newer than this pin, and it cannot see a
yanked version. `nix flake update advisory-db` moves the pin, and nothing in
the repository runs it on a schedule. A license that only one crate needs is
an exception for that crate in `deny.toml`.

`checks.x86_64-linux.client` runs the type check, `biome lint` and the Vitest tests
of `client/`, without network and without a browser. The package `xotero-client`
runs the type check of the program and the Vite build, and no test. The check
depends on the package. `checks.x86_64-linux.client-trial` runs the type check, the lint
and the Vitest tests of `client/trial`.

The tests of the package `xotero` fail when `client/src/api/generated.ts` differs from
[what the server generates](DESIGN.md#types-from-the-server). A change of a
command, or of any other part that the file is generated from, therefore stops
in one of two places:

- The generated file is out of date, and the build of `xotero` fails. Each check that
  runs the server fails with it, and so does `backend-only-closure`.
- The file is new and the client does not follow it, and the type check fails. The
  tests hold one example of every command, result and error code, so a new one
  fails there before any other code uses it.

A changed limit stops only at the first place, because a limit is a value and not
a type.

The check `client` does not generate the file again. A file that is out of date
fails the types of the client only when the client uses what it lacks. One that still passes
the types fails only in the tests of the package `xotero`, which compare the file with a
fresh one. Every change builds all
the checks before it merges, and each check that runs the server needs that
package.

[The client without a browser](#the-client-without-a-browser) says what the Vitest tests
cover.

The check does not compare what a handler sends with the type of its route. These
changes of the server pass it:

- A handler answers with something other than the struct that `call` in
  `xotero/src/contract.rs` names for its route. Change both together.
- A command writes a cell that `cells` in the same file does not list.
- `POST /v1/auth/token` answers with another code in `error`. The client reads
  that code as a message.

In the dev shell, run the same steps in `client/` with `npm ci`, then
`npm run lint`, `npm test` and `npm run build`. The build checks `client/src/core` a
second time, without the types of the browser. In a checkout under a
folder whose name starts with a dot, `npm run lint` misses a promise that nothing
awaits, and only the Nix check reports it. The file `client/.npmrc` turns off the
scripts of packages, and the check fails when they are on.

`checks.x86_64-linux.client-dependencies` compares `client/package-lock.json` with
the reviewed npm advisories of the GitHub Advisory Database, through
`osv-scanner` without network. It also fails on a package whose `license` in the
lock file is not in the list of the check. It fails on a package whose address in
the lock file is not in the npm registry, because `osv-scanner` skips a package
without an address and reports nothing. The same check runs the three parts on
`nix/checks/client-dependencies/refused`. That lock file has `minimist` 1.2.0, the
GPL as its own license, and a package without a license and without an address. The
check fails unless each is reported.

The database is a commit of `github/advisory-database`, pinned in
`nix/checks/client-dependencies/default.nix`. A new pin downloads an archive of
about 160 MB, and 29 MB of it stay in the Nix store. To move the pin, change `rev` and
`hash`. Nothing in the repository does so on a schedule, and the check knows no
advisory that is newer than the pin.

For a documentation change, check changed paths, links and flake output names
against source. Cite the check results for the revision
that supports each runtime claim.

#### The client without a browser

`npm test` in `client/` runs these tests in Node, and `checks.x86_64-linux.client` runs
them too. None of them opens a database in a browser or asks the real server. The
[fault trial](#the-client-against-faults-in-a-browser) does both.

**The local database.** The tests run on SQLite in memory, with the driver in
`client/test/driver.ts`. Its `killAfter` stops the database at a chosen statement, as a
killed browser does. A test for each constraint and trigger of
`client/src/core/schema.ts` tries the write that it refuses, and each step that it allows.

**A change of the local schema.** `client/test/migrations/` holds a stored database for each
schema, as the SQL that makes it. `1.sql` has a row in every table, with an edit and an upload
in each state. The tests bring each stored database to the present schema and compare the
edits, the texts, the uploads and the ids with those from before. They fail when the tables in
`schema.ts` differ from those of the newest stored database, and when a schema has no stored
database. `next.ts` is a second step that only the tests have. It makes the table of the edits
again and drops the copies. A test kills it at each statement and expects the old database or
the new one.

To change the schema after a release:

1. Add a string to `steps` in `client/src/core/schema.ts`. Leave the earlier ones as they are.
2. Store a database of the new schema. The number is the length of `steps`. For schema 2 run
   this in `client/`:

   ```sh
   node test/migrations/store.ts > test/migrations/2.sql
   ```

3. If the step adds a table or a state, add rows for it to `store.ts` before you run it.
4. Keep the stored databases of the earlier schemas. A device can still hold any of them.
5. Write the new number into the tests that name it: `schema()` in `client/src/host/whole.test.ts`,
   `schema` in `client/trial/check.test.ts`, and `killAndOpen` in `client/trial/restore.ts`. In
   `client/trial/update.ts`, `updated` also names the list of the steps, and `update.test.ts`
   fails when it no longer finds it.
6. Run `npm test`. If `next.ts` no longer fits the tables, change it with them.

`store.ts` writes the table `search` of FTS5 as the shell of SQLite does: its row of the schema
with `writable_schema`, and its index as the rows of its shadow tables.

No schema has been released. Until the alpha, change the first step in place and write `1.sql` again
with the same command. A copy that an earlier build made keeps its number after such a change.
`migrate` [loads again](DESIGN.md#a-change-of-the-local-schema) a copy with the table `search` of the
builds before the index of FTS5, and a copy whose table `copy` has no column `cut`, and changes the
tables of the edits of a copy without `held` in place. `test/migrations/before-held.sql` is the
stored database of the builds before `held`, as `store.ts` wrote it then, and
`test/migrations/earlier.ts` makes the tables of the two older builds on it by hand.
`migrations.test.ts` opens each of the three, expects the present schema with every row kept, lists
the libraries through `learn` and expects the waiting edits in the next request, asks for a list and
a search, checks that an edit written into its tables counts as waiting, and kills the change at
each statement. The two older ones answer the list and the search with no rows until they are
loaded, and the one before `held` answers them from the copies that it keeps, which the kill leaves
whole too. On the database before `held` the applied edits that still have their text go again
too, because that build had learnt the second epoch without sending them: of two or three edits of
one title that each took the place of the one before, only the last goes, on the base of the first,
and the [model server](#the-client-without-a-browser) that holds the first refuses it; a purge goes
aside behind the trash of its record. One more test gives that database a library whose second copy
after a restore is half loaded, and names old edits of the device that the copy on the screen no longer
holds. Right after the update the tags of each item, the count, the filtered list and the targets of a
rename are those of the copy on the screen. The rename goes to a model server that holds the
backup, which refuses it for the item whose tag the backup holds in another version. Another test gives
that database the rows of a waiting edit of a tag under a rename that a page proved, as that build wrote
them. After the update the rows of `entry` and `member` and the index of the search have to be those that
the lists get when they are made from nothing, and a rename of the tag at the model server leaves the
item of the first rename alone. In three more the earlier build began the second copy. The title
that the user saw last stays on the screen after the restored server refuses it, until that copy is
shown, when it went again and also when it waited at the update and nothing goes again. A tag that another
user had added first gets the version of the second answer. `whole.test.ts` in
`client/src/host` opens such a copy in a tab with an edit that was not sent, waits for the library
and saves. A copy that an earlier build made before another
such change is not carried over, and its user signs out and in again or deletes the data of the
site.

**The rules.** The modules of `client/src/core` have their tests beside them. The table of the
[rules of the sync model](#the-sync-model-against-the-server) names a test there for each
rule of the client. `log.test.ts` kills the owner at each statement of a save and expects
the state from before. `held.test.ts` holds [what a device holds for a restore](DESIGN.md#what-a-device-holds-for-a-restore):
the edits that go again under their ids and in their order, the 90 days by the `Date` of an answer of
the library and not by a correction that the device learned before or by another library, a later edit
that takes the place of one and of two in a row, the rows of `need` and the waits aside behind a resend, a purge put aside behind one that a copy
passes over as its screen does, the lost library
and the library that comes back, the screen [while the second copy loads](DESIGN.md#the-screen-while-the-second-copy-loads)
and after, a rename against both of its tags, a page of the second
copy that names an edit of the device, in the record and in the annotations of the reader, a resend
put aside past the 90 days, one that the restored server answers `expired` and a page then proves, the
copy of a book whose record id another device made too and whose creation only a page or an answer that
names it proves, a tag that the user gave up after its resend was put aside, in the count, the
filtered list and the rename of the tag, a tag that two users added, whose version on the screen follows the last
outcome, an edit of a refused text of a note, which the device refuses, a tag of the restored server whose old edit the device drops,
a resend that took the place of an edit and proves by its answer the colour move under that one, before
the page, and the line of a refused resend: the present value of the restored server, a later
text of the note that waits beside it, and the reason of the first refusal. Its choices are in
`frame/decide.test.tsx`, which also opens the screen in the DOM of `client/test/dom.ts`, confirms a
dismissal after the present value became unknown and asks for a new first click once it is known, and
asks before one's version takes the place of a text that waits. Two of its tests click on the screen
of a real log of edits: the saved text that waits stays in the outbox after a cancel and after keeping
the version of the server, and one's version is not offered on a resend put aside until its answer. `copy.test.ts` plays twelve random orders of pages, edits, answers
and reloads, and compares the lists after each step with lists that it computes from
nothing. It and `read.test.ts` read the query plans and fail on a scan that they do not expect.
`view.test.ts` holds what the search reads of each kind of record, and `read.test.ts` which rows a
word finds. The driver of the tests has the table `temp.tokens`, which shows the index of the search
token by token, so a test can compare two copies of it. `view.test.ts` also indexes the notes of
`client/test/hostile.ts` and expects of each the text that the parser of the reader gives. For eight
seeds it plays 400 random changes, searches and clearings with one map of kept orders, and each
answer, its rows whole, has to be the answer of a new map at one commit since the last clearing.
`whole.test.ts` in `client/src/host` plays two such orders with one owner: an edit, a search, and a
page that moves a note. In one the page changes the word of the note and the first search for the
new word follows 10 ms later. In the other the page renames the item that held the note, and the
same search, asked again, has to give the id and the title of one commit. A third counts the answers
to the search after one page: one, and none from the owner half a second later. Two more keep a list
without words through a page that retitles a row, and the list has to come in the new order within a
second, once while the owner keeps the old order and once after two searches pushed it out.
`view.test.ts` expects by hand the words of a note with a picture between two letters and of a word
with a soft hyphen. It expects the name of a file that waits in place of the name of the file before
it, and that name again when the sending stops. `db.test.ts` holds that the number of a look moves
with a commit that changed a row, also a row of the index alone, and stays over a change that
changed none and over a change that wrote and was rolled back. `read.test.ts` holds that a search
after such a change takes the kept order and parents, and that a library is current only while its
copy holds every change up to the head that the server named.

**A copy into another library.** `host/copying.test.ts` plays the copy through tabs against the
model server. A copy posts each of its files into the target and sends the text of its PDF there. A
purge of the original by another member before the copy goes out leaves the copy its file, and a
file whose upload has not finished on this device goes with its bytes, also offline while its upload
waits for its next try after three refusals of the bucket. A file whose upload the server denied
before its command, with a URL or without, a file that another device has not uploaded yet, and an
attachment of another device whose address came after its creation stop the copy before it saves
anything, also when a whole entry comes first in the selection. A link made with its address comes
as a link. A copied PDF with an address, whose upload into the group is held, is refused to a member
who copies it on into their own library, and goes with its file and its address once the upload is
there. A selection in which an entry, or the entry of a chosen file, went to the trash in another
tab is refused by its name, and nothing reaches the target. The steps of the copy have tests of
their own, some with answers of the owner held back. Offline, a file that is not on the device stops
the copy, and so does a download that finds no file, which the message names. A tab without
"Remember this device" copies no file and copies an entry without one. Without the confirmation of
the tab nothing is saved, and after 10 seconds the held bytes make room again. A lost answer `saved`
comes again from the next owner after a purge of the original. A saved copy sends its files after
the tab closes and another opens. A failure of the first of two uploads while it saves them, and of
the second after the first was written, and a full disk among 150 entries, leave no part of the
copy. The tab warns before it closes while the answer of `branches` is held, before `copy` is sent.
A stored file name of 1,024 bytes reaches the copy whole. Room for a download passes over the bytes
that the copy holds, and bytes on the device that do not match their digest are downloaded again.
The same file names the notes and images that a copy takes: an image under one note that another
note of the item shows, a picture under one chosen standalone note that another shows, a reference
in single quotes or with a character reference, and one in a comment, which brings no file into the
group. A picture under a note that is not chosen or is in the trash stops the copy, and no record of
the trash reaches the group. A note whose picture another member has not sent yet is refused by the
name of the note, and copies with its picture once it is there. A note whose picture waits on this
device, offline, to be deleted for good is refused by its name before the copy writes anything;
another member restores the note that holds the picture, the server refuses the deletion, and the
picture is back outside the selection, so the copy of both notes brings it. A reference with an id
in capital letters, which the note does not take, stays byte for byte in the copy. An entry and its
file of one id in the group and in the personal library each get a copy in a third library, and a
repeat from each says that it was there already. A copy into a library whose files the account may
not change leaves an empty reference where the note showed its image, and another member copies that
copy on into their own library with the same text. The copied images open through `pictures` in the
target. Two accounts copy one item from different snapshots too. A PDF that moved from a copied book
to another book and got a highlight there gives the copy of the second book a file of its own with
the highlight, and the copy of the first book keeps its file without it, also after a repeat of
each.

The copy of one moment has a table of tests. Three changes reach the device from another member
while the test holds one step of the copy: a note moves to another item with a new text, a file
goes to the trash, or the picture of a note arrives. The held step is the question `branches`, the
question `life` about the target, or the preparation of the files. The test drops the tab's
request of the held step until the change has arrived, so a held `branches` is read after the
change, and the two later steps wait after a `branches` that was read before it. Each pair names
that moment, and the copy says what it said then and saves exactly one entry with the children of
that moment, or none when it refuses. The picture has no pair with the files, because its copy
stops before it prepares any.

Two tests hold the feed after one page whose `through` is below its `head`, with the model server's
pages cut to one or two entries. In one, another member has moved a note of Rivers to Coasts with a
new text and then on to Deltas, so the first page brings the text and not the second move. In the
other, another member has made Rivers with a note and then given the note its only text, so the
first page brings the note without its text. The copy of Rivers is refused while the device has
that page, saves nothing, and goes offline once the next page is there: Rivers without the note in
the first test, and with the note and its later text in the second. A third test holds the feed of a
group after the page that makes the book Rivers by one author, before the page that adds a second
author. "Duplicate" on Rivers is refused while the device has that page and saves nothing. Offline
after the next page, the duplicate has both authors.

Three tests run the files of a copy against other tabs. A copy of two files from a group whose
first download streams while the owner of the group removes the member fails at the second, and
after the next cleanup neither file of the group is on the device. A copy whose download of the
older file of an attachment ends after another member replaced it and another tab kept the newer
file offline saves the older file in the target, and the newer one stays on the device with its
pin. A second tab copies Rivers alone while the first prepares a copy of Rivers and Seas, after
another member replaced the file of Rivers, and its upload of the newer file waits. The first tab's
save is then refused by the name of Rivers, the target gets the newer file, and a repeat of the
first tab copies Seas and counts Rivers as there already.

One test repeats a copy while another member restores the first. The device copies Rivers into a
group, moves that copy to the trash and adds a note to Rivers. A copy of Rivers and Seas then takes
number 1 for Rivers and holds the download of the PDF of Seas. Meanwhile another member restores
the first copy from the trash of the group, and the device sees it. When the download ends, the
copy is refused by the name of Rivers, the device holds no new edit, and the group has one Rivers
without the note and no Seas.

Four more tests change the target while the download of a copy is held. In one, an admin restricts
the files of the group while the device downloads the PDF of Rivers. Once the device knows it, the
copy saves nothing and says that the rights changed, and a repeat copies Rivers without its file and
counts the file. In the other three, a second tab of the device copies Rivers alone into the target
after its file was replaced, and its upload of the newer file waits. In two of them the owner then
removes the member from the group, and in one of these two the group lets the member back in while
its pages are held, so the device has the group without a shown copy. In the third, the target is
the personal library, Rivers and Seas are standalone PDFs, and the server answers `400` to the
creation of the second tab's copy, so it is put aside and the screen no longer shows it. When the
first tab's download ends, its copy saves nothing: after the removal because the rights changed,
during the new load because the library is loading, and with the creation put aside because an
earlier copy of Rivers waits under "Changes to decide". The upload of the second tab keeps its id
and the digest of the newer file. After the member is back, or after the server's build changes and
the creation goes again, the target holds Rivers with the newer file, and the device has no other
upload of it.

Four tests repeat a copy after a restore, two for each way in which the upload of the PDF waits: in
one the bucket refuses each post until the file waits under "Changes to decide", in the other the
uploads route of the target does not answer, so the file waits without a cause. In the first two the
server is saved with the book Rivers and its PDF A in the group, which this device uploaded, and
another member replaces the file with B. The device copies Rivers into the personal library, the
server applies the creations, and B's upload waits. The server is then restored, and the device
sends the creations of the book and its PDF again, so the personal library has Rivers again while
the group shows A. The repeat counts Rivers as there already and saves nothing, B keeps its upload
id and digest, and after the next cleanup B can still be read on the device. In the other two the
device copies Rivers from the personal library into the group after the server was saved, and the
restored server no longer lists the member in the group. The device holds both creations with the
lost group, and the user gives them up under "Changes to decide" and keeps the file. Once the group
lets the member back in, the book's number is free, so the repeat reaches its confirmation, and only
the upload of the PDF under it stops the transaction. It saves nothing, its message says that the
earlier copy of Rivers waits under "Changes to decide" or that its file still waits to upload, and
the upload keeps its id and digest.

A standalone PDF copied into a group offline, whose creation the user gives up under "Changes to
decide" after the group removed the member, keeps its upload. The group lets the member back in
while its uploads route does not answer, so the upload has no cause and is not listed. A repeat
saves nothing and says that the earlier copy has a file that still waits to upload.

A copy of a book without files into a group, made offline, counts the book as there already when
it is repeated offline. The admin then restricts editing, the device reconnects and the server
denies the creation. After the admin gives the right back, a repeat saves nothing, is not counted
as there already, and counts the book as an earlier copy under "Changes to decide".

Two tests copy a book into a group offline, move that copy to the trash, and copy the book again,
which takes number 1. In one, the owner removes the member, and in the other the admin restricts
editing. The device reconnects, and the user gives up the first copy and its trash under "Changes to
decide". After the member is let in again, number 0 is free and number 1 is live. After the right
comes back in the other test, number 1 is a refused creation. A note is added to the book, and a
repeat counts the book as there already in the first test and as an earlier copy under "Changes to
decide" in the second. It saves nothing, and the group gets neither a second book nor the note.

**Random orders for an edit put aside.** `client/test/aside.ts` plays one device with edits that
were put aside, in a random order that a seed fixes. A list names a build, the lane asks for its
next request, and the request gets `400`, `413`, `500`, `503`, no answer or an outcome, also from
another server than the list. It leaves again with a new token, time passes, a clock moves, the
device starts again, the client is updated, and more edits are put aside. Some edits are about to
expire, are too early, or build on another one. The play compares each request of the lane with
[the rule](API.md#a-request-that-fails-as-a-whole). An extra request that fails moves nothing in the
interval or the day that the play keeps for an edit.
`aside.test.ts` runs 200 seeds of 400 steps and fails when the orders do not reach a case of the
rules. A failure prints its seed and its steps. `VITE_SEED` and `VITE_SEEDS` choose other seeds.

**Schedules against a model server.** `client/test/server.ts` is a small server in memory
that decides commands as [API.md](API.md#how-a-command-is-decided) says. A purge takes its
record with every record below it or nothing, under one number, and a page has an entry for
each of them. `server.test.ts`
plays the traces of `integration/tests/traces.rs` on it, so a difference between the two servers
shows. [A test of the integration check](#the-sync-model-against-the-server) fails when one is
missing. Among them are `family_purge`, `change_then_family_purge`, `family_purge_then_change` and
`child_left_then_family_purge`. `core/whole.test.ts` and `host/whole.test.ts` delete a family
permanently through the client against this server, with a change of another device before and after
the deletion. `core/whole.test.ts` also stores quotations into a note, and stores none when another
device moved the file or trashed or moved the note, or when the text of the note is not on the
device yet. `host/whole.test.ts` sends a quotation again after one that stored nothing.
After a restore `core/whole.test.ts` purges a note and a family whose creations go again, and reads
the screen between the first page of the second copy and the answer of the commands. It also refuses
an edit that took the place of two when the backup holds the first, and expires the lost creation of
a collection before the page that names it proves it.
`held.test.ts` reads the screen between the pages of the second copy. What the user saw last stays there
when the server applies a draft and refuses the text that had taken its place, when it refuses an edit
that the device had not yet sent before the restore, when an edit goes aside, passes its 90 days or is
given up, and when a third epoch refuses what the user wrote between the two restores. An edit that the user
makes meanwhile shows at once. An edit that only the second copy names,
because a later edit took its place or because it is older than 90 days, shows in no reader and no list
until the copy is shown, and a rename made meanwhile that a page proves keeps both of its tags until
then. Two tests
join readers that take their parts from different places. A paper goes to another library with the text
and the trash of its note from one copy, and the life of a record is the one that the list shows while
the copy of a third epoch names a purge that the second epoch refused. `host/copying.test.ts` copies a
note to a group while the second copy loads. The server has applied an older text of the note again and
refused the later one, from which the user had taken out a name, and the group gets the later one. In a second
test the device attached a file before the restore, and that edit does not go again. The user writes a name into
the note and takes it out again while the lists go on, the server refuses both texts, and the group gets the text
from before them.
`client/test/schedule.ts` purges single records only. It runs two
devices of two accounts against the model server, in a random order that a seed fixes. It loses, repeats and reorders messages, kills a device at any
statement, cuts pages short, moves the clocks and restores the server. The restored server may
answer `400`, `413` or `500` to an edit that the backup lacks, so an edit that goes again is also
put aside. It also brings a device
to the schema of `next.ts`, with kills inside the migration. After each step it
checks these points:

- No saved edit is gone, and the list of kept edits is complete.
- The server decided no edit before one that it builds on.
- The copy holds what the server has up to its cursor.
- The screens and the lists show what they should, and the rows of `member` of the copy on the screen
  are the tags, collections and links that its records show.
- The device knows the time of the server after each answer.
- Each file that the user chose is attached, is on the disk, or gave way to a later choice.

The model has a bucket too. It loses posts and objects, refuses some, and forgets uploads.

After a restore the screens follow [what a device holds](DESIGN.md#after-a-restore). When a device learns
a newer epoch, the judge keeps the cells that it expected on the screen after the step before. Until the
second copy is shown it expects these and, over them, only edits that the device has saved since. Later
an edit that went again shows also while it is put aside, and a waiting edit does not show over a later
edit of the same cell that is applied. The judge takes the cells of that later edit from what it does, so a
purge counts for the cell `purged` and a creation for each of its cells. It never expects a value of a
copy that still loads. When no second copy loads, no cell may show less than a number that the device knew
of it, unless its record is purged.
The screen also has to name the version of the last outcome of each edit that it had taken in: the judge keeps the
versions that the outcomes named before the restore, and finds the edit of a cell by them and not by the version on the screen
alone.
Random steps seldom reach a second copy that holds another value than the screen, so each schedule ends
with three orders that are made for it. In the first a device writes a title and a tag, the server is saved,
the device writes both again, and the server is restored. The restored server refuses the later two, which
took the place of the first, and the device reads the second copy one entry at a time. In the second the
backup holds a title of one device, and the other device writes a title on it. Then the server is restored,
the first device writes the title again, and the same backup is restored once more. An edit that goes again on a wrong base then
replaces a title that its user had not seen. In the third the backup holds a tag and a file of the first
device. The other device writes the title and takes the tag off, both put the tag on again, and the server is
restored. The first device then gets the version of the backup for its tag, writes a title that the server
refuses, with a list in between, and takes the tag off. The test fails when no schedule reaches a second copy that holds an edit
of the device which the screen does not show, an edit that went again and is applied without showing,
one that is refused and stays on the screen, or one whose new outcome names another version than the last.

The judge of a write that went again takes what its user saw from the first edit whose place
it took. It finds those edits in the decisions of the server and not in the request: the edit that
went out took the place of the one that its user saw when the server had applied it under its own id
before the restore, and the earlier one is applied on the device. Only an edit of the same device that sets
one cell can have taken a place, so an edit of another device on the same base does not excuse a write. When the earlier one is 90 days old, an answer
may have ended its row of `held` first, and the judge takes either sight. It does so too when yet another
edit had taken the place of the earlier one: that row ended then, and a restored server can have refused
the other edit since. The same history gives the
base on which a later edit of one cell went out, and where it allows two, the one of the request. An
open or expired edit fails the judge when such an edit, applied in the newest epoch under its own id,
went out on it.

In the end all devices have to equal the server, except for the cells of an edit that went again, is
still put aside and is older than 90 days, because no answer of the library has dated it yet. The
other cells of its record have to equal the server too. `npm test` plays 24
schedules, and then more until every fate of an edit was reached, also each state of an edit that
went again. `VITE_SEEDS` sets the number and `VITE_SEED`
the first one:

```sh
VITE_SEED=1000 VITE_SEEDS=500 npx vitest run test/schedule
```

**The text of a PDF.** `pdf.test.ts` runs PDF.js in Node on files that `client/test/pdf.ts`
writes. Among them are a page that is broken, pages that unpack to 160 MiB in four ways, a page
of a million dictionaries, a file of 140 MiB, a password, a form that draws itself, a script,
and an address to open. `text.test.ts` replaces the worker. It holds the limits of time and
size, and the greeting that PDF.js sends from its worker by itself.

**The reader.** `paper.test.ts` reads the letters, the links and the headings of the pages in
`client/test/papers.ts`: two columns, vertical text, text from right to left, a rotated page, a page
whose crop box does not begin at zero, and a scan. Their font comes from `client/test/font.ts`. Each
letter is a full rectangle, so its ink ends where the letter does. `headsLast` in the same file has two
pages with two columns, a picture without text, and a head and a foot that the file has after the
columns. On it, and on two columns with gaps at one height, `paper.test.ts` holds that the letters
keep the order of the file and that the search counts what the reader shows. It holds what a drag
takes there: nothing inside the picture, the caption from where a way out of the picture first comes
on text, and nothing of the column beside the one it runs down. A new highlight and one with an
`order` of the older client stand in the list as their letters do. `ends.test.ts` reads the way of a
drag on pages made by hand. It holds where a place is on text, for lines of two heights and for
lines that run down or from right to left. A drag whose ends are on text takes what the file has
between the nearest letters, on one page and over three, also beside a bullet without a width. A
selection that begins beside such a bullet has a box with an area, and its ends are letters of
lines that have an area. A drag that touches no text gives nothing, also on a page with a line that
has no height or no letter with a width, and so does a drag that touches only blanks. A drag that
comes on text begins at the first such place and ends at the last, also when one quick move crosses
a line or cuts a corner beside it. One quick move over pages counts each part on the page that it
lies on, also a page between two scans, and the place where it passes from one page to the other
only on the lower one, in both directions. A way that is read in parts gives
what the whole way gives. A page that cannot be read has no text to touch, and a page whose letters
do not come keeps no drag waiting that began and ended on text of other pages. `book.test.ts`
replaces the worker and covers the order of the work, a page that never ends, a server that is away,
and a file that arrives as a whole while it is open. `ranges.test.ts` covers the reads by range. The tests in
`client/src/reader` hold the form of a position, the selection, the search, the layout of the pages, the
list, and changes that follow each other fast. `chosen.test.ts` holds the selection of annotations: a
click, each key, what a selection loses when an annotation leaves its part of the list, that an
annotation which comes back is not selected again and begins no range, that a new annotation is
selected before the list has its row and not when the list first has it in the trash, which
annotation comes after a removal, and the targets of a press with the cases in which a question no
longer asks about them. `chosen.steps.test.ts` plays 400 sequences of clicks, keys and annotations
that leave and come back, and checks after each step that the anchor is one the user made, that
a range ends at the row the user reached, and that a key which moves the focus in a part with rows
moves it to the row the test works out on its own.
`queue.test.ts` holds the edits of one press: a second press while the first one waits sends
nothing, also when it names the cells of an annotation in another order, more than 200 commands
go out one edit after the other, and a failed edit ends the press with the number of commands
that were saved, without the refused ones. `to-note.test.ts` holds the reader's part of a quotation:
it takes its place in the line of saves at the choice, so closing waits while the words of its pages
are read, it hands nothing on when the reader closed before its turn, and it says why the core
stored nothing. The same choice made again while it waits asks once, also after the file went to
another item and came back, the same words for another note or for "New note" under the other item
ask on their own, and the same choice after the answer asks again. `list.test.tsx` holds the
controls of the list: their names, when each is disabled, and that no annotation has a button of
its own. Drawing, pointers and the keyboard are left to the
[trial in a browser](#the-pdf-reader-in-a-browser).

**Tabs.** The tests of `client/src/host` open several tabs in one process.
`client/test/tabs.ts` replaces the worker, the disk and the server, and can drop a message
between tabs. `client/test/canned.ts` takes the place of the core. The locks and the channel are
those of Node. `whole.test.ts` runs the host with the real core against the model server.
The tests cover the handover, a lost answer, a request that arrives twice, a missed announcement, the
refresh of a session, a login, a full disk, two builds at once and two builds with different
schemas. Under "the texts of the tabs at a sign-out" `tab.test.ts` counts the texts of tabs with
and without the box, a tab that does not answer, a tab that was closed, a tab that opens during the
count and a text that came after the question. `file.test.ts` attaches
and opens files there, with a bucket in memory from `client/test/bucket.ts`. It holds what becomes
of a file that the device added, with the setting on and off, and after the setting changed. While
the owner deletes bytes to make room, an attach and a download of the same bytes wait, and so does
the next owner. A choice of the setting that a tab repeats after a newer one changes nothing. Its channel
passes the name of a `File` instead of the file, because Node cannot send one to several
tabs. `disk.test.ts` writes files to a folder in memory. No test in Node covers the origin
private file system.

`leave.test.ts` runs the host with the real core against a server that knows sessions. It
ends a session, orders a copy deleted, takes the access to a group away and signs out, each
time with an edit that was not sent and a file that is not attached. It also takes the access away
from a device that kept a file of the group, and the bytes go. `accounts.test.ts` covers the
login through the page of the server and the list of the accounts, with a page and a disk made by hand.
`builds.test.ts` holds the order of the builds that a device met.

**The texts at a sign-out in random orders.** `parting.test.ts` holds
[the protocol of a sign-out](DESIGN.md#texts-at-a-sign-out) to one property: no tab loses a text that the
user did not accept with the press that ended the tab. It has a named test for each order of events that once
broke it. Then `client/test/partings.ts` plays random orders with the real tabs, owners and texts. Only the
clock, the channels, the disk and the server are fake. Up to five tabs with and without the box open and close.
They type, take a text back, put one in the place of another, answer late or never, and sleep and wake. Two or
more ask at once, a question is cancelled or accepted late, and a sign-out is cancelled on its way. An owner that
heard of the cancel may not go on. The number that each tab reports has to be the number of its texts at that
`mark`. The disk marks the copy slowly, messages are delayed, and the server does not
answer a logout. At the end every tab has to be able to sign out. A failure prints the seed and every event.
`npm test` plays 60 orders of 80 events, and then more until every end of a tab was reached. The variables are
those of the schedules:

```sh
VITE_SEED=1000 VITE_SEEDS=500 npx vitest run src/host/parting
```

**The page.** `library.test.tsx` in `client/src/frame` makes each notice from the `state` that causes
it, and renders the page to text. `place.test.ts` starts the page on devices with no account, one and
two, after a login, and with an account that does not open. It keeps the state of the step of the
history that [the address](DESIGN.md#the-address) wrote, sets the address back at a sign-out, keeps it
when the user asks for another account until the page reloads, and opens the next account at its first
place after a sign-out in the same tab and after a reload of a tab without the box.
`address.test.ts` in `client/src/ui` writes and reads each form of the address, leaves out parts that
are no id, and plays the steps of the history with a history made by hand: a new place, a correction,
Back, Forward, and the reader that closes with a step back to the entry it was opened for. It gives each
step to one account, follows no step of another account, ends the place at a sign-out, keeps two
accounts apart on one storage, and returns the history to a step that work holds. Back over an open
dialog closes only the dialog on top, asks no work and keeps the place, and the next Back moves; a
dialog that has closed already lets Back go. A click to another place goes at once. `entry.test.tsx` renders the screens before
the libraries. `device.test.tsx` renders the dialog "This device" with the setting on and off. It also
renders the page with React into a document made by hand, `client/test/dom.ts`. The mouse holds Close
while a save fails and the warning about the copy comes or goes, and both wait for the release. The
dialog that the failure opens again says about the copy what the mark beside it says, and an open dialog
keeps what it said when it opened. `update.test.ts` plays the look for an update, by the hour too, and
the tries after a first install that failed, against service workers made by hand. It also plays the
wait for the first list: no registration without a list for 3 minutes, one at once with a list, none
after a sign-out or an order to delete the copy, and one when a new sign-in replaced the database of the
tab. A look that the user asked for registers at once, and a tab that takes the worker of another tab
knows that the files are on the device. `library.test.tsx` holds each case in which the page expects no
list. `late.test.ts` in `client/src/host` loads a part that does not come, from a server with the same
build, with another one and without an answer. `sw.test.ts` in `client/src/sw` installs the worker with
a cache and a server made by hand, also with a server that never answers. It makes a worker active
beside the files of older builds, and beside those of a build that is being installed. No other test in
Node has a document, so the focus, the dialogs and the real service worker are left to the [trial in a
browser](#the-page-and-its-updates-in-a-browser).

**The library.** The tests in `client/src/library` cover what needs no document: the text of a
field from the first key until it is stored, the place that an address arrives at and the nearest one
when a part of it is gone or the list of the place does not hold its entry, also for entries in and
out of the trash that a search in files begun in the trash found (`arrival.test.ts`), the selection, the edits of many records, the edits
that rename a tag or delete it in the whole library, the fields of each type, and what is left of a
text from somebody else. `whole.test.ts` in `client/src/host` renames and deletes a tag with the
whole client: without a connection, in the trash, with a colour, and on an item whose old or new tag
another account changed first. It also plays a server that refuses a rename with `413` or `invalid`,
an item that gets the tag while a deletion runs, another tab that writes after the dialog opened or
right before its save, and pages that bring later versions of both tags while the dialog is open, after
which the rename sends the versions of the opening. In one of them the tab misses the notices of the
owner after another account moved the new tag from the item to a second item, so the pane and the
sidebar still show the new tag on the first item, the same number of items for each tag, and no
colour: the dialog says from its own answer that the item gets the new tag back and which colour it
replaces, which differs from what a dialog opened before the move says, and sends that answer.
The group "a rename of a tag" of `log.test.ts` in `client/src/core`
has the rules of a command on two cells. `whole.test.ts` beside it plays orders in which a rename could
cost an item both names: a rename that fails until it is too old, one
whose answer is lost and that the user renames back or takes again after 91 days, a deletion of the new
name after a refused rename, a rename given up while the library is out of reach that arrives late, and
a second tab that takes an expired rename again. It also renames from two tabs, under and over unsent
edits, across a restore, with a colour, and on an item without room for the new name. After each order
both devices show the same tags and at least one of the two names. The group "a rename whose answer
was lost" plays three traces of `traces.rs` through the client, page by page: a page that proves the
rename by one of its cells leaves both cells and the lists of tags to the copy, and a late answer after
a page changes nothing that the page shows. `search.test.ts` in
`client/src/host` holds the five answers of a search in files. `translation.test.ts` beside it covers each reason why
the translation service gave nothing, a session that was refreshed, and a device without a
connection, which sends nothing. `adding.test.ts` has a test for each field, type and form of a
creator that a [found item](API.md#items-of-an-answer) can have, the hostile parts of a note, the
forms of an identifier, the lines that stay after an add, and the files that the device refuses.
`incoming.test.tsx` renders what the preview says is left out. `dialogs.test.tsx` renders the question
before a tag is deleted with the longest name. `exporting.test.ts` covers an export of several requests.
`keys.test.ts` has what Enter and Escape do in each kind of field.
`menu.test.ts` in `client/src/ui`
holds that Enter and the space bar do not press the button that opened a menu while a choice runs,
that every other key goes on, and that the hold ends when the focus leaves and after 5 seconds. Lists and dialogs
are left to the [trial of the library](#the-library-in-a-browser). `styles.test.ts` in
`client/trial` fails when the style sheets of the library and of the reader use one class for two
things.

**Notes.** The tests in `client/src/note` need no document either, because the client reads the
text of a note itself. `tree.test.ts` has a test for each rule of the parser, the attacks of
`client/test/hostile.ts`, and 400 texts from a generator with a seed. Each tree has to hold only
allowed elements, attributes and addresses, and to pass unchanged a second time. For each of 18
pieces of markup a test bounds the time for 300,000 repeats at 5 seconds, and one more bounds
200,000 levels of nesting. One of the pieces is a comment that ends with `--!>`, before a single
`-->` at the far end. `relink.test.ts` in `client/src/note` sets a link at every cursor and selection of nine small notes, reads each
result again, and wants the new address there or a refusal. `doc.test.ts` writes 300 documents of the editor from a seed and reads each
back. It also makes 15,000 texts from three seeds, and each text that the editor takes without a
question has to keep every letter, image and form through an edit. `saving.test.ts` holds the base
of each save, a save that fails, keys during a save, a refused save whose place the next one
takes, a save that was refused after the user saw it as saved and stays, and a newer version.
`whole.test.ts` in `client/src/host` plays a refused note with the whole client: the user writes
over all of it, goes on without a connection, decides once, and has it open in another editor, in
another tab and after a reload. It also deletes a note with an image permanently. `decide.test.tsx` in
`client/src/frame` renders such a change with its earlier text. `diff.test.ts` covers the marks of
two texts. Its bound of 5 seconds for two texts of 300,000 words counts the processor time of the
thread of the test, so it holds down the work of the comparison, and the load of the machine does
not count. It does not bound the time that a user waits for the marks. Only the
[`bounds` of the browser trials](#what-the-browser-trials-share) bound a wait, and none of them
covers these marks.
`images.test.ts` covers the first bytes of a picture, the largest size and the right to files. `kept.test.ts` in
`client/src/frame` has the line of each kind of kept edit, the other entries that a line names, and
what a restore sends when the user takes it again, and the file of a change. `list.test.tsx` in
`client/src/reader` counts one entry of the reader for each kept change, and holds when the reader
shows the button that leads to the place. The editor itself is left to the [trial of the
notes](#notes-in-a-browser).

### Tier 1. x86_64-linux sandbox and NixOS integration

Both kinds of check use real PostgreSQL and RustFS. Put a test in the sandbox
when it needs only the `xotero` binary, PostgreSQL, and RustFS. Put it in a
NixOS VM only when it needs something that a deployment provides.

#### What a change runs

Nix builds a check again only when a file that the check reads has changed. `formatting` reads every
file. For the other checks:

| A change of | Runs again |
| --- | --- |
| one trial, such as `client/trial/groups.ts` | its check in each browser and `client-trial` |
| `client/trial/restore.ts` | the three checks `client-restore-*` and `client-trial` |
| `client/trial/run.ts` | the checks `client-faults-*` and `client-restore-*`, and `client-trial` |
| a file that trials share | the checks of the trials that import it, and `client-trial` |
| a unit test of the client | `client` |
| the source of the client | `client`, `client-trial`, every trial, `demo` and `nixos-client` |
| `tickets.qnt`, `uploads.qnt` or `uploads_test.qnt` | [the check of the model](#upload-and-write-checks) and `integration` |
| `held_file.qnt` | `quint-held-file` |
| `sync.qnt` | the six checks `quint-sync-*` and `integration` |
| `sync_test.qnt` | `quint-sync-tests` and `integration` |
| `sync_variants.qnt` | `quint-sync-variants` |
| one module of `sync_instances.qnt` | the check of its group |
| the server | every check that runs the server, `clippy` and `rust-dependencies` |
| a document | nothing, except that `integration` reads `API.md` and [ADR 1005](adr/1005-accounts-and-devices.md) |

Before, a change of any file in `client/trial` ran all 20 trials, and a change of any unit test ran the
trials and the demo. One check ran all the models.

The waits of these checks were shortened. The times are in seconds, with the median and the range of
three runs, before and after in turn, on a machine with 48 cores and a load between 7 and 94:

| Trial of a restore | Before | After |
| --- | --- | --- |
| Chromium | 183 (154 to 486) | 157 (146 to 185) |
| Firefox | 503 (233 to 505) | 203 (202 to 233) |
| The variant that must fail | 702 (678 to 705) | 189 (175 to 193) |

Each run before that lost the text of a file with the backup waited 300 seconds for it.

One run of all the models took 2,685 seconds at a load between 10 and 112. No instance takes most of it. The longest
one took 119 seconds. Now the checks of the models can run beside each other. Built one after the other
at a load between 1 and 55, they took:

| Check | Seconds |
| --- | --- |
| `quint-uploads` | 607 |
| `quint-sync-restores` | 531 |
| `quint-sync-families` | 460 |
| `quint-sync-edits` | 435 |
| `quint-sync-variants` | 245 |
| `quint-sync-tests` | 75 |
| `quint-tickets` | 44 |

The search of `syncPagesAfterRestore` came later. `quint-sync-restores` took 273 seconds without it and
316 seconds with it, one run each at a load of 5.

#### Sandbox integration tests

`checks.x86_64-linux.integration` builds the `integration/` crate and runs its
tests in the Nix build sandbox. The tests start PostgreSQL and RustFS on
loopback ports and run the packaged `xotero` binary that the check passes in
`XOTERO_BIN`. Each server gets its own database, database owner, and bucket.
Most tests share one PostgreSQL and one RustFS process. The check installs the
sorted names of passing tests in `passed.txt`. Use `-L` or `nix log` to see the
order of completion and elapsed time. Neither affects the installed result.

The crate is a workspace member outside `default-members`, so `cargo test` in
Tier 0 does not run it. Run it from the repository root:

```sh
nix build --no-link -L .#checks.x86_64-linux.integration
```

The test files under `integration/tests/` cover these API areas:

- `keys.rs`, `key_expiry.rs`, `login.rs` and `passwords.rs`: the first
  administrator from `xotero init`, password files, key expiry and
  revocation, the last use of a key and a key that revokes itself
- `libraries.rs`: `GET /v1/libraries` under a session and under a key, the
  build that it names, which is the digest of the source beside the test, the
  account that it names for each of them and for a member of a group, the role
  that it names to a session and not to a key, the lower of a key's flags and
  of what its owner may do, and a key whose owner left a group and came back
- `groups.rs`: the list of the members for each of them and for nobody else, a
  member who leaves compared with one who was removed, an owner who hands over
  first, a creation that is repeated later, at the same time, by another account,
  with another name and after the group was deleted, and two deletions at the
  limit of files beside other requests, on a PostgreSQL with default settings
- `routes.rs` and `permissions.rs`: every row of the
  [table of routes](#the-table-of-routes-and-the-permissions) and every cell
  of the permission table of ADR 1005
- `commands.rs`: the route for commands with a creation and an edit and their
  numbers in the feed, a repeated command, a stale base and an equal value, an
  ID that was used before, a request of another epoch, a library out of reach,
  a request that cannot be read, a command that breaks a rule before one that
  does not, a credential that may not write, a purge with its digest and its
  tombstone, a purge and a child that refuse each other, a move with a cycle
  and with a parent in another library, the trash, memberships, links and the
  colour of a tag, two requests on one library that take their numbers in
  turn, a request that waits for the row of its library and decides on what it
  reads then, a database connection that is cut under the check of a credential, the
  lookup of a library or the request itself, which gets `503`, a login session
  that sends commands, a preflight and a refusal from another origin with their
  CORS headers, and `epoch` and `head` in `GET /v1/libraries`
- `retag.rs`: [the rename of a tag](API.md#renaming-a-tag) and the move of its colour. Both
  cells under one number, one version and one entry of the feed, a rename that is refused whole
  when either cell fits no base, one that writes cells which already hold its values, two
  renames of one tag to two names, a repeat and an ID with other names, the rules for the names,
  the item and the keys, the trash and a purge, `early` and `expired`, the count of a request
  and the room of an item, and 1,001 renames over two pages. Four tests hold the form of a
  command. A key of another command that holds `null` refuses the whole request, and the valid
  command beside it writes nothing. Two names are one name only when their decoded texts have
  the same bytes, so an escaped letter is the same name, and another case or another Unicode
  form is not. A rename that breaks a rule of its form is `early` behind an `early` command
  that it names, and `invalid` without one. Sent again 90 days later, it is `expired` and no
  longer `invalid`. A colour moves onto a name that has another colour
  only with the version of that cell, and then writes over it. The file plays the orders in
  which a pair of `item.tag` lost both names: a rename that never arrives or whose answer is
  lost, a rename back, a delayed rename, and another account that takes the new name off before
  and after. It sends four commands of two accounts in each of their 24 orders, in three cases,
  with every command sent again after each step. Each removal of the other account gets the
  answer that `item.tag` gives for the cell as it is when the removal arrives: a write under
  its own ID, `conflict`, or `applied` with the number and the version of the cell. Each of the
  two cases with a removal meets all three. It plays the three cases again with a backup
  at one step and a restore at a later one, which are the SQL copies of `support/play.rs` and
  no dump. After the restore that test compares the head and the cells of the item with the
  backup. Then it sends the commands from before the backup and expects their first answers,
  and plays the whole order again with the answers of the first time. It fails for a case in
  which no restore took a write back. Four more tests try to break the rule: two accounts that
  merge two names in opposite directions, a rename that changes no value, the pages between a
  rename and a rename of the new name, and a page between a rename and a later command on its
  old name. In the third the second page holds 1,000 other entries, and a copy has no name of
  the item until the third page. In the fourth a copy holds both names. One test sends an edit
  after a move of a colour in the place of the move, which loses a colour, and on the move,
  which keeps both.
  `permissions.rs` sends both commands in every cell of the row that changes records
- `changes.rs`: a full page that ends at a whole number, a creation with many
  cells at the limit of a page, a page that stops at its bytes, a cell that
  changed twice, a page that is read from one snapshot, and the text of a
  large note, which the page leaves out and its own route returns
- `tickets.rs`: the time of a command to the millisecond, with a command just
  under 90 days old and one of 90 days, a command a day ahead and one further
  ahead with the commands that build on it, an outcome that is kept for 91
  days and looked up before the expiry, and the time of a library that does
  not go back across a restart of the server
- `traces.rs` and `rules.rs`: the traces and the rules of the
  [sync model](#the-sync-model-against-the-server)
- `ticket_replay.rs`: the replayer for sampled traces of the
  [ticket model](#the-ticket-model-against-the-server)
- `uploads.rs`: a signed form with its upload row, `finish` before and after
  the bytes are in the bucket and a second time, bytes that the bucket
  refuses under the form, an upload of another account or of another
  library at `finish`, a credential that may not change files, a request
  that names no digest or a size outside one form, `finish` after the
  form has expired and after the body time, and the start of the server on
  a database of the baseline, which ends every upload, queues the keys that
  no file names and keeps the files
- `files.rs`: the command `attachment.set_file` with its file row and its
  cell in the feed, `file_missing` that stays final, two files that race for
  one attachment, an upload of another account or library that attaches
  nothing, one object under two libraries, the key that another file and a
  purge queue, a file row marked missing, the signed download with its
  headers, the text of a file with the digest it belongs to, a text with
  more distinct words than the index takes, a text of 1 MiB that the index
  does not take within 5 seconds, the search with its limits, and the log of
  the server after an upload and a download, which holds neither the key nor
  a signature
- `upload_traces.rs` and `upload_rules.rs`: the traces and the rules of the
  [upload model](#the-upload-model-against-the-server)
- `restored.rs`: `xotero restored` with its questions and their answers in
  advance, the server and the collector that keep it out, the collector that
  it keeps out, a lost, a changed and a copied object, a copy made in parts,
  more objects and more files than one page holds, a bucket that fails or
  never answers, the bucket of another installation, a mark that cannot be
  read, what the command prints, and every kind of access that ends.
  The command is
  killed while it waits in each of six steps, run again, and ends in the same
  state
- `restores.rs`: two whole restores with two scripted clients that have edits
  waiting, some of them decided after the backup. One goes into a second
  database and a second bucket. The other goes into the same bucket, where an
  upload and a delete arrive late. At the end every object of the bucket has a
  row or is in the queue
- `bucket_mark.rs`: the [mark in the
  bucket](DESIGN.md#the-mark-in-the-bucket) after a restore, a crash of the
  server and of PostgreSQL, a write that the bucket refuses, a commit that
  fails, a missing mark, a foreign mark that the server leaves alone, a take-over
  under a running server, a take-over between the read and the write of a
  running server, and a bucket that does not exist, cannot be reached or
  never answers. Six tests wait 60 seconds for the next look of a server
- `foreign_mark.rs`: the collector at a foreign mark. Two installations have one file
  in one bucket, and it stays until the take-over. A foreign mark comes under a
  running server and goes again, the bucket does not give the mark, and a take-over
  comes between two deletes and while a delete waits for the lock of its row. The
  queue is compared before and after
- `translation.rs`: lookup, conversion and export against a
  [fake translation server](#the-fake-translation-server). Lookups and
  conversions use a session, because a key may do neither
- `sessions.rs`, `session_credential.rs`, `session_keys.rs`,
  `session_management.rs`, and `account.rs`: login, refresh, token reuse,
  logout and the login lock, every way a session ends, the key, group,
  administration and account routes under a session, and a row that the
  server cannot read, which gets `500` on a connection that stays open
- `causes.rs`: the [cause of a `500` in the log](DESIGN.md#the-log), for a
  key, group, administration, session and account route whose database
  connection is cut, and the values of a user that the log does not hold
- `delete_copy.rs`: the order to delete the copy on a device, the `401`
  that differs from the `401` of an ended session, the pending and the
  delivered order in the session list, the withdrawal of a pending order, an
  order for a session that has already ended, the orders that disabling an
  account gives, and the sessions and tokens that a login keeps for them
- `session_devices.rs`: the name of a device from the request that opens the
  session, the last use of a session, and the login page of the account page,
  which offers no "Remember this device"
- `generation.rs`: the refusal of a database of the first generation, and a
  database that lacks a later migration, which `maintenance gc --once`
  refuses and `migrate` brings up to date
- `devices.rs`: the device cookie that exempts a browser from the login
  lock, its failure count, and its removal on a password change
- `verifiers.rs`: the bound on the wait for a password verifier on every
  route that checks or stores a password
- `invitations.rs`, `authorize.rs`, and `account_page.rs`: invitations, the
  login page with the authorization code and PKCE, the UI origin list, and
  the account page
- `lock_order.rs`: the order of the locks that a key revocation takes
- `memory.rs`: the [worst request of each kind of work](#the-memory-of-the-server)
  against its reserve, how requests wait for memory, and more accounts than
  fit the total
- `storage.rs`: the constraints of the retirement queue and the storage
  policy in the schema
- `bucket_contract.rs`: what the pinned RustFS does with a signed form that
  names a SHA-256 and the upload that writes, the code and text of its answer
  to a refused form, its refusal of an empty file, and its refusal of a `PUT`
  whose `If-Match` or `If-None-Match` no longer holds, also for two writes at
  once. The tests sign these requests with their own code and not with the
  code of the server
- `harness.rs`: the health probes, a database owner without superuser who
  creates the extension `btree_gin`, a role that may not create it, the
  extension that a superuser created before the baseline, and a saturated
  pool

A change to a file in `integration/tests/` rebuilds this check. So does a change of
`spec/sync.qnt`, of `spec/sync_test.qnt`, of `client/test/server.test.ts` or of a test file in
`client/src/core` that `rules.rs` names, because `rules.rs` reads them when it is compiled, and of
`spec/uploads.qnt` or `spec/uploads_test.qnt`, which `upload_rules.rs` reads. The server
package and the VM checks keep their derivations. `permissions.rs` reads
`docs/adr/1005-accounts-and-devices.md` and `routes.rs` reads `docs/API.md` in the same way,
so a change of either rebuilds this check too.

##### The table of routes and the permissions

The test crate includes [`xotero/src/http/routes.rs`](../xotero/src/http/routes.rs),
the table that the router and the middleware read, as its module `table`.
`routes.rs` sends requests for every row of it:

- without a credential, with a malformed, an unknown, an expired and a
  revoked one, and with the ones of a disabled account, and expects the same
  `401` on every row that takes a credential
- without a credential, with malformed IDs in the path and a malformed query,
  and expects the same `401`
- with a live credential of the kind that the row does not take, also with
  malformed IDs in the path, and expects `403` with `denied`
- with a refused credential on the key, group and administration routes, and
  expects one audit record for each request
- with a body one byte over the limit of the row, which must get `413`, and
  with a body at the limit, which must not. A server that answers `413`
  without reading a large body can close the connection first, and the test
  counts that as a refusal for a body over 64 KiB
- without `Xotero-Client`, with a number below the lowest accepted one, with
  values that are no number, with the lowest number and with a higher one,
  and expects `426` with its body exactly where the row asks for the header
- with every method that the table does not list for the path, and expects
  `405`
- on three paths that the table does not have, and expects `404`

A new row is tested without a change of the tests. The test fills a path
from the names of its parameters and fails on a name that it does not know.
Two more tests read documents. One compares the rows with the table in
[API.md](API.md#routes). The other reads the scripts of the account page and
of the invitation page and fails when one names a protocol below the lowest
accepted one.

`permissions.rs` has one test for each cell of the table in
[ADR 1005](adr/1005-accounts-and-devices.md#decision), 46 in all. Its table
`CELLS` names the row, the column and the text of each cell with its test. A
test reads the table of the ADR when the crate is compiled. It fails when
the ADR has a cell that `CELLS` lacks, when `CELLS` has one that the ADR
lacks, when the text of a cell differs, and when a cell names no test. An
empty cell of the ADR has no entry.

Each test sets the role, the editing rules of the group or the flags of a
key in SQL and then asks every route of its row. For records these are the
changes, the text of a note, an export and the list of libraries. For files
they are the download and the search, or the upload, its finish, the command
`attachment.set_file` and the text. All routes of one row must give one
verdict: yes, `404`, or `403` with `denied` and the outcome `denied`. A cell
with a condition is asked on both sides of the condition. `support/scene.rs`
holds the accounts: the owner of a group, who is an instance administrator,
a member, an account outside the group, and two fake translation processes.

Five more tests cover the sentences around the table. A key never has more
than its owner. An instance administrator manages a group and reads no
library of it. A command that was denied stays denied after the role came
back, and a new command applies. The same command is `expired` at 91 days
and still `denied` a millisecond before. After a restore, which the test
does in SQL as `traces.rs` does, the command is decided anew and applies.

32 patches outside the repository each drop one rule: a check of the
middleware, a right or a limit of a row, a line of the query that decides
the access, the permission of a command, the stored outcome of a denied
command, or an entry of `CELLS`. A script applies each to a copy of the tree
and expects the tests of that rule to fail. It ran once for task 1117 and is
not part of the check.

##### The memory of the server

`support/worst.rs` holds the worst requests that were found for each kind of
work in the table of routes. Each one runs alone against a new server, and the
test fails when the resident memory of that server grows by more than the
[reserve](DESIGN.md#memory) of the kind. The shapes are built from the limits
in `xotero/src/limits.rs`, so a raised limit makes a larger request. A test in
`routes.rs` compares every limit with `docs/API.md` and fails for a raised
limit that costs no memory. A kind of work without a worst request fails a
test too, and so does a route above `Small` that no worst request of its kind calls.

A purge reads the record with every record below it, and one limit counts
the cells of all of them. So the request that reads the most rows purges
records whose cells add up to that limit, beside a move below a chain of as
many parents. A second request purges one item with 4,999 notes, which is
the most records that one command deletes.

The server of these tests runs on one processor. The kernel counts resident
pages for each processor and adds them up later, so the peak that it reports is
several MiB off when many processors take part.

The worst requests of one kind of work run at once, each with a thread and a
server of its own. No more of them run at one time than the test has
processors, over all kinds of work, and the harness gives their servers the
processors in turn.

Four tests let accounts send their worst requests at once. 24 accounts share
256 MiB, and 8 share the least total. 16 accounts send only what fills the
memory with small blocks. 8 accounts send the requests for commands and read
the pages of the [gate](GATE.md#1107-the-server) under the default total. The first
three pass their total when the server takes no reserve. The fourth does not,
because one test client cannot fill 512 MiB. Each reads the
resident memory every 2 ms and fails when it passes the total, when an account
gets no answer of some kind, or when the memory does not come back after the
load. They run for 5 seconds. For a run of another length, set the seconds:

```sh
XOTERO_MEMORY_SECONDS=3600 cargo test -p xotero-integration -- \
  more_accounts the_smallest_total small_blocks --nocapture
```

`--nocapture` prints the figures. A run needs `XOTERO_BIN`, PostgreSQL and
RustFS as the other tests do. Build the server with `--release`, as the check
does. The pages of a debug binary take about 11 MiB more, and the test of a thousand
connections then fails.

Other tests of `memory.rs` cover who waits for memory and who gives it back: the right
before the wait, a client that reads slowly, a password check that the client gave
up, and a thousand connections that each carried a large body before.

##### The sync model against the server

`commands.rs`, `changes.rs` and `tickets.rs` test the routes for the
[records of a library](API.md#records-of-a-library). They share
`support/sync.rs`. Its `Desk` is one credential in one library. It sends
commands, reads pages and rebuilds the cells of the library from the feed.
The decision, the parser and the builder of a page also have unit tests in
`xotero/src/sync/`, which `cargo test` runs without a database.

[`spec/sync.qnt`](../spec/sync.qnt) models the server and the client
together. Its type `Rules` has one field for each rule, so that a variant of
the model can switch one rule off. `rules.rs` holds a table with every field.
A rule of the server names the integration tests that are there to fail when
the server drops the rule. A rule of the client names tests of
`client/src/core` in the same way, by their file, their group and their title. The
table has 25 rules of the server and 42 of the client.

Two things hold `numberUnderLock` in the server: the lock on the row of the
library, and the turn that a request takes before it opens a transaction.
`a_command_waits_for_the_row_of_its_library_and_decides_on_what_it_reads_then`
fails without the lock on the row. No test fails without the turn alone,
because the lock on the row then holds the rule.
`commands_on_one_library_take_their_numbers_in_turn` fails when both are gone.

A test in `rules.rs` reads the type `Rules` from the spec. It fails when the
spec has a rule that the table lacks, when the table has a rule that the spec
lacks, and when a rule names no test. The table names each test of the server
as a function, so the crate does not compile when a named test is gone. A second
test looks for each test of the client in its file. It fails when one was renamed, moved to
another group, skipped or deleted. `checks.x86_64-linux.client` runs the tests that it finds.
Nothing in the repository removes a rule from the server or from the client to
prove that the named tests fail.

`traces.rs` replays the traces of
[`spec/sync_test.qnt`](../spec/sync_test.qnt) against the server. Each test
is one trace, translated by hand, with a call for each step of the model.
`purgeThenChildTest`, `childThenPurgeTest` and
`lateAnswerAfterFamilyPurgeTest` have two tests each, one where the child is
created and one where it is moved. A small scripted client in
`support/play.rs` plays the steps. Its `Play` holds two clients with an
outbox, a cursor and a copy each, and the requests, the answers and the
texts of notes that are on their way. So a test can deliver a request twice,
lose an answer, deliver answers out of order and put a command aside, as a
trace does.

The client of `Play` follows [the rule for a lost answer](API.md#a-lost-answer).
`Play::shown` is what it shows for a cell: the last edit that waits, then an
applied value with a number above the one of its copy, then its copy. A page
that proves a rename brings the cell that it carries with its number, and a
later command that proves it names no number of it. So the other cell of the
rename shows the copy, and an edit of that cell names the version that is
shown. The server then answers `conflict`, or `applied` with the number and
the version of the cell when the cell holds the value already.

- `rename_refused_whole` loses the answer that refuses the rename, and the
  repeat on the same day gets the stored `conflict`. The outbox is empty, and
  `Play::refused` holds one rename with both names. In a third case a page
  brings a cell for the new name before the user saves a dialog that showed
  none, and the rename sends `to_base` `null` and is refused. In a fourth
  case the other account takes the old name off and puts it back before the
  page, and the rename still sends the version of the old name that the
  dialog showed and is refused.
- A page proves a rename by either cell: `rename_proved_by_new_name`, with
  2,000 entries between the two cells. The old name shows the copy, and a
  removal of it on that version is a conflict.
- A removal that wrote on the rename proves it. In `rename_proved_by_removal`
  a removal of the old name on the copy finds it off already, and in
  `rename_proved_after_both_cells_changed` it is a conflict, and the first
  page brings the younger value of another client. A command that is proved
  proves the command that it wrote on: `rename_proved_through_removal`.
- `equal_edit_on_the_copy` puts the old name on, on the copy, while the
  answer that proves the rename is on its way, and the edit finds the value
  of another client. In `answer_after_whole_page` that answer comes after the
  copy is whole. In `later_edit_in_the_answer` it names the higher number of
  another edit, and a page held with `Play::read_feed` and `Play::take_page`
  arrives after it. That trace runs with and without the other edit.
- An applied rename proves no command that it names, which
  `rename_proves_no_base` holds, and `rename_back_hides_applied` shows what
  that costs. A removal that names the rename is a conflict when another
  client put the name on again, although the rename was applied:
  `rename_unproved_when_new_name_changed`. When another client took the name
  off, the removal is applied with the number and the version of that
  removal, and it writes nothing: `name_taken_off`. A rename back on older
  versions whose values both cells hold writes both cells under its own ID
  and a new number: `rename_proves_no_base`.
- `early` is no refusal and `expired` after `applied` changes nothing:
  `rename_early_then_late`.
- No edit takes the place of an unsent rename: `rename_is_not_replaced`. A
  rename that names a command put aside, as `base` or as `to_base`, goes aside
  with it: `rename_held_behind_new_name`.

Three rules of the table say that a purge takes a record with every record
below it, or nothing.

| Rule | What the server does | Tests of the server |
| --- | --- | --- |
| `purgeTakesFamily` | A purge deletes the records below with the record, under one number | `a_purge_takes_the_records_below_under_one_number`, `a_purge_of_a_record_below_leaves_the_records_above_and_beside_it`, `family_purge` |
| `digestNamesFamily` | The digest names the cells of the records below too | `the_digest_of_a_purge_names_the_cells_of_the_records_below`, `a_purge_and_a_child_refuse_each_other`, `child_then_purge_created`, `child_then_purge_moved` |
| `familyOneFate` | A purge that is refused deletes no record | `a_purge_that_is_refused_deletes_no_record_below`, `change_then_family_purge` |

`files.rs` has the case that these rules are for, in
`a_late_deletion_takes_an_item_with_its_note_its_file_and_the_bytes_or_nothing`.
One device deletes an item permanently, with its note and its file, while another
device changes the title, takes the item out of the trash or edits the note.
The test runs each change in both orders of arrival. Either the item is there
with its note, its file row and the object in the bucket, or the three records
are purged, the file row is gone and the garbage collection deletes the object.

`commands.rs` has two more cases. A record that a command moves below an item
goes with the item when the same request purges it. A family of 5,000 notes
does not fit one request and is refused with 413. It is then deleted in 18
posts, the last of which takes the item with 3,264 notes. The test sends the
first 10 posts, drops the answer to the tenth, and sends the tenth again with
the 8 posts after it from a new session. The cells of the attachments of a note
count for the item above it: `a_family_counts_its_cells_below_a_note_too`. In
`files.rs`, `a_purge_of_a_note_takes_its_files_and_leaves_those_of_its_item`
deletes a note with an image that its text does not name.

Four tests hold the rules for an [attachment below a note](API.md#command-types).
`a_note_takes_an_image_and_no_other_file` in `files.rs` sends a PDF for such an
attachment, alone and in place of its image, and both are refused. In
`commands.rs`, `an_attachment_below_a_note_takes_no_mark_and_no_tag_and_stays_there`
sends an annotation, a tag, a move to another item and a move to the top for it,
and a move of another attachment to the note.
`an_attachment_below_a_note_is_no_link` creates an attachment with a `url` below
the note and sets a `url` on the image. Each of the three tests sends every
refused command once in a request after the creation of the records and once in
one request with it, because the server reads the parent from the database in
the first case and from the request in the second.
`a_move_of_an_image_to_its_own_note_is_applied` sends the move that changes
nothing in both ways too.

One record alone always fits a purge, and four tests of `commands.rs` hold that.
`an_item_with_every_field_takes_cells_up_to_the_number_that_a_purge_reads_and_is_purged`
gives an item every field, puts it into the trash and takes it out, and adds
9,968 tags, a collection and a link. The item then has 10,000 cells. The next
tag, collection and link are each `invalid` with the rule `cells`, and the
commands after them in the request are decided. The item then loses a tag,
gets it back, goes to the trash and is purged. After the purge the refused
tag is sent again. Its own ID gets `invalid` with the rule `cells` once more,
because the server kept the outcome, and a new ID gets `gone`.
`an_item_keeps_one_cell_for_the_trash_until_it_was_there_and_is_purged_from_the_trash`
fills an item that was never in the trash to 9,999 cells. A tag and a field
that it never had are refused, the trash is taken as cell 10,000, and the purge
reads all of it.
`an_item_of_an_older_database_that_a_purge_can_read_is_purged` writes tags
into the database. An item with 9,999 cells goes to the trash and is purged.
An item with 10,000 cells and none for the trash is refused the trash and is
purged where it is.
`an_item_that_an_older_database_left_past_the_number_keeps_its_cells_and_its_guard`
writes 10,000 tags of an item into the database. A purge of that item is
refused with 413, also after a tag was removed, because a removed tag keeps
its cell. The item takes no new cell and can still be changed otherwise.

The number bounds a record and not the library.
`a_library_takes_colours_past_the_number_that_bounds_a_record` gives a library
9,999 colours. It then sends one more colour and a `record.trash` that names
the ID of the library in one request, three times. Each colour is applied and
each `record.trash` is `gone`. In `decide.rs`,
`the_cells_of_the_library_are_not_bound_by_the_number_of_a_record` decides the
same request with 9,999, 10,000 and 10,001 cells counted for the library, and
`the_cells_of_a_record_are_counted_for_a_write_without_a_base_and_never_those_of_the_library`
holds that no count is asked for the library.

A second table in `rules.rs` lists every `run` of `spec/sync_test.qnt` with
the tests that replay it. `secondTabTest`, `renameOnBaseAsideTest` and
`renameFromSecondTabTest` are left to the client, because they have no step
of the server. The group "a rename of a tag" of `client/src/core/log.test.ts`
holds the two traces of a rename: the device refuses a rename whose base for the
new name was put aside, and one from a second tab that did not see an unsent edit
of the new name. A test fails when the spec gains a trace that the table lacks.

A trace of `traces.rs` has a twin in `client/test/server.test.ts`. The twin sends its commands to
the [model server of the client tests](#the-client-without-a-browser) and expects the answers of
the real server. The title of a twin is the name of its trace, or the names of several traces that
one test covers. The list `WITHOUT_A_TWIN` in `rules.rs` holds the traces that need no twin, each
with its reason. `replace` needs none: the client takes an edit back before it sends it, so
the server gets a single edit.

`every_trace_has_a_twin_on_the_model_server_or_a_reason` compares the names in both files. It fails
when a trace has neither a twin nor a reason, and when a twin has no trace. It does not catch a
twin that no longer follows its trace. `checks.x86_64-linux.client` runs the twins and fails when
the model server decides otherwise.

The traces are translated by hand and are not ITF traces that a tool
replays. The model counts 90 days as three units of time and a day as one. No
scale maps these stamps onto real time so that `early`, `expired` and a
forgotten outcome all agree. A trace with time could run only against a server
whose limits a test can set. The ticket model takes the limits as constants,
so [its traces are replayed](#the-ticket-model-against-the-server).

The cost is that a translation can drift from the model. The table catches a
trace that has no test. It does not catch a test that no longer follows its
trace.

A restore in a trace is done by the test in SQL. `Play::save` copies `cells`,
`outcomes` and `head` and `time_ms` of the library rows aside.
`Play::restore` puts them back and writes a new epoch to `instance`. That is
what a restore of the database and `xotero restored` do to these tables. The
whole command is tested in `restored.rs` and `restores.rs`.

A test moves the time by writing `library.time_ms` ahead of the clock, with
`pin` in `support/sync.rs`. The time of that library is then the written
value to the millisecond, until the clock passes it. The tests write times
from the year 2100 on and make the IDs of their commands for those times with
`id_at`. `pin` only moves the time forward. A test cannot move the time
back, because the server does not let the time go back. A stored time ahead
of the clock is also what the server sees after its clock went back, which
`the_time_of_the_server_never_goes_back_across_a_restart` and the trace
`clockBackTest` use.

##### The ticket model against the server

`ticket_replay.rs` plays sampled traces of
[`spec/tickets.qnt`](../spec/tickets.qnt) against a real server and a real
database. So the server meets orders of events that nobody wrote down by hand.
The hand-written traces above stay, because the ticket model has no client, no
feed and no conflict.

The module `ticketsServer` of the spec has the limits of the server, with one
day as the unit: 90 days, one day ahead and 91 days kept. Its variable `event`
names each step and what the server answers to a delivery. The integration
check gets the traces from a derivation of its own, which runs `quint run` with
a fixed seed and samples 100 traces of 25 steps. The traces are the same in
each build, and none is in the repository. The sampling fails when a trace
breaks an invariant of the model.

| Step of a trace | What the replayer does |
| --- | --- |
| `forward`, `back` | Remembers the time of the clock. The server sees it at the next request |
| `create` | Makes a command with an ID of that time. It creates an item, so a second decision would be a `conflict` |
| `deliver` | Sends the command. If the clock is ahead of the stored time, `pin` writes the time of the clock first |
| `sweep` | Sends another command that is 90 days old. The request removes the outcomes that are due |
| `restart` | Stops the server and starts it again |
| `save`, `restore` | `save` and `restore` of `support/play.rs`, as in the traces above |

After each step the replayer compares the answer, the stored time of the
library, the stored outcomes with their times of decision, and the records that
exist. On a difference it prints the trace up to that step and both states.

The model may forget an outcome at any time after 91 days, and each request to
the server removes all that are due. So the step of `ticketsServer` delivers no
command whose own outcome is due, and the replayer accepts that an outcome
which is due is already gone from the server.

A second test lists what the sample has to reach: each step, each answer, both
sides of the 90 days and of the day ahead, a repeat 90 days after the decision,
a sweep at 91 days, a delivery while the clock is behind the stored time, and a
command that is decided again after a restore. It fails when a change of the
model or of the seed loses one of them. Then choose another seed or more
traces.

A third test plants one fault for each rule that a variant of the model drops,
and fails when the replayer finds no difference.

| Variant of the model | Planted fault |
| --- | --- |
| `ticketsNoExpiry` | The answer `expired` becomes `decided` |
| `ticketsNoFutureCheck` | The answer `early` becomes `decided` |
| `ticketsNoTolerance` | A command that is ahead and was decided becomes `early` |
| `ticketsExpireFirst` | The outcome of a command that is 90 days old is deleted before the command arrives again |
| `ticketsNoFloor` | The stored time goes back with the clock |
| `ticketsShortKeep` | Outcomes are deleted 90 days after the decision |

The replayer does not move the clock of the machine. It writes the stored time,
as `tickets.rs` does, so it does not notice a server that never stores the time
itself. `the_time_of_the_server_never_goes_back_across_a_restart` tests that.
Every time in a trace is a whole day. `tickets.rs` tests the limits to the
millisecond.

Without `XOTERO_TICKET_TRACES` the three tests are ignored, and `cargo test`
prints that there are no traces. The Nix check runs ignored tests too and fails
when a test is still ignored. To run the replayer with cargo, build the server
and the traces first:

```sh
cargo build -p xotero
export XOTERO_BIN=$PWD/target/debug/xotero
export XOTERO_TICKET_TRACES=$(nix build --no-link --print-out-paths \
  .#checks.x86_64-linux.integration.XOTERO_TICKET_TRACES)
cargo test -p xotero-integration -- ticket_replay --include-ignored
```

##### The fake translation server

The sandbox has no network, and no test may ask a real lookup service. So
`translation.rs` runs xotero against a fake translation server that the
test controls. `Fake` in `support/translator.rs` listens on a Unix socket,
records each request and writes the bytes that the test chose: a whole
answer, an answer after a delay, an answer that waits until the test
releases it, or a head followed by pieces without end. The test passes the
path of the socket to xotero in `XOTERO_TRANSLATION_LOOKUP_SOCKET` or
`XOTERO_TRANSLATION_FILES_SOCKET`.

The tests cover these cases.

- What leaves xotero. A lookup sends the identifier, a conversion the file
  and an export the fields of the items, each with `Content-Type` and no
  other header of its own. A lookup never reaches the process for files,
  and a conversion or an export never reaches the process for lookups. The
  values of a lookup are sent back as an `item.create`, which is `applied`.
- Identifiers that are addresses: a URL, an IP address, a host, a host with
  a port and a DOI that hides a URL. Each gets `400`, and the fake got no
  request.
- Hostile answers: too large by its declared length, too large as it is
  read, without end, too slow, a redirect, another status, an answer that
  breaks off and one that is not HTTP. The test of the redirect checks that
  the fake got no second request.
- Answers that the mapping refuses. One test sends one answer for each
  refusal (no JSON, another shape, an unknown field, an unknown item type, a
  value over a limit) and expects the name of the refusal in the answer of
  the route. The unit tests of `xotero/src/translation/zotero.rs` hold the
  other answers of each kind.
- A file that no translator knows gets `422`. Another text with the status
  `500`, a longer or a shorter one, one that breaks off and one without end
  get `502`, and so does the same text to a lookup.
- Slots. Two lookups that the fake holds take both slots. A third lookup
  does not reach the fake until one of them ends. With an acquire timeout
  of one second it gets `503` with `Retry-After`. A conversion is served
  while both slots for lookups are taken.
- An export: a record of another library, a note, a purged item and an
  unknown ID are left out, a library out of reach is `404`, more than 500
  records and more than 4 MiB of values are `413`, and two exports in
  flight do not hold up a command of the same account.
- A route without its translation process, with no socket set and with a
  socket that nothing listens on.

`xotero/src/translation/` has unit tests for the forms of an identifier
and for the mapping from Zotero's names, which `cargo test` runs. One of
them checks that every name of xotero in the mapping is a name of
`sync/schema.rs`. Nothing in the repository compares the mapping with
Zotero's schema. When the pin of the translation server moves, a person
compares the mapping in `xotero/src/translation/zotero.rs` with the schema
that the new pin brings. Until the mapping follows, xotero refuses an answer
with a new name. Nothing removes a rule of the boundary to prove that its
test fails.

##### The upload model against the server

[`spec/uploads.qnt`](../spec/uploads.qnt) models the upload row, the file
row, the retirement queue and the collector with the bucket. Its module
`uploads` has one constant for each rule of the first generation, and its
type `Next` has one field for each rule that
[ADR 1004](adr/1004-files-in-the-bucket.md),
[ADR 1008](adr/1008-restore-across-database-bucket-and-clients.md) and
[ADR 1010](adr/1010-a-library-gets-files-only-from-itself.md) add.
`upload_rules.rs` holds a table with every one. A rule of the server names
the tests that are there to fail when the server drops the rule. The table has
21 rules. The four from `waitsForDeletes` to `queuesUnnamed` are rules of a
restore.

| Rule | What the server does | Test |
| --- | --- | --- |
| `EXISTS_BY_HEAD` is false | `present` comes from file rows and never from the bucket | `queued_reupload` |
| `PENDING_IS_REFERENCE` | An upload row keeps the object | `recheck` |
| `CLEANUP_THROUGH_QUEUE` | The cleanup of uploads queues the key and deletes nothing | `queued_absent` |
| `RETIREMENT_WAIT` | A queued key waits longer than a form and its body | `a_queued_key_waits_longer_than_a_form_and_its_body` |
| `MARK` | The mark is committed before the delete is sent | `sending` |
| `RECHECK` | The collector looks again under the lock of the key | `recheck` |
| `WAIT_FOR_SENT` | A mark stays while an earlier delete can still land | `early_answer` |
| `REFUSE_DELETING` | `503` while a delete can still land | `sending`, `lost_answer` |
| `QUEUED_EXISTS` is false | A queued key is not `present` | `queued_reupload` |
| `takesQuiet` | An upload takes a mark whose quiet time has passed, without a run of the collector | `quiet_mark` |
| `dropsTaken` | The upload removes the row of that mark, so a later removal of the file waits its full time | `quiet_mark`, `answer_after_reupload` |
| `TOKEN` | Only the answer to the last mark counts | `stale_answer` |
| `finishedCounts` | A finished upload is a reference | `a_finished_upload_keeps_its_object_from_the_collector` |
| `looksAtAttach` | The command looks for the file itself and trusts no `present` | `present_reserves_nothing` |
| `looksInLibrary` | `present` and the command look only at the file rows of their own library | `known_digest_is_not_enough` |
| `provesPost` | `finish` takes the object only when it names this upload as its last writer | `known_digest_is_not_enough`, `overlap` |
| `waitsForDeletes` | `xotero restored` asks to wait until a delete that was sent while the old server ran has ended | `restore_waits_for_deletes` |
| `dropsUploads` | `xotero restored` deletes the upload rows of the backup | `restore_drops_uploads` |
| `marksMissing` | `xotero restored` compares each file with the bucket and marks the lost ones | `restore_marks_missing` |
| `queuesUnnamed` | `xotero restored` queues each object that no file names | `restore_queues_unnamed` |
| `sweeps` | The collector finds an object that arrived after its upload was over and queues it | `post_after_deletion`, `post_after_restore` |

In the model of the second generation nothing ends a POST, as in the real
bucket. An object that no row names may therefore lie in the bucket for a
while. `orphansAreFound` says that a sweep has queued it before time passes
again. The variant `uploadsNoSweep` breaks it. `xotero restored` also asks to
wait for the uploads of the old server, and `restore_waits_for_forms` tests the
question. That is no rule of the model, because the sweep finds what arrives
later.

A test in `upload_rules.rs` reads the constants of type `bool`, the constant
`RETIREMENT_WAIT` and the fields of `Next` from the spec. It fails when the
spec and the table differ and when a rule of the server names no test.
Nothing in the repository removes a rule from the server to prove that the
named tests fail.

`upload_traces.rs` replays the traces of
[`spec/uploads_test.qnt`](../spec/uploads_test.qnt) against the server, the
real collector and RustFS. Each test is one trace, translated by hand. A
second table in `upload_rules.rs` lists every `run` of that file with its
test and fails when the spec gains a trace that the table lacks.

The module `uploads_test` of the spec runs the model with the registration
of the first generation. The steps map onto the routes of today:

| Step of the model | In the test |
| --- | --- |
| `authorize` | `POST …/uploads` |
| `startPost`, `land` | The POST of the form to the bucket |
| `checkHead`, `register`, or `finish` and `attach` | `finish` and the command `attachment.set_file` |
| `removeFile` | A purge of the attachment |
| `tick` | A row moved back in SQL: `expires_at` of an upload, `not_before` or `quiet_until` of a queue row |
| `cleanupPending` | A restart of the server, which runs the cleanup at its start |
| `collect` | `xotero maintenance gc --once` |
| `deleted`, `refused`, `lost` | What a relay between the collector and RustFS does with the delete |
| `stray` | A delete that the test sends to the bucket itself |
| `restore` | `pg_dump` earlier, then `pg_restore` into the same database, and `xotero restored` |

The relay in `support/relay.rs` forwards every request but the delete of an
object. For each such delete of a key it takes the next act of a plan: pass
it on, refuse it with `403 AccessDenied`, or close the connection without an
answer and without a delete. A test can hold the first or the second delete
of a key until it has looked at the server.

Three tests differ from their traces.

- The collector takes a marked key again only after its quiet time. In
  `earlyAnswerTest` the model takes it earlier and gets a refusal. The test
  runs the collector a second time with a refusal planned and asserts what
  the trace asserts: the mark stays and an upload gets `503`. It passes
  whether or not the second run sends a delete.
- In `staleAnswerTest` the second run can start only after the quiet time of
  the first mark, so the test moves that time back. The answer to the second
  delete then clears the mark at once, where the model waits two more
  ticks and collects a third time.
- `overlapTest`, `secondPostWinsTest` and `firstPostsAgainTest` share the
  test `overlap`. Both uploads post, and the second post writes the object
  last. The first `finish` therefore gets `409`, as `secondPostWinsTest`
  says, where the first generation registered both at once. The second
  `finish` succeeds, the first upload posts again and finishes, and the
  second `finish`, repeated after the clock has moved, gives its first
  expiry and not a later one. One upload then
  stays finished and unused after both attachments have the file, because
  the second command finds the file stored. The first generation used up
  one upload for each registration.

The model has one account. Each instance of its first generation has one
library, and each instance of its second generation has two, A and B.
`files.rs` and `upload_traces.rs` cover what it leaves out: an upload of
another account, one object under two libraries, each with an upload of its
own, that goes only when the last row is gone, and a file row marked
missing, which is no reference. They also cover the objects that the
collector has to leave alone when it looks for late ones: the object of an
open upload, one that came back for a file marked missing, one of another
database, and every object while the database is behind its bucket or the
bucket has no mark, a foreign one or one that cannot be read.

##### Testing another bucket

Only the pinned RustFS is tested by the checks.
[DESIGN.md](DESIGN.md#what-xotero-asks-of-a-bucket) lists what xotero asks
of a bucket. To test another S3 server, run the integration tests against
it. The tests then start PostgreSQL and the server as usual, start no
RustFS and use your server as the bucket.

1. Use a server or an account that you can wipe afterwards. Each test
   creates a bucket whose name begins with `xotero-test-`, about 50 with
   the command below, and none is removed. The credentials must be allowed
   to create buckets, and the server must accept path-style addresses.
2. Enter the development shell and build the server:

   ```sh
   nix develop
   cargo build -p xotero
   ```

3. Name the bucket server and run the tests that touch the bucket:

   ```sh
   export XOTERO_BIN=$PWD/target/debug/xotero
   export XOTERO_TEST_S3_ENDPOINT=https://s3.example.org
   export XOTERO_TEST_S3_REGION=us-east-1
   export XOTERO_TEST_S3_ACCESS_KEY=…
   export XOTERO_TEST_S3_SECRET_KEY=…
   cargo test -p xotero-integration -- bucket_contract:: uploads:: files:: \
     upload_traces:: --skip is_answered_as --skip md5
   ```

4. Read the line `test result`. Every test has to pass.

`--skip is_answered_as` leaves out the tests that pin the wording of
RustFS's refusals, which another server may word differently. `--skip md5`
leaves out the tests of a form with `Content-MD5`, which the first
generation signed and xotero no longer does.

| Tests | What they show about the bucket |
| --- | --- |
| `bucket_contract::` with `sha256` in the name | It checks the SHA-256 of a form against the policy and against the bytes, and stores nothing when it refuses |
| `bucket_contract::post_started_…`, `connection_closed_mid_body_…`, `same_policy_…` | It refuses a POST that begins after the policy expired, finishes one that began in time, leaves no object after a broken POST, and takes a second POST under one form |
| `bucket_contract::a_put_over_…`, `of_two_puts_…` | It answers `412` to a `PUT` with `If-Match` or `If-None-Match: *` once the object has changed, stores nothing then, and stores one of two such writes that come at once |
| `uploads::` | `HEAD` returns the size and the SHA-256 that `finish` compares |
| `files::a_download_is_signed_…` | A signed `GET` returns the bytes with the three response headers |
| `bucket_contract::` with `writer` in the name | The policy binds `x-amz-meta-xotero-upload`. `HEAD` returns it with the size and the checksum of the same post. A second upload that posts the same bytes to the key replaces the field, and a post that the bucket refuses leaves the bytes and the field of the earlier post |
| `upload_traces::` | A signed `DELETE` deletes, the listing of multipart uploads works, a delete of a key that is gone counts as deleted, and `HEAD` returns the field `x-amz-meta-xotero-database` of the form |

The tests do not show that a signed `DELETE` is refused after its 10
seconds, nor how long an accepted delete can take. Check both in the
documentation of the server, because the quiet time of the collector rests
on them.

#### The account page in a browser

`checks.x86_64-linux.account-page` opens the invitation page, the login page
and the account page of the packaged server in headless Chromium and Firefox.
It runs in the sandbox without a VM, because the pages need no systemd and no
NixOS module. It is a check of its own, so the browsers stay out of the
integration check. [`journey.py`](../nix/checks/account-page/journey.py)
starts PostgreSQL, xotero and `socat` for TLS, and drives the browsers with
Playwright. No step reads the bucket, so RustFS does not run.

Each browser does one journey with the keyboard alone. The user accepts an
invitation, signs in, makes a key, ends a session, gives the order to delete a
copy, withdraws it, gives it again, changes the password and signs out. The
journey also loses the answer to a withdrawal, lets a login delete an ended
session before the order comes, and lets the access token and the session of
the page end. The other browser plays the device with the copy through the
API and does not open the client. The journey also checks that Enter
and a double click order nothing, that the focus stays on the entry that
changed, and that no page is wider than a window of 320 pixels. No screen
reader runs. The journey finds each control by its role and its accessible
name.

The output holds a screenshot of each state in both widths.

```sh
nix build -L .#checks.x86_64-linux.account-page
```

#### What the browser trials share

The trials in a browser below start, sign in, wait and report with the same files of
`client/trial`:

- [`place.ts`](../client/trial/place.ts) starts PostgreSQL, RustFS and xotero, and starts each
  one again that ends.
- [`browser.ts`](../client/trial/browser.ts) starts a browser with a profile and kills it.
- [`stage.ts`](../client/trial/stage.ts) makes the certificate, the accounts and the devices,
  signs in, plays three scenarios at once and prints the result. A trial gives it the names of the
  scenarios and a function for each. `run.ts` and `slow-upload.ts` go without it, because they
  play one course of events.
- [`devices.ts`](../client/trial/devices.ts) knows the screens of the library.
- [`limits.ts`](../client/trial/limits.ts) has the limits of time.

A trial does not read once what may still come. It asks again until a limit. A limit belongs to a
kind of thing: a page, a start, a sync or a file. Each one is long enough for a machine with a
load of 100. Only a trial that fails waits that long. The `bounds` in the same file are
something else. They say how long a user may have to wait, so a trial fails when the client takes
longer.

A lost click is a fault of its scenario. The page moved a control between the press and the release
of the mouse at one place, so the control got no click. Playwright reports nothing then. The runner
listens in each tab, and the report names the control. The runner does not click again, because a
user would have to. The client [holds the page still](DESIGN.md#the-page) while the mouse is down.

The check of a trial gets the packaged client, the sources of the client without its tests, the file of
the trial, and the files of `client/trial` and `client/test` that this file imports.
[`imports.nix`](../nix/checks/imports.nix) finds them in the text of the files. It takes each name of a
`.ts` or `.tsx` file in quotes and skips `import type`, because Node does the same. A trial that builds a
path to such a file in another way fails when it starts, because the file is not there.

`--only` takes a part of the name of a scenario and can be given several times. A part that no
name has makes the trial fail. `--part=2/3` plays the second of three parts: every third scenario of
the list, from the second on. A check uses it to split a long trial. `--out` names a folder for the logs of the servers, the requests of each
scenario and a screenshot of each tab at a failure. [`load.ts`](#the-first-load-of-a-large-library) uses
none of these files, because it drives the browser without Playwright and starts no server of xotero.

#### The client against faults in a browser

`checks.x86_64-linux.client-faults-chromium` and `client-faults-firefox` run the client in a
real browser against the packaged server, PostgreSQL and RustFS, in the sandbox without a VM.
[`run.ts`](../client/trial/run.ts) starts them and drives the browsers with Playwright. Each
check plays the seeds 1 and 2. A seed fixes the choices of the harness. The times at which a
browser or the server answers stay free, so two runs of one seed differ.

Two accounts share a group. The first has two devices and the second has one, and each device
has two tabs with three editors each. The clock of one device is three days ahead. The
editors change titles, dates, tags, the trash and notes, some of them above 64 KiB. They create
and purge items and notes. They also choose PDF files, each with a word of its own, for new
attachments and for two that all devices share. Meanwhile these things happen:

- A proxy in front of each device loses, repeats and delays requests and answers, answers
  `413`, `500` and `503`, and cuts pages short. Some of the `500` come after the server
  applied the request.
- A proxy in front of the bucket drops posts and their answers, and refuses some.
- The server, PostgreSQL and RustFS are killed and started again.
- Each browser is killed right after it reported an edit or a file as saved.
- Tabs close, open and take turns in front.
- A device goes offline, one meets a server that answers `500` until an edit goes aside,
  and each gets `426` once.

The proxy still answers the preflight of a device whose server is ill or that is too old.
Otherwise a server that restarts could keep the edit from going aside.

The ill server answers each post with `500`. It applies half of the posts that carry no
commands. Of the posts of commands it applies at most two, and only posts of one command. Each
command that it applies can start the count of the lane again once, when the device reads the
change, so the edit goes aside after four counts at most. A count has the
[waits of the lane](DESIGN.md#the-lanes-of-the-sync), 6 seconds together. `run.ts` takes them
from the constants of [`sync.ts`](../client/src/core/sync.ts). From the first post of commands
that the ill server answers, it waits for 24 seconds and the limit of a page. The limit is for the
round trips, for an edit that an editor dismisses before the trial sees it, and for a slow
machine. The first post itself has the limit of a sync, because the device may still load its copy
when the server falls ill. The trial counts the milliseconds until the first post, and from there
until it saw the edit.

The ill server covers a `500` behind which the server applied one command. The device reads
that change before the third `500` or after it. The ill server does not cover an applied post
of several commands, or more than two applied posts. The proxy in front of each device covers
an applied post of several commands with its own `500` after the request, but there the next
request gets an answer.

After a `426` the trial counts only a request that left the worker after the client said that it
is too old. The pool of SQLite logs each file that another worker still holds. The trial expects
this message, the line that a browser writes for a connection that was cut, and no other error
of the console. A file has 600 seconds to arrive after the faults, because its third failure in
a row costs a pause of 2 minutes and its fourth one 4 minutes.

A call of the page that has no answer within the [limit of a page](#what-the-browser-trials-share)
is an error of the page. A chosen file has the limit of a file, because its time depends on the
disk. Firefox syncs about 20 times for one file, and the six editors of a device wait for the same
disk. An edit has the limit of a sync, because the device may still load its copy.
[GATE.md](GATE.md#a-chosen-file-on-a-busy-disk) has the times. The checks keep the profiles of
the browsers, the database and the bucket in `/dev/shm`, which is memory in the sandbox of
Nix, so that the disk of the builder decides nothing. A killed process loses nothing there
either, because the kernel keeps what a process wrote, on a disk and in memory alike. A trial
that is started by hand writes to the folder for temporary files. The checks of the trials of the accounts,
the frame, the reader, the library and the notes do the same.

Then the faults stop, and the trial waits until every tab has the last change.
[`check.ts`](../client/trial/check.ts) compares the databases of the devices, the database
of the server and the requests that passed the proxy:

- Every edit that was reported as saved was applied, was replaced by a later edit of its
  device, was refused and still has its text, or was dismissed by the user.
- No command was decided twice, and device and server agree on each outcome.
- No write replaced a value that its user had not seen.
- The cells, `entry` and `member` of each device equal the server, and SQLite finds its
  file sound.
- Every file that was reported as saved was attached, gave way to a later choice on its
  device, or is still there with its bytes. The device has no other bytes on its disk. A later
  choice whose answer never came counts too, if the device has a row for it in `upload`.
- The server gives the right bytes for each attached file, and its search finds the word.

A fourth device signs in without "Remember this device". The trial checks that an edit there
counts as saved only once the server has it, and that the storage of the browser stays empty.

A fifth device chooses a file offline. Its browser is killed and started again, and the device
goes online. The trial waits until the file is attached and its word is found. It then compares
the bytes that the device downloads, and opens the file offline. For a second file the trial holds back the
command, deletes the upload in the database, and lets `xotero maintenance gc` delete the
object. The command meets `file_missing`, and the client has to send the file again. Until
the file arrives, the trial runs the collector once a second, as the timer of a deployment
runs it once an hour. A run that got no answer from the bucket leaves a mark on the key, and
the server refuses the upload with `503` until a later run clears the mark or [its quiet
time](DESIGN.md#the-collector) has passed. The faults of the proxies end at their time, also
when this device is not done. A file that fails a fourth time waits 4 minutes, and faults that
go on would use up the limit of a file.

`client-faults-variants` proves that the trial can fail. It breaks the server in two ways, in
Chromium. One server forgets the outcomes, and the trial has to find a command that was decided
twice. The other one ignores the base of a command, and the trial has to find a value that was
overwritten unseen. The check fails when the trial finds nothing. `check.test.ts` also gives
`check.ts` end states made by hand with one fault each.

The trial does not notice every rule that a client drops. It passed with a client that
ignores the proof through the feed, with one that ignores the proof through a later edit,
and with one that does not check where a page begins. The [tests in
Node](#the-client-without-a-browser) hold these rules.

These cases are not covered:

- a sign-out, an order to delete a copy and lost access, which have
  [a trial of their own](#accounts-and-sessions-in-a-browser)
- a full disk, and a PDF that ends the browser
- collections, links, moves and annotations
- a restore of the server, a new epoch and another schema, which the
  [next trial](#the-client-across-a-restore-and-an-update) plays
- the table `search`
- a power cut. The trial kills processes, PostgreSQL runs with `fsync=off`, and the checks
  keep every file in memory
- Safari and phones

```sh
nix build -L .#checks.x86_64-linux.client-faults-firefox
```

To play another seed by hand, enter the dev shell in the root of the repository and run:

```sh
driver=$(nix build --no-link --print-out-paths --inputs-from . nixpkgs#playwright-driver)
browsers=$(nix build --no-link --print-out-paths --inputs-from . nixpkgs#playwright-driver.browsers)
xotero=$(nix build --no-link --print-out-paths .#xotero)
rustfs=$(nix build --impure --no-link --print-out-paths --expr \
  "(builtins.getFlake \"git+file://$PWD\").inputs.rustfs.packages.x86_64-linux.rustfs")
export PLAYWRIGHT_DRIVER=$driver PLAYWRIGHT_BROWSERS_PATH=$browsers
export PATH=$xotero/bin:$rustfs/bin:$PATH
cd client
npm ci
node trial/run.ts --browser=firefox --seed=7 --out=/tmp/trial
```

`--seed` can be given several times, and the seeds then run at once. `--seconds` sets how
long the faults last, and `--variant` takes `forgets outcomes` or `checks no base`. The
folder of `--out` gets the events, the requests, the errors and warnings of the pages, the
logs of the servers and the end state in `end.json`.

#### The client across a restore and an update

`checks.x86_64-linux.client-restore-chromium` and `client-restore-firefox` run the trial above with
another course of events, which [`restore.ts`](../client/trial/restore.ts) holds. RustFS runs too,
because `xotero restored` reads the bucket. The editors work all the time, and the proxy goes on with
its faults.

1. `pg_dump` makes a backup while the server runs. The edits go on. The program has added an item
   before it, and one device sets the title of that item right after it, on the version of the
   creation, and has the answer `applied` before anything else happens. No editor touches the item.
2. One device goes offline and its outbox fills. A second proxy keeps back answers of the
   server to the other two: to edits, to a request for changes, and with the text of a note above
   64 KiB. The program then adds an item itself, so the device has a change to ask for.
3. The browser of the offline device is killed right after it reported an edit as saved, and the
   server is killed.
4. `pg_restore` loads the backup into an empty database, `xotero restored` runs, and the server
   starts.
5. The user of each device logs in again. The answers that were kept back arrive.
6. The server asks for a newer client. The second proxy plays this part and answers `426` to the protocol
   number of the client. The edits go on until every device says that it is too old and has a full
   outbox.
7. The next build opens. It has protocol number 2 and the schema of `next.ts`. On two devices it opens
   beside a tab of the older build, which has to give the database up and then stores nothing. On the third
   device the browser is killed up to three times during the migration, and at least one kill has to come before its
   commit.

The seed decides the rest. With an even seed the restored server asks for the newer client at once, so
the update and the new epoch meet in one start. The answers arrive while the server is away, at a
device whose `state` says that the client is too old, or after the device has asked in the new epoch.
With each third seed the step also drops the copies.

`check.ts` gets the log of the old history from the server. It decides for each saved edit as in the trial above, or finds that the
server acknowledged it after the backup. Such an edit has to be in the lost part of the log, and its device
has to have sent it again and have the decision of the restored server, so a change that the backup lacks is
on the server again after the devices log in. Only two such edits may stay `applied` in the old epoch: one
whose place a later edit of the device took, which names it as its base, writes the same cell and went
again for both, and an `attachment.set_file`, whose file goes again with the
[repair of files after a restore](DESIGN.md#files) and not yet. The decision of the restored server may
be a refusal, because another device can have changed the cell. The title of step 1 cannot meet one, so
its value has to be on the server at the end: its answer `applied` came on the wire in the old epoch, its
outcome is in the lost part of the log, its device holds it as an edit that went again, and the cell of
the server that the lost part of the log names for it has its version and the same value. At the end the
copies equal the server. The
program prints how many edits were applied, were lost with the backup, were sent in both epochs, were
decided again and were applied again.

The editors attach files too, and `check.ts` decides for each file in the same way. A file is
lost with the backup only if the lost part of the log has the write of this file to this
attachment, and the device that chose the file has its edit as `applied` in the old epoch. The
log also has a row for each text of a file that the server stored. The search may miss the word
of an attached file only if the text is in the lost part of the log and not in the kept part,
the edit of the file is `applied` in the old epoch, and no device still has the text to send. The
trial waits for a missing word only while a device has a text to send. It asks the page of each device
for the files that the device still keeps for the server. The program prints both numbers. RustFS keeps
its objects during the restore, and its proxy makes no faults.

`client-restore-variants` proves that the trial can fail. It puts the old epoch back after
`xotero restored`, and the trial has to find copies that differ from the server. A device that then
asks for changes after the head of the server stops the library. It sends nothing more for that
library until a new epoch, so its files never arrive. The trial stops this wait in two cases. Both
need two minutes in which nothing was sent but answered questions for the libraries and the groups
and the marks that the server writes in the bucket. In the first case the head of the library is
below a number that the server gave out in the present epoch. In the second no request is open, and
each device has stopped the library or has no edit and no file left to send. The same two cases end
the wait in every run of `run.ts`.

Two minutes is the longest that a client with nothing to send waits before it acts again.
`limits.ts` takes it from the constants of the client: the time between two lists of the libraries,
the longest pause of a request after a miss, the pause after a round of sync that failed, and twice
the pause of a refresh that failed, because a refresh waits up to twice its pause. The pauses of a
file and of an edit with an early clock reach an hour, but they only run while a device has a file
or an edit to send.

These cases are not covered:

- a bucket that was restored too, or that lost objects
- the delivery of an update by a service worker, which the
  [trial of the page](#the-page-and-its-updates-in-a-browser) plays
- two restores in a row, which only the schedules in Node play

The checks play the seeds 2 and 3. To play another one, enter the environment of a check in the root
of the repository, which has the browsers, PostgreSQL, RustFS and the server:

```sh
nix develop .#checks.x86_64-linux.client-restore-firefox
cd client
npm ci
node trial/run.ts --scenario=restore --browser=firefox --seed=7 --out=/tmp/trial
```

#### Accounts and sessions in a browser

`checks.x86_64-linux.client-accounts-chromium` and `client-accounts-firefox` run
[`accounts.ts`](../client/trial/accounts.ts) against the same servers, without faults in the
network. The page of the client comes over HTTPS from an origin in `XOTERO_UI_ORIGINS`, with a
certificate that the trial makes. Each scenario has accounts and a browser profile of its own:

- **A login.** A user types a wrong password, goes back, and then signs in on the login page of the
  server. The verifier and the code are gone afterwards. A code with a foreign state is refused.
- **An ended session, an order to delete the copy, lost access to a group.** Two tabs
  share an edit that was not sent and a file that is not attached. The account page of
  a second session gives the order, also after the session has ended. The trial restarts the browser
  offline, signs in again and waits for the edit and the file at the server.
- **A sign-out.** Both tabs came from a login of their own. The question counts the texts that the
  other tab says it could not save, as soon as that tab has answered. A text that comes after the
  question makes the sign-out ask again. A tab that does not answer is named after 2 seconds. An edit in the other
  tab comes between the question and the answer. No session of the device is open at the server
  afterwards.
- **A text that comes late in a sign-out.** Two tabs share the copy and a third one is without the box. A
  text that comes right after the answer of a tab makes the question come again, and so does a text in the
  place of one that was accepted. A third tab gets a text after its answer. The build of the trial has a lock
  that holds the decision until another tab has asked and heard of that text. The third tab stays signed in,
  and the tab that signed out hears that one tab stayed.
- **A sign-out and an order that are killed.** The browser gets `SIGKILL` once while the server
  has not answered the logout, and then at random moments. The next start has to find the account whole or
  gone, and a second account on the device untouched.
- **A quiet copy that is killed.** Only Firefox plays it, for
  [a bug of Firefox](UPSTREAM.md#files-that-firefox-does-not-open-after-a-kill). The browser is
  closed once after the login, because the bug does not show in the first run of a new profile. Then
  the client is open with an edit that was not sent, nothing happens for 150 seconds, and the browser
  gets `SIGKILL`. The next start has to open the copy, and the edit has to reach the server. Two
  preferences shorten the 5 minutes of Firefox to 80 seconds.
- **Without the box.** The storage of the browser stays empty, the tab warns before it closes
  with unsaved work, and a sign-out asks about the work and the texts of a second tab, as in "A
  sign-out". Firefox plays it in a private window too, which has no file system for a page.
- **Two accounts on one device.** The first session ends with a change of the password. The session
  of the second account does not send the edit of the first.
- **A disabled account.** An administrator disables it while a tab with a copy and a tab without the
  box are open. The first loses its copy, the second learns that its session has ended. Then the
  account is disabled and enabled again while the device is off, after the session of the device had
  ended and another login had followed. The next start deletes the copy, and the lost edit does not
  come back.

After a deletion the trial lists the storage of the browser. It then closes the browser and
looks for the words of the edit and of the file in every file of the profile.

The trial counts where each kill fell. A run does not have to hit every moment. Not covered are
Safari, phones and the time that a deletion of many gigabytes takes.

To run it by hand, set the variables of the trial above and add `openssl` to `PATH`:

```sh
node trial/accounts.ts --browser=firefox --kills=20 --only="a sign-out"
```

#### The page and its updates in a browser

`checks.x86_64-linux.client-frame-chromium` and `client-frame-firefox` run
[`frame.ts`](../client/trial/frame.ts) against the same servers. The trial opens the client at
an address and uses its buttons. [`site.ts`](../client/trial/site.ts) is the static server. It
sends the headers of `client/headers.json`, and it can switch to another build. The first
scenario runs the package `xotero-client`. The others need edits at chosen moments. They run
builds in which [`test-screen.tsx`](../client/trial/test-screen.tsx) takes the place of the
library.

- **A start offline.** The sign-in may need at most 160,000 bytes with gzip. It needs about 127,500.
  `src/imports.test.ts` fails when the first script holds a
  [part that loads later](DESIGN.md#parts-that-load-later), the library or the reader. The sign-in asks for no script of the
  screen of a library, and the library asks for it. Then the browser gets `SIGKILL`, and both servers
  stop. The next start shows the list of the library and asks nobody. Then the address of the API changes without a new build, and
  answers for `/config.json` without a policy or without JSON change nothing.
- **Scripts in a note.** Five notes hold an inline script, an event handler, a `javascript:`
  address, a script from the origin of the bucket and a frame. The screen puts them into the
  page as HTML. Without the policy all five run. With the policy but without trusted types none
  runs. With the policy as it is the browser refuses all five texts, also offline.
- **What the headers forbid.** A page tries a frame, a plugin, a form, another base address,
  `eval`, an inline style, a worker from a `blob:` address, and an image, a sound and a request to
  a foreign origin. The browser names the directive that refuses each. A foreign page can neither
  frame the client nor hold its window. The browser runs no script that comes as plain text, and
  no request names the page that sent it.
- **An update that is killed.** Two tabs fill the outbox. The next build has the schema of
  `client/test/migrations/next.ts`. The browser gets `SIGKILL` during the migration, up to three
  times. Then it starts offline, and later every edit arrives once.
- **An update waits for its tabs.** The first build of this scenario waits 3 seconds for a list
  and not 3 minutes. Its page stores the client while the first page of the changes is held, and
  still says that the device cannot start offline yet. The
  update waits for a save without an answer, for the user while a
  tab is visible, and for a tab that objects. That tab cannot write once the newer one has the
  database, and it still loads its own files. The files of older builds are gone.
- **An update of the worker alone, an update on a full disk.** The first brings the build that the
  page has, and the page finds the next one. The second runs in Chromium only, because the trial
  can set the space of a site there. The outbox survives it.
- **An update beside requests to the server, an update beside an answer that never comes.** In the
  first, a worker of the page asks the API every 2 ms from the click on. In the second, the server does not answer
  the worker for `/config.json`, and the update comes all the same. Then it does not answer for a file
  of another build, and the page says that the update has not started.
- **A first install that is cut, a first install that finds another build.** A file is missing
  while the service worker installs. The page installs it later and starts offline, or offers the
  new build after a `426`.
- **A first install that the server refuses for a while.** The server answers `404` for one file of
  the build during three installs. Each new try asks for no other file of the build. Once the
  server has the file, the device starts offline without a reload before it.
- **An older page.** Files of two builds are not an update. A page of the older build that opens
  later does not take the database.
- **A build that does not start.** The next one replaces it without a click.
- **A client that is too old.** The server answers `426`, and the client finds the update.
- **Without the box, the end of a session and of a copy, two accounts.** The notices, a login
  while the server is away, the dialogs of a sign-out, partly by keyboard, and the choice of an
  account. The storage stays empty without the box.
- **A stored copy that stays.** A tab without the box signs out beside a tab with a copy. The dialog and
  the page after it name the copy, which keeps its session.
- **A file that is being stored.** The build of this scenario stores a file only when the trial tells
  it. The dialogs of the tab that stores it and of another tab name the file. It is stored while
  the question is open, and the sign-out does not ask again.
- **A device that is not ready.** The line about the start offline is there while the first page of the
  changes is held, and goes away with it. The library is empty, and the list says so at the moment
  when the page calls `register()`. The scenario of the first install that is cut looks for the
  line too.
- **The first list comes first.** The library has three entries, and the first page of the changes
  is held for 3 seconds. The browser has no registration then, and nobody asked the site for
  `sw.js`. The trial notes what the list shows at the moment when the page calls `register()`: at
  least one row. The line about the start offline goes away.
- **A first visit that is too old, whose session ends, that gets no library.** In each, the first
  page of the changes is held on a device without a worker. The first then gets `426` from a
  server whose site has the next build, the second meets a session that the account page ended,
  and the third gets `404`. No list comes, and the page registers the worker within 25 seconds.
  The first page offers the update and loads the next build.
- **The worker of another tab.** The library of the user is held, and a second tab opens a group
  that is loaded, so the second tab stores the client. The first tab registers the worker when its
  own list comes, finds it active, and takes the line about the start offline away.
- **A library screen that does not load.** After the sign-in the static server answers `404` for
  the script of the screen of a library and has another build at `/`. The page says that the server
  has a newer version, and "Reload" opens the stored account. Now `/` has the build of the page.
  The page says that the part did not load, and "Try again" shows the list.
- **What the screens say.** A site without `/config.json`, a window that cannot store a copy, a
  copy that the browser may delete, a change that the server refused, and a database that does not open. The last page still takes an
  update.
- **A file.** The text of a Korean PDF without its font reaches the server under the policy.
- **A start offline with many items.** It prints the time to the first list.

The trial names each control by its role and its name. It sets `navigator.onLine` itself,
because Chromium calls itself offline in the sandbox of Nix. It fails when a page logs an error
that the scenario does not expect. Not covered are Safari, phones, a full disk during an update
in Firefox, a kill in the moment in which a new worker takes over, and a screen reader.

To run it by hand, set the variables of the trials above and add `openssl` to `PATH`:

```sh
node trial/frame.ts --browser=firefox --only="an older page" --pictures=/tmp/pictures
node trial/frame.ts --browser=firefox --only="many items" --items=10000 --starts=10
```

`--pictures` writes a screenshot of each screen in both themes, 1,440 and 1,024 pixels wide.

#### The library in a browser

`checks.x86_64-linux.client-library-chromium-1` to `-3` and `client-library-firefox-1` to `-3` run
[`library.ts`](../client/trial/library.ts) against xotero, PostgreSQL and RustFS, with the package
`xotero-client`. Each check of a browser plays a third of the scenarios, so that no check takes
much longer than the others. The trial does what a user does, by the names of the controls.
It shares `devices.ts` with the trials of the [lookups](#identifiers-files-and-export-in-a-browser),
the [notes](#notes-in-a-browser) and the [groups](#groups-and-roles-in-a-browser). A program that
writes through the API makes what a scenario starts with. A scenario that waits for the screen to
show what a program or another device wrote takes the tab offline and online once the write is at
the server (`askLibraries` in [`stage.ts`](../client/trial/stage.ts)). The client then asks for
its libraries at once, not 30 seconds after the last list. The trials of the reader, the notes,
the groups, the accounts and the frame do the same. "A long list" and the scenarios under a minute
still wait for that list.

- **The scope, online and offline.** One device creates, changes, sorts into collections, tags,
  relates, deletes, restores and deletes permanently, and adds files and a link. It does the
  same work once with a connection and once without. Afterwards a second device loads the library,
  and the trial compares each list and each entry of the two. It reads an entry when no part of it
  has `aria-busy`. The second device downloads a file, keeps it, opens it without a connection and
  lets it go.
- **By keyboard alone.** The keys create items, a creator, collections, a tag, a relation, a web
  address and a file. They change the type, move a collection, colour a tag, sort and search, also in
  files. They select a range and rows that are apart. They download a file and keep it offline. They
  delete, restore and delete permanently. When the part of the collections goes away with the
  focus, Page Up still scrolls the entry. A timer in the page notes each time at which nothing had
  the focus for 200 ms, and the list of these times has to be empty. Dragging needs a mouse.
- **The bar of the list.** "Move to the trash" and "Restore" are icons with a name and a `title`.
  They are disabled without a selection, the keyboard reaches them, and their focus shows. "Delete
  permanently" is a word, and the menu of a row has words only.
- **Hostile values.** Titles, tags, names and addresses hold HTML, scripts, 5,000 letters without a
  space, and characters that turn a text round. Nothing runs, no part of the page gets wider than
  its place, and only `http` and `https` become links.
- **The text of files.** A search finds a word of a PDF. A search without a result, a refused one, a
  slow one, one that is too long and one without a connection each say something different. The
  trial answers `403` and `503` in place of the server. After a `503` for "water" the user opens the
  PDF of the paper that the words match in its title; the address leaves the search, and a reload
  once the server answers opens the PDF and selects the paper. A search in files from the trash
  selects the paper and opens its PDF. Back keeps the paper selected among the results, Forward opens
  the PDF again, and the address names the words. A reload opens the reader and the results again,
  puts the words into the search field and says nothing is gone. A reload whose search gets `503`
  keeps the address, and "Search in files" then opens the PDF again. "Back to the list" leads to the
  trash without the paper. A word typed after a search in files leaves it and its address. In All
  entries a reload of the PDF found by "estuary" whose search gets `503` and a field that the user
  then empties open no file and select nothing, and the address is that of All entries. A link with
  the words "water", the paper and its PDF whose search gets `503` and a click on the paper, which the
  words match in its title, open no file either; the address names the paper alone.
- **A word of every part.** The search field finds a book by its publisher and place, its abstract,
  a creator, a number, a tag and by a word of each other field. It finds the book by a word of the
  note below it, which stands after a thousand letters and across markup, by the title of a link
  below it, and by words that are spread over the three. It finds the book by a letter that the note
  writes as a character reference and by two cells of a table. A note alone is found by a late word.
  The type of an item, the address of a file, the markup of a note, the name of a reference, the
  content of a `style` element and two cells read as one word find nothing. A field is found as soon
  as it is typed. A file that the user adds offline and gives another title is found by that title
  and by its name, and words of the book, its note and the name of that file find the book together,
  both while the file waits and after the sync. When the note goes into the trash on the server, its
  word finds the note in the trash and no longer the book.
- **A library to read, and one without files.** The first has no control and no key that edits, and
  shows all of 250 creators. A note in it is shown without the editor. The second offers no way to
  add a file. The trial then takes the right to read files out of the answer of the server, because
  no session lacks it. The page offers no download and no search in files.
- **Two people at one field.** The change of the second one is kept, and the field says so. A text
  that is too long stays in its field with the reason, and the tab objects to being closed, also
  from the place for the changes to decide.
- **A long list.** 300 items, of which only those near the window are drawn. The list follows the
  scroll, the keys and a row that moves. Keys that come at once, or while another place opens, have
  the effect that they have one by one. The trash holds 5,001 notes, which is one too many for one
  permanent deletion.
- **A late deletion.** An entry selected in the trash that the other device restores leaves the
  trash without a selection, says so, and leaves nothing to delete. One device deletes an item
  permanently without a connection, and the other one restores it first. The item and the bytes of its file stay on both, and the first device asks
  about one refused deletion. Then two items with a file each go in one deletion, in two orders. In
  the first order the other device changes the title of one item and the title of the file of the
  other item, without a connection, and the deletion reaches the server before these changes. That
  device then asks about two changes of entries that are gone, and neither device has the items. In
  the second order the two changes reach the server first. The device that deleted then asks about
  two refused deletions, and both devices keep the two items in the trash with their files. The
  trial reads the cells and the file rows of the server in both orders.
- **A deletion in parts.** An item with 1,112 annotations has more cells than one command may delete.
  The dialog says that a part can remain, and the server has nothing of the item in the end. The
  dialog of an item with one file does not say it.
- **A full item.** An item has 9,999 cells, one less than a record may hold, and was never in the
  trash. The user adds a tag, and then relates the item from another item with a higher ID. Each
  entry shows its change as not taken, without the tag and without the relation, also the other
  item, which does not hold the cell of the relation. "Decide" there opens the place for the changes
  to decide, which names the limit for both. Before that the user moves the other item to the trash,
  where it still shows the change and "Decide". After the user dismissed them the other item shows
  nothing of the relation, in the trash and after its restore. The user then removes the tag that is
  set and puts the item into the trash, which is its cell 10,000, and deletes it permanently. The
  server has nothing of the item but its tombstone.
- **Quick hands.** Two clicks at once on each button that removes something, and two types at once,
  leave no change to decide. The key Delete leaves an entry alone that the search has hidden.
- **The parts of an entry.** An article with a long abstract and an address has a link, a tag and a
  related book. Enter on its row puts the focus on "Top" in the bar of its parts, which says "Files
  and notes 1", "Tags 1" and "Related 1", and Tab leads from there through each part to the type and
  Shift+Tab back to "Top". Enter on each part shows its heading in the entry and puts the focus
  there, and Tab then reaches the first control of the part. A click on "Top" scrolls the entry to
  its start and puts the focus on the type. The trial does this in a window of 1280 by 800 and in
  one of 480 by 720. Then a second device moves the book to the trash, and the open entry says
  "Related 0" and lists no item. The second device moves the article to the trash too. In the trash
  its bar names no related item, and Enter on "Top" from the end of the entry puts the focus on the
  type, which is in view, and not on the link of the address. In a window of 480 by 160 that is
  scrolled until the bar is at its lower edge, a click on "Top" brings the type into view and puts
  the focus on it. When the second device restores the book, the entry that stays open says "Related 1" and
  lists it again. A second article in the trash, with a long abstract and no file, tag, relation or
  address, has no bar and no control: Enter on its row puts the focus on the entry, and Page Down
  shows more of it in a window of 480 by 720.
- **The keys of a field.** Enter begins a line in the abstract and in Extra, and Shift+Enter
  saves them. Shift+Enter begins a line in Rights, and Enter saves it and the title. A name that is
  typed into the dialog that renames a collection replaces the old name.
- **Keys while a new item is made.** A tab holds its saves back. The user chooses a type in "New"
  and types letters, a space and Enter. When the save goes on, the library has one new entry,
  "Untitled", and no menu and no dialog was opened. The keys came after the choice, so the new entry
  is not selected ([the library](DESIGN.md#the-library) says why), and the trial selects it. Then
  "Move to the trash" of the menu of the list waits for its save. Enter opens the entry from the
  list and puts the focus on "Top" in the bar of its parts, and Tab leaves the list.
- **A file in the reader.** A click and a key open a PDF from the entry of its item, and a file of
  another type offers only the download. The mouse makes a highlight, and keys make an underline
  and delete it. Each time the reader closes, the focus is on the button that opened it. A second
  device shows both marks. Its reader is open when the first device puts the file into the trash.
  The reader closes by itself, the address leaves the file out, the page says so, and the focus goes
  to the list. The first device deletes the item permanently. Afterwards
  neither device has an entry in the library or in the trash, and none has a change to decide. Then
  the second device searches in files from the trash and opens a PDF without an item, and the first
  device puts it into the trash: the reader closes, the results are empty, the address keeps only the
  trash and the words, the page says the entry is gone, and a reload shows the same.
- **The place in the address.** The user opens a collection below another, selects an entry and opens
  its PDF. A reload shows the same library, collection, entry, reader and open collections. Back closes
  the reader, the user selects another entry, and Forward opens the reader again; closing it selects
  the entry it was opened for and leaves no step of its own: Back leads to All entries and Forward to
  the entry. In a group Back goes to the place before its collection, then to the entry in My library.
  A click on My library returns there. Without a server and a connection the address of the trash and
  that of the entry each open offline. Another device puts the selected entry into the trash, and the
  page shows the collection without it, says what was gone and leaves the entry out of the address
  before any other step; the address of the entry then does the same. The trash address of the entry
  selects it until another device takes it out of the trash, and then the trash says so, with nothing
  selected and nothing beside the list, before any other step and after the next one. Another
  device puts the collection with a selected entry into the trash, and the page shows All entries and
  says so; when the collection comes back, the collection, the entry and the address come back and
  the notice goes. After words typed in All entries a second return of the collection leaves All
  entries and the words. Another device puts the shown collection into the trash, and the page shows
  All entries and says so before any other step. From All entries the user opens the collection again
  and selects the entry, another device puts the collection into the trash, and browser Back goes
  to the step of All entries before it, which has the same address. The notice goes, and when the
  collection comes back the page stays in All entries with nothing selected. An address of a
  library that the account does not have shows My library and says so.
- **Back past a selection and a draft.** Ctrl+A in a collection selects both entries; Back to a
  collection without entries selects nothing and the button "Move to the trash" is off. Back from a
  group with typed identifiers asks first and keeps the group; after "Go back", and after a second
  Back over the question, the dialog still has the text, and "Discard it" at the next Back closes it
  without a move. Forward from My library asks the same. Back from a typed collection name asks first:
  "Go back" keeps the dialog, "Discard it" closes it and keeps the group, the next Back moves, and the
  group has no new collection.
- **The place of each account.** A second account in the same group and the same tab opens the group at
  its first place, with the tree closed, after the first account opened a collection there and selected
  an entry. Then "Switch account" with a field that is not saved, and the question of the browser
  answered with Stay, keep the entry and its address. This comes last, because under Playwright Firefox
  does not reload a page again after Stay.
- **A place after a sign-out.** A tab without the box goes to the trash. Its sign-out and the choice
  of the stored account in the same tab, and on another device a reload, open the stored account at
  All entries with the plain address, and Back does not go to the trash of the account before.
- **A link to a group joined elsewhere.** The device last listed only My library. A link to the group
  opens the group once the server lists it, keeps its address, and says nothing is gone. The owner then
  removes the user, the tab shows that the group is lost and closes, and the owner adds the user again.
  A link to the group in a new tab waits for the server again, though the device keeps the group as
  lost, and opens it.
- **A link to a collection made elsewhere.** A remembered device is closed, and the program makes a
  collection. Its link on that device, while the trial holds the answer of the changes, keeps the
  address and says nothing is gone. Once the changes come, the collection opens. The second device
  then makes a paper with a PDF, and the link to that PDF waits on the first device in the same way
  and opens the reader once the changes come. That tab then stays open while the first device goes
  offline and the second makes another paper with a PDF. Its link in a second tab of the offline
  device keeps the address and says nothing is gone, though the copy is current against the list
  that the first tab had, and it opens the reader once the device is online again.
- **What Back leaves to act on.** A menu of a row in a second collection is open when Back leads to an
  entry of the first. The menu closes, and the entry of the second collection stays out of the trash.
  A search for "Beta" in the second collection, then Back, shows the first collection with an empty
  search field and Alpha, the entry of the address, selected. A Ctrl-click on Beta One and "Move to
  the trash" put into the trash only the two entries that the list showed selected, and their restore
  from the trash says nothing is gone. An entry removed from the first collection, and then its address, selects nothing, says so
  and leaves the entry out of the address. Back with "Add a link" open below the entry of the second
  collection closes the form and keeps that entry and its address. With a typed web address Back asks
  first, and after "Go back" the link that is added belongs to that entry at the server. Back with
  "Add to collection" open closes the picker the same way, and the entry that it adds afterwards to a
  third collection is the one it was opened for. "Show" of a related item from the first collection,
  which does not hold it, leads to All entries
  with that item. Back and Forward go through its PDF, the item and the entry that it was shown from,
  and a reload opens the PDF again and says nothing is gone.
- **A click beside a menu.** The menu of a row is open. A click on another row or on the head of the
  list closes it, and so does a click on the collection or on the tag that a menu belongs to. A
  right click on another row or collection leaves one menu, and its choice acts on that row or
  collection. The button "New" closes its menu at the second click. After Escape and after a choice
  the focus is where it was before the menu opened, for a menu that the mouse opened and for one
  that Shift+F10 or the menu key opened. A choice by keys in such a menu acts on the row or
  collection that the menu belongs to.
- **A double click on an entry.** A double click and the key Enter open the PDF of an item in the
  reader, although another PDF of the item is in the trash. A double click opens a PDF without an
  item. When the reader closes, the focus is on the list. Nothing opens with Control or Shift, on
  the head, by Enter with two selected rows, or by a double click on one of two selected rows. The
  key Tab leads from the list into the entry. A note gets the focus in its editor, and what the
  user types there reaches the server. An item without a PDF, or with every PDF in the trash, gets
  the focus in its entry, on "Top" in the bar of its parts. In the trash a note and an item get the
  focus on the entry itself. An item in the trash without files, tags and related items, which
  therefore has no bar, and that shows a refused change of its creators gets the focus in a name,
  because the menu of the role before it is disabled.
- **A late answer after a double click.** The page sends a request of one kind only when the
  scenario lets it go (`mayHold`): a save, the bytes of a file, the ids or the place of a row, or
  the question about one record. While the item has no answer, its row is selected with another and
  alone again, and nothing opens when the answer comes. While a file below the item has no answer,
  the key Tab ends the double click, and so does a double click on another PDF. That PDF stays in
  the reader. A highlight is saved below it, and the PDF of the first double click has none. When
  nothing else happens, the answer of the item opens its PDF, and the answer of a note puts the
  focus into its editor, where the typed words reach the server. Enter and then Control with an
  arrow, while a file below the item has no answer, open nothing.
- **A text that comes after a double click.** A note of more than 64 KiB comes from the server
  without its text, and the question for the text waits. A double click on the note shows that the
  text is on its way. When the text comes, the focus is in its editor, and what the user types there
  reaches the server.
- **A click after a key that waits.** The list has more rows than it draws, and the questions
  about the ids of its rows wait. The keys End and Enter open the last row when the ids arrive.
  The keys End and Enter are pressed, then the mouse on another row. When the ids arrive, a click
  has opened nothing and its row alone is selected, and a double click has opened the PDF of its
  row, also when the place of the row waits after the keys end.
- **A key that waits for its row.** Two rows are selected, and new words take one of them out
  while the ids or the place of a row wait. Enter meanwhile opens nothing. A click on a note and
  Enter put the focus into that note, and the note stays selected when the answer comes. Words that
  are typed further take out the rest. Enter while a click with Shift waits for its ids does not
  open the PDF of the row of the click, with two rows selected and with another row alone. An item
  leaves its collection while it is selected, and Enter opens nothing, although the list names the
  next row as active. Another tab takes it out of the collection after Enter or a double click,
  while its PDF and then the place of its row wait, and nothing opens when the PDF or the place
  answers, or when the other tab puts the item back. Nothing opens either when the place answers
  before the PDF, also after the other tab puts the item back and renames it, or puts it back
  before the PDF answers. At the end the item leaves the collection by the button of the pane, and
  "Open Rivers.pdf" of the pane opens no reader: the page shows the collection without an entry and
  says that the list does not hold it, and a reload shows the same.
- **A row that moves while its file waits.** The list has more rows than it draws, and a file
  below the item waits after a double click. The PDF opens after the list was scrolled to its end,
  and after another tab renamed the item so that its row went to the end. Words typed before the
  double click whose order comes after it keep the row, and the PDF opens, also when the place of
  the row in that order answers after the PDF. Words whose order takes the row out open nothing,
  also while the place of the row waits.
- **A click after a save that waits.** A save or the bytes of a file wait. A note below an item is
  saved after a double click on another row, and the PDF of that row opens. It is saved after a
  click into its item, and the item stays beside the list. A file from the toolbar is stored after
  a double click, and that PDF opens. A new item, a new note and a new link are saved after a
  click on another row, and that row stays selected.
- **A click after the sidebar waits.** A new collection is saved after its dialog was given up and
  a row was clicked, and the list stays where it is. The name of a collection answers after a
  double click, and the reader stays open instead of the dialog that renames. A collection goes to
  the trash, after its question, while a double click on a note comes, and the focus stays in the
  editor.
- **A change of place.** Words in the search and a chosen tag go when the user picks a collection,
  "Unfiled", "All entries" or the trash, and stay when the user picks the place that the list shows.
  There each of the two hides a row of its own, so the list shows when either goes. A collection
  that closes over the chosen one inside it becomes the place of the list, and words typed there go
  with Back to the collection before. A click on that collection with an entry selected there
  selects nothing, and Back then leaves the collection.
- **Delete in a collection.** The key Delete asks there, Escape keeps the item, and the answer takes
  one item and then two out of the collection only. The item stays in its other collection, and the
  trash stays empty. In "All entries" Delete moves an item to the trash without a question. A
  collection goes to the trash after a question, from the key and from its menu. The question
  counts the collection inside it and says that the items stay, and Escape keeps the collection.
- **A tag for several entries.** After Control+A in a list without an active row and a search, a
  drop tags only the row that the search shows. Two rows dropped on a tag get it. "Add a tag" with
  three selected rows gives the tag to all three, and Escape there takes a typed tag back and keeps
  the focus. A note among the rows gets no tag and the message says why, and a drop of rows that
  have the tag changes nothing. A tag for two notes is not kept, and the next selection gets
  nothing from it. A tag that is too long stays with its two entries and is not in the field of
  others. A tag whose first two letters are typed before another device adds the same tag to an
  item and removes it again, and the rest after, goes out with the version of the first key, and
  the server keeps the removal. A tag for an
  item and a note, typed while another tab takes that tag off the item, is refused by the device,
  and the message says so with the way to "Changes to decide". The commands that went out name each
  item and tag once. A second device shows the same tags.
- **A question that waits.** Another program takes an item out of a collection and files it back
  while the question to remove it is open, and the answer comes back as a conflict. One collection
  that moves out of the one that a question names and another that moves in make the question ask
  again, with the same count, before anything goes to the trash. A collection that is trashed and
  restored elsewhere while its question is open stays. The same move of two collections, after the
  answer while an edit before it waits and the user types a name in "New collection", leaves that
  dialog and its name as they are, trashes nothing and says so. Without another dialog the same move
  makes the question ask again when that edit ends. A collection that goes to the trash while the
  user moves to another one and types words leaves both. One that goes there while the user opens it
  and types words leaves for "All entries" without the words. A collection that is trashed and
  restored in a second tab of the device while it is offline makes the device refuse the answer, and
  the list stays in the collection with its words.
- **A row that leaves a selection.** Another device takes one of two selected rows out of the
  collection, and the selection loses it although the order stays. A drop then tags only the row
  that is left. Another device takes one of three selected rows out and files another one in, so
  the count and the places stay. The entry beside the list says two, and "Add a tag" tags those two.
  A row that is not picked then leaves and moves the active row up, and a tag typed meanwhile stays
  open in the field, and Escape sends nothing. One selected row that another device takes out and
  replaces stays in the entry beside the list, with the bar for it, and Delete in the list does
  nothing. While the list looks at the selection again, Control adds two rows to it. The trial waits
  for that look and checks the selected rows: the entry beside the list and the export still show
  the one row, and a drop and "Add to collection" act on the two rows only. The entry then says
  two, and "Add a tag" tags those two. The commands are read when the device has sent them.
  Another device takes one of two selected rows out, and a click with Control on the row that is
  left, and in a second round Control and Space, leave no row picked, no entry beside the list and
  no action in the bar. Three rows go to the trash while their edit waits and another device trashes
  one of them, so the count loses it first. The next row is selected when the edit is stored.
- **A question whose collection is hidden.** While the question to trash a collection is open,
  another device moves a collection into it and trashes the collection above it. The answer sends
  nothing and the message says so. When the collection above comes back, both collections come back
  with it.
- **A tag that is typed during its save.** The first edit of "Add a tag" waits. A second Enter and a
  new word during the wait give that word to no entry, and it stays in the field. Escape during
  another save leaves nothing open when the save ends. A tag that is typed after that, while
  another device has added and removed it on an item, goes out with the version of the removal and
  is taken. An Enter that waits behind another save goes out after a Backspace brings the field back
  to the words of the first save. A letter typed during a save, then a Backspace back to the saved
  word and more letters, keep the versions of that letter while another device adds and removes
  the longer tag, so the removal comes back as a conflict. A tag, a letter during its save, a
  removal of the tag on one item from elsewhere and Escape during the save of the longer tag leave
  the field empty, and leaving it sends the first tag no more. A tag that is too long, sent while
  another save waits and followed by one that is taken, comes back with its reason.
- **A deletion that reads once.** In "Unfiled" one of two selected rows goes into a collection
  elsewhere. Delete then waits for the look of the list, which answers with the one row. The other
  row comes back before the trash is stored, and only the one row goes to the trash.
- **A tag that reads once.** The first key of "Add a tag" for two entries waits for the look of
  the list. Its first answer comes, and another device takes the tag off one entry before anything
  else is answered. The first key sends the version from before the removal, which comes back as a
  conflict. A drop of the two entries on a tag waits with its edit made, and the same removal then
  comes: the drop sends nothing for the entry that had the tag. A drop on another tag waits after
  its one answer, before it looks at which entries have the tag, and the removal comes in that
  wait: the drop sends the version from before the removal for that entry, which comes back as a
  conflict. The server keeps every removal.
- **A filing that is refused.** A device is offline with two tabs. "Add to collection" is open in
  one for two entries while the other takes one of them out of the collection. The addition of
  that one is refused, and the message says that one item was added, that a change was not taken
  and that it waits under "Changes to decide". A drop of one entry on the collection, while the
  other tab takes it out between the answer of the drop and its look at the entry, says the same
  without a count. Both wait to be decided once the device is online.
- **The one picked row that is left.** One of two selected rows goes to the trash elsewhere. Enter
  then opens the PDF that is left, and after Close the other row comes back picked. A double click
  opens the PDF after the other row went again. Back from two picked rows, one of them left, to the
  trash picks nothing; Forward picks the row that was left, and the other row comes back without being
  picked. Enter on the row that is left opens its PDF, the other row comes back while it is open, and
  Close keeps both rows picked and leaves the entry out of the address.
- **The list after a click.** The list without an active row shows its focus. After a click on the
  head of a column the arrow keys move in the list. The wheel over the list closes the menu of a
  row. A click on the row of an item shows the item when the entry showed a note below it. A
  collection whose last collection inside moved away shows no twist.
- **Parts that were never opened.** A device that opened neither a note nor a PDF starts without a
  connection and opens both. After an update it does the same with the files of the next build. The
  device added the PDF itself, so it [keeps the file](DESIGN.md#files) without a press.
- **Files that a device does not keep.** The user unticks "Keep the files that I add on this
  device" and adds a second PDF. The trial counts the files in the origin private file system: the
  first PDF stays, and the second one leaves once the server has it and its text. After a start
  without a connection the first PDF opens, the reader says that the second one is not on the
  device, and the box is still unticked.
- **Added files on a full disk.** The device has a PDF that the user keeps offline and a file of 2 MB
  that was only added. The space of the site ends 400 KB above what it holds. A third file of 1 MB is
  stored, and the file of 2 MB is then only at the server. The user keeps the third file offline
  too. A fourth file of 2 MB is refused with "The disk is full", and both files that are kept offline
  stay. This runs in Chromium only.
- **Keys while a part loads.** The static server holds the scripts of the editor and the reader back.
  A new note has the focus and takes keys, and its text reaches the server although the user leaves it
  before the editor comes. In a second note the user clicks and types, in Chromium also with an input
  method. The editor then has the text at that place, with the focus, and nothing has moved. Three keys
  that came before the reader change the zoom twice and choose a tool. The second opening of a note loads
  nothing.
- **A part that does not load.** The static server answers `404` for both scripts, and later not at
  all. The page says which of the two it is and keeps the typed text. "Try again" opens the part.
- **A part of an older build.** The device has no files yet, and the static server changes to the
  next build. The page says that the server has a newer version, in the note and in the reader.
  "Reload" gets it.
- **Parts without the box.** A tab without a stored copy has both parts soon after its list. The user
  writes a note while the static server is away.
- **A press while the page changes.** The mouse goes down on a button while the mark for a copy that
  the browser may delete is not there yet, and stays down for 11 seconds. Meanwhile the item gets a
  file, and the mark is due. The page shows neither while the mouse is down, the click counts, and the
  page shows both afterwards. Then the item goes into a collection with a name of 220 letters, and the
  mouse goes down on the button again and stays down until 9 seconds after the confirmation came. The
  confirmation, which goes after 8 seconds by itself, is still there then, and it goes after the click.
- **A narrow window.** The window is 480, 721, 800 and 1,280 pixels wide and 800 high. At each width the
  page loads again, and the dialog of the device opens while the mark for the copy is not there yet. The
  trial then compares the place of each control of the page and of the dialog with its first place, at
  every frame that the browser draws, until three frames after the mark is there. No control moves,
  and a control that the page replaces has another of its kind in its place.
  Opened again, the dialog says that the browser may delete the copy. After a click on a row the title
  of the entry is in the window, and the row still is. The title has at least 40% of the list. The
  sidebar, the list and the entry are in the window, do not cover each other, and none is wider than
  its place. A name of 12 letters of a creator is whole, and a longer one has dots. A menu at the right
  edge and a dialog are in the window. Two collections whose names differ after 500 letters have the
  whole name as their `title` in the sidebar and above the list, without the character that turns the
  direction of the text. Two tags whose names differ after 200 letters have it in the sidebar and on
  their colour buttons. The `title` above the list of a search in files has the words without that
  character. In the reader the bar, the pages and the list of the annotations are in the window and
  neither hidden nor transparent, the list does not cover the pages, and each tool is in the window.
  Then the window is 160 pixels high, and the search finds a word while the list of the annotations is
  open. The pages keep at least 48 pixels, the list stays shown with at least 32, and the wheel over the
  bar brings the match into the window. With the search still open the contents of the file open, and
  the wheel over them brings the last line of the message that the file has no table of contents into
  the window, where a click reaches it.
  The sign-in page of the server is not wider than the window.

  Then the page shows at once what the promise of the layout names: a library of a group with all
  rights, the device is offline, the mark is there, a search in files has 30 results and the message
  that more files match, and `.content` has 17 pixels at its right edge for a scrollbar. The browsers of
  the trials draw no scrollbar there of their own, so the trial adds a style sheet that hides theirs and
  gives `.content` a transparent right border of 17 pixels. The window is 720 pixels high at each width.
  The list shows its head and a whole row that a click reaches, and no part of the list runs over its
  lower edge. One click on a result leaves at least 48 pixels below the first field of its entry. At 480
  pixels that result goes into the one collection of the group, whose name is eight words of 28
  letters. With the content at the top, the wheel moves the list by one row until the second result is
  under the pointer, and a click opens it while the confirmation is there. The title of the entry
  changes to that of the second result. The confirmation is one line with the whole name in its
  `title`, and 48 pixels are still left below the first field. Then the first result leaves the
  collection again. The wheel over the list reaches the last
  result, and a click opens it. Then the window is 160 pixels high at each width, where the layout
  promises only reach. The wheel over the content brings a whole row below the head to where a click
  reaches it, then the first field of its entry, and the wheel over the entry reaches its last control.
  At both heights the trial scrolls to each control of the page and finds it where a click reaches it,
  and no part that a user cannot scroll has moved for that. Each control that one of the eight windows
  shows is visible in every other one, neither hidden nor transparent. `--pictures` takes a picture of
  each step at each size, light and dark.
- **A text that is not saved.** A field and a tag that are too long are still there when the user
  comes back to their entry. A tag that is being added and a name in a dialog keep the tab open. What
  is typed while a tag is stored stays. The browser asks before it closes a tab with a half-typed
  field, and the device has the text then. A creator that was typed is there after the tab was hidden
  and got `SIGKILL`. A second tab holds a field that is too long and a date that the user has not
  left. The question of a sign-out in the first tab counts the long text, and the second tab saves the
  date for it. A name that is typed in the dialog for a new collection of the second tab counts as a
  second text, and a long text in a third tab as another. When the name is discarded and a new one typed
  after the question, the question comes again. After both tabs were closed, it says that everything is
  on the server. The dialog asks before it drops a name.
- **A text in a tab that slept through a sign-out.** Two tabs sleep, one of them without the box, and the
  question names two tabs that did not answer. The user presses "Sign out", cancels while the client waits for
  them, and is still signed in. Then the user signs out without them, and the server answers the logout after 6
  seconds. The sign-in names the tab without the box, which stayed signed in. When the other tab goes on, it
  keeps its page and its text and says why, and the sign-in names two tabs.
- **A name that is typed beside a late answer.** The user creates a collection, and the answer of the owner does
  not reach the page. The user discards the dialog and types a name into a new one, first in the same library and
  then in another one. When the answer comes, the new dialog and its name stay.
- **A note whose save has no answer.** The page of the second tab holds its saves back. The user types into a
  note before its editor is here and leaves it. The question of a sign-out in the first tab counts the
  paragraph. When the save goes, the paragraph reaches the server and the question counts nothing.
- **A paragraph that comes back beside another.** The user types a text into a note before its editor is here,
  leaves the note, comes back and types two letters. Then the save of the first text is refused, because it is
  too long. In Chromium an input method composes a letter at that moment, and the box changes only after it. The
  box then has both texts and the reason, the next key goes where the cursor was, and both are there after the
  user leaves the note once more. The same happens beside a cursor and beside a selection, each at the start and in
  the middle, beside a selection of everything, and beside one that the user then extends to the left.
- **A paragraph in a note with other parts.** The user types into a note with an HTML comment before its editor is
  here and leaves it. The paragraph is not saved, and it is there with the reason when the user comes back. It stays on
  the screen when the editor comes and the note asks about the comment. "Edit without these parts" puts it into the
  editor.
- **Typing while another tab signs out.** The mouse is down in an empty field of a dialog when another tab signs
  out. The dialog goes before the mouse is up, so nothing can be typed there any more.
- **A tag that is renamed.** One device renames a tag by its menu without a connection. The dialog asks
  before it drops the typed name, and hiding the tab saves nothing. The device shows the new name on every
  item with the colour of the old one, and says that four changes wait: one for each of three items and
  one for the colour. Meanwhile a second device takes the old tag off one item and puts it on again. When
  the connection is back, both devices show that item with the old tag alone and the others with the new
  one. The first has one change to decide, which names the item and both tags, and "Use my version"
  renames the tag on that item too. A chosen tag is renamed with F2 and stays chosen. A name that is too
  long stays in the dialog with the reason. The name of another tag, with spaces around it, merges nothing
  at the first press, and the dialog says what a second one does. After another name in between it says
  so again. The second press leaves one tag, and an item with both has it once. The question before a
  deletion names the number of items, and the tag is gone on both devices. Two names of the longest length
  that differ in the last letter stand whole in both questions, wrapped inside the dialog, also at 360
  pixels. In the end the user discards the name while a tag of 1,500 items is renamed, and types into the
  dialog for a new collection. The rename goes on, and its end leaves this dialog and its text alone. The
  trial looks for controls without a name in the menu, in the dialog and in the question.
- **A new name that is not taken.** One device renames a tag without a connection. A second device
  puts the new tag on the same item and takes it off again. When the connection is back, both devices
  show the item with the old tag. The one change to decide names both tags and what the server holds for
  each, and "Use my version" ends with the new tag alone on both devices. Then a tab merges a second tag
  of the item into the first one, and its page holds the save back while another tab takes the first one
  off. The device refuses the rename. The message counts no item and names the place of the change, the
  item keeps its tag, and the filter stays on it. Last, a tab opens the dialog for another tag and types
  a name, while the second device puts that name on an item and takes it off again. The tab gets both
  pages and then saves. The rename carries the version of the old tag from the opening and none for the
  new one, the server refuses it, and the item keeps the old tag.
- **A duplicate of an item.** The menu of a note and of two items has no "Duplicate", and the bar
  above the list keeps its actions. "Duplicate" in the menu of an item makes a new item with the
  fields, the creators, the tag and the related item of the original, without its collection and its
  note, and selects it with its title in edit. In a collection, Shift+F10 and "Duplicate" make one in
  that collection. Among the results of a search in files, "Duplicate" goes back to all entries and
  selects the duplicate, and from a search in files of Unfiled it goes back to Unfiled.
- **A copy without the box.** A tab without "Remember this device" holds an item and a PDF that the
  user adds. "Copy to library" of both says that this tab copies no files, and the group gets
  nothing. The item alone is copied into the group.
- **A copy of the rows that the list shows.** The group has a Gamma and a collection Shelf of its
  own under the ids of the personal ones. A drag of the group's Gamma, as the list of the group in
  another window would start it, passes over the personal Shelf and the tag ice, and a drag of the
  group's Shelf passes over the personal Box and the list of collections. None of them takes the
  drag or lights up. After the drops on the tag and on Box, Gamma has no tag ice and the personal
  Shelf stays at the top. The user then drags the personal Shelf under Box, and a drop of the
  group's Shelf on the list of collections leaves it there. A drop of the group's Gamma on the
  personal Shelf adds no Gamma to it. In Unfiled, Gamma with a PDF and Yew are picked, and another device files
  Gamma in a collection, so the list and the entry beside it show Yew alone. A drop on the group of
  the group's Gamma, as the list of the group in another tab would drag it, copies nothing, and the
  group keeps its own Gamma and no file. The menu of Yew offers "Duplicate", and its "Copy to
  library" adds Yew alone to the group's Gamma, without the PDF. A drag of Yew onto the group says
  that it was there already, and the group still holds only Gamma and Yew. Shift+F10 offers "Duplicate" too, which
  duplicates Yew and not Gamma.
- **A menu and a copy that wait for the list.** Alpha is selected in First, and Beta Two with its
  PDF in Second. The trial holds the question `chosen` of the tab about Beta Two. The menu of Beta
  Two waits for it, Back shows Alpha in First, and the answer then opens no menu. Then the trial
  holds `place` of Beta Two, and Shift+F10 waits for it. Back, and in a second round a click on Beta
  Two, come before the answer, and the answer opens no menu. The group gets nothing. A drag of Beta
  Two onto the group, and later "Copy" in the dialog of "Copy to library", each make the tab warn
  before it closes while their question is held. The drop brings Beta Two and its file, and the
  confirmed copy says that it was there already.

The trial looks for controls without a name at several places. Not covered are a screen reader,
phones, and a file that is dragged from the desktop, for which the trial makes the event itself.

To run it by hand, set the variables of the trials above and add `openssl` to `PATH`:

```sh
node trial/library.ts --browser=firefox --only="by keyboard" --pictures=/tmp/pictures
```

#### Identifiers, files and export in a browser

`checks.x86_64-linux.client-lookup-chromium` and `client-lookup-firefox` run
[`lookup.ts`](../client/trial/lookup.ts) in the same way, with two devices for each scenario. The
process for files is the real translation server, because a conversion and an export need no
network. [`translator.ts`](../client/trial/translator.ts) starts it on a Unix socket. It also has a
fake process for lookups, because the real one asks services on the internet. The trial starts
xotero three times: with both processes, without any, and with a wait of 2 seconds for a slot and 8
seconds for an answer.

- **By identifier.** Seven lines give two items, nothing, a refused answer and three texts that the
  server does not take. One of them is a DOI with a `#`, and one is longer than a request may be.
  Before the click the server gets no command and the list stays empty. The items are in the open
  collection afterwards, and the five other lines are still in the field. One item is edited without
  a connection, and a second device has all of it.
- **From a file.** 130 entries of RIS from a chosen file and one of BibTeX from a dropped one, with
  creators, tags, a note, a field that xotero lacks and the name of an attached file. The preview
  names both. The key Tab while the dialog adds 400 more leaves the last of them selected.
- **An export.** The library, a collection and the selection, in both formats. The trash and a note
  are not in the file. A selection without an item makes no file, and a change that was not sent is
  named. An entry that is too large by itself is named too.
- **A large export.** 620 items with equal titles become one BibTeX file with 620 different keys.
  The service is slow after the first of two parts, and one click asks only for the second. When the
  user changes the format instead, the file begins anew and has entries of the new format only.
- **What can go wrong.** Offline, no answer, no service, a busy one, a slow one and an ended session
  each show their own line, and the identifiers or the file stay, also after Escape and "Go back".
  Cancel with typed identifiers asks first, and the trial discards them. The trial counts the requests:
  none is sent offline or afterwards by itself, and a service that is missing is asked once and not
  for each line. The connection is lost after the first of three lines, its item is added, and the
  other two lines stay. A file that is too large, empty, no UTF-8 or no RIS or BibTeX is not sent,
  and neither are two files at once. A file that the service cannot read and one on which it fails
  have different lines, and only the second offers "Try again". The second is a BibTeX file with a
  damaged `@string`, and its line says that the file may be damaged or the service has a fault. The
  tab objects to being closed while a dialog holds work.
- **While it adds.** 5,000 entries are added and the dialog is cancelled. The add goes on, and at its
  end the selection and the focus are still in the field where the user went. Cancel while the dialog
  of identifiers adds says that the save may still go through, and after "Go back" a line that is
  typed during the add stays.
- **A full disk.** The space of the site ends in the middle of 3,000 entries. The dialog says how
  many are stored, and after there is room again "Add" stores the rest, none of them twice. Before
  that click the tab sends all its requests again, as it does while an answer is late. This runs
  in Chromium only, because Firefox lets no trial set the space of a site.
- **A library to read.** The right to add goes away while the dialog is open, and "Add" does
  nothing. A reader may export.
- **Hostile answers.** A title, a tag and a note with HTML and scripts, an address with
  `javascript:`, and names of 60,000 letters without a space. Nothing runs, nothing gets wider than
  its place, no link is made and no request leaves for another site, in the preview and after the
  sync on both devices.
- **The largest file.** 1.04 MB of short entries, 29,198 of them, reach the server whole.
- **By keyboard alone.** The keys add from identifiers and a file and export. The focus is never
  lost.

The trial looks for controls without a name in each dialog. Not covered are the services on the
internet, a screen reader, and a file that is dragged from the desktop, for which the trial makes
the event itself. To run it by hand, set `TRANSLATION_SERVER` to the program of the package
`translation-server` beside the variables of the library trial.

```sh
node trial/lookup.ts --browser=firefox --only=hostile --only="an export"
```

#### The PDF reader in a browser

`checks.x86_64-linux.client-reader-chromium` and `client-reader-firefox` run
[`reader.ts`](../client/trial/reader.ts) against the servers of the trials above, with the pinned
PDF.js. [`reader-screen.tsx`](../client/trial/reader-screen.tsx) takes the place of the library
and opens the reader. [`papers.ts`](../client/trial/papers.ts) makes the files. The
[trial of the library](#the-library-in-a-browser) opens the reader as a user does.

- **Each kind on each page.** The trial makes every kind of annotation on every page of
  `client/test/papers.ts`, once upright and once turned by 90 degrees. It starts the browser again
  and measures each mark at 50, 100 and 250 percent in all four rotations. It compares the
  mark with the coloured ink that PDF.js drew under it. The limit is 2.2 points, which is one and a half
  pixels at 50 percent.
- **A finger, the keyboard.** A finger marks, draws, scrolls and selects a word. Keys do everything
  except a drawing.
- **Keys before the pages and the rights.** The screen of the trial holds the file back, and then the
  answer that says what the user may do. Two keys that enlarge and one that chooses a tool come before
  the pages. "0" and the key of the text cursor come when the pages have the focus. Once the rights are
  there, the zoom fits the width and the cursor is on. So each key was done once, and the late keys after
  the early ones.
- **The mouse.** It moves and widens an area, selects a word and a line, copies them, and follows a link
  inside the file, a small page and a row of the list. A highlight that is too long is refused.
- **What a drag takes.** The file has the heads and feet after the columns, and the trial stores one
  highlight as the older client stored it, with an `order` at letter 12. A drag inside the picture
  selects nothing at 100 %: no box, no bar, and Ctrl+C leaves the clipboard alone. With a tool at
  35 % it marks nothing. One quick move from the far margin to the end of the caption copies the
  caption. A drag from the picture down to the caption and along it copies the caption from the letter
  under the place where it came down. A drag from the margin into the picture selects nothing. Three
  clicks on the last letter of the caption copy the caption. With the text cursor, a click in the
  margin beside a line and Shift with the right arrow copy the first letters of that line. The search
  counts one match of a phrase that runs from the last line of the columns into the head, shows it and
  copies it. A phrase that the file does not have in that order is not found and not shown. A
  highlight from the picture down to the first letter of the caption and along it has the caption as
  its text, one box on its line and an `order` at letter 0. The list has it before the older
  highlight, whose stored fields and drawn place do not change. Over the page break, one quick move
  between two white places selects nothing, and one from a white place of the first page to a word of
  the second copies from the foot that it crosses. A highlight from the last line of the first page to
  the first line of the second has what the file has between them, one box on each of its four lines,
  and an `order` at the place of its first letter in the file, as a highlight of that word has. A
  highlight that begins in the blank before a word has an `order` at that word. A drag on a page
  whose text cannot be read brings the notice about it.
- **Where the keys go.** In a file whose pages have the labels 1, 2, 1 and 2, Enter in the page number
  inside the third page leads to the top of that page, and a typed 2 leads to the second page. The
  typed number of the page that is shown leads to its top. After "Highlight" in the bar of a selection
  and after Escape in a comment the pages have the focus, and the comment is stored.
- **A comment.** A text that is too long stays in its field, and the reader asks before it closes. The
  notice about it comes above the next annotation while the mouse is down on that one, and the click still
  counts. A text
  that is typed slowly is stored without a click and is there after `SIGKILL`. A text that is typed
  for 5 seconds without a rest is stored too, and so is one in a tab that is hidden. A text that the
  user gives up does not come back.
- **Two devices.** They mark at once, then both without a connection. One deletes a mark while the
  other comments on it, and both comment on one mark. In the end they show the same, and the second
  comment is in the list as refused. So is a comment on a mark that is deleted permanently.
- **A selection of annotations.** Clicks with Shift and Control, the arrows, Space and Control+A select
  as in the list of entries. The control above the list, the key Delete in the list and the key
  Delete on the page move the selection to the trash, and the controls of the trash restore it and
  delete it permanently after a question that names the count. Each press is one edit, which the
  screen of the trial counts, and two presses at once are one edit too. After a press in the list
  the next annotation is selected and has the focus. The keyboard reaches "Move to the trash" and
  "Restore", and the focus shows on each. After the key Delete on the page the focus
  stays on the page and nothing is selected. The key Delete on the page sends nothing while
  the selection is in the trash. A selection of the trash ends when the trash closes. One device
  restores two annotations without a connection while a second device changes one of them. The
  server refuses that one, the first device keeps it as a change to decide, and the other one is
  restored on both.
- **A selection that changes by itself.** The screen of the trial holds an edit back, holds the rows
  of the list back, and lets an edit fail as a full disk does. Each part begins with a new file.
  - An annotation that goes to the trash and comes back by another edit is not selected again, and
    the control leaves it alone.
  - While an edit waits, the user selects another annotation and types in its comment. The focus
    stays there, and the key Delete deletes no annotation. When the user leaves that comment with
    Escape before the edit ends, the annotation stays selected and the pages keep the focus, so
    Delete on the page moves it. When the user leaves the comment and no field has the focus, the
    annotation stays selected, no other one takes the focus and Delete moves nothing. When the user
    goes to the field of the page number instead, the focus stays there and nothing is selected.
  - The user selects another annotation while Delete on the page waits, and it stays selected.
  - After Delete in the list the next annotation is selected on another page, and Space shows it.
  - The user selects annotations 3 to 39 of 40 with Shift, and annotation 2 comes back above them
    from the trash. Shift and ArrowDown extend the range from annotation 3, and Delete leaves
    annotation 2 in the list.
  - The user selects annotation 40 of 40 alone and moves it to the trash with Delete on the page.
    Tab takes the focus to annotation 1, and annotation 40 comes back from the trash. Shift and
    ArrowDown select annotation 1 alone, and Delete moves only it.
  - The user selects annotations 1 and 2 of 40 with Shift and moves the focus to annotation 40 with
    Control+End. Another device moves annotation 1 to the trash, and Control+Home moves the focus to
    annotation 2. Shift and ArrowDown select annotations 2 and 3, and Delete moves only them.
  - While the rows of the list and an edit wait, another device moves the annotation after the
    selected one to the open trash. When the edit ends, the list selects the next annotation that
    is still in the list, and a second Delete moves it.
  - The comment of a note that the user makes with the tool takes the focus once, and not again
    when the list changes after the user left the field. After a removal the next key goes into the
    field of the page number. When the row of a new note comes late and the user went to that field
    meanwhile, the focus stays there. When the user pressed Escape meanwhile, the note is not
    selected, and a later click on its mark leaves the focus on the page.
  - A question about one annotation of the trash closes when somebody changes that annotation. While
    the restore of that annotation is stored and the list does not show it yet, no other annotation
    is selected. The question closes when the list shows the restore, and nothing is deleted.
  - With the list hidden, a second key Delete on the page moves nothing, also when the user hid the
    list while the edit waited.
  - In a list of 40 annotations the user selects the first one, moves the focus to the last one with
    Control+End, leaves the list through the search and scrolls the list back to its top. The key
    Delete on the page moves the first annotation and selects nothing, so a second one moves
    nothing. The control above the list selects the last annotation in the same state, which then
    has the focus and is in view. So does the key Delete in the list, where the focus is on the
    last annotation already and does not move, and three presses move three annotations that were
    in view. The same holds in the trash after a question, which gives the focus back to an
    annotation out of view. The trial reads "in view" with `document.elementFromPoint` at the
    middle of the row.
  - In a window lower than half an annotation, where scrolling the reader shows no annotation at
    its middle, the key Delete in the list moves the selected annotation and selects nothing, so a
    second one moves nothing.
  - A restore whose trash closes while the edit waits selects nothing in the closed trash.
  - The page shows a new annotation as selected before the list has its row. The key Delete moves
    nothing then, and moves the annotation to the trash once the row is there. Escape ends that
    selection, before the row is there and also while the edit of the annotation waits, and the key
    Delete on the last page moves nothing afterwards. A new annotation that the list first has in
    the trash is not selected when it comes back. A note whose row comes after the user selected
    another annotation takes neither the selection nor the focus. A note that the full disk does
    not take is not selected, so Escape ends the tool at once.
  - A permanent deletion of 205 annotations whose second edit fails says that 200 are deleted and 5
    are not.
- **A group.** The reader offers no change of a mark of somebody else. The control above the list is
  disabled for it, and the key Delete does nothing. With that mark and one of the member selected,
  Delete on the page moves only the mark of the member and ends the selection. A second device of
  the member, which has written nothing, shows the mark of the member as their own and changes it.
  Who may only read the library gets no tools and no control for the selection, and neither a key
  nor a selection makes or deletes a mark.
- **A kill.** The browser gets `SIGKILL` after marks without a connection. The marks are there after
  the start and reach the server.
- **A large file.** The reader takes less than 1.2 MB of a file of 40 MB for the first page. The bucket is
  away when the file opens, refuses an address, goes away again and comes back. Then the server loses the
  file.
- **Another version.** The old version stays on the screen, and no mark is dropped.
- **A hostile file, hostile annotations, a file without an end.** Scripts, links, an address in a
  picture, a picture of 101 million pixels, positions and comments that nobody checked, and a page
  that draws a form 100 million times. That page also ends its worker while there is no connection.
  Beside them a page with masks for its pictures, a file with a password, and a file below 500 bytes that
  claims a billion pages.
- **A picture with much behind it.** A picture of 1,000 by 1,000 pixels has 1 GiB of zeros behind its
  last row, in about 1 MB of the file. The reader draws the picture, and the processes of the browser
  together take less than 1,000 MB more than before. They take over 2,500 MB more when the client
  unpacks the whole stream.
- **The page where the user left.** A file opens again at the page where it was closed. Another file
  opens at its first page, and the first file still at its own page after that. Twelve slides at
  "Fit width" in a window about 1,900 pixels wide open again at the last slide, at the same place on
  it. Twelve slides with two handouts in portrait after them, closed at the top of the last handout
  in a pane of 984 by 840 pixels, open again at that handout and at the same place on it, though the
  first guess of the page sizes makes the file too short to scroll there. A Letter page and two
  slides of 1920 by 1080 points, closed with the top of the window 110 pixels into the first slide
  in a pane of 984 by 970 pixels, open again at the same page number and at the same place in that
  slide after the last slide is drawn. The first guess reaches the place, and the size of the first
  slide puts it out of reach until the second slide is measured.
- **Back after a jump.** Alt+Left after a link of the file, and "Back" after an entry of the
  contents, a typed page number and an annotation of the list, each lead to the place before the
  jump: the same page, and the same share of it within half a percent, because the zoom "Fit width"
  changes when the reader learns the size of more pages. With an area selected, Alt+Left goes back
  and does not move the area, also when it is pressed once more with nowhere to go. The first
  Alt+Left after the link is a key of the browser's keyboard, not of the pages, so it finds the
  focus where the link left it. One Back leads from the second hit of a search to where the search
  began, and the next one further. "Back" is off when there is nowhere to go, and Alt+Left does not
  leave the reader. Turning the pages after "Back", with the search still open, and clearing the
  search, leave the page as it is. At 300% a link in sight near the right edge of the page leads to
  another column, and Back returns to the first. At 300% a link near the left edge of a Letter page
  leads to a drawing of 17 by 11 inches that the reader has not seen before, and Back shows the
  Letter page at the same distance from the left of the pane, within 2 pixels. In a file of 100
  pages, Back after the only hit of a search on page 90 leads to page 1. Ending the search there
  and pressing `h` turns the highlight tool on and marks nothing, and so it does when the search
  ends first and Back follows. After the same search and Back
  again, reading on with "Next page" to page 46, while the words of page 90 leave the memory, stays
  at page 46. A new search for the same words, while the trial holds the words of page 90 in the
  page until after Back, stays at page 46 when they arrive. In the same file, a word double-clicked
  and copied on page 90 after a typed page number, then Alt+Left: `h` turns the highlight tool on and
  marks nothing. A word selected on page 1 before a typed page number is still selected after
  Alt+Left, and `h` marks it. With the highlight tool on, a drag across the first line of page 3
  after a typed page number, Alt+Left while the button is down, and letting go on page 1 mark
  nothing. A double click on page 80 while the trial holds its words, then Alt+Left and the words:
  `h` turns the highlight tool on and marks nothing. After the search for the hit on page 90, a
  typed page 1 and "Back" to the hit, ending the search selects the hit, and `h` marks "90.1 The"
  and turns no tool on.
- **A quotation into a note.** The menu of "To a note" in the bar of a selection has the note of the
  item and "New note". The text and its page go to the end of the note, the bar says so, and the
  reader stays open. The note begins with a paragraph that the editor would clean, and keeps its
  bytes. "New note" makes a note of the item with the quotation alone. Two different quotations that
  wait for one save are both in the note, once each and in order. A quotation that waits for a save
  while the selection gets shorter goes into the note, and its message is not shown beside the
  shorter selection. The same words chosen again for the same note after the first quotation arrived
  go into it again. A highlight goes into the note with its page and its comment. A quotation of the
  highlight that waits behind the save of its comment, for a note that another tab trashes
  meanwhile, leaves that note's text as it was, and the list says so. A note on the page whose
  comment was just emptied, with the save held, offers no quotation. Of three quotations that wait
  for one save, the note that another tab trashed and the note that it moved to another item keep
  their text, and the bar says so. Two notes of the same name, a note named "New note" and a note
  named "New note (1)" have names of their own in the menu, for the eye and for a screen reader. A
  quotation whose save waits while another tab changes the note offline goes after that change, and
  the bar says so in place of the message before. A quotation of an annotation that waits for a save
  while its comment is typed anew goes into the note with the comment it had, and its message is not
  shown beside the new comment. Enter held through two repeats on a note of the menu of an
  annotation, behind a held save of its comment, and pressed twice more, puts the quotation into
  that note once and into no other. Behind a held save of a comment, the first note chosen by
  keyboard and chosen again after Tab, Shift+Tab and Enter twice gets the quotation once, so does
  "New note" chosen the same way, a note chosen twice with the mouse, and the first note chosen
  again 5 seconds later. Each of these steps compares every note of the item, trashed ones included,
  by its id and its text before and after: the chosen note gets the quotation once, no other note
  changes, goes to the trash or leaves the item, and for "New note" one note that was not there gets
  it. The same
  choice made anew after the quotation arrived quotes again. Enter held on a note of the menu of the
  bar after its quotation arrived does not open the menu again, and Enter held on "To a note" opens
  the menu and chooses nothing. Two presses on the bar for one note while the save is held quote
  once. With the save held, a note of the menu of the bar chosen by keyboard, and Enter pressed
  twice more on "To a note", open no menu and put the quotation into that note and no other. With
  "New note" in focus in that menu, another tab moves the file to an item without notes: the menu
  closes, the focus goes back to "To a note", and Enter makes no note under either item. With the
  quotation's own save held, another tab trashes its note, and the note keeps its text and the bar
  says so. Behind a held save of a comment, a quotation of the annotation into a note and one into a
  new note wait while another tab moves the file to another item, whose menu shows only "New note",
  and back. The same two choices made again then put the quotation once into that note and once into
  one new note, and the reader asks for each once. Another tab moves the file to another item while a quotation into a note and one into a
  new note wait behind a save of a comment. The notes of the item that the file left keep their
  text, neither item gets a new note, and the list says that the file left the item. With the
  quotation's own save held, another tab moves the file to a third item, and no note of either item
  gets it. A quotation that waits behind a held save of a colour when the user closes the reader is
  in its note after the save. One whose reader the page takes away writes nothing. With the
  quotation's own save held, another tab takes the file out of its item: the menu goes, the note
  keeps its text, and the row still says that the file left the item. A selection from the end of
  page 1 to the first word of page 2 names page 2, a selection of the page break alone writes
  nothing, a selection on a page without a label names the number of the page, so does a highlight
  there, and a file that belongs to no item offers no note. The "other tab" of these steps is the
  client of the same tab without the trial's hold on saves: the reader meets the stored change as it
  meets one from another tab, but the delivery between two tabs is not tried here. The trial holds a
  quotation's save after the reader handed it on, so the checks of the core decide these steps.

To run it by hand, set the variables of the trials above and add `openssl` to `PATH`:

```sh
node trial/reader.ts --browser=firefox --only="two devices" --pictures=/tmp/pictures
node trial/reader.ts --browser=firefox --numbers=5
```

`--numbers` measures instead, that often. [GATE.md](GATE.md#1305-the-reader-of-the-client) has the
results. Playwright moves no finger in Firefox, so the trial sends the events of a pointer there.
Not covered are Safari, a real touch screen and a screen reader.

**An update of PDF.js** has to pass both checks. The reader uses these parts of it that its
documentation does not promise, all in `client/src/host/paper.ts`, `glyphs.ts` and `shipped.ts`:

- the arguments in the operator list: the letters with `unicode`, `width`, `isSpace` and `vmetric`,
  and those of `setFont`, `setTextMatrix` and `paintFormXObjectBegin`
- `commonObjs.get` with a callback, and `vertical`, `fontMatrix`, `ascent` and `descent` of a font
- the names of the methods of `FilterFactory`, the arguments of `BinaryDataFactory.fetch`, and an
  `ownerDocument` with only `fonts` and `createElement`
- PDF.js in the same worker as its own worker, and an `OffscreenCanvas` as the canvas

The rest is documented: the options of `getDocument`, `PDFDataRangeTransport`, `onPassword`, and
the methods of a file and a page.

#### Notes in a browser

`checks.x86_64-linux.client-notes-chromium` and `client-notes-firefox` run
[`notes.ts`](../client/trial/notes.ts) in the same way, with three devices for each scenario.

- **Hostile notes.** A program stores 124 notes with known attacks and one note of 2 MiB of
  nesting. The page shows each note, and opens each in the editor where the editor asks first. After
  each step the trial looks at the page: no element, attribute or address outside the lists, no
  position other than the normal one, nothing drawn outside the note, `contain: content` on its
  area, the names of the page as they were, and no script that ran. No request leaves for an address other than the API and the bucket.
  The stored texts are unchanged at the end.
- **Hostile text that is pasted.** The same attacks and 10 MB of nesting go into the editor as
  pasted HTML, with the same look at the page.
- **Writing by keyboard alone.** The keys make a heading, each mark, lists, a quote, a line break
  and a link, and take a change back and bring it again. A pause in the typing saves while the
  cursor stays in the note. A tab that is hidden, a text that loses the focus to the bar and a
  note that is left are saved at once. For the hidden tab and the lost focus the trial holds the
  timers of the page back, so that only the event can save. A second device shows the same note.
- **Pasted text.** HTML in the style of a word processor, of an editor that writes styles and of a
  web page, and plain text. A text above 2 MiB stays in the tab with the reason. The note is made
  while a collection is open, and the list then shows all items, because no collection holds a
  note.
- **Images.** A device without a connection gets a dropped and a chosen file, and an image inside
  pasted HTML. In Chromium it also gets a pasted file. Firefox does not let a script make a paste
  that carries a file, so there the dropped file alone covers the code that both share. Each is
  shown from the device. A second device shows them after the
  sync, and the first one after a kill, without a connection. A file that is no picture and an
  address of another site add nothing. The item lists the note and none of its images. The note
  is then deleted permanently, and the server has no file of it any more.
- **A newer version.** The second device changes the open note. Without a cursor the first device
  follows. With one it keeps its text and offers the newer one. A text above 2 MiB, which cannot
  be saved, stays in the editor when the user asks for the newer version. The reason goes when the user
  takes the text back. A save on the older
  base waits for a decision. The user goes on writing and then writes over the whole note, and it
  stays one change. The change has the latest text and, below it, the text from before the refusal.
  The focus is still on the page after the button for the newer version went away.
- **A note that goes away.** A program moves a note to the trash while a device types in it. The
  editor closes under the cursor, the page says the entry of the address is in the trash, and the
  keys up to that moment reach the server. The note in the trash has them.
- **An address without its link.** The user types an address into the field for a link and does not apply it. The
  tab objects to being closed, and a sign-out in a second tab counts one text. The address is in its field when
  the user comes back to the note, and "Link" does not empty the field. "Set the link" puts the address into the
  note, and Escape discards one. Another program adds a table and a rule to the note while an address waits. The
  note then asks about these parts, the address beside the question can be read and not applied, and the note at the
  server keeps both parts until the user chooses to edit.
- **An address beside another link.** The user comes back to a note with an address that is not applied. "Set the link"
  asks for a cursor and changes nothing. With the cursor beside another link the address becomes a link of its own,
  and that link keeps its address. The link that the address was typed for gets it. In a block of code, which cannot
  hold a link, the address stays in its field with the reason. While the cursor is in the second of two links with the
  same address, another device changes the note. The button then asks for the cursor again and changes neither link.
- **Conflicts.** One device edits a note, a title, a tag, a collection and a relation without a
  connection, adds a file and restores an item from the trash. The other device changes the note and
  the title, deletes the item of the rest, and restores the same item and puts it back. The place
  then has a line for each, marks the words of both texts of the note, and the trial uses one
  version, keeps the other, copies a text, gives the rest up and saves the file. The restore that
  the user takes again gives the note below its item a new version at the server. After each
  decision the focus is still on the page, the question before a deletion has it on "Cancel", and
  "Cancel" gives it back. A relation is a change of the item with the lower id, so the trial gives
  that id to the item that is deleted. The removal of a relation to a deleted item with the higher
  id is not refused.
- **No text is lost.** Three devices write into two notes and two titles for 45 steps from a seed.
  They go offline and online and are killed, also right after a key. Each device appends a word
  of its own and waits until the note says that it is saved, or until the list shows the new
  title or the device counts one more change to decide. At the end each such word has to be in the
  text of the server, or in the version of its device under the changes to decide. The trial
  reads the notes through the API and the titles from the database of the server.
- **A kill while typing.** A device types for 1.5 to 9.5 seconds and is killed, ten times. After
  the start only the end of the typing may be missing, and at most what was typed in the last 7.5
  seconds.
- **A large note.** The longest note that the server takes opens after a start, takes keys at its
  end and its start, and is saved.
- **A note without the right to files.** A member of a group that lets no member add files gets
  no button for an image. A dropped file is refused with the reason, and an image inside pasted
  HTML is left out.
- **The changes of an annotation.** Two devices read one PDF with two marks. The first writes a
  comment to each without a connection. The second changes one comment and deletes the other mark
  permanently. The reader of the first device then lists two changes, and the sidebar counts two. The
  place names the first by the words under its mark and by the file, and says of the second that
  its annotation is no longer on the device. The trial goes from the reader to the place twice,
  with the button "Decide these changes". The first time it clicks, and the focus is on the change
  of the file. It takes its version with a double click. The second time it uses keys only. A
  comment that is too long is in its field then, so the reader asks and stays open, and the Back button
  of the browser asks the same and keeps the reader, the comment and the address. Before the first
  click, Back closes the reader, the user types two identifiers in a dialog, and Forward asks first,
  keeps the address of the list and opens no file; "Go back" keeps the text, "Discard it" at the next
  Forward closes the dialog, and the Forward after that opens the file again. After a shorter
  comment the keys lead to the place, which has the focus, and give the second change up. The
  reader then lists nothing and has no button, nothing is left to decide, and the second device
  shows the comment. A comment that is too long is in its field again when the program moves the PDF
  into the trash: the reader asks before it closes, and after Cancel the reader, the comment and the
  address stay.

The trial makes the events of a paste and of a drop itself. It does not use the clipboard of the
system, a real word processor, an input method for Korean, Japanese or Chinese, or a screen
reader. A refused new annotation and the colour and place of an annotation are covered by
`kept.test.ts` and `list.test.tsx` only.
`--seed` and `--runs` change the random steps and the number of measurements.

```sh
node trial/notes.ts --browser=firefox --only="no text is lost" --seed=3
```

#### Groups and roles in a browser

`checks.x86_64-linux.client-groups-chromium` and `client-groups-firefox` run
[`groups.ts`](../client/trial/groups.ts) in the same way, with four devices for each scenario.

- **The table.** An owner, an admin and a member have one group open. The owner goes through the six
  pairs of editing rules in the dialog. After each step the trial compares what each of the three
  screens offers with the table of
  [ADR 1005](adr/1005-accounts-and-devices.md#decision): a new item, a file, the settings, the
  members and the deletion. It then sends a request for each of the five as the same account, and
  compares the answer of the server with the same table. All 18 cases are equal. Each screen also
  names the role and the three people, and offers to leave to everybody but the owner. A person
  outside sees no library of the group, and the server refuses their requests.
- **A group by keyboard.** The keys create a group and reach each control of its dialog. They rename
  it, change a rule, add a member, pick them in the list, change their role, remove a member, hand the
  group over and delete it. An id that is none and an unknown account each say what is wrong. The owner
  cannot be picked. The questions before a removal and a deletion have the focus on "Cancel".
- **A rule and a role that change.** A member types a title while the owner closes the library to
  members, and changes a date without a connection before the same change. The screens
  become read only without a reload. Both texts wait under the changes to decide, and the server
  has neither. The member then becomes an admin and can write again.
- **A rule that opens the library.** The owner opens a library to a member and closes it again, and the
  list of the groups first gets no answer. The dialog calls the member a member all the time.
- **Typing while a change is under way.** The trial holds a change on its way to the server. A second
  press sends nothing, and no field and no choice of a role takes input, also while a person is added and while
  a member leaves. Closing the dialog then says that the save may still go through.
- **A dialog that is closed with a text.** Close and Escape ask before they drop a description, as often as
  the user goes back. A hidden tab, and a sign-out in a second tab that counts the text, send nothing. Save
  sends the text and a rule in one change. Without a connection Save says why, and the text stays. A member
  is added again without a change, and then somebody else changes the description. The dialog leaves the
  typed text on the version that the user saw. Save is refused, the dialog shows both texts, and only the
  next press puts the text of the user in place. When the description changes once more in between, the dialog
  shows the newer one without a press. When it changes during a save, the dialog keeps what the user saw at the
  press, the save is refused, and then the newer one comes. An account id that is discarded adds nobody.
  "Leave the group" and "Delete the group" ask about the text first.
- **A question that is cancelled.** Under the question of "Delete the group" no field takes a key. While the
  dialog asks about a typed text, no button behind that question can be reached. A new group is discarded while
  the server makes it, and its answer closes no other dialog. The group and its members are as before.
- **A field that somebody else filled.** The user types a name, somebody else writes a description, and the user
  clears it. Save is refused, the dialog shows the empty field and the text of the group, and the next press
  sends both changes.
- **The people of a group.** One name has markup, a line break and a mark that turns the text, one
  has 5,000 letters, and one has nothing to see. Each is a short text of one line, with the account id
  beside it. The first request for the list fails, and "Try again" brings it.
- **A member who leaves.** An edit waits because the server refuses the outbox. The question counts it.
  "Cancel" and a press without a connection change nothing. After the next press the server has the
  member no longer, the library goes, and the edit waits under the changes to decide. The owner reads
  why they cannot leave.
- **A new group without an answer.** The server makes the group, and the trial cuts the connection
  before the answer. A second press, a page that opens again and a third press leave one group. A list
  that has the group closes the dialog. A press with another name says that the earlier one made the
  group, and the press after it makes a second one. When that press comes without a connection, the group
  arrives later and the other name stays in its field.
- **A group with too many files.** The group has 5,001 different files, and the screen says the limit.
- **An owner no more.** The question before the deletion is open and its box is ticked when another
  session hands the group over. The question goes, and the focus stays in the dialog. In a second group the
  user has typed the id of a person when the ownership goes, and a description when the role of an admin goes
  too. Both stay and can be read and copied, but not changed or saved. They go when the user discards them.
- **A text without the right to save it.** A member has typed an "Extra" that is too long and a creator without a
  family name when the group lets only its admins change entries. Both stay and take no input, the question of a
  sign-out counts two texts, and Escape discards each with its field. The same holds for an address that was typed
  for a link of a note. In a second tab a paragraph that is too long and an address wait in one note. Both are on the
  screen without the right, the paragraph with its reason, and the question counts two texts.
- **A removed member, and a deleted group.** The member has an edit from offline and a text in a
  field when the access ends. The library goes, the page says so, the focus is on the page, and both
  texts are kept. After the removal the browser is killed, and the next start shows the same.
- **Without a connection.** Each change of a group says that it needs the server. None is sent when
  the connection is back. The list of the members arrives with it. A name that was typed stays in
  the open dialog and can be saved then.
- **A copy into another library.** A group holds an item with a tag and a note, and a PDF that the
  user adds. "Copy to library" in the menu of the two rows offers "My library" alone, with "Your own
  library" under it, and copies both.
  The menu again and a drop of a row on "My library" each say that the entries were there already.
  My library then shows the item with its note and its tag, and the file. The server has two
  attachments of one SHA-256, each a file of its own library, and the text of the copied PDF in My
  library. A drop of the item says that it was there already. Once another device deletes the
  group, the file of the copy still downloads with the bytes of the original.

The trial `library.ts` compares every control of a library that may only be read, and
[`reader.ts`](#the-pdf-reader-in-a-browser) has a group with two members.

#### The demo

`checks.x86_64-linux.demo` runs `xotero-demo`, the program behind `nix run .#demo`, and does what
the [README](../README.md#try-the-demo) says. [`check.ts`](../nix/demo/check.ts) knows the address
and the accounts only from the text that the program prints.

- **An early Ctrl-C.** The signal comes while the demo makes its data. The demo ends with status 0,
  no process is left, and the next start makes the data anew.
- **A port that is taken.** The demo ends with status 1 and names the port.
- **Two browsers.** Chromium and Firefox sign in with the first account. Each finds an item by a
  search, opens its PDF with six annotations and its note with an image, and adds a book. The second
  account opens the group. A BibTeX entry becomes an item. No page reports an error, except for the
  missing `favicon.ico` of the login page.
- **Ctrl-C.** The check sends the signal to the whole process group, as a terminal does. No process
  and no folder of sockets is left. Both browsers then reload the page and show the library.
- **A second start.** The accounts are the same. Both browsers go on with their sessions and show both
  books.
- **A kill.** After `SIGKILL` for the demo, the kernel ends its services.

Not covered is the lookup of an identifier, which needs the internet.

The server gives a session to HTTPS origins only, and the demo has no certificate. So
[`front.ts`](../nix/demo/front.ts) stands before the server as a proxy with TLS would. It writes
`https` for `http` in the `redirect_uri` that a browser sends, and `http` for `https` in the answers
of the login page. [`seed.ts`](../nix/demo/seed.ts) makes the data through the API, with the commands that
the client sends. All of it is invented, the PDF and the image too.

To run the check by hand, set `PLAYWRIGHT_DRIVER`, `PLAYWRIGHT_BROWSERS_PATH` and `FONTCONFIG_FILE`
as for the trials above, and put the demo into `PATH`. The ports 8480 to 8483 have to be free.
`--pictures` writes a screenshot of each screen, and the check in Nix has them in its output.

```sh
PATH="$(nix build --no-link --print-out-paths .#demo)/bin:$PATH" \
  node nix/demo/check.ts --pictures /tmp/pictures
```

#### The first load of a large library

[`client/trial/load.ts`](../client/trial/load.ts) measures the client with 100,000 items, in
a new browser profile for each run. It is no check, because a time in the sandbox of a
shared machine says little. It takes the variables `PLAYWRIGHT_DRIVER` and
`PLAYWRIGHT_BROWSERS_PATH` from above:

```sh
node trial/load.ts --browser=firefox --runs=10
```

It makes the library from a fixed seed and serves its pages itself, without xotero and
PostgreSQL. It measures the first load, the memory that the browser adds, the stored bytes,
and the time to open the database and list the first items after a restart of the browser.
Then it asks for other orders, the unfiled items, the tags and four searches: one letter, a word
that most entries have, a name that few have, and two words. It prints how many rows each search
found. For each figure it prints the median, the lowest and the highest value. `--binary` names the program of a browser, and the
program then needs no `PLAYWRIGHT_DRIVER`. The memory is the proportional share of the processes
of the browser on Linux. Without `/proc` the program adds up what `ps` gives as resident, which
counts a shared page once for each process and is therefore higher. The first four have the limits of the
[gate](ROADMAP.md#gate-prototype), and the program ends with status 1 when a run is over one
of them.

With `--rename` it measures a rename of a tag instead. The number says how many of the items have
the tag, and a number above `--items` stops the program before a browser starts:

```sh
node trial/load.ts --browser=firefox --runs=3 --rename=5000
```

The program shows the library as `--screens` does. It types into the filter of the tags when the
sidebar has one, opens the
dialog for the new name with F2, waits until the dialog knows the items of the tag and can be typed in,
types the new name and presses "Save".
It takes the commands of the device, answers each as applied and serves them as later pages of changes.
A run fails unless the program got one `item.retag` for each item. It prints the time from F2 until the
dialog knows the items of the tag, and from "Save" until the first step is stored, until the sidebar has a row with the new name, until
the device has stored every edit, until the dialog closes, until the row has every item and the old one
is gone, until the server has every command, and until the copy on the device has the last of the
changes. The program also prints the memory that the browser adds from F2 until the end of the rename,
sampled four times a second. The library is loaded once, and each run renames the tag again in a
browser that was closed.

After the runs the program renames the tag once more and answers `503` to every command. It closes the
client then, and [`waiting.ts`](../client/trial/waiting.ts) opens the database of the device. It counts
the waiting edits, the bytes of their commands, and the pages that the tables of the edits and their
indexes gained.

With `--without-box` it measures the start of a tab without "Remember this device" instead: the
load into memory and the first list. The limit of the gate is for 10,000 items:

```sh
node trial/load.ts --browser=firefox --runs=10 --items=10000 --without-box
```

With `--screens` it measures the page instead: the time from opening the account to the first
rows, from a key in the search to the list, and from a click on a column, a collection or a tag to
the list. It also scrolls and prints the longest frame. The library is loaded once, and each run
opens it in a browser that was closed:

```sh
node trial/load.ts --browser=firefox --runs=5 --screens
```

The program does not measure the server, a slow network or edits during the load.

#### An upload on a slow line

[`client/trial/slow-upload.ts`](../client/trial/slow-upload.ts) sends one PDF from a browser
through a line with a set speed. It starts PostgreSQL, RustFS and the server, and holds back
the bytes between the browser and RustFS. It is no check, because a run takes minutes to an
hour. It needs the environment of the trial of a restore, as described above:

```sh
node trial/slow-upload.ts --browser=firefox --case=arrives --mib=16 --kibs=64
```

| `--case` | What happens | What the program expects |
| --- | --- | --- |
| `arrives` | The file fits the time | One post, and the file is attached |
| `stalls` | The line stands still after half of the file | A second post attaches the file |
| `too-slow` | The file does not fit the time | One post, and `kept` says `too slow` |

`--mib` is the size of the file, and `--kibs` is the speed of the line in KiB a second.
`--minutes` replaces the 60 minutes of the bound in the client, for a short run of `too-slow`.
The program prints how long everything took, how often the browser reported progress, the
longest silence between two reports, and the bytes that the line has passed on.

#### NixOS VM checks

A VM check covers behavior that only a deployment shows:

- the NixOS module and the configuration it writes
- systemd units, credentials, drop-ins, journals, and stop behavior

The server VMs check:

- `checks.x86_64-linux.nixos-admin`
  - instance authority, one-time administrator registration and audit
  - login sessions on the key, group and administration routes
  - user, identity, key, group, membership, and ownership administration
  - the administrator's group list is checked for the array, the group
    fields and the count. A group update rejects an unquoted version and
    verifies the saved changes after an update with the group's quoted ETag.
- `checks.x86_64-linux.nixos-backend-boot`
  - after administrator fixture setup, systemd starts xotero on normal boot
    without a manual service start
  - readiness returns `204` with local PostgreSQL and a provisioned RustFS
    bucket; this check does not cover TLS or login
- `checks.x86_64-linux.nixos-client`
  - the module alone installs the server and the client on two host names, with
    HTTPS and a certificate authority of the test. The check registers the
    administrator, starts the server and asks the bucket for CORS with the
    commands of the README, which [`readme.nix`](../nix/checks/readme.nix) holds
  - every file of the client arrives with its bytes, its type and the headers of
    `client/headers.json`, also when the request asks for a range outside the
    file. A path without a file is a `404` that no browser keeps
  - the page, the files that it names, and the largest file of each type that the
    module compresses arrive with gzip and unpack to their bytes. Each may have
    5% and 50 bytes more than gzip makes at level 6
  - neither host name serves anything of the other, and the login page refuses a
    redirect to an origin that is not the client's
  - nginx passes a body of 16 MiB, refuses a larger one, and holds an unfinished
    request back from xotero
  - Chromium and Firefox sign in, read an answer of the bucket, and start again
    while nginx is stopped. Each browser closes only when the service worker is
    `activated`. `navigator.serviceWorker.ready` resolves one state earlier, and
    Firefox drops a worker that is not `activated` when it closes. Then the
    machine switches to another build of the client. The open page keeps its
    files and takes the build when the user asks
  - the page has no screen for files yet, so no browser uploads one here
- `checks.x86_64-linux.nixos-translation`
  - xotero converts a RIS file and exports the item as RIS and as BibTeX
    through the real translation processes, which the module starts from
    their sockets. The answer names a dropped field and counts a file. A
    file that no translator knows gets `422`, and one on which the
    translator fails gets `502`
  - the sockets belong to the user of xotero with mode 0600, and another
    user cannot connect
  - a probe that runs with the service settings of the process for files
    opens no connection to a second machine, to PostgreSQL by socket or by
    TCP, or to the bucket, and resolves no name, with either resolver
  - a probe with the settings of the process for lookups connects to no
    address of the second machine in `10.0.0.0/8`, `172.16.0.0/12`,
    `192.168.0.0/16`, `100.64.0.0/10` or `fc00::/7`, and to neither
    PostgreSQL nor the bucket. It connects to the second machine at
    `203.0.113.1` and at an address in `2001:db8::/32`. The network of
    the test is private, so these two addresses of the documentation ranges
    stand for public ones
  - the same probe resolves a name with Node's `dns.lookup`, which only
    dnsmasq on the second machine knows. It does so on a machine whose
    `/etc/resolv.conf` names the private address of the second machine,
    and on a third machine that runs systemd-resolved with its stub on
    `127.0.0.53`
  - with `/run/nscd` hidden the probe resolves no name on either machine,
    so the name comes through the socket of nscd
  - the same probe without the settings reaches every address and resolves
    the name, so a closed result comes from the settings
  - the check sends no lookup. A lookup of the real translation server
    asks services on the internet
- `checks.x86_64-linux.nixos-operations`
  - `xotero migrate` installs the current schema without opening a listener
    or creating identity rows. It supports reruns and exits 2 for unknown arguments.
  - an uninitialized database keeps the listener closed; database-only
    `xotero init` registers one administrator and supports retry after rollback
  - earlier migration history and unversioned application tables are rejected
    before database or bucket changes
  - a failed baseline application rolls back schema changes and allows retry
  - a database of the first generation is refused and stays unchanged
  - invalid migration history keeps the listener closed and observes the
    configured service start limit
  - `xotero-gc.timer` is active, and `xotero-gc.service` deletes a due
    retired blob from the database and bucket while the server keeps serving
  - an operator stops the server, restores a dump, copies the saved objects
    back, forgets the command and gets status 78, runs `xotero-restored`, and
    starts the server, with the commands and the answers of the README from
    [`readme.nix`](../nix/checks/readme.nix). The old key is refused, the epoch is new, the lost file
    is marked and the object of a later upload is queued. With the mark of another
    database in the bucket, the journals of the server and of the collector name
    that database, a due key stays in the queue and in the bucket, and
    `xotero-restored` stops until it gets `--take-over-bucket`

### Upload and write checks

Typecheck each Quint model. Sample traces with `quint run` and explore
small finite instances with `quint verify --backend tlc`. Check that each
upload registers at most once, cleanup preserves referenced files and a
failed replacement leaves the old file readable. For eventual cleanup,
state how late an upload may still land and how often cleanup gets to
run.
Require a counterexample to the intended property in a faulty model.
A tool error does not count, so match the reported violation and not
only a failing exit status. The [upload model](../spec/uploads.qnt) keeps
21 such faulty variants, one for each rule of the design, and the check
requires the named violation from each.

[`quint.nix`](../nix/checks/quint.nix) has one check for the upload model, one for the ticket model, one for the
file of an edit that goes again after a restore, and six for the sync model:

| Check | Reads | Does |
| --- | --- | --- |
| `quint-uploads` | `uploads.qnt`, `uploads_test.qnt` | the traces, the instances and the variants of the upload model |
| `quint-tickets` | `tickets.qnt` | the instances and the variants of the ticket model |
| `quint-held-file` | `held_file.qnt` | the traces, the instance and the variants of the held file |
| `quint-sync-tests` | `sync.qnt`, `sync_test.qnt` | the traces of the sync model |
| `quint-sync-edits` | `sync.qnt`, its modules of `sync_instances.qnt` | the instances with edits alone |
| `quint-sync-restores` | the same | the instances with a restore or a ticket, and the one with every use |
| `quint-sync-families` | the same | the instances with children and with the text of notes |
| `quint-sync-renames` | the same | the three instances with the rename of a tag |
| `quint-sync-variants` | `sync.qnt`, `sync_variants.qnt` | the variants of the sync model |

A new module of `sync_instances.qnt` needs a line in the group of `quint.nix` that it belongs to. The
evaluation of the checks fails for a module that no group names.

A group has three lists, and a module can be in more than one.

- `tested` runs the traces of the module with `quint test`.
- `sampled` takes 2,000, 5,000 or 10,000 random runs of 40 steps. It fails when a run breaks a property, or
  when no run reaches a witness that the line names.
- `searched` gives the module to TLC, which visits every state that the module reaches. A line can carry
  options of `quint verify`. `--temporal=converges` adds the property that the copies become equal.
  `--init=restored` begins the search of `syncPagesAfterRestore` at its action `restored`, the state right
  after a restore, and not at `init`. The trace `reachesRestoredTest` of that module shows that the model
  reaches this state. `--init=forgotten` and `reachesForgottenTest` do the same for `syncRenameForgotten`.

[ADR 1002](adr/1002-commands-and-change-feed.md#verification) names the 38 instances that are searched and
the twelve that are only sampled. `syncRename`, the instance with the rename of a tag, is searched too, in a
check of its own, so that its search adds to no other check. It has one edit for each client.
`syncRenameExpires` has two for each and lets a command expire, and the same check samples it with 5,000
runs. A search of two edits for the second client alone did not end. No sampled run reaches a rename that
a later command proves, so `syncRenameForgotten` is searched from the state behind which that happens: the
server has forgotten a rename that it applied, a removal of the new name waits on that rename, and the
second client has one edit.

Two invariants of the rename are in the list of every instance. `nameStays` says that no decision leaves
an item that had one of the two names without both. The one exception is a command that sets one cell and
names the version that the cell has, when that version is the one of the last rename or a later one.
`renameStamps` says that an applied rename leaves both cells with its ID, its values and one number. The
server of the model notes a failure of either at the decision and keeps it, so a later command that writes
over a cell hides nothing. The variants `syncRenameTorn` and `syncRenameKeepsEqual` each break both, and
`quint-sync-variants` finds the four violations by sampling. `rename_half_test` drops the rule of the second
variant and holds two orders whose last state shows no fault: an edit that writes over the one cell that the
rename wrote, and a rename that is applied and writes nothing. The witness `renameWroteEqual` is noted at
the decision too.

The commands that [go again after a restore](API.md#commands-that-go-again) have twelve instances in the
group of the restores, and `noSilentLoss` is in the list of every instance. It reads the decisions of the
server and not the log of the client: for each command that the server applied and whose history it lost,
a client that knows the epoch of the server holds the command with the text that the server had applied,
as waiting, refused or expired, or gave it up beside a value that the server of that epoch has, with its
text. A command whose place a later one took needs that later one in the decisions of the server: the same
client, the same cell, the first one as its base, and a write. So a client that drops the row of a held
command, clears the text of a refused one, covers a command with an unrelated one, or offers to give a text
up beside a large note whose text has not come breaks it. A cleared text is empty, and the variant that clears the text of a
refused resend has the texts x and y, so that a cleared text differs from both.

`syncResendAfterRestore` is searched from the state right after a restore that lost an applied write of
client a, with one edit for client b, and `reachesRestoredTest` shows that the model reaches that state.
`syncResendPurge` has an edit and the purge that names its version, and `syncResendCreation` a creation
and an edit of its record that can go aside after the restore. `syncResendSplit` has an edit of a child and
the purge of the family with requests that fail alone, and the purge names the version of the child only in
its digest. Its traces put the edit aside after the restore and show the purge going with it, with both
records purged on the screen while the purge waits and after its answer, put the purge
aside before the restore and show it waiting for the edit afterwards, and put both aside before the restore
while a page proves the purge, which then goes aside behind the edit. `syncResendRename` has a tag added,
renamed on that edit and added again offline on the version of the rename, with a restore. Its trace
`renameWaitsTest` puts the first edit aside before the restore while a page proves the rename, and shows
the last edit, which was in the outbox, waiting behind the rename that goes again, all three applied in
their order and both names on the item. In `renameStaysWholeTest` the client renames the tag while its second
copy loads, the answer is lost and the other client puts the old name back, so the first page of the second
copy holds one cell of the
rename and proves it. The screen shows both cells of the rename until the second copy is shown. A search
with the edits of one client did not end at six million states, so the instance is only tested.
`syncResendLost` has a list
that leaves the library out after the restore and a later one that names it again. Its trace tries to send
while the library is left out and shows the command kept, not sent, and then applied.
`syncResendDecide` has two edits of a large note with the backup between them, so that the second goes again
on the first base and is refused before the first page of the second copy. The first holds no text by then.
Its trace shows that the user can keep the version of the server only once the second copy is shown and the
client has asked for the text. `syncResendDraft` has a draft of client a, a revision of client b, a final
text of a on that revision and an edit of b in a second cell, all in the backup, so that the second copy comes
in two pages. Its traces put the draft aside after the restore and show the final text on the screen once its
answer or a page proves it, before the second copy is shown, between its pages and after. In
`draftBetweenPagesTest` the kept answer of the draft comes first, and the first page proves the final text.
`syncResendEqual` has the same draft and revision, and both clients fix the same typo in the revision. The fix
of b comes first, so the final text of a is applied with the version of b. Its trace shows that version on
the screen and not the draft, before and after the second copy is shown. `syncResendCovered` has the draft,
the revision and the final text of a large note in the backup, and a correction of a on the final text after
it, so the correction takes the place of the final text and goes again on the revision. Two of its traces
put the draft aside, let the restored server refuse the correction before and after the page that names
the final text, and show the correction until the second copy is shown, then the final text, without its
text until
the client asked for it, and not the draft. An edit on the final text is not refused on the device, and the
draft goes again and is applied. In `coveredAnsweredFirstTest` the batch fits and its answer comes before
any page. The server has the draft as applied and refuses the correction, and the screen shows the
correction until the second copy is shown. In `noteOnRefusedTest` the user then edits that correction. The
device refuses the edit, because its base is a refused text of a note, and sends nothing. The correction stays
on the screen. `nothingDropped` compares the text
of an applied command too, so `keptAndSentAgainTest` breaks it when the kept answer clears the text of the
log. `syncResendBehind` has an edit of each of two cells in the backup and a later edit that took the place
of the first one, so the second copy comes in two pages and the first page names a command that holds no
text. One of its traces shows the first copy between the pages and that command once the second copy is shown. In
`editOnRefusedTest` the user edits the refused value on the screen, which is no text of a note. The edit shows
at once, and when the server refuses it, the refused value shows again.
`screenStays`, which is in the list of every instance, holds the client to that. While the second copy
loads, each cell shows the version that it showed when the client learned the epoch, unless a later command
of the client writes it.
These ten are searched. `syncResendConflict` has one edit for each client and a restore. Its search was
stopped after 6.6 million states, so it is sampled with 5,000 runs, and its three traces show a write that
goes again and is applied, one whose outcome the backup kept, and one that the other client wrote over
first. `purgedChildStaysTest` in `syncEverything` has a child that one client
created and the other purged with its parent, and shows the child purged on the first client while its
creation goes again. `decideWaitsForTextTest` there takes the order of `sentAgainRefusedTest` with a large
note of the other client, and shows that the user can keep the version of the server only once its text
has come.

Thirteen variants drop one rule each in an instance of the resend. `syncNoResend` sends nothing again and
breaks `noSilentLoss`. `syncResendLast` sends the held commands after the others, and `syncResendAlone` and
`syncResendPurgeAlone` add no `need` for them, and the three break `inOrder`: the second one with a
creation, the third one with a purge that goes on while the edit of the child whose version it names is
aside. `syncStoresRecordOnly` stores the versions of the record that a purge names and not those of the
child, and breaks `inOrder` in the same way. The client of the model rebuilds the rows of `need` from the
versions that it stored, the variable `stored`, as the client does, and not from the versions that a command
names, so these two break only through their rules, and a client that clears the version of the child from
`stored` after the answer of the purge fails `splitAgainTest`. The server reads the digest, `saw`, which
`needs` also reads for `inOrder`. `syncResendUnsent` lets a new edit replace a held command and breaks `nothingDropped`.
`syncResendHidden` hides the values of a held command that went aside, and `syncDraftShows` shows a draft
over the final text that the server applied, and both break `ownWritesStay`. It reads the answers and the
log, so that a final text applied with the version of another client counts too, and it fails when the last
command of the client on a cell waits to go again and the second copy, once shown, hides it. `syncCoverRefused` lets a
refused command take the place of an applied one, `syncLostEndsHeld` ends the held commands of a library that
the list leaves out, `syncDecideBlind` lets the user keep the version of the server beside the copy of the
older epoch or a note without its text, and `syncResendDropsRefused` keeps a refused resend as refused and
clears its text. These four break `noSilentLoss`, the last one only through the comparison of the text.
`syncResendShows` lets the commands that go again, and those that a page of the copy behind the screen
names, stand over the first copy, and breaks `screenStays`.

[`held_file.qnt`](../spec/held_file.qnt) has the bytes of an `attachment.set_file` that goes again: the upload
that names them, a start of the client, the loss of the library, the kept answer and the page as the first
proof, the check of the attachment, the new edit, a second restore and the file that the server serves. The
cell holds a file with a digest, a size, a name and a content type, so another user can rename the same bytes.
It is a model of its own, because the sync model has no room left under the limit of Apalache. Every module of
a file adds its own table to the JSON that Apalache takes, so `quint-held-file` cuts each module out with
`heldFile` alone. It runs the thirteen traces and searches `heldFileAll`, which starts from each of five
backups with or without the bytes, and from the backup that lacks the edit with or without the same file on
another attachment of the library, for `fileKept` and `noOverwrite`. `renamedTest` has a backup in which
another user gave the file of the device another name and content type, and the bucket lost the bytes. It
shows the file readable again under the other name and type. `foldedTest` has an edit that took the place of
two earlier ones and goes again with the value that the backup holds without its bytes, and shows the
`conflict` leading to the check and the file readable again. `lackedAgainTest` follows `lackedTest` through a
second restore that keeps the new edit and loses the bytes, and the kept answer leads to the check and a third
edit. `keptBytesTest` restores with all the bytes, and the check ends the upload. In `lackedTest` and
`elsewhereTest` the second copy is shown before the edit goes again, and in `elsewhereTest` the check ends the
upload on that copy, because the server took the bytes from another attachment. `lostLibraryTest` restores a
group to before the user joined and attached the file, and the upload waits with the library. `givenUpTest`
gives the refused file up. `refusedNamedTest` has another user set the same bytes under another name after the
restore. The edit is refused, and the server serves the bytes. The refused name goes to the user, which a test
of the client has to show, because the model has no list of changes to decide. Seven variants each drop one
rule: `heldFileNoReopen` names the bytes by no upload, `heldFileProofEndsUpload` ends the upload at the first
proof, as for any edit, `heldFileWholeValue` compares the whole value of the cell, so a new name ends the
upload, `heldFileDropsRefused` ends it when the new edit or the upload is refused, and `heldFileCrossedEnds`
leads only the edit that went again at the first restore to the check, and the five break `fileKept`.
`heldFileAnyCell` asks only the server and sets the file of the device over the lost file of another user, and
`heldFileOwnName` sends the name and the type of the device in the new edit, and both break `noOverwrite`,
which also counts a name or a type of another user. The base of the new edit has no variant: on the first base
it is refused, which the user sees, and the traces `keptAnswerTest` and `pageFirstTest` fail. Nor has the check
after a `conflict`: without it the user decides a file that the server could take again, no property breaks,
and `foldedTest` fails. The base that a command takes over from the first one whose place it took has no
variant: with its own base the command is refused, which the user sees, and no property breaks.

`syncOneCopy` empties the copy on the screen at a new epoch in place of loading a second one, and breaks
`screenStays`. `rebuild_test` shows a second copy too early and reads the copy and not the screen, because
the write that this copy lacks goes again and shows over it.

The client of the model follows [the rule for a lost answer](API.md#a-lost-answer), and the traces of
`rename_test` and `rename_outbox_test` hold it. A page proves a waiting or an expired rename by either cell,
and it gives the number of the cell that it carries. A later command that sets one cell, names the rename as
its base and has written proves the rename too, and it names no number of it. An applied rename proves no
command that it names. So the client shows its copy for the other cell, which can be older than the rename. A
command keeps what its user saw, `saw`, apart from the versions that it sends, `base` and for a rename
`toBase`. The server of the model reads the versions that are sent, and `noLostUpdate` reads `saw`.
`renameFromOldDialogTest` saves a dialog that showed no new name after a page brought one, and the rename is
refused. A client that sent the version of that page breaks `noLostUpdate` in that trace.
`renameFromOldDialogOldNameTest` does the same for the old name, which another client took off and put back,
and a client that sent the version of the page for the old name breaks `noLostUpdate` there.
`renameRefusalLostTest` holds that a stored refusal ends the wait of a rename whose answer was lost.
`ownWritesStay` holds the client to a value whose answer named its number, and holds that a waiting command
of the client never shows over a later version of its own that an answer or the copy of its epoch holds.
On a cell older than an applied rename, `noLostUpdate`, `nameStays` and `nothingDropped` hold instead, and
the traces that show such a cell end with an edit of it in a conflict or in an equal value. No edit takes the place of an unsent rename. A
rename goes aside with a command that it names for either cell, and the device refuses a rename that names,
for either cell, a command which was put aside or another version than an unsent edit of that cell.

### Release verification

Use the Tier 1 sandbox tests for backend and wire behavior and the Tier 1 VMs
for deployment behavior.

The operations VM covers fresh installation, rejection of earlier database
histories, retry after failed baseline application, single-server startup,
SIGTERM and its drain deadline, and health
checks during dependency outages. With RustFS stopped, liveness stays at `204`
and readiness returns HTTP `503` within the probe's four-second limit. After
the restart, readiness returns `204` again. The same holds while PostgreSQL
is frozen. A client-side timeout does not satisfy the readiness check.

The [operations VM](../nix/checks/nixos-operations/test.py) checks a
fresh migration against the expected catalog digest and the SHA-384
checksum of the initial SQL file. Before `xotero init`, the VM verifies
that `storage_policy.max_issued_presign_ttl` is zero and that no libraries
or identities exist. Repeating the migration preserves all tables and
sequences.

The VM checks three migration failures separately. It tries an unknown
version with a valid checksum, a known version with a bad checksum and
an incomplete migration. It also checks that a fresh installation fails
if the search path selects a schema other than `public`.

On an incompatible database, the VM tries
`migrate`, `init`, `serve` and `maintenance gc --once`. Each command
fails before the API listener opens. The schema, tables, sequences
and bucket listing stay unchanged.

Production readiness needs more. See the [release plan](ROADMAP.md#releases).

## Current status

The flake registers these checks on x86_64-linux:

- `checks.x86_64-linux.account-page`
- `checks.x86_64-linux.backend-only-closure`
- `checks.x86_64-linux.client`
- `checks.x86_64-linux.client-accounts-chromium`
- `checks.x86_64-linux.client-accounts-firefox`
- `checks.x86_64-linux.client-dependencies`
- `checks.x86_64-linux.client-faults-chromium`
- `checks.x86_64-linux.client-faults-firefox`
- `checks.x86_64-linux.client-faults-variants`
- `checks.x86_64-linux.client-frame-chromium`
- `checks.x86_64-linux.client-frame-firefox`
- `checks.x86_64-linux.client-groups-chromium`
- `checks.x86_64-linux.client-groups-firefox`
- `checks.x86_64-linux.client-library-chromium-1`
- `checks.x86_64-linux.client-library-chromium-2`
- `checks.x86_64-linux.client-library-chromium-3`
- `checks.x86_64-linux.client-library-firefox-1`
- `checks.x86_64-linux.client-library-firefox-2`
- `checks.x86_64-linux.client-library-firefox-3`
- `checks.x86_64-linux.client-lookup-chromium`
- `checks.x86_64-linux.client-lookup-firefox`
- `checks.x86_64-linux.client-notes-chromium`
- `checks.x86_64-linux.client-notes-firefox`
- `checks.x86_64-linux.client-reader-chromium`
- `checks.x86_64-linux.client-reader-firefox`
- `checks.x86_64-linux.client-restore-chromium`
- `checks.x86_64-linux.client-restore-firefox`
- `checks.x86_64-linux.client-restore-variants`
- `checks.x86_64-linux.client-trial`
- `checks.x86_64-linux.clippy`
- `checks.x86_64-linux.demo`
- `checks.x86_64-linux.formatting`
- `checks.x86_64-linux.integration`
- `checks.x86_64-linux.links`
- `checks.x86_64-linux.nixos-admin`
- `checks.x86_64-linux.nixos-backend-boot`
- `checks.x86_64-linux.nixos-client`
- `checks.x86_64-linux.nixos-install-config`
- `checks.x86_64-linux.nixos-operations`
- `checks.x86_64-linux.nixos-translation`
- `checks.x86_64-linux.quint-held-file`
- `checks.x86_64-linux.quint-sync-edits`
- `checks.x86_64-linux.quint-sync-families`
- `checks.x86_64-linux.quint-sync-renames`
- `checks.x86_64-linux.quint-sync-restores`
- `checks.x86_64-linux.quint-sync-tests`
- `checks.x86_64-linux.quint-sync-variants`
- `checks.x86_64-linux.quint-tickets`
- `checks.x86_64-linux.quint-uploads`
- `checks.x86_64-linux.rust-dependencies`

Structure status:

- repository root has a Cargo workspace, so `cargo clippy` works from the
  repository root;
- Nix expressions live under `nix/`;
- `xotero/src/main.rs` is reduced to bootstrap logic;
- HTTP handlers live under `xotero/src/handlers/`;
- middleware, headers, and path checks live under `xotero/src/http/`;
- store facade remains in `xotero/src/store/mod.rs`, with each domain in its own
  module.

The standalone Linux release builds the backend and the translation engine
separately. The operations VM starts the backend and exercises its
authenticated HTTP service.

## Evidence for the alpha

Task 1402 reads these tables. Each row names what proves a promise on the code of today: a test
by its file and its name, and the check that runs it. A check is written without
`checks.x86_64-linux.`, and `client-notes` stands for `client-notes-chromium` and
`client-notes-firefox`. Task 1401 read each named test against its row.

### The security work

The rows are the sentences of the column "Test" in the
[security work](ROADMAP.md#security-work), for the phases up to 3.

| Sentence of the roadmap | What proves it | Check |
| --- | --- | --- |
| A note with known attacks runs nothing | [`notes.ts`](../client/trial/notes.ts), "hostile notes" and "hostile text that is pasted": the 124 attacks of `client/test/hostile.ts`, shown, edited and pasted. `tree.test.ts` holds the parser | `client-notes`, `client` |
| The policy blocks an injected script | [`frame.ts`](../client/trial/frame.ts), "scripts in a note" and "what the headers forbid". `served.py` compares what nginx sends with `client/headers.json` | `client-frame`, `nixos-client` |
| CI fails on a known bad package | The lock files under `refused/` of both checks, with `minimist` 1.2.0 and `smallvec` 1.6.0 | `client-dependencies`, `rust-dependencies` |
| Hostile notes make no request and run nothing | `notes.ts`, "hostile notes": no request leaves for an address other than the API and the bucket | `client-notes` |
| Hostile names make no request and run nothing | [`library.ts`](../client/trial/library.ts), "hostile values": nothing runs, no image or script is made, and a file name is plain. [`lookup.ts`](../client/trial/lookup.ts), "hostile answers", reads the requests. `files.rs`, `a_download_is_signed_with_its_disposition_and_a_type_from_the_list` | `client-library`, `client-lookup`, `integration` |
| Hostile PDFs make no request and run nothing | [`reader.ts`](../client/trial/reader.ts), "a hostile file" and "hostile annotations". `pdf.test.ts` has the script and the address in Node | `client-reader`, `client` |
| Each cell of the table in ADR 1005 for commands, feed, notes, search, export and files | [`permissions.rs`](../integration/tests/permissions.rs): 46 cells, 46 tests, and `every_cell_of_the_table_of_adr_1005_has_a_test`. The 24 cells of the four rows on records and files each ask the changes, the text of a note, an export and the list, or the download and the search, or three commands, or the upload, its finish, `attachment.set_file` and the text. [`groups.ts`](../client/trial/groups.ts), "the table", compares the screens | `integration`, `client-groups` |
| The copy and the files of a removed member are gone after contact | [`accounts.ts`](../client/trial/accounts.ts), "lost access to a group". `leave.test.ts`, "lost access to a group": the cells go, and so do the bytes of a file that the device kept. `groups.ts`, "a removed member" | `client-accounts`, `client`, `client-groups` |
| The texts of edits that were not decided, the refused texts and the files that were not attached stay until the user dismisses them | The same two scenarios: the edit and the file are kept as `lost`, and nothing of them is on the disk after the dismissal. `copy.test.ts`, "leaves of a lost library the texts that the server did not take, and no file", has the refused text | `client-accounts`, `client` |
| Storage is empty without the box and after sign-out | `accounts.ts`, "without the box", also in a private window of Firefox, and "a sign-out". [`run.ts`](../client/trial/run.ts) has a device without the box | `client-accounts`, `client-faults` |
| The worst request | [`memory.rs`](../integration/tests/memory.rs), the eleven tests `the_worst_…_within_its_reserve` and `every_kind_of_work_in_the_table_has_a_worst_request` | `integration` |
| Eight accounts at once | `memory.rs`, `eight_accounts_finish_the_work_of_the_gate_within_the_total` and `the_smallest_total_holds_and_work_goes_on` | `integration` |
| The bucket test of task 1106 | [`bucket_contract.rs`](../integration/tests/bucket_contract.rs), the four tests with `sha256` in their names that store or refuse | `integration` |
| After a restore a revoked key, an old invitation and an old session are refused | [`restored.rs`](../integration/tests/restored.rs), `everything_that_gave_access_ends_and_a_password_stays`. The operations VM asks with the old key | `integration`, `nixos-operations` |
| The server refuses to start when the mark in the bucket is ahead of the database | `bucket_mark.rs`, `a_restored_database_is_not_served_before_the_command` and `a_backup_from_before_an_earlier_restore_is_noticed`. The operations VM sees status 78 | `integration`, `nixos-operations` |
| The logs of a test run contain no signed address and no key | `files.rs`, `the_log_of_an_upload_and_a_download_holds_no_signed_address_and_no_key`. `authorize.rs`, `the_login_page_hands_a_listed_ui_a_session_through_a_code`, for the tokens of a session. The operations VM reads the whole journal of the unit for keys, tokens and a password | `integration`, `nixos-operations` |
| A hostile answer of the translation server is refused | [`translation.rs`](../integration/tests/translation.rs): seven tests of answers that are too large, too slow, a redirect, another status, broken off, or hostile to a conversion or an export, such as `an_answer_that_is_too_large_is_refused`. `each_refusal_of_the_mapping_reaches_the_answer` | `integration` |
| An identifier that is an address is refused | `translation.rs`, `an_identifier_that_is_an_address_is_refused_before_a_request_leaves` | `integration`, `nixos-translation` |
| Conversion and export make no connection | The translation VM, "the process for files opens no connection" | `nixos-translation` |

Two rows have a part that no check reads. The log of nginx and the console of the client are
not searched for a signed address. A hostile name is tested in the fields of the library and in
an answer of a lookup, and the request list is read in the second only.

### The conditions of the acceptance

The rows are the [conditions that are due before alpha](ROADMAP.md#conditions-of-the-acceptance).

| Weak point of the gate | Settled at | Where the documents say so | What proves it today |
| --- | --- | --- | --- |
| The prototypes were not reviewed | 1113, 1118, 1205, 1206, 1303, 1305, 1401. The laptop is open | [GATE.md](GATE.md), one section for each task | [The rows of the gate](#the-rows-of-the-gate-on-the-code-of-today), below |
| The time of the model check | 1110 | [ROADMAP.md](ROADMAP.md#conditions-of-the-acceptance): 24 minutes | The seven `quint-` checks |
| The model has no permissions, limits, parents or trash | 1113, 1117, 1118 | [The table of routes and the permissions](#the-table-of-routes-and-the-permissions) | `commands.rs`, `a_move_follows_the_base_and_refuses_a_cycle_and_a_parent_out_of_the_library` and `the_trash_follows_the_base`. `permissions.rs`. `memory.rs`. All in `integration` |
| Files, accounts, libraries and a second digest | 1114, 1117, 1119, 1207 | [The upload model against the server](#the-upload-model-against-the-server), [DESIGN.md](DESIGN.md#times) | `upload_traces.rs` and `upload_rules.rs`. `files.rs`, `two_files_race_for_one_attachment_and_the_second_is_a_conflict`. `restores.rs`, `into_the_same_bucket_with_an_upload_and_a_delete_that_arrive_late`. `uploads.rs`, `an_upload_can_be_finished_after_its_form_and_not_after_its_body_time` |
| Only the pinned RustFS was tested for SHA-256 | 1114 | [DESIGN.md](DESIGN.md#what-xotero-asks-of-a-bucket), [Testing another bucket](#testing-another-bucket) | `bucket_contract.rs` against the bucket that `XOTERO_TEST_S3_ENDPOINT` names. The checks run it on the pinned RustFS |
| A new epoch, a purge, creations, large notes, three devices | 1202, 1206 | [GATE.md](GATE.md#1206-a-restore-and-an-update) | `client-faults` and `client-restore`, with `check.ts` |
| The check of the fault trial was not read | 1202 | [The sync model against the server](#the-sync-model-against-the-server) | `rules.rs`, `every_rule_of_the_model_has_a_side_and_a_test` and `every_test_of_the_client_that_a_rule_names_exists`. `client-faults-variants`, `client-restore-variants` and `check.test.ts`. No check drops a rule. The tasks did so once with patches outside the repository |
| Most figures come from one workstation | Open | [GATE.md](GATE.md#1401-the-browser-rows-on-the-code-of-the-candidate) has the workstation | [The browser rows on a laptop](#the-browser-rows-on-a-laptop) |
| One first load in Firefox took 110 seconds | Open | The same section: ten loads on the workstation | Ten loads in Firefox on a laptop, with the same steps |
| Memory for 30 seconds with another driver | 1118 | [GATE.md](GATE.md#more-accounts-than-fit): four runs of an hour | `memory.rs`, the four tests of accounts at once, for 5 seconds in `integration` and for an hour by hand |
| The size of the database under edits | 1113 | [GATE.md](GATE.md#size) and the decision of 2026-12-23 | No check. The tool is not in the repository |
| Limits and reserves were proposals | 1114, 1118 | [GATE.md](GATE.md#1118-the-memory-of-the-server), [ADR 1006](adr/1006-admission-and-memory.md#settled-by-task-1118) | `routes.rs`, `the_reference_names_the_limits_of_the_code`. `files.rs`, `a_text_with_more_distinct_words_than_the_index_takes_is_refused_by_name` and `a_text_that_the_index_does_not_take_in_time_is_refused_by_name` |
| The annotation trial and what it left out | 1305 | [The PDF reader in a browser](#the-pdf-reader-in-a-browser) | `client-reader`: "each kind on each page" with vertical text, text from right to left and a scan, "a finger", "the keyboard", "two devices" and "a kill" |
| Tabs of an old and a new version together | 1301 | [The page and its updates in a browser](#the-page-and-its-updates-in-a-browser) | `frame.ts`, "an update waits for its tabs" and "an update that is killed". `client-frame` |
| An order to delete the copy and an ended session | 1112, 1205 | [DESIGN.md](DESIGN.md#accounts-and-logins) | `delete_copy.rs`, `a_device_is_told_to_delete_its_copy_and_an_ended_session_is_not`. `accounts.ts`, "an ended session", "an order to delete the copy", "an order after the session has ended" and "lost access to a group". `integration`, `client-accounts` |
| A hidden tab on a computer | 1202 | [DESIGN.md](DESIGN.md#one-owner-among-the-tabs) | `tab.test.ts`, "a hidden tab on a computer goes on syncing". `client` |

#### The rows of the gate on the code of today

| Row of the gate | Figures on the reviewed code | What runs it today |
| --- | --- | --- |
| First load of 100,000 items | [1303](GATE.md#1303-the-screens-with-100000-items) and [1401](GATE.md#1401-the-browser-rows-on-the-code-of-the-candidate), on the workstation | [`load.ts`](#the-first-load-of-a-large-library), by hand |
| Opening the list after that | The same two sections | `load.ts`, by hand |
| Memory that the client adds, and stored bytes | 1401, on the workstation | `load.ts`, by hand |
| A start without "Remember this device" | [1205](GATE.md#1205-the-start-without-a-stored-copy) and 1401, on the workstation | `load.ts --without-box`, by hand |
| A full disk | None | `lookup.ts`, "a full disk", and `frame.ts`, "an update on a full disk", in Chromium only. `tab.test.ts`, "a full disk". `library.ts`, "added files on a full disk", in Chromium only, for the files that make room. No check fills the disk of Firefox |
| A browser that refuses persistent storage | None | The browsers of the trials do not grant it, so every trial that kills a browser runs without it. No trial asserts that |
| Annotations on PDF.js | [1305](GATE.md#1305-the-reader-of-the-client) | `client-reader`, "each kind on each page" |
| The worst request, page and search | [1118](GATE.md#the-worst-request-of-each-kind) | `memory.rs` in `integration` |
| Eight accounts at once | [1118](GATE.md#more-accounts-than-fit) | `memory.rs` in `integration` |
| 100 commands in one request | [1113](GATE.md#time-of-a-request-and-of-a-page), [1118](GATE.md#the-time-of-a-request) and [1403](GATE.md#both-together) | No check. The tool is not in the repository |
| Database size | [1113](GATE.md#size) | No check. The tool is not in the repository |
| Faults | [1206](GATE.md#1206-a-restore-and-an-update) | `client-faults`, `client-restore` |

The row on the phone is not run again.

#### The browser rows on a laptop

The owner runs these rows on a laptop, once now and once on the candidate. Task 1401 did not
run these steps on macOS.

The figures of the load come from `load.ts`. It needs Node and a browser, and no server.
`--binary` names the program of an installed browser, so the versions are those that a user has:

```sh
nix develop
cd client
npm ci
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
firefox=/Applications/Firefox.app/Contents/MacOS/firefox
node trial/load.ts --browser=chromium --binary="$chrome" --runs=5
node trial/load.ts --browser=firefox --binary="$firefox" --runs=10
node trial/load.ts --browser=chromium --binary="$chrome" --runs=10 --items=10000 --without-box
node trial/load.ts --browser=firefox --binary="$firefox" --runs=10 --items=10000 --without-box
node trial/load.ts --browser=chromium --binary="$chrome" --runs=5 --screens
node trial/load.ts --browser=firefox --binary="$firefox" --runs=5 --screens
```

Close the other programs first. Each command prints one line for each run and then the median
with the lowest and the highest value. A run over its limit marks the figure `OVER`, also when
it prints as the limit after rounding, and the command ends with status 1. The first four
commands time the question for the list. The last two time the page, from opening the account
to the first rows on the screen. The program has no limit for those. Copy the highest run too,
because the gate asks for 1 second to the list and the two ways of timing differ. Copy the last lines into [GATE.md](GATE.md), with the model of the laptop and
the versions of the browsers. The second command is the ten loads in Firefox that the
[conditions](ROADMAP.md#conditions-of-the-acceptance) ask for.

The other two rows need the client of an installation, with a person at the keyboard.

1. Open the client in Chrome and in Firefox and sign in with "Remember this device".
2. Add a PDF with two columns, one with vertical text or text from right to left, and a scan.
   Open each. Make one annotation with each tool: Highlight, Underline, Note, Text, Area and
   Draw.
3. Reload the page. Zoom in and out, and turn the pages. Each mark has to stay on its text.
4. In Chrome, open the developer tools, then Application, then Storage. Tick "Simulate custom
   storage quota" and enter a number just above the megabytes that the pane shows as used.
5. Change titles until the notice "The disk is full" comes. Untick the box and reload the page.
   No change that the page showed as saved may be missing.
6. In a new profile of Firefox, sign in with "Remember this device". Do not allow it when the
   browser asks whether the site may store data in persistent storage. After ten seconds the
   button "This device" gets a mark, and its dialog says "The browser may delete the copy on this
   device". Turn the network off, change
   a title and end the browser with `kill -9`. Start it again with the network still off. The
   title is there, and it waits for the server.

### The alpha criteria

The rows are the four points of the [alpha](ROADMAP.md#alpha).

| Criterion | What proves it | Check |
| --- | --- | --- |
| The alpha scope works end to end on one candidate | The table below, and the demo, in which two browsers use one installation | `demo` |
| A fresh installation was done from the documentation | The client VM installs with the module on two host names, runs `xotero init` and the start as the README has them, and signs in from Chromium and Firefox. `readmeModule` evaluates the module that the README prints | `nixos-client`, `nixos-install-config` |
| An update of the client was done from the documentation | The same VM switches to a system with another client. The open page keeps its build and offers the update. The VM switches with its own command and not with `nix flake update xotero` of the README | `nixos-client` |
| A restore was done from the documentation | The operations VM, "an operator restores a backup by following the documentation", with the commands and the answers of the README | `nixos-operations` |
| The permission tests and the tests of the security work pass | [The security work](#the-security-work), above | The checks of that table |
| A change of the schema or the API comes with a migration | The operations VM compares the catalog and the checksum of the baseline, and the server refuses another checksum. `migrations.test.ts` wants a stored database for each local schema. `routes.rs`, `a_request_that_names_no_accepted_protocol_gets_426_where_its_row_asks_for_one` | `nixos-operations`, `client`, `integration` |

[`nix/checks/readme.nix`](../nix/checks/readme.nix) lists fifteen commands and options of the
README: the question to the bucket, `xotero init`, the start, the stop, `pg_dump`, `dropdb`,
`createdb`, `pg_restore`, the name of the mark, `xotero-restored` with its four answers, and the
start of the server and the timer.
The two VM checks take them from this list. Each one has to equal a code span of the README or
a line of one of its code blocks. The evaluation of both checks fails for one that does not, and
names it. So a changed command fails in the README, and a shorter one fails in the list. The
checks compare commands. No record shows a person who installed and restored with the README
alone, which is what task 1401 asks for.

No check does a restore across two versions of the schema, because there is one version.

| Row of the [alpha scope](ROADMAP.md#alpha-scope) | Scenarios | Check |
| --- | --- | --- |
| Personal libraries and private groups with roles and editing rules | `groups.ts`, "the table" and "a rule and a role that change" | `client-groups` |
| Items, collections, tags with colours, notes with images, linked URLs, links between items, who added an item | `library.ts`, "the scope, online" and "the scope, offline". `notes.ts`, "images". `library.ts`, "a library to read", for who added an item. `library.ts`, "a tag that is renamed" and "a new name that is not taken", for a tag that is renamed or deleted in the whole library | `client-library`, `client-notes` |
| Trash and permanent deletion | `library.ts`, the two scopes, "a late deletion" and "a deletion in parts" | `client-library` |
| Files, opened and pinned for offline use | `library.ts`, the two scopes: a second device downloads a file, keeps it and opens it without a connection. "Parts that were never opened" and "files that a device does not keep" for a file that the device added, with the setting on and off | `client-library` |
| Reading a PDF and annotating it | `reader.ts`. `library.ts`, "a file in the reader" | `client-reader`, `client-library` |
| Adding an item by DOI, ISBN, PMID or arXiv id | `lookup.ts`, "by identifier", with a fake process for lookups. No check asks a service on the internet | `client-lookup` |
| RIS and BibTeX in both directions | `lookup.ts`, "from a file" and "an export", with the real translation server | `client-lookup`, `nixos-translation` |
| Search over metadata offline, over the text of files online | `library.ts`, "the scope, offline", "a word of every part" and "the text of files" | `client-library` |
| Resolving a conflict by choosing a version | `notes.ts`, "conflicts" and "a newer version" | `client-notes` |
| A duplicate of an item, and a copy of items with their files into another library | `library.ts`, "a duplicate of an item", "a copy without the box", "a copy of the rows that the list shows" and "a menu and a copy that wait for the list". `groups.ts`, "a copy into another library" | `client-library`, `client-groups` |
| Chromium and Firefox on a computer | Every trial has a check for each browser | The `client-` checks, `nixos-client` |
