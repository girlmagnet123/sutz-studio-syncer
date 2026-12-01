// Regression checks for the rule the daemon exists to keep:
// the sync folder holds exactly the scripts Studio has, nothing more or less.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { SutzDaemon } from "../dist/daemon.js";
import { fnv1a, recordDigest } from "../dist/protocol.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, label, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

function script(guid, scriptPath, source = `return "${guid}"`, className = "ModuleScript") {
  return { guid, className, name: scriptPath[scriptPath.length - 1], path: scriptPath, source };
}

function changed(instance) {
  return { type: "instanceChanged", instance };
}

function digestOf(instances) {
  let hash = 0;
  for (const instance of instances) hash = (hash ^ recordDigest(instance.guid, instance.className, instance.path)) >>> 0;
  return { type: "digest", count: instances.length, hash };
}

async function fixture(t) {
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  const projectDir = fs.mkdtempSync(path.join(temporaryRoot, "sutz-sync-index-"));
  const syncDir = path.join(projectDir, "sync");
  const daemon = new SutzDaemon({ host: "127.0.0.1", port: 0, syncDir });
  const sockets = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const escaped = [];
  const onUncaught = (error) => escaped.push(error);
  process.on("uncaughtException", onUncaught);
  t.after(async () => {
    process.off("uncaughtException", onUncaught);
    for (const socket of sockets) socket.terminate();
    await daemon.stop();
    assert.equal(path.dirname(fs.realpathSync(projectDir)), temporaryRoot);
    fs.rmSync(projectDir, { recursive: true, force: true });
    assert.deepEqual(escaped, [], "an exception escaped the daemon");
  });
  await daemon.start();

  const connect = async (target = daemon) => {
    const socket = new WebSocket(`ws://127.0.0.1:${target.getPort()}`, { perMessageDeflate: false });
    sockets.push(socket);
    const received = [];
    const waiters = [];
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      received.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.matches(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
    socket.on("error", () => {});
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    let sequence = 0;
    const client = {
      socket,
      received,
      of: (type) => received.filter((message) => message.type === type),
      next(matches, timeout = 5000) {
        return new Promise((resolve, reject) => {
          const waiter = { matches, resolve: (message) => { clearTimeout(timer); resolve(message); } };
          const timer = setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            reject(new Error("Timed out waiting for a daemon message"));
          }, timeout);
          waiters.push(waiter);
        });
      },
      // Resolves once the daemon has fully applied the message.
      async send(message) {
        const transportSequence = ++sequence;
        const acknowledged = client.next((incoming) => incoming.type === "messageAck" && incoming.sequence === transportSequence);
        socket.send(JSON.stringify({ ...message, transportSequence }));
        await acknowledged;
      },
      // What the plugin does: script records without sources, then each source.
      async snapshot(instances, { sources = instances } = {}) {
        const snapshotId = `snapshot-${Math.random()}`;
        await client.send({ type: "snapshotStart", snapshotId });
        await client.send({
          type: "snapshotChunk", snapshotId, sequence: 0,
          instances: instances.map(({ source, ...metadata }) => metadata),
        });
        await client.send({ type: "snapshotEnd", snapshotId, chunks: 1, instanceCount: instances.length });
        for (const instance of sources) {
          await client.send({
            type: "scriptChanged", guid: instance.guid, path: instance.path,
            className: instance.className, source: instance.source,
          });
        }
      },
    };
    const requested = client.next((message) => message.type === "requestSnapshot");
    socket.send(JSON.stringify({ type: "hello", client: "sync-index-check", protocolVersion: 2 }));
    client.capabilities = await requested;
    return client;
  };

  const files = () => {
    const found = [];
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name !== ".sutz-cache.json") found.push(path.relative(syncDir, full).replaceAll("\\", "/"));
      }
    };
    walk(syncDir);
    return found.sort();
  };
  const folders = () => {
    const found = [];
    const walk = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(directory, entry.name);
        found.push(path.relative(syncDir, full).replaceAll("\\", "/"));
        walk(full);
      }
    };
    walk(syncDir);
    return found.sort();
  };

  return {
    daemon, syncDir, projectDir, connect, files, folders,
    client: await connect(),
    at: (...segments) => path.join(syncDir, ...segments),
    read: (...segments) => fs.readFileSync(path.join(syncDir, ...segments), "utf8"),
  };
}

