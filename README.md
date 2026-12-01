# Sutz Studio Syncer

Sutz Studio Syncer is a Roblox Studio to filesystem sync experiment inspired by the broad shape of Azul, but implemented as its own project.

## Build Order

1. Studio plugin: connects from Roblox Studio to a local daemon and sends snapshots/changes.
2. Local daemon: receives Studio messages, writes scripts to disk, watches file edits, and patches Studio.
3. Sourcemap support: emits a Luau-LSP friendly map of the Studio tree.
4. Build/push commands: one-shot filesystem to Studio workflows.

## Current State

The initial Studio plugin scaffold lives in `plugin/src`.

It can:

- Create a Studio toolbar button.
- Connect to `ws://127.0.0.1:8181`.
- Send an initial Studio snapshot.
- Send script, instance, move, and removal messages, and reconnect on its own if the daemon restarts.
- Receive `patchScript` messages and apply source through `ScriptEditorService`.

The daemon can:

- Start a local WebSocket server on `127.0.0.1:8181`.
- Create a `sync` folder in the project where `sutz` is run.
- Write Studio script snapshots into `sync`.
- Update or remove synced script files when Studio sends changes.
- Create or update Studio scripts when new `.luau` files are added under `sync`
  while Studio is connected.

## Local Command

Install dependencies and register the local `sutz` command:

```powershell
npm install
npm link
```

Then start the daemon with:

```powershell
sutz
```

By default, `sutz` writes generated Studio scripts to `./sync`. To use a different folder:

```powershell
$env:SUTZ_SYNC_DIR = "my-sync-folder"
sutz
```

## Multiple Studios

Each `sutz` daemon pairs with exactly one Studio. To sync several Studios at once,
run `sutz` in several terminals (typically one per project folder): the first binds
port `8181`, the next free port up to `8181 + SUTZ_PORT_SCAN - 1` (default 10).

When you press **Connect** in the plugin, it probes those ports over HTTP and pairs
with the first daemon that has no Studio attached, so a second Studio automatically
lands on a second daemon instead of stealing the first one. A daemon that is already
paired rejects new connections with a `busy` message. Override the base port with
`SUTZ_PORT` and the scan width with `SUTZ_PORT_SCAN`.

Leave the plugin's WebSocket URI set to the base URL, usually
`ws://127.0.0.1:8181`. The plugin shows the actual paired daemon after it connects
but does not save that paired port as the new base, so every Studio can keep the
same setting and auto-pair with daemon `8181`, `8182`, `8183`, and so on.

For development, `npm run dev` still runs the TypeScript source directly.

## Updating the syncer

After changing the daemon's TypeScript, stop the running daemon, run `npm run build`,
then start `sutz` again. Updating GitHub does not rebuild a running local daemon.
Changes under `plugin/src` also need to be installed in the Studio plugin; restart
Studio after replacing its local plugin file.

To package updated plugin sources with the Fusion library and assets from your
installed plugin, run `npm run build:plugin`. This writes
`dist/SutzStudioSyncerPlugin.rbxmx`. The builder accepts an explicit template with
`powershell -File scripts/build-plugin.ps1 -TemplatePath <existing-plugin.rbxmx>`.
Replace the installed local plugin with the generated file and restart Studio.
Publishing to Roblox is only necessary when distributing the plugin to other users.

To build and install in one step, run `npm run install:plugin`. It finds the installed
plugin in `%LOCALAPPDATA%\Roblox\Plugins` (any `.rbxmx` whose plugin Script is named
`SutzStudioSyncerPlugin`), builds the new version from it, backs up the old copy to
`dist/plugin-backups/<timestamp>/`, removes it, and installs the new
`SutzStudioSyncerPlugin.rbxmx`. Other plugins in that folder are left alone. If the build
fails, nothing installed is touched. Restart Studio afterwards. To use a different
plugins folder, run `powershell -File scripts/install-plugin.ps1 -PluginsDir <folder>`.

### WebSocket frame errors

`WS_ERR_UNEXPECTED_RSV_1` means the receiver found an unexpected reserved/compression
bit in a WebSocket frame, before parsing any sync JSON. If no compression extension
was negotiated, compressed frames are invalid; malformed framing can produce the
same error. This error alone does not establish a plugin version mismatch.
`WS_ERR_UNEXPECTED_RSV_2_3` also indicates invalid reserved bits in the incoming
framing; it does not establish that the configured URL is wrong.

The daemon logs the offered and negotiated extensions and the byte size of the last
complete message for both errors. Rebuild and restart `sutz` to use these diagnostics.
Compare `plugin/src` with both the Studio plugin source and its installed local
plugin file when investigating version differences; editing a model in
`ServerStorage` does not reload the installed plugin. Keep WebSocket frame validation
enabled, and use the diagnostic details to establish the cause before changing
compression settings. An incomplete snapshot is discarded when its socket fails;
the last committed sync files are preserved.

## Large snapshots

The plugin sends only `Script`, `LocalScript`, and `ModuleScript` records and their
full paths. Parts, folders, models, keyframes, poses, and other objects are not
serialized. Scripts nested inside any of those objects are still discovered.
Only scripts and the ancestors needed to detect path changes are watched; renaming
or moving a container updates the paths of its tracked scripts. Discovery scans
each selected service once, then snapshots use the script index.

