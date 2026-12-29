# xotero

A self-hosted, multi-user reference manager. One deployment holds many users
and their groups, with no third-party cloud. Metadata lives in PostgreSQL and
attachment bytes live in S3-compatible storage.

The server keeps records and files behind an [API](docs/API.md) of its own.
The client in `client/` runs in Chromium and Firefox. It keeps a copy of each
library on the device, so a user finds, adds, changes and deletes items with
and without a connection.

> **Status: alpha candidate.** No release exists yet. The API, the schema and
> the options of the NixOS module can still change, and the server has not
> received a security audit. [Status](#status) says what works and what does
> not.
>
> See [`docs/ROADMAP.md`](docs/ROADMAP.md) for the release plan and debt list, and
> [`docs/DESIGN.md`](docs/DESIGN.md) for how the system works.

## Try the demo

You need Linux and [Nix](https://nixos.org/download/). One command starts the
server, PostgreSQL, a bucket and the client on your machine, with made-up data:

```sh
nix --extra-experimental-features 'nix-command flakes' run github:mulatta/xotero#demo
```

The first run compiles xotero and RustFS, which takes a while and several
gigabytes of disk. Later runs start in seconds. The demo then prints an address,
a user name and a password. Open that address in Chromium or Firefox on the same
machine, and sign in. A second account shares a group with the first one.

- **Stop.** Ctrl-C ends every process. The data and the accounts stay in
  `~/.local/state/xotero-demo` for the next start. Delete that folder to begin
  with new data.
- **Ports.** The demo takes the ports 8480 to 8483 on `127.0.0.1`. To choose
  others, add `-- --port 9480` to the command. The browser keeps a copy of the
  library for each address, so sign in again after a change of the port.
- **Without a connection.** Tick "Remember this device" when you sign in. The
  client then starts and works while the demo is stopped.
- **Internet.** Only the lookup of an identifier, such as a DOI, uses it. The
  demo sends the identifier to public catalogues.

Do not keep your own library in the demo. A newer xotero may refuse the data of
an older demo, and nothing deletes the files of deleted items. To install xotero,
follow [Deployment](#deployment).

## How it works

- **Server.** A Rust/axum service backed by PostgreSQL.
- **Client.** Static files that any web server can serve. With "Remember this
  device" the client keeps the libraries in the browser and starts without a
  connection. Without it nothing stays on the device.
- **Sync.** The client sends each edit as a command that names the version
  the user saw. The server applies the command, or refuses it and the client
  keeps the text for the user to decide.
- **Files.** The browser sends the bytes of a file to the bucket and reads
  them from there, with requests that the server signs.
- **Lookup, import and export.** Zotero's translation server finds an item by
  DOI, ISBN, PMID or arXiv id and converts RIS and BibTeX. It runs as two
  sandboxed processes, and a deployment can leave it out.
- **Accounts.** xotero stores accounts with Argon2id password hashes and
  serves its own login page. A server command registers the first
  administrator, and further users join through invitations. Email is never
  an identity key.
- **Credentials.** Every request carries a credential in a header: the
  access token of a login session or an API key. No cookie is a credential,
  so a browser UI can run on any HTTPS origin that the deployer lists.
- **Groups.** Group roles are owner, admin, and member.
- **API keys.** Keys are stored as digests and owned by a user. A key names
  the libraries it reaches, and for each whether it may write and whether it
  may read files. A key expires
  after 7 days unless its user chooses another expiry. A revoked key stops
  working on the next request.

[API.md](docs/API.md) holds the wire contract and the rules for a client.

## Flake outputs

| Output | Purpose |
| --- | --- |
| `packages.<system>.xotero` | Server binary |
| `packages.<system>.xotero-client` | Static files of the client |
| `packages.<system>.demo` | The [demo](#try-the-demo), on Linux only |
| `nixosModules.xotero` | systemd service, local PostgreSQL, credentials, and nginx for the client and the API |
| `packages.<system>.translation-server` | Zotero's translation server at pinned revisions. The server reaches it through two processes, one for lookups and one for files |
| `overlays.default` | Adds `pkgs.xotero`, `pkgs.xotero-client` and `pkgs.translation-server` |

## Deployment

The NixOS module installs the server, PostgreSQL and the client. nginx serves
the client and the API on two host names. You bring these things:

- **Two host names** that point to the machine, one for the API and one for the
  client. Nothing else may run on the host name of the client, because a script
  there can read the whole library of its user.
- **A bucket** on an S3-compatible server, for xotero alone.
  [Prepare the bucket](#prepare-the-bucket) says what it has to do.
- **Three secrets** in files: the access key and the secret key of the bucket,
  and a password of 12 to 128 characters for the first administrator. Store them
  with sops-nix, clan vars, or another secret manager.

### Install on NixOS

1. Add the flake as an input, and pass `inputs` to your modules with
   `specialArgs = { inherit inputs; };`.

   ```nix
   inputs.xotero.url = "github:mulatta/xotero";
   ```

2. Add this module to the machine, with your names and paths.

   ```nix
   {
     config,
     inputs,
     pkgs,
     ...
   }:
   {
     imports = [ inputs.xotero.nixosModules.xotero ];
     nixpkgs.overlays = [ inputs.xotero.overlays.default ];

     services.xotero = {
       enable = true;
       publicUrl = "https://xotero.example.test"; # the API

       client = {
         enable = true;
         origin = "https://library.example.test";
       };

       translationServer.enable = true; # lookup, import and export

       s3 = {
         endpoint = "https://s3.example.test";
         region = "us-east-1";
         bucket = "xotero";
         accessKeyFile = config.sops.secrets."xotero/s3-access".path;
         secretKeyFile = config.sops.secrets."xotero/s3-secret".path;
       };
     };

     services.nginx.virtualHosts = {
       "xotero.example.test" = {
         enableACME = true;
         forceSSL = true;
       };
       "library.example.test" = {
         enableACME = true;
         forceSSL = true;
       };
     };
     security.acme = {
       acceptTerms = true;
       defaults.email = "admin@example.test";
     };
     networking.firewall.allowedTCPPorts = [
       80
       443
     ];

     environment.systemPackages = [ pkgs.xotero ]; # for xotero init and xotero user
   }
   ```

   The module creates the two virtual hosts, and you add the certificates to
   them. For a certificate of your own, set `sslCertificate` and
   `sslCertificateKey` in place of `enableACME`.

   The virtual hosts listen on the ports 80 and 443. If `client.origin` or
   `publicUrl` names another port, add it to
   `services.nginx.virtualHosts.<name>.listen` with `ssl = true`, and open it in
   the firewall. That option replaces both default ports, and `enableACME` needs
   port 80, so list it there too.

   The module sets the body limit and the buffering for the API. If you already
   have a location `/` on that virtual host, the evaluation names the lines that
   you have to remove from it.

   `translationServer.enable` starts the two translation processes. A lookup
   sends the identifier to public catalogues. Without the option the client
   says that lookup, import and export are not available.
3. Switch to the configuration. The switch reports that `xotero.service` failed,
   because the service ends with status 78 until the next step is done.
4. [Register the first administrator](#register-the-first-administrator).
5. Open `https://library.example.test` and sign in.

`client.origin`, `publicUrl` and the settings of the bucket are the only place
for the three origins. The module writes them into the settings of the client,
into its content security policy and into the list of origins that may receive a
session. An evaluation fails for an origin that no browser could use, and for a
port on which nginx does not listen.

Without `client.enable` the module configures no nginx.
[Use another proxy](#use-another-proxy) says what the proxy has to do then.

### Prepare the bucket

The browser sends files to the bucket and reads them from there, with requests
that the server signs. The server connects to the bucket too. It checks each
upload, deletes files that are no longer used, and keeps an object of its own
there.

- `s3.endpoint` must be an address that both the server and the browsers of your
  users reach, with HTTPS. An address such as `http://127.0.0.1:9000` works only
  for a browser on the same machine.
- The keys must allow the server to list the bucket, to read, write and delete
  objects, and to list and abort multipart uploads.
- The server accepts a certificate of the bucket only from a public certificate
  authority.
- The bucket must answer the CORS requests of the client. Allow the origin of
  the client, the methods `GET` and `POST`, and every request header. RustFS
  takes the origin from `RUSTFS_CORS_ALLOWED_ORIGINS`.

The bucket is named `xotero` unless you set `services.xotero.s3.bucket`, or
`XOTERO_S3_BUCKET` without the NixOS module. Earlier versions used the name
`zotero`. If you never set the name, your files are in the bucket `zotero`. Set
the name to `zotero` before you update. Otherwise the server starts without your
files and logs `there is no bucket named "xotero"`, and `/health/ready` answers
`503`. No file is lost, and the files are back once the name is right.

Only the pinned RustFS is tested. Cloudflare R2 does not work, because it takes
[no upload with a form](https://developers.cloudflare.com/r2/api/s3/presigned-urls/).
For another server, run the [bucket tests](docs/TESTING.md#testing-another-bucket).
They do not cover CORS, so ask the bucket for it as a browser does:

```sh
curl -sS -o /dev/null -D - -X OPTIONS https://s3.example.test/xotero \
  -H 'Origin: https://library.example.test' \
  -H 'Access-Control-Request-Method: POST'
```

The answer must have the header `access-control-allow-origin` with the origin of
the client or `*`.

### Use another proxy

Skip this section if the module configures nginx through `client.enable`.

Bind the server to a loopback address behind a reverse proxy that ends TLS, and
expose it only over HTTPS. The proxy forwards every path to xotero and adds no
identity. xotero authenticates each request itself, from the access token or API
key in its header. The login page hands a session only to an HTTPS origin, and
the account page at `/v1/account` needs an HTTPS `publicUrl`.

xotero's listener has no header read timeout or idle timeout, and it reads most
request bodies without a deadline. So the proxy has to do this:

- Close a connection whose request header does not finish, whose request body
  stops arriving, or that sits idle between requests.
- Read the whole request body before it sends the request to xotero. Otherwise
  about twenty clients that begin a login and never finish it take all the
  memory of the default configuration, and every other request gets `503`.
- Accept request bodies up to 16 MiB, and limit the size of the headers.

Nginx does the first two by default. It needs `client_max_body_size 16m`, and
`proxy_request_buffering` has to stay on.

xotero itself closes a connection that accepts no response bytes for
`sendStallTimeoutSeconds`, 300 by default, which matters behind a proxy that
does not buffer responses. While other requests wait for
[memory](docs/DESIGN.md#memory), xotero closes a connection that has not taken
its whole response within 10 seconds.

To serve the client with another web server, list its origin in
`services.xotero.uiOrigins` and follow
[What the static server sends](docs/DESIGN.md#what-the-static-server-sends).

### Register the first administrator

The database of the service user and the bucket must be empty. xotero does
not take the database of an earlier development version. That includes every
revision up to the tag `pre-0.0.1`, which served the Zotero Web API. xotero
refuses such a database before it changes the database or the bucket.

The database needs the PostgreSQL extension `btree_gin`, which ships with
PostgreSQL. Some distributions put it in a separate contrib package. `init`
and `xotero migrate` create it, and the owner of the database may do that
without superuser on PostgreSQL 13 and later. The local database of the NixOS
module needs no step. For a role that does not own its database, run
`CREATE EXTENSION btree_gin` in the database as a superuser first. Otherwise
`init` exits with status 1 and a message that names the extension.

Run `init` with the `xotero` binary of the configured package. Put the
administrator's password in a file that the service user can read. `init`
drops one trailing newline from the file.

```sh
sudo -u xotero env XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' \
  xotero init --username alice --display-name Alice \
  --password-file /run/secrets/xotero/admin-password
sudo systemctl start xotero.service
```

The administrator then signs in to the client at `client.origin`. The account
page at `/v1/account` on the public URL lists the sessions and the API keys
of an account and changes its password.

`init` applies the database baseline and then registers the first administrator
in an account transaction. It prints the allocated user ID. Run it once per
database. The service exits with status 78 if registration is incomplete.
Until `init` or `xotero migrate` applies the database baseline, each scheduled
`xotero-gc.service` run fails and logs that the database schema is not
installed. The collector does not wait for the first administrator.
With the service stopped, a repeat `init` exits with status 78 and leaves the
original account intact. After a restore from a backup, run
[`xotero restored`](#restore-a-backup) before the server starts.

For an external PostgreSQL instance, use a PostgreSQL password file in a
one-shot unit. SQLx requires that the group and other users have no access
to the password file. The unit copies the systemd credential to a private
runtime directory, which systemd removes when the unit exits. Replace the
binary path with the configured package's binary. Connect directly or through
a session-mode pooler. The service sets the statement and lock timeouts with
`SET` on each new server pool connection, so they hold through a pooler that
drops the `options` startup parameter.

```sh
sudo systemd-run --wait --pipe --collect --uid=xotero --unit=xotero-init \
  --property=LoadCredential=pgpass:/run/secrets/xotero/postgres-pgpass \
  --property=LoadCredential=password:/run/secrets/xotero/admin-password \
  --property=RuntimeDirectory=xotero-init --property=RuntimeDirectoryMode=0700 \
  --expand-environment=no \
  --setenv='XOTERO_DATABASE_URL=postgres://xotero@db.example.test/xotero' \
  /bin/sh -ec 'umask 077; export PGPASSFILE="$RUNTIME_DIRECTORY/pgpass"
    /run/current-system/sw/bin/cat "$CREDENTIALS_DIRECTORY/pgpass" > "$PGPASSFILE"
    exec "$@" --password-file "$CREDENTIALS_DIRECTORY/password"' sh \
  /path/to/xotero/bin/xotero init --username alice --display-name Alice
```

### Invite a user

An account other than the first comes from an invitation. Create one with
the service user and the same database URL as `init`.

```console
$ sudo -u xotero env XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' \
    xotero user invite --username bob --display-name Bob
link: /v1/auth/accept#xoi…
expires: 2027-01-07T09:30:00Z
```

Put the public URL in front of the link, as in
`https://xotero.example.test/v1/auth/accept#xoi…`, and hand it to the
user. The user opens it, sets a password of 12 to 128 characters, and then
signs in with the username. The link works once and for 7 days. While it is
open, no other account or invitation can take its username.

Five failed logins in a row lock an account for 15 minutes. A browser that
has signed in to the account keeps a device cookie and can still sign in
while the lock holds. To replace a forgotten password or lift the lock,
write a new password to a file and run
`xotero user set-password --username bob --password-file <path>`. The
command also ends the account's sessions and forgets its devices.

### Memory and health probes

`memoryBytes` is the resident memory that the server stays below, 512 MiB by
default. Requests wait for each other when it is taken, and one that waits
for 30 seconds gets `503` with `Retry-After`. A larger total lets more
requests work at once. The server does not start with a total that is too
small, and its message names the least one. PostgreSQL and the translation
processes need memory of their own.
[DESIGN.md](docs/DESIGN.md#memory) explains the total. `uploadTimeout`
bounds the collector's delete of one retired blob.

Use the backend listener for the health probes. `GET /health/live` returns
`204` while the HTTP listener responds. `GET /health/ready` also runs a
PostgreSQL query and lists at most one key from the configured S3 bucket using
the server's credentials. It returns `204` when both checks succeed within two
seconds, or `503` when either fails. Grant `s3:ListBucket` for that bucket to use
the readiness probe.

### Update

Update the flake input and switch to the configuration:

```sh
nix flake update xotero
```

- The switch restarts the server. Requests in flight get up to 20 seconds to
  finish.
- nginx serves the new client at once. A page that is open keeps running. It
  looks for a new client at each start and once an hour. When it has found
  one, it says "An update is ready". The user presses "Update now", or the
  page updates when none of its tabs is visible. Edits that wait for the
  server stay on the device through the update.
- A client that is too old for the server gets `426`. It stops syncing, keeps
  its edits and asks for the update.
- An update applies the migrations that the database lacks before the server
  serves. The first one, of
  [ADR 1010](docs/adr/1010-a-library-gets-files-only-from-itself.md), ends
  every upload that was not attached yet. The devices that sent them upload
  those files again by themselves. Attached files stay.

### Back up and restore

A backup is a dump of the database and a copy of the bucket, both taken while
the server and the collector are stopped.

1. Stop the server and the collector. The command also ends a collector that
   runs. The next run deletes a blob that this collector had claimed.

   ```sh
   systemctl stop xotero.service xotero-gc.timer xotero-gc.service
   ```

2. Dump the database in the custom format of PostgreSQL.

   ```sh
   sudo -u xotero pg_dump --format=custom xotero > xotero.dump
   ```

3. Copy every object of the bucket with the client of your bucket, for
   example:

   ```sh
   aws s3 sync --endpoint-url https://s3.example.test \
     s3://xotero /var/backup/xotero-bucket
   ```

4. Start the server and the timer again.

   ```sh
   systemctl start xotero.service xotero-gc.timer
   ```

Keep the dump and the copy of the bucket from the same stop. The dump holds
the accounts and their password hashes. Back up the deployment configuration
and its secrets separately in the secret manager.

The NixOS module runs the collector from `xotero-gc.timer`, hourly by
default. Each run deletes the files that nothing uses any more. It also lists
the whole bucket and queues the uploads of this database that arrived too
late to be used. Set `services.xotero.blobCollection.schedule` to change the
schedule, or set `services.xotero.blobCollection.enable` to false and run
`xotero maintenance gc --once` yourself.

The collector deletes nothing from a bucket that has the mark of another
database, or a mark that cannot be read. A new database beside a bucket that
is in use therefore gets no space back. Each run then warns in the journal
and says how many keys wait. Check the name of the bucket. If no other
installation uses it, stop the server and the collector and run
[`xotero restored`](#restore-a-backup) with `--take-over-bucket`. The command
also ends every session and API key.

A server that runs while another database takes its bucket over names that
database in the journal within a minute. If the take-over fell between its
read and its write of the mark, it first says that the bucket refused its
mark. It goes on serving. Its collector stops deleting within a minute and
warns at each run.

#### Restore a backup

A restore takes the database back in time, but not the bucket and not the
clients. `xotero restored` brings them together again. Run it after every
restore and before the server starts. The command ends every session, API
key, invitation, authorization code and device cookie. Everyone logs in
again, and every script needs a new key. Changes from after the backup are
lost. [ADR 1008](docs/adr/1008-restore-across-database-bucket-and-clients.md)
gives the reasons.

1. Stop the server and the collector with
   `systemctl stop xotero.service xotero-gc.timer xotero-gc.service`. Then
   wait one minute. Until then a delete that the collector sent can still
   reach the bucket.
2. If you restore into a new database or a new bucket, create it empty and
   configure the service to use it now. A switch of the NixOS configuration
   can start the server, so repeat step 1 after it. Check the name of the bucket
   before the switch. A server that starts with the bucket of another
   installation warns in its journal and leaves the mark of that installation
   alone, so `xotero restored` still notices the mistake.
3. Restore the dump into an empty database that the server role owns. The
   dump creates the extension `btree_gin`, which the owner of the database
   may do. With the local database of the NixOS module, the first command
   below deletes the present database:

   ```sh
   sudo -u postgres dropdb xotero
   sudo -u postgres createdb -O xotero xotero
   sudo -u xotero pg_restore --exit-on-error --dbname=xotero < xotero.dump
   ```

4. If the bucket lost objects, copy the saved objects into it under their
   original keys. Into a new bucket, copy all of them. Leave out the object
   `xotero-mark`, for example:

   ```sh
   aws s3 sync --endpoint-url https://s3.example.test --exclude xotero-mark \
     /var/backup/xotero-bucket s3://xotero
   ```
5. Check that the bucket belongs to this database alone. The command queues
   every object that the database does not name, and the collector deletes it
   about an hour later. On NixOS, run `sudo xotero-restored`. It runs
   `xotero restored` with the settings and the credentials of the service.
   Elsewhere, run `xotero restored` with the environment of the server.

   If the command stops because the mark in the bucket names another database or
   cannot be read, check the name of the bucket first. Another installation may
   have its files there. The collector deletes nothing until that mark is replaced.
   Add `--take-over-bucket` only if no other installation uses the bucket any more,
   because its files are deleted.

   If the bucket has no mark, the command says so and goes on. It cannot tell
   whether another installation uses the bucket. If the name of the bucket is
   wrong, set the right one and run the command again within the hour.
6. Answer the questions of the command. The table below lists them.
7. Compare the roles, the memberships and the disabled accounts that the
   command prints with what you know. Note each change that you have to
   repeat. A backup can bring back a role that you took from someone.
8. Start the server and the timer with
   `systemctl start xotero.service xotero-gc.timer`. Sign in, and repeat the
   changes before you let others in.

| The command asks | When | Answer in advance |
| --- | --- | --- |
| Whether to go on although a delete or an upload of the old server can still reach the bucket | A server worked with this bucket in the last 62 minutes. Wait until the time that the command prints. Go on at once only if the bucket is a copy that no server has used | `--accept-late-uploads` |
| Whether everyone has to set a new password | Always. Answer yes if someone changed a password after the backup because another person knew it. After a yes no account has a password, and you set one for each account with `xotero user set-password` | `--passwords keep` or `--passwords reset` |
| Whether to go on without the missing files | The bucket lacks a file that the database names, or holds other bytes under its key. The command lists each file. If you have the objects, copy them into the bucket and run the command again | `--accept-missing-files` |

You can run the command again at any time while the server is stopped. If it
was interrupted or ended with an error, run it again before you start the
server. After its questions about the old server and about passwords, the command writes to
the bucket that a restore has begun. From then on the server refuses to start
until the command has ended, and exits with status 78. A command that stopped
earlier has changed nothing, and the server can still start. With a new bucket
it does start, and a revoked key works again.

If you forget the command, the server usually refuses to start and names it.
Do not rely on that. The
[design](docs/DESIGN.md#the-mark-in-the-bucket) lists the restores that the
server cannot notice.

## Security

- **Authorize first.** The server authorizes a request before it reads the body.
  Lookup failures stop the request.
- **No ambient credentials.** No cookie is a credential. A browser sends a
  token only when a page puts it in a header, so a page on another site
  cannot borrow a user's session. The `xotero_device` cookie opens nothing:
  it only exempts a browser that has signed in from the login lock.
- **Stored secrets.** Passwords are stored as Argon2id hashes. Session
  tokens, authorization codes, invitation tokens, device tokens and API keys
  are stored as SHA-256 digests.
- **Short tokens.** An access token lasts 10 minutes. A refresh token works
  once, and a refresh token that is replayed later ends its session.
- **Logs.** xotero writes no query string, credential or content into its
  log. The access log of the reverse proxy holds the authorization code of
  a sign-in whose redirect reaches the proxy. A code opens nothing after one use or after 60 seconds, and
  nothing without the verifier, which the browser sends in a body. The default
  format of that log holds no body.
  [The log](docs/DESIGN.md#the-log) has the details.
- **User-owned keys.** Each key belongs to one user, names the libraries
  that it reaches and has an expiry. A key cannot list or issue keys, and it
  revokes no key but itself.
- **Secrets at rest.** S3 keys are provisioned out of band
  and loaded as systemd credentials. They never enter the Nix store or the
  unit's environment.
- **Encryption at rest** for attachment bytes is the object store's concern.

## Status

This revision is the candidate for the alpha release. It has:

- personal libraries and private groups, with the roles owner, admin and
  member and two editing rules for each group
- items, collections, tags with colours, notes with images, links between
  items, the trash and permanent deletion
- files in the bucket, opened in the browser and pinned for use without a
  connection
- a PDF reader with annotations
- adding an item by DOI, ISBN, PMID or arXiv id, and RIS and BibTeX in both
  directions
- search over metadata without a connection, and over the text of PDF files
  with one
- a place where the user decides each edit that the server refused, with
  both versions
- accounts with passwords, invitations, sessions by device, and API keys with
  an expiry
- a backup and a restore across the database, the bucket and the clients
- Chromium and Firefox on a computer

It does not have:

- citations and bibliographies, copying between libraries, the import of a
  Zotero library, and formats other than RIS and BibTeX
- a desktop client, Safari and phones
- login through an identity provider, self-registration, two-factor login and
  mail. An operator invites each user
- invitations into a group. The owner adds a member by the ID of the account
- public groups, saved searches, EPUB files, a browser extension and tools
  for agents
- an upgrade from the schema of an earlier revision
- a security review by someone who did not write the code
- a test with a bucket other than the pinned RustFS

The [roadmap](docs/ROADMAP.md#alpha-scope) says when each of these comes, and
[DESIGN.md](docs/DESIGN.md#what-the-client-does-not-do-yet) lists the smaller
gaps of the client.

The sandbox integration tests, the browser trials and the NixOS VM checks
cover the first list, and [TESTING.md](docs/TESTING.md) says which test covers
what. The operations VM checks database-only migration, single-server
startup, SIGTERM with requests in flight, health probes and a restore.

## Development

```sh
nix develop            # postgres + sqlx-cli + rust toolchain + clippy + node
cargo fmt
cargo clippy --all-targets --all-features
cargo test
nix build .#xotero
```

The client has its own checks. `nix build .#xotero-client` builds it without
network.

```sh
cd client
npm ci
npm run lint
npm test
npm run build
```

Register the first administrator with `result/bin/xotero init` as above. Then
run against that database and an S3-compatible store (for example, RustFS on
`:9000`):

```sh
XOTERO_DATABASE_URL='postgres:///xotero?host=/run/postgresql' \
XOTERO_S3_ENDPOINT='http://127.0.0.1:9000' XOTERO_S3_BUCKET='xotero' \
XOTERO_S3_ACCESS_KEY='...' XOTERO_S3_SECRET_KEY='...' \
  result/bin/xotero serve
```

The server listens on `127.0.0.1:8189` and takes that address as its public
URL. The login page and the account page need HTTPS, so over plain HTTP
sign in with the password route and use the access token it returns.

```sh
curl --fail-with-body -H 'Xotero-Client: 1' -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"<the password>"}' \
  http://127.0.0.1:8189/v1/auth/login
curl --fail-with-body -H 'Xotero-Client: 1' -H 'Authorization: Bearer xoa…' \
  http://127.0.0.1:8189/v1/libraries
```

Configuration uses environment variables. The main ones are `XOTERO_BIND`,
`XOTERO_PUBLIC_URL`, `XOTERO_DATABASE_URL`, `XOTERO_S3_*`,
`XOTERO_UPLOAD_TIMEOUT`, and `XOTERO_UI_ORIGINS`. `XOTERO_UI_ORIGINS` is a
comma-separated list of the HTTPS origins that may receive a session from
the login page.

See [`docs/TESTING.md`](docs/TESTING.md) for the verification tiers. For example,
`nix build .#checks.x86_64-linux.integration` runs the API tests against
PostgreSQL and RustFS in the build sandbox.

## License

[MIT](LICENSE).