const A = script("gA", ["ReplicatedStorage", "A"]);
const B = script("gB", ["ReplicatedStorage", "B"]);

test("the daemon advertises protocol 2 with batches", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  assert.equal(f.client.capabilities.protocol, 2);
  assert.equal(f.client.capabilities.messageBatches, true);
});

test("a script deleted while a snapshot is in flight does not linger", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([A, B]);
  // Second snapshot: A is deleted in Studio after the records went out but
  // before its source did, so only the removal arrives.
  await f.client.snapshot([A, B], { sources: [B] });
  await f.client.send({ type: "instanceRemoved", guid: "gA" });
  assert.deepEqual(f.files(), ["ReplicatedStorage/B.luau"]);
});

test("a script renamed while a snapshot is in flight leaves no old file", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([A]);
  await f.client.snapshot([A], { sources: [script("gA", ["ReplicatedStorage", "New"])] });
  assert.deepEqual(f.files(), ["ReplicatedStorage/New.luau"]);
});

test("a snapshot removes stale scripts and empty folders but nothing else", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const nested = script("gN", ["ServerStorage", "Old", "Deep", "N"]);
  await f.client.snapshot([A, nested]);
  fs.mkdirSync(f.at(".git"), { recursive: true });
  fs.writeFileSync(f.at(".git", "HEAD"), "ref");
  fs.writeFileSync(f.at("notes.md"), "mine");
  fs.writeFileSync(f.at("ReplicatedStorage", "data.json"), "{}");
  await f.client.snapshot([A]);
  assert.deepEqual(f.files(), [".git/HEAD", "ReplicatedStorage/A.luau", "ReplicatedStorage/data.json", "notes.md"]);
  assert.deepEqual(f.folders(), [".git", "ReplicatedStorage"]);
});

test("deleting or renaming a duplicate keeps the original's file", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const original = script("g1", ["ReplicatedStorage", "Foo"], "original");
  await f.client.snapshot([original]);

  await f.client.send(changed(script("g2", ["ReplicatedStorage", "Foo"], "copy")));
  assert.equal(f.read("ReplicatedStorage", "Foo.luau"), "original", "the first script owns the file");
  await f.client.send({ type: "instanceRemoved", guid: "g2" });
  assert.deepEqual(f.files(), ["ReplicatedStorage/Foo.luau"]);

  await f.client.send(changed(script("g3", ["ReplicatedStorage", "Foo"], "copy")));
  await f.client.send(changed(script("g3", ["ReplicatedStorage", "Bar"], "copy")));
  assert.deepEqual(f.files(), ["ReplicatedStorage/Bar.luau", "ReplicatedStorage/Foo.luau"]);
  assert.equal(f.read("ReplicatedStorage", "Foo.luau"), "original");
  assert.equal(f.read("ReplicatedStorage", "Bar.luau"), "copy");
});

test("when the owner of a shared file goes away the next script takes it over", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([script("g1", ["ReplicatedStorage", "Foo"], "old")]);
  // Delete + recreate under the same name, arriving in the awkward order.
  await f.client.send(changed(script("g2", ["ReplicatedStorage", "Foo"], "new")));
  await f.client.send({ type: "instanceRemoved", guid: "g1" });
  assert.deepEqual(f.files(), ["ReplicatedStorage/Foo.luau"]);
  assert.equal(f.read("ReplicatedStorage", "Foo.luau"), "new");
  await f.client.send({ type: "instanceRemoved", guid: "g2" });
  assert.deepEqual(f.files(), []);
  assert.deepEqual(f.folders(), []);
});

