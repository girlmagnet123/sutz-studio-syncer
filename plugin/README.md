# Sutz Studio Syncer Plugin

This folder contains the first Studio-side slice of Sutz Studio Syncer.

The plugin connects to a local daemon at `ws://127.0.0.1:8181`, sends a Studio snapshot, and can receive script patches back from the daemon.

## Current Protocol

Studio sends:

- `hello`
- `snapshotStart` (`snapshotId`)
- `snapshotChunk` (`snapshotId`, zero-based `sequence`, `instances`)
- `snapshotEnd` (`snapshotId`, `chunks`, `instanceCount`)
- `messageChunk` (`messageId`, zero-based `sequence`, `final`, UTF-8 `data`)
- `batch` (`messages`: complete messages, applied in order under one acknowledgement)
- `scriptChanged`
- `instanceChanged`
- `instanceMoved` (`guid`, `path`: a rename or move of a script the daemon already holds)
- `instanceRemoved`
- `patchApplied` (`guid`, `ok`: answer to a `patchScript`, in order with other messages)
- `digest` (`count`, `hash`: summary of every script announced to the daemon)
- `pong`

Daemon sends:

- `requestSnapshot` (`protocol: 2` required, with `snapshotBatches`, `messageChunks`, `messageAcks` and `messageBatches`; also sent again whenever the daemon wants a resync)
- `messageAck` (`sequence`, matching the wire message's `transportSequence`)
- `snapshotAck` (`snapshotId`, `sequence`: -1 for start, chunk sequence, or chunk count for end)
- `snapshotError` (`snapshotId`, `error`)
- `patchScript`
- `ping`
- `disconnect`

## Large-place snapshots

Only `Script`, `LocalScript`, and `ModuleScript` instances are included in snapshots
and live updates. Each record carries its full path, so no separate folder, model,
part, keyframe, or pose records are needed. Discovery still looks through arbitrary
containers to find nested scripts. Live listeners are limited to scripts and their
shared ancestors, preserving container rename/move behavior without watching every
object in the place. Script discovery is performed once when connecting; later
snapshots use the script index, with additions/removals maintained by live events.

The plugin walks the instance tree and encodes metadata in batches of at most 200 records and 48 KiB minus a 64-byte transport-field reserve. The complete UTF-8 JSON wire message stays below 48 KiB. It never constructs a complete snapshot JSON string. Each batch waits for the daemon's acknowledgement, with a 30-second timeout, before sending the next one. A single record that cannot fit reports its path and size instead of silently omitting it.

The daemon commits only after `snapshotEnd` validates every batch and count. An incomplete or rejected metadata transfer does not prune the previously synced files. Script sources are queued after that acknowledgement and packed into `batch` wire messages of up to 48 KiB. Any individual JSON message over 48 KiB is sent as ordered `messageChunk` frames with up to 16 KiB of UTF-8 data each (halved if escaping would push a frame past the wire limit), the last one marked `final`; the daemon reconstructs and parses that individual message only when all fragments arrive. This keeps every outgoing frame under 48 KiB even when JSON escaping makes a script larger than 64 KiB. A single exceptionally large script still has its own runtime string and memory limits; the full snapshot is never reassembled into one string. Changes made while syncing are coalesced by instance and replayed from their current state after the snapshot.

Update both the plugin and daemon for this protocol, run `npm run build` in the daemon directory, restart `sutz`, and reload the updated plugin in Studio. The plugin reports an old daemon without batch support instead of falling back to an unbounded snapshot.

All post-hello wire messages carry a `transportSequence` and wait for the matching
`messageAck`, including every fragment of an individual script. A single outbound
worker serializes complete logical messages across these waits. This bounds native
queued sends to one outstanding message and prevents source fragments from
interleaving with live edits. Pending encoded messages have a 64 MiB limit. Native
errors, closure, and ACK timeout fail active and queued senders and disconnect their
event handlers. A transport ACK confirms receipt; `snapshotAck` retains its separate
snapshot-validation role. Both sides must be updated to enable this behavior.

## Live changes

Scripts are tracked by debug id. When a tracked script (or an ancestor) is
renamed, moved or removed, the change is coalesced until the tree settles and
then handled in one non-yielding step: read the script's state, update this
session's record of what the daemon knows, queue the message. Removals are
queued before additions and moves. A script the daemon already holds is sent as
a path-only `instanceMoved`.

Changes written into Studio from a file are applied one at a time, in order.
The change signal such a write causes is recognised by its source and not sent
back, so it cannot overwrite a newer save of the same file.

After each burst, and every `AUDIT_INTERVAL` seconds while idle, the session
re-checks every tracked script against what it told the daemon and then sends a
`digest`. If the connection drops it reconnects with backoff and resyncs with
a full snapshot.

`npm run build:plugin` packages these sources using the installed `.rbxmx` as the
template for Fusion and other assets, producing `dist/SutzStudioSyncerPlugin.rbxmx`.