The plugin streams script metadata in batches of at most 48 KiB minus 64 bytes and 200 records,
waiting for the daemon to acknowledge each batch before sending the next one.
The daemon processes each batch separately and keeps records as objects; it never
reassembles the whole place into a JSON string. It only removes stale sync files
after every batch and the final record count have been received successfully.
Interrupted or invalid metadata transfers leave the previous synced files intact.

Update both the daemon and the Studio plugin together. An older daemon is
rejected with an update message. Script sources follow the metadata transfer;
they are queued without waiting on each one, so many scripts share every
48 KiB `batch` wire message instead of costing one round trip apiece.
Individual updates larger than 48 KiB are split into UTF-8-safe `messageChunk`
envelopes of up to 16 KiB (smaller if escaping demands it); the daemon
reassembles only that one update, never the entire place snapshot. This also keeps
large script messages out of the WebSocket 64-bit payload-length encoding.

Every outgoing wire message after the initial hello now also waits for a
`messageAck` from the daemon. The 64-byte reserve keeps the added transport sequence
inside the 48 KiB limit. Only one wire message is outstanding at a time, including
fragments of large script sources. A single worker keeps logical messages ordered,
so live edits cannot interleave with a fragmented source while waiting. Messages
that queue up behind the outstanding one are sent together as one `batch`. Pending
encoded messages are capped at 64 MiB, and a 30-second ACK timeout closes the
connection and releases waiting senders. Native socket errors are forwarded to
the plugin UI. `Send()` returning successfully only queues data in Roblox; the
transport acknowledgement confirms the daemon received it.

Update both sides for this version: the plugin requires the daemon's `messageAcks`
capability. The daemon still accepts older plugins, but they retain their old send
behavior. Transport ACKs do not replace snapshot validation or mean a complete
snapshot has committed.

Run `npm test` to build and run the regression checks: the transport checks
(including an 11.4 MiB Unicode script transfer and malformed-frame recovery) and
the sync-folder checks in `scripts/check-sync-index.mjs` (deletes, renames,
duplicates, case-only renames, pruning, batches, digests and error recovery). The separate
`scripts/check-plugin-flow-control.luau` harness exercises the plugin with mocked
sockets in Studio Edit mode, without networking or a play session.

## Filesystem to Studio

When Studio is connected, files created inside the sync folder are pushed into
Studio using their path and suffix:

- `sync/ServerScriptService/MyScript.server.luau` creates a `Script`.
- `sync/StarterPlayer/StarterPlayerScripts/MyClient.client.luau` creates a `LocalScript`.
- `sync/ReplicatedStorage/Modules/MyModule.luau` creates a `ModuleScript`.

Missing intermediate folders are created as `Folder` instances. Local files
are only pushed once the connection's first snapshot has been committed, so a
file left over from an earlier session cannot bring back a script that was
deleted in Studio.

## Keeping the folder 1:1 with Studio

Studio is the source of truth. The daemon keeps one index of what Studio has:

- `guid -> script` (class, path, source), and
- `file -> scripts that map to it`, in arrival order; the first one owns the file.

Every message updates those two maps and then brings the one or two affected
files in line with their owner, or deletes them when nothing owns them. That
step is idempotent, costs O(1) map work plus O(path depth) filesystem work, and
is the only code that writes or deletes. Consequences:

- **Deletes and renames always land**, including during a snapshot. A path-only
  `instanceMoved` renames the file without resending its source.
- **Two scripts with the same name in one parent** share one file. It follows
  the first script; deleting or renaming the other leaves it alone, and if the
  first goes away the next one takes the file over. The daemon logs a warning.
- **Case-only renames** (`foo` to `Foo`, or a folder) rename in place on
  Windows and macOS instead of deleting the file.
- **Identical content is never rewritten**, so a reconnect does not touch
  modification times or wake editors and language servers.
- **Unchanged files are confirmed with a stat, not a read.** The daemon
  remembers the size, modification time and content hash of every file it has
  confirmed, and saves that to `.sutz-cache.json` in the sync folder so a
  freshly started daemon benefits too. A file whose size or time differs is
  read and compared as usual; deleting the cache file only costs speed.
- **A tracked file deleted locally is put back** while Studio is connected.
- **A snapshot prunes only stale `.luau` files and the folders they leave
  empty.** Other files and anything starting with a dot (`.git`, notes) are
  never touched. `sutz` refuses to start when `SUTZ_SYNC_DIR` is the folder it
  runs in or one above it; set `SUTZ_ALLOW_UNSAFE_SYNC_DIR=1` to override.
- **Errors do not stop the daemon.** A locked or blocked file is retried with
  backoff; a message that cannot be applied triggers a fresh snapshot.

Three mechanisms keep the two sides from drifting apart unnoticed:

1. **Digest.** Studio and the daemon each keep a script count and the XOR of a
   32-bit hash of every script's (guid, class, path), updated in O(1) per
   change. After each burst of changes the plugin sends its pair; if the
   daemon's differs it requests a fresh snapshot.
2. **Audit.** Before each digest, and every 30 seconds while idle, the plugin
   re-checks every tracked script against what it told the daemon. A removal,
   rename or move whose event never arrived is found and sent then. This is
   O(tracked scripts) and never walks unrelated instances.
3. **Reconnect.** If the connection drops, the plugin reconnects with backoff
   (1, 2, 4, 8, then every 15 seconds) and starts with a full snapshot, so
   nothing that changed in the meantime is missed. It stops retrying after
   three connections in a row fail before a snapshot completes.

File names: characters Windows forbids become `_`, as do trailing dots and
spaces and a leading dot; Windows device names such as `con` get a `_` prefix.