test("case-only renames of a script and of a folder rename in place", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([
    script("g1", ["ReplicatedStorage", "foo"], "one"),
    script("gx", ["ReplicatedStorage", "modules", "x"], "x"),
    script("gy", ["ReplicatedStorage", "modules", "y"], "y"),
  ]);
  await f.client.send(changed(script("g1", ["ReplicatedStorage", "Foo"], "one")));
  await f.client.send({ type: "instanceMoved", guid: "gx", path: ["ReplicatedStorage", "Modules", "x"] });
  await f.client.send({ type: "instanceMoved", guid: "gy", path: ["ReplicatedStorage", "Modules", "y"] });
  assert.deepEqual(f.files(), [
    "ReplicatedStorage/Foo.luau", "ReplicatedStorage/Modules/x.luau", "ReplicatedStorage/Modules/y.luau",
  ]);
  assert.equal(f.read("ReplicatedStorage", "Modules", "y.luau"), "y");
});

test("a path-only move renames the file, and an unknown one asks for a snapshot", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const moved = script("gM", ["ServerScriptService", "Systems", "Boot"], "boot()", "Script");
  await f.client.snapshot([moved]);
  await f.client.send({ type: "instanceMoved", guid: "gM", path: ["ServerStorage", "Archive", "Boot"] });
  assert.deepEqual(f.files(), ["ServerStorage/Archive/Boot.server.luau"]);
  assert.deepEqual(f.folders(), ["ServerStorage", "ServerStorage/Archive"]);
  assert.equal(f.read("ServerStorage", "Archive", "Boot.server.luau"), "boot()");

  const requested = f.client.next((message) => message.type === "requestSnapshot");
  await f.client.send({ type: "instanceMoved", guid: "never-seen", path: ["ServerStorage", "Ghost"] });
  await requested;
  assert.deepEqual(f.files(), ["ServerStorage/Archive/Boot.server.luau"]);
});

test("a batch applies every message in order under one acknowledgement", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([A]);
  const acks = f.client.of("messageAck").length;
  await f.client.send({
    type: "batch",
    messages: [
      { type: "scriptChanged", guid: "gB", path: B.path, className: B.className, source: "first" },
      { type: "scriptChanged", guid: "gB", path: B.path, className: B.className, source: "second" },
      { type: "scriptChanged", guid: "broken" },
      { type: "batch", messages: [] },
      { type: "instanceRemoved", guid: "gA" },
    ],
  });
  assert.equal(f.client.of("messageAck").length, acks + 1);
  assert.deepEqual(f.files(), ["ReplicatedStorage/B.luau"]);
  assert.equal(f.read("ReplicatedStorage", "B.luau"), "second");
});

test("fragments that mark their own end reassemble at any size", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([A]);
  const source = 'print("日本語 🦊 \\"quoted\\"")\n'.repeat(4000);
  const encoded = Buffer.from(JSON.stringify({
    type: "scriptChanged", guid: "gA", path: A.path, className: A.className, source,
  }), "utf8");
  const sizes = [16384, 9000, 257, 16384];
  for (let offset = 0, sequence = 0; offset < encoded.length; sequence++) {
    let end = Math.min(offset + sizes[sequence % sizes.length], encoded.length);
    while (end < encoded.length && (encoded[end] & 0xc0) === 0x80) end--;
    await f.client.send({
      type: "messageChunk", messageId: "final-flag", sequence,
      final: end === encoded.length, data: encoded.subarray(offset, end).toString("utf8"),
    });
    offset = end;
  }
  assert.equal(f.read("ReplicatedStorage", "A.luau"), source);
  assert.equal(f.daemon.pendingMessage, null);
});

test("a matching digest is silent and a mismatch triggers a bounded resync", { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([A, B]);
  const before = f.client.of("requestSnapshot").length;
  await f.client.send(digestOf([A, B]));
  await sleep(150);
  assert.equal(f.client.of("requestSnapshot").length, before);

  // Studio lost track of B: the daemon must notice and ask again.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const requested = f.client.next((message) => message.type === "requestSnapshot");
    await f.client.send(digestOf([A]));
    await requested;
  }
  // A mismatch that survives repeated snapshots must not loop forever.
  await f.client.send(digestOf([A]));
  await sleep(2400);
  assert.equal(f.client.of("requestSnapshot").length, before + 3);
});

test("the digest hash matches the reference FNV-1a values", () => {
  assert.equal(fnv1a(""), 0x811c9dc5);
  assert.equal(fnv1a("a"), 0xe40c292c);
  assert.equal(fnv1a("foobar"), 0xbf9cf968);
  assert.equal(recordDigest("12", "Script", ["Workspace", "é"]), fnv1a("12\0Script\0Workspace\0é"));
});

test("filesystem errors and malformed messages are survived and retried", { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([A]);
  // A folder sits where the file must go.
  fs.mkdirSync(f.at("ReplicatedStorage", "Blocked.luau"));
  await f.client.send(changed(script("gZ", ["ReplicatedStorage", "Blocked"], "finally written")));
  await f.client.send({ type: "scriptChanged", guid: "gQ", className: "ModuleScript", source: "no path" });
  await f.client.send({ type: "instanceChanged" });
  await f.client.send({ type: "instanceRemoved" });
  await f.client.send({ type: "instanceMoved", guid: "gA", path: "not-an-array" });
  await f.client.send({ type: "batch", messages: "nope" });
  await f.client.send(changed(script("gB", B.path, "still alive")));
  assert.equal(f.read("ReplicatedStorage", "B.luau"), "still alive");

  fs.rmdirSync(f.at("ReplicatedStorage", "Blocked.luau"));
  await until(() => fs.existsSync(f.at("ReplicatedStorage", "Blocked.luau"))
    && fs.statSync(f.at("ReplicatedStorage", "Blocked.luau")).isFile(), "the blocked write to be retried", 12000);
  assert.equal(f.read("ReplicatedStorage", "Blocked.luau"), "finally written");
});

test("names that are unsafe as file names stay inside the sync folder", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([
    script("g1", ["ReplicatedStorage", "..", "..", "Escape"], "x"),
    script("g2", ["ReplicatedStorage", ".hidden", "con"], "y"),
    script("g3", ["ReplicatedStorage", "a:b?", "trailing. "], "z"),
  ]);
  assert.deepEqual(f.files(), [
    "ReplicatedStorage/__/__/Escape.luau",
    "ReplicatedStorage/_hidden/_con.luau",
    "ReplicatedStorage/a_b_/trailing_.luau",
  ]);
  assert.deepEqual(fs.readdirSync(f.projectDir), ["sync"]);
  // And they are still pruned like any other script.
  await f.client.snapshot([]);
  assert.deepEqual(f.files(), []);
});

test("identical content is never rewritten", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([A]);
  const file = f.at("ReplicatedStorage", "A.luau");
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(file, past, past);
  const before = fs.statSync(file).mtimeMs;
  await f.client.snapshot([A]);
  await f.client.send(changed(A));
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test("a restarted daemon trusts unchanged files and corrects changed ones", { timeout: 20000 }, async (t) => {
  const f = await fixture(t);
  const same = script("gS", ["ReplicatedStorage", "Same"], "unchanged content");
  const edited = script("gE", ["ReplicatedStorage", "Edited"], "studio content");
  const gone = script("gG", ["ReplicatedStorage", "Gone"], "deleted while away");
  await f.client.snapshot([same, edited, gone]);
  f.client.socket.terminate();
  await f.daemon.stop();
  assert.ok(fs.existsSync(f.at(".sutz-cache.json")), "the cache is saved on shutdown");

  // While no daemon is running: one file is edited (same length), nothing else.
  const sameFile = f.at("ReplicatedStorage", "Same.luau");
  const before = fs.statSync(sameFile).mtimeMs;
  await sleep(50);
  fs.writeFileSync(f.at("ReplicatedStorage", "Edited.luau"), "local content!");
  assert.equal("local content!".length, edited.source.length);

  const restarted = new SutzDaemon({ host: "127.0.0.1", port: 0, syncDir: f.syncDir });
  await restarted.start();
  t.after(() => restarted.stop());
  const client = await f.connect(restarted);
  await client.snapshot([same, edited]);
  assert.deepEqual(f.files(), ["ReplicatedStorage/Edited.luau", "ReplicatedStorage/Same.luau"]);
  assert.equal(f.read("ReplicatedStorage", "Edited.luau"), edited.source, "Studio's copy wins");
  assert.equal(fs.statSync(sameFile).mtimeMs, before, "an unchanged file is not rewritten");

  // A cache that cannot be read must only cost speed, never correctness.
  client.socket.terminate();
  await restarted.stop();
  fs.writeFileSync(f.at(".sutz-cache.json"), "{ not json");
  fs.writeFileSync(sameFile, "tampered content!");
  const again = new SutzDaemon({ host: "127.0.0.1", port: 0, syncDir: f.syncDir });
  await again.start();
  t.after(() => again.stop());
  await (await f.connect(again)).snapshot([same, edited]);
  assert.equal(f.read("ReplicatedStorage", "Same.luau"), same.source);
});

test("a tracked file deleted locally is restored while Studio is connected", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([A]);
  await sleep(300);
  fs.unlinkSync(f.at("ReplicatedStorage", "A.luau"));
  await until(() => fs.existsSync(f.at("ReplicatedStorage", "A.luau")), "the file to be restored");
  assert.equal(f.read("ReplicatedStorage", "A.luau"), A.source);
  assert.equal(f.client.of("upsertScript").length, 0);
});

test("local edits patch Studio, and a newer save is not lost", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([script("gA", A.path, "v0")]);
  await sleep(300);
  const file = f.at("ReplicatedStorage", "A.luau");
  fs.writeFileSync(file, "v1");
  await f.client.next((message) => message.type === "patchScript" && message.source === "v1");
  fs.writeFileSync(file, "v2");
  await f.client.next((message) => message.type === "patchScript" && message.source === "v2");
  assert.equal(fs.readFileSync(file, "utf8"), "v2");
  assert.deepEqual(f.client.of("patchScript").map((message) => message.guid), ["gA", "gA"]);
});

test("a Studio edit that crossed a local save does not undo that save", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  await f.client.snapshot([script("gA", A.path, "v0")]);
  await sleep(300);
  const file = f.at("ReplicatedStorage", "A.luau");
  fs.writeFileSync(file, "saved locally");
  await f.client.next((message) => message.type === "patchScript" && message.source === "saved locally");
  // Studio sent this before the patch reached it; the patch then replaced it.
  await f.client.send({ type: "scriptChanged", guid: "gA", path: A.path, className: A.className, source: "typed in Studio" });
  assert.equal(fs.readFileSync(file, "utf8"), "saved locally");
  await f.client.send({ type: "patchApplied", guid: "gA", ok: true });
  // An edit made after the patch landed is a real edit again.
  await f.client.send({ type: "scriptChanged", guid: "gA", path: A.path, className: A.className, source: "typed afterwards" });
  assert.equal(fs.readFileSync(file, "utf8"), "typed afterwards");
});

test("local files reach Studio only after this connection's first snapshot", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  // Left over from an earlier session; Studio may have deleted this script since.
  fs.mkdirSync(f.at("ServerStorage"), { recursive: true });
  fs.writeFileSync(f.at("ServerStorage", "Leftover.luau"), "stale");
  await sleep(500);
  assert.equal(f.client.of("upsertScript").length, 0);

  await f.client.snapshot([A]);
  assert.deepEqual(f.files(), ["ReplicatedStorage/A.luau"]);
  fs.mkdirSync(f.at("ServerStorage"), { recursive: true });
  fs.writeFileSync(f.at("ServerStorage", "Fresh.server.luau"), "print('new')");
  const upsert = await f.client.next((message) => message.type === "upsertScript");
  assert.deepEqual(upsert.path, ["ServerStorage", "Fresh"]);
  assert.equal(upsert.className, "Script");
  assert.equal(upsert.source, "print('new')");
});

test("a protocol 1 plugin still syncs, deletes and renames correctly", { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const one = script("g1", ["Workspace", "Model", "One"], "1", "LocalScript");
  f.client.socket.send(JSON.stringify({ type: "snapshot", instances: [one, A] }));
  await f.client.send({ type: "pong" });
  assert.deepEqual(f.files(), ["ReplicatedStorage/A.luau", "Workspace/Model/One.client.luau"]);
  await f.client.send(changed(script("g1", ["Workspace", "Renamed", "One"], "1", "LocalScript")));
  await f.client.send({ type: "instanceRemoved", guid: "gA" });
  assert.deepEqual(f.files(), ["Workspace/Renamed/One.client.luau"]);
  assert.deepEqual(f.folders(), ["Workspace", "Workspace/Renamed"]);
});
