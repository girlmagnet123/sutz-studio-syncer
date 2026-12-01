import { createServer, type Server } from "node:http";
import { constants as bufferConstants } from "node:buffer";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import {
  ClientMessageType,
  PROTOCOL_VERSION,
  ServerMessageType,
  isScriptClassName,
  type ClientMessage,
  type ServerMessage,
  type StudioInstanceRecord,
} from "./protocol.js";
import { SyncIndex } from "./syncIndex.js";

// Large enough for any fragment a plugin sends; the wire limit is 48 KiB.
const MAX_CHUNK_DATA_BYTES = 48 * 1024;
const FILE_EVENT_DEBOUNCE_MS = 120;
const RESYNC_COOLDOWN_MS = 2000;
const MAX_DIGEST_FAILURES = 3;
// A patch nobody answers (a plugin that stalled) stops counting after this long.
const PATCH_ANSWER_TIMEOUT_MS = 10_000;

export interface DaemonOptions {
  port: number;
  host: string;
  syncDir: string;
  portScanCount?: number;
}

interface PendingSnapshot {
  socket: WebSocket;
  id: string;
  nextSequence: number;
  instances: Map<string, StudioInstanceRecord>;
}

interface PendingMessage {
  socket: WebSocket;
  id: string;
  // Null when the plugin marks the last fragment instead of counting them.
  total: number | null;
  bytes: number;
  parts: string[];
}

export class SutzDaemon {
  private readonly port: number;
  private readonly host: string;
  private readonly portScanCount: number;
  private boundPort = 0;
  private httpServer: Server | null = null;
  private socketServer: WebSocketServer | null = null;
  private studioClient: WebSocket | null = null;
  private pendingSnapshot: PendingSnapshot | null = null;
  private pendingMessage: PendingMessage | null = null;
  private readonly index: SyncIndex;
  private fileWatcher: fs.FSWatcher | null = null;
  private readonly pendingFileTimers = new Map<string, NodeJS.Timeout>();
  // Local files are only pushed to Studio once this connection has committed
  // a snapshot; before that, a leftover file could resurrect a deleted script.
  private snapshotCommitted = false;
  // Sources still expected after a metadata-only snapshot (keeps the log short).
  private pendingSources = 0;
  private receivedSources = 0;
  private digestFailures = 0;
  private clientProtocol = 1;
  // guid -> patches sent to Studio that it has not answered yet. A source
  // Studio sends for such a script was read before the patch landed, and the
  // patch is about to replace it, so it must not overwrite the newer file.
  private readonly unansweredPatches = new Map<string, { count: number; expires: number }>();
  private lastResyncAt = 0;
  private resyncTimer: NodeJS.Timeout | null = null;

  public constructor(options: DaemonOptions) {
    this.port = options.port;
    this.host = options.host;
    this.portScanCount = Math.max(1, options.portScanCount ?? 10);
    this.index = new SyncIndex({ rootDir: options.syncDir });
  }

  public getPort(): number {
    return this.boundPort;
  }

  public async start(): Promise<void> {
    if (this.httpServer || this.socketServer) {
      return;
    }

    this.index.ensureRoot();
    this.startFileWatcher();

    this.httpServer = createServer((request, response) => {
      // The plugin probes this endpoint to discover a free daemon to pair with.
      const requestUrl = new URL(request.url ?? "/", `http://${this.host}:${this.boundPort || this.port}`);
      if (!["/", "/status", "/sutz/status"].includes(requestUrl.pathname)) {
        response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
        response.end(JSON.stringify({ sutz: false, error: "not_found" }) + "\n");
        return;
      }

      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(
        JSON.stringify({
          sutz: true,
          port: this.boundPort,
          paired: this.isPaired(),
        }) + "\n",
      );
    });

    // Bind the port first (scanning upward if busy) so the WebSocketServer is
    // only attached to an already-listening server. Attaching it earlier makes
    // ws re-emit the http server's EADDRINUSE on itself and crash the process.
    this.boundPort = await this.listen();

    this.socketServer = new WebSocketServer({
      server: this.httpServer,
      maxPayload: 0, // Snapshot messages are bounded by the plugin's batch size.
    });

    this.socketServer.on("connection", (socket, request) => {
      this.handleConnection(socket, String(request.headers["sec-websocket-extensions"] ?? ""));
    });

    console.log(`Sutz daemon listening on ws://${this.host}:${this.boundPort}`);
    console.log(`Sync folder: ${path.relative(process.cwd(), this.index.getRootDir()) || "."}`);
  }

  // Bind to the requested port, scanning upward if it is already in use so that
  // a second `sutz` lands on the next free port instead of failing.
  private listen(): Promise<number> {
    const tryPort = (index: number): Promise<number> => {
      const candidate = this.port + index;
      const server = this.httpServer!;

      return new Promise<number>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException): void => {
          server.off("listening", onListening);
          if (error.code === "EADDRINUSE" && index + 1 < this.portScanCount) {
            resolve(tryPort(index + 1));
          } else {
            reject(error);
          }
        };

        const onListening = (): void => {
          server.off("error", onError);
          // Port 0 asks the OS for any free port; report the one it chose.
          const address = server.address();
          resolve(address && typeof address === "object" ? address.port : candidate);
        };

        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(candidate, this.host);
      });
    };

    return tryPort(0);
  }

  public async stop(): Promise<void> {
    this.pendingSnapshot = null;
    this.pendingMessage = null;
    this.send({ type: ServerMessageType.Disconnect });
    this.stopFileWatcher();
    this.cancelResync();
    this.index.dispose();

    if (this.studioClient) {
      this.studioClient.close();
      this.studioClient = null;
    }

    if (this.socketServer) {
      await new Promise<void>((resolve, reject) => {
        this.socketServer!.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      this.socketServer = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve, reject) => {
        this.httpServer!.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      this.httpServer = null;
    }
  }

  private handleConnection(socket: WebSocket, offeredExtensions = ""): void {
    console.log("Client connected.");
    let lastCompleteMessageBytes: number | null = null;

    socket.on("message", (raw) => {
      const byteLength = Array.isArray(raw)
        ? raw.reduce((total, part) => total + part.byteLength, 0)
        : raw.byteLength;
      let text: string;
      try {
        // Older plugins may still send the entire place as one JSON message.
        // Reject that message without crashing at Buffer.toString().
        if (byteLength > bufferConstants.MAX_STRING_LENGTH) {
          throw new RangeError("Message exceeds Node's single-string limit");
        }
        const buffer = Array.isArray(raw)
          ? Buffer.concat(raw)
          : raw instanceof ArrayBuffer ? Buffer.from(raw) : raw;
        text = buffer.toString("utf8");
      } catch (error) {
        const reason = `Cannot decode ${byteLength} bytes from Studio. Update the Studio plugin to use batched snapshots.`;
        console.error(reason, error);
        this.failSnapshot(socket, undefined, reason);
        socket.close(1009, "Update Studio plugin: use batched snapshots");
        return;
      }
      lastCompleteMessageBytes = byteLength;
      this.handleRawMessage(socket, text);
    });

    socket.on("close", () => {
      this.discardSnapshot(socket);
      if (this.studioClient === socket) {
        this.releaseStudio();
        console.log("Studio disconnected.");
      }
    });

    socket.on("error", (error) => {
      this.discardSnapshot(socket);
      this.logSocketError(error, offeredExtensions, socket.extensions, lastCompleteMessageBytes);
      if (this.studioClient === socket) {
        this.releaseStudio();
      }
      socket.close();
    });
  }

  private isPaired(): boolean {
    return this.studioClient?.readyState === WebSocket.OPEN;
  }

  private releaseStudio(): void {
    this.studioClient = null;
    this.snapshotCommitted = false;
    this.pendingSources = 0;
    this.unansweredPatches.clear();
    this.cancelResync();
  }

  private logSocketError(
    error: Error,
    offeredExtensions: string,
    negotiatedExtensions: string,
    lastCompleteMessageBytes: number | null,
  ): void {
    const code = "code" in error ? String(error.code) : "";

    if (code === "WS_ERR_UNEXPECTED_RSV_1" || code === "WS_ERR_UNEXPECTED_RSV_2_3") {
      const detail = code === "WS_ERR_UNEXPECTED_RSV_1"
        ? "received an invalid RSV1 compression bit. Unnegotiated compression or malformed WebSocket framing can cause this."
        : "received invalid RSV2/RSV3 reserved bits. The incoming WebSocket framing is malformed.";
      console.error(
        `Studio socket error (${code}): ${detail}`,
        {
          offeredExtensions: offeredExtensions || "(none)",
          negotiatedExtensions: negotiatedExtensions || "(none)",
          // This is the previous complete message, not the rejected frame.
          lastCompleteMessageBytes,
        },
      );
      return;
    }

    console.error("Studio socket error:", error);
  }

  private handleRawMessage(socket: WebSocket, raw: string, allowChunks = true): void {
    let message: ClientMessage;

    try {
      message = JSON.parse(raw) as ClientMessage;
    } catch {
      console.warn("Ignored invalid JSON message from Studio.");
      return;
    }

    if (!message || typeof message !== "object" || typeof message.type !== "string") {
      console.warn("Ignored invalid message from Studio.");
      return;
    }

    const transportSequence = "transportSequence" in message ? message.transportSequence : undefined;
    if (transportSequence !== undefined
      && (!allowChunks || typeof transportSequence !== "number"
        || !Number.isSafeInteger(transportSequence) || transportSequence < 1)) {
      this.failSnapshot(socket, undefined, "Invalid transport acknowledgement sequence.");
      socket.close(1008, "Invalid transport sequence");
      return;
    }

    try {
      if (message.type === ClientMessageType.MessageChunk) {
        if (socket !== this.studioClient) return;
        if (!allowChunks) {
          this.rejectMessageChunks(socket, "Nested message chunks are not supported.");
          return;
        }
        this.receiveMessageChunk(socket, message);
        return;
      }
      if (this.pendingMessage?.socket === socket) {
        this.rejectMessageChunks(socket, "An individual message was interrupted before all its chunks arrived.");
        return;
      }
      if (message.type === ClientMessageType.Batch) {
        this.handleBatch(socket, message);
      } else {
        this.handleMessageSafely(socket, message);
      }
    } finally {
      // A transport ACK bounds the plugin's outgoing queue. It confirms receipt
      // of this wire message; snapshotAck still determines snapshot validity.
      if (typeof transportSequence === "number" && socket === this.studioClient) {
        this.sendTo(socket, { type: ServerMessageType.MessageAck, sequence: transportSequence });
      }
    }
  }

  private receiveMessageChunk(socket: WebSocket, message: Extract<ClientMessage, { type: "messageChunk" }>): void {
    const counted = message.total !== undefined;
    if (typeof message.messageId !== "string" || message.messageId.length === 0 || message.messageId.length > 128
      || !Number.isSafeInteger(message.sequence) || message.sequence < 0
      || typeof message.data !== "string" || message.data.length === 0
      || Buffer.byteLength(message.data, "utf8") > MAX_CHUNK_DATA_BYTES
      || (counted
        ? !Number.isSafeInteger(message.total) || (message.total as number) < 1
          || message.sequence >= (message.total as number)
        : typeof message.final !== "boolean")) {
      this.rejectMessageChunks(socket, "Invalid individual-message chunk.");
      return;
    }
    const total = counted ? (message.total as number) : null;
    if (!this.pendingMessage && message.sequence === 0) {
      this.pendingMessage = { socket, id: message.messageId, total, bytes: 0, parts: [] };
    }
    const pending = this.pendingMessage;
    if (!pending || pending.socket !== socket || pending.id !== message.messageId
      || pending.total !== total || pending.parts.length !== message.sequence) {
      this.rejectMessageChunks(socket, "Individual-message chunks arrived out of order.");
      return;
    }
    pending.bytes += Buffer.byteLength(message.data, "utf8");
    if (pending.bytes > bufferConstants.MAX_STRING_LENGTH) {
      this.rejectMessageChunks(socket, "One individual script/message exceeds Node's string limit; split that script into modules.");
      return;
    }
    pending.parts.push(message.data);
    if (total === null ? message.final === true : pending.parts.length === total) {
      this.pendingMessage = null;
      // Only reassemble one individual source/update, never the entire snapshot.
      this.handleRawMessage(socket, pending.parts.join(""), false);
    }
  }

  private rejectMessageChunks(socket: WebSocket, error: string): void {
    this.failSnapshot(socket, undefined, error);
    socket.close(1008, "Invalid individual-message chunks");
  }

  // A batch is several complete messages in one acknowledged wire message.
  // They are applied in order; one bad item never drops the rest.
  private handleBatch(socket: WebSocket, message: Extract<ClientMessage, { type: "batch" }>): void {
    if (socket !== this.studioClient) return;
    if (!Array.isArray(message.messages)) {
      console.warn("Ignored a batch without messages from Studio.");
      return;
    }

    for (const item of message.messages) {
      if (!item || typeof item !== "object" || typeof item.type !== "string"
        || item.type === ClientMessageType.Batch || item.type === ClientMessageType.MessageChunk
        || item.type === ClientMessageType.Hello) {
        console.warn("Ignored an invalid message inside a batch from Studio.");
        continue;
      }
      this.handleMessageSafely(socket, item);
    }
  }

  // Nothing Studio sends, and no filesystem error, may take the daemon down:
  // a daemon that dies silently is how files end up lingering.
  private handleMessageSafely(socket: WebSocket, message: ClientMessage): void {
    try {
      this.handleMessage(socket, message);
    } catch (error) {
      console.error(`Could not apply "${message.type}" from Studio:`, error);
      this.requestResync(socket, `a "${message.type}" message could not be applied`);
    }
  }

  private handleMessage(socket: WebSocket, message: ClientMessage): void {
    if (message.type !== ClientMessageType.Hello && this.studioClient !== socket) {
      return;
    }

    switch (message.type) {
      case ClientMessageType.Hello:
        if (this.studioClient && this.studioClient !== socket) {
          // Already paired with another Studio. Tell the newcomer so it can
          // discover a different daemon instead of stealing this one.
          console.warn("Rejected a second Studio connection; already paired.");
          this.sendTo(socket, { type: ServerMessageType.Busy });
          socket.close();
          return;
        }

        this.studioClient = socket;
        this.snapshotCommitted = false;
        this.pendingSources = 0;
        this.digestFailures = 0;
        this.clientProtocol = typeof message.protocolVersion === "number" ? message.protocolVersion : 1;
        this.unansweredPatches.clear();
        this.lastResyncAt = Date.now();
        console.log("Studio connected.");
        this.sendTo(socket, this.snapshotRequest());
        console.log(
          `Studio hello: ${message.client} protocol v${message.protocolVersion}`,
        );
        break;

      case ClientMessageType.Snapshot:
        if (!Array.isArray(message.instances) || !message.instances.every(isInstanceRecord)) {
          this.failSnapshot(socket, undefined, "Invalid legacy snapshot records.");
          break;
        }
        this.discardSnapshot(socket);
        this.commitSnapshot(new Map(message.instances.map((instance) => [instance.guid, instance])));
        break;

      case ClientMessageType.SnapshotStart:
        if (typeof message.snapshotId !== "string" || message.snapshotId.length === 0 || message.snapshotId.length > 128) {
          this.failSnapshot(socket, undefined, "Invalid snapshot ID.");
          break;
        }
        this.pendingSnapshot = {
          socket,
          id: message.snapshotId,
          nextSequence: 0,
          instances: new Map(),
        };
        this.ackSnapshot(socket, message.snapshotId, -1);
        break;

      case ClientMessageType.SnapshotChunk:
        {
          const pending = this.pendingSnapshot;
          if (!pending || pending.socket !== socket || pending.id !== message.snapshotId) {
            this.failSnapshot(socket, message.snapshotId, "Snapshot chunk has no matching start.");
            break;
          }
          if (message.sequence !== pending.nextSequence || !Array.isArray(message.instances)) {
            this.failSnapshot(socket, message.snapshotId, "Snapshot chunks arrived out of order. Send a new snapshot.");
            break;
          }
          let invalid = false;
          for (const instance of message.instances) {
            if (!isInstanceRecord(instance) || pending.instances.has(instance.guid)) {
              invalid = true;
              break;
            }
            pending.instances.set(instance.guid, instance);
          }
          if (invalid) {
            this.failSnapshot(socket, message.snapshotId, "Snapshot contains an invalid or duplicate instance record.");
            break;
          }
          pending.nextSequence += 1;
          this.ackSnapshot(socket, pending.id, message.sequence);
        }
        break;

      case ClientMessageType.SnapshotEnd:
        {
          const pending = this.pendingSnapshot;
          if (!pending || pending.socket !== socket || pending.id !== message.snapshotId) {
            this.failSnapshot(socket, message.snapshotId, "Snapshot end has no matching start.");
            break;
          }
          if (message.chunks !== pending.nextSequence || message.instanceCount !== pending.instances.size) {
            this.failSnapshot(socket, pending.id, "Incomplete snapshot; existing sync files were kept. Send a new snapshot.");
            break;
          }
          this.pendingSnapshot = null;
          this.commitSnapshot(pending.instances);
          this.ackSnapshot(socket, pending.id, message.chunks);
          console.log(`Snapshot completed in ${message.chunks} batch(es).`);
        }
        break;

      case ClientMessageType.ScriptChanged:
        if (!isGuid(message.guid) || !isScriptPath(message.path) || !isScriptClassName(message.className)
          || typeof message.source !== "string") {
          console.warn("Ignored an invalid scriptChanged message from Studio.");
          break;
        }
        this.applyRecord({
          guid: message.guid,
          className: message.className,
          name: message.path[message.path.length - 1],
          path: message.path,
          source: message.source,
        }, "Script changed");
        break;

      case ClientMessageType.InstanceChanged:
        if (!isInstanceRecord(message.instance)) {
          console.warn("Ignored an invalid instanceChanged message from Studio.");
          break;
        }
        if (!isScriptClassName(message.instance.className)) {
          this.index.remove(message.instance.guid);
          break;
        }
        this.applyRecord(message.instance, "Instance changed");
        break;

      case ClientMessageType.InstanceMoved:
        if (!isGuid(message.guid) || !isScriptPath(message.path)) {
          console.warn("Ignored an invalid instanceMoved message from Studio.");
          break;
        }
        if (this.index.move(message.guid, message.path)) {
          console.log(`Script moved: ${message.path.join("/")}`);
        } else {
          // Studio believes we hold a script we have never seen.
          this.requestResync(socket, "Studio moved a script the sync folder does not know");
        }
        break;

      case ClientMessageType.InstanceRemoved:
        if (!isGuid(message.guid)) {
          console.warn("Ignored an invalid instanceRemoved message from Studio.");
          break;
        }
        {
          const removed = this.index.get(message.guid);
          if (removed && this.index.remove(message.guid)) {
            console.log(`Script removed: ${removed.path.join("/")}`);
          }
        }
        break;

      case ClientMessageType.PatchApplied:
        if (!isGuid(message.guid)) break;
        {
          const waiting = this.unansweredPatches.get(message.guid);
          if (waiting && waiting.count > 1) {
            waiting.count -= 1;
          } else {
            this.unansweredPatches.delete(message.guid);
          }
          if (message.ok !== true) {
            console.warn(`Studio could not apply a local edit to ${this.index.get(message.guid)?.path.join("/") ?? message.guid}; the file and Studio differ until either changes.`);
          }
        }
        break;

      case ClientMessageType.Digest:
        this.checkDigest(socket, message.count, message.hash);
        break;

      case ClientMessageType.CopyToClipboard:
        if (typeof message.text !== "string") break;
        void this.copyToClipboard(socket, message.text, message.requestId);
        break;

      case ClientMessageType.Pong:
        break;
    }
  }

  private discardSnapshot(socket: WebSocket): void {
    if (this.pendingMessage?.socket === socket) {
      this.pendingMessage = null;
    }
    if (this.pendingSnapshot?.socket === socket) {
      this.pendingSnapshot = null;
    }
  }

  private failSnapshot(socket: WebSocket, snapshotId: string | undefined, error: string): void {
    this.discardSnapshot(socket);
    console.warn(error);
    this.sendTo(socket, { type: ServerMessageType.SnapshotError, snapshotId, error });
  }

  private ackSnapshot(socket: WebSocket, snapshotId: string, sequence: number): void {
    this.sendTo(socket, { type: ServerMessageType.SnapshotAck, snapshotId, sequence });
  }

  private snapshotRequest(): ServerMessage {
    return {
      type: ServerMessageType.RequestSnapshot,
      protocol: PROTOCOL_VERSION,
      snapshotBatches: true,
      messageChunks: true,
      messageAcks: true,
      messageBatches: true,
    };
  }

  private applyRecord(record: StudioInstanceRecord, label: string): void {
    const known = this.index.get(record.guid);

    const waiting = this.unansweredPatches.get(record.guid);
    if (waiting && known?.source !== undefined) {
      if (Date.now() < waiting.expires) {
        // Read in Studio before our patch landed there: keep the patched source
        // (and the file), but still honour the path this record reports.
        record = { ...record, source: known.source };
      } else {
        this.unansweredPatches.delete(record.guid);
      }
    }

    const initialSource = this.pendingSources > 0 && known !== undefined && known.source === undefined;
    this.index.upsert(record);

    // The sources that follow a snapshot are summarised in one line.
    if (initialSource) {
      this.pendingSources -= 1;
      this.receivedSources += 1;
      if (this.pendingSources === 0) {
        console.log(`Received ${this.receivedSources} script source(s); sync folder is up to date.`);
      }
      return;
    }
    console.log(`${label}: ${record.path.join("/")}`);
  }

  private commitSnapshot(instances: Map<string, StudioInstanceRecord>): void {
    // Keep records as objects: never concatenate batches into one giant JSON string.
    // Pruning happens exactly once, after the complete snapshot has been validated.
    let awaitingSource = 0;
    for (const instance of instances.values()) {
      if (isScriptClassName(instance.className) && typeof instance.source !== "string") {
        awaitingSource += 1;
      }
    }

    const result = this.index.replaceAll(instances.values());
    this.snapshotCommitted = true;
    this.unansweredPatches.clear();
    this.pendingSources = awaitingSource;
    this.receivedSources = 0;

    console.log(
      `Snapshot received: ${result.scripts} script(s); removed ${result.pruned} stale file(s).`
        + (awaitingSource > 0 ? ` Waiting for ${awaitingSource} script source(s).` : ""),
    );
  }

  // Studio and the daemon each keep a count and an XOR of per-script hashes.
  // If they ever disagree, an event was lost somewhere: ask for a fresh
  // snapshot instead of leaving a file lingering.
  private checkDigest(socket: WebSocket, count: unknown, hash: unknown): void {
    if (this.pendingSnapshot || typeof count !== "number" || typeof hash !== "number") {
      return;
    }

    const mine = this.index.digest();
    if (mine.count === count && mine.hash === hash) {
      this.digestFailures = 0;
      return;
    }

    this.digestFailures += 1;
    if (this.digestFailures > MAX_DIGEST_FAILURES) {
      if (this.digestFailures === MAX_DIGEST_FAILURES + 1) {
        console.warn("Studio and the sync folder still disagree after repeated snapshots; automatic resync is paused for this connection.");
      }
      return;
    }
    this.requestResync(socket, `Studio reports ${count} script(s), the sync folder has ${mine.count}`);
  }

  private requestResync(socket: WebSocket, reason: string): void {
    if (socket !== this.studioClient || this.pendingSnapshot || this.resyncTimer) {
      return;
    }

    console.warn(`Requesting a fresh snapshot from Studio: ${reason}.`);
    const delay = Math.max(0, this.lastResyncAt + RESYNC_COOLDOWN_MS - Date.now());
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      if (socket !== this.studioClient) return;
      this.lastResyncAt = Date.now();
      this.sendTo(socket, this.snapshotRequest());
    }, delay);
    this.resyncTimer.unref();
  }

  private cancelResync(): void {
    if (this.resyncTimer) {
      clearTimeout(this.resyncTimer);
      this.resyncTimer = null;
    }
  }

  private send(message: ServerMessage): boolean {
    if (!this.studioClient || this.studioClient.readyState !== WebSocket.OPEN) {
      return false;
    }

    return this.sendTo(this.studioClient, message);
  }

  private sendTo(socket: WebSocket, message: ServerMessage): boolean {
    if (socket.readyState !== WebSocket.OPEN) {
      return false;
    }

    socket.send(JSON.stringify(message));
    return true;
  }

  private startFileWatcher(): void {
    if (this.fileWatcher) {
      return;
    }

    try {
      this.fileWatcher = fs.watch(
        this.index.getRootDir(),
        { recursive: true },
        (_, fileName) => {
          if (!fileName) {
            return;
          }

          this.scheduleFileEvent(path.join(this.index.getRootDir(), fileName.toString()));
        },
      );

      this.fileWatcher.on("error", (error) => {
        console.warn("Sync folder watcher error:", error);
      });
    } catch (error) {
      console.warn("Could not watch sync folder for local edits:", error);
    }
  }

  private stopFileWatcher(): void {
    if (this.fileWatcher) {
      this.fileWatcher.close();
      this.fileWatcher = null;
    }

    for (const timer of this.pendingFileTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingFileTimers.clear();
  }

  private scheduleFileEvent(filePath: string): void {
    const normalizedPath = path.normalize(path.resolve(filePath));
    if (!this.index.isManagedFile(normalizedPath)) {
      return;
    }

    const existingTimer = this.pendingFileTimers.get(normalizedPath);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      this.pendingFileTimers.delete(normalizedPath);
      try {
        this.handleFileEvent(normalizedPath);
      } catch (error) {
        console.warn(`Could not process local change to ${this.display(normalizedPath)}:`, error);
      }
    }, FILE_EVENT_DEBOUNCE_MS);

    this.pendingFileTimers.set(normalizedPath, timer);
  }

  private handleFileEvent(filePath: string): void {
    const entry = this.index.findByFile(filePath);
    if (!entry) {
      this.upsertStudioFromFile(filePath);
      return;
    }

    // Studio's source for this script is still on its way and will land here.
    if (entry.source === undefined) {
      return;
    }

    // Most events are echoes of the daemon's own writes; a stat settles those.
    if (this.index.isUnchanged(filePath)) {
      return;
    }

    const source = readTextFile(filePath);
    if (source === undefined) {
      // Deleted locally, but the script still exists in Studio, and Studio is
      // the source of truth: put the file back.
      if (this.isPaired() && !fs.existsSync(filePath)) {
        this.index.restore(filePath);
        console.log(`Restored ${this.display(filePath)}; the script still exists in Studio.`);
      }
      return;
    }

    if (source === entry.source) {
      return;
    }

    const sent = this.send({
      type: ServerMessageType.PatchScript,
      guid: entry.guid,
      source,
    });

    if (!sent) {
      console.warn(`Local edit detected, but no Studio client is connected: ${this.display(filePath)}`);
      return;
    }

    this.index.acceptLocalSource(entry, source);
    if (this.clientProtocol >= 2) {
      const waiting = this.unansweredPatches.get(entry.guid);
      this.unansweredPatches.set(entry.guid, {
        count: (waiting?.count ?? 0) + 1,
        expires: Date.now() + PATCH_ANSWER_TIMEOUT_MS,
      });
    }
    console.log(`Patched Studio script from file: ${this.display(filePath)}`);
  }

  private upsertStudioFromFile(filePath: string): void {
    const scriptFile = this.index.parseScriptFilePath(filePath);
    if (!scriptFile) {
      return;
    }

    const source = readTextFile(filePath);
    if (source === undefined) {
      return;
    }

    if (!this.isPaired()) {
      console.warn(`Local script file detected, but no Studio client is connected: ${this.display(filePath)}`);
      return;
    }
    if (!this.snapshotCommitted) {
      return;
    }

    this.send({
      type: ServerMessageType.UpsertScript,
      path: scriptFile.path,
      className: scriptFile.className,
      source,
    });
    console.log(`Sent local script file to Studio: ${scriptFile.path.join("/")}`);
  }

  private display(filePath: string): string {
    return path.relative(process.cwd(), filePath) || filePath;
  }

  private async copyToClipboard(socket: WebSocket, text: string, requestId?: string): Promise<void> {
    if (text.length === 0) {
      this.sendTo(socket, {
        type: ServerMessageType.ClipboardResult,
        ok: false,
        requestId,
        error: "No text was provided.",
      });
      return;
    }

    try {
      await writeClipboardText(text);
      console.log("Copied selected Studio path(s) to clipboard.");
      this.sendTo(socket, {
        type: ServerMessageType.ClipboardResult,
        ok: true,
        requestId,
      });
    } catch (error) {
      console.warn("Could not copy selected Studio path(s) to clipboard:", error);
      this.sendTo(socket, {
        type: ServerMessageType.ClipboardResult,
        ok: false,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function isGuid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isScriptPath(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0
    && value.every((segment) => typeof segment === "string");
}

function isInstanceRecord(value: unknown): value is StudioInstanceRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as StudioInstanceRecord;
  return isGuid(record.guid)
    && typeof record.className === "string"
    && typeof record.name === "string"
    && isScriptPath(record.path)
    && (record.source === undefined || typeof record.source === "string");
}

// Undefined when the path is missing or is not a readable file.
function readTextFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

interface ClipboardCommand {
  command: string;
  args: string[];
}

function getClipboardCommands(): ClipboardCommand[] {
  if (process.platform === "win32") {
    return [{ command: "clip.exe", args: [] }];
  }

  if (process.platform === "darwin") {
    return [{ command: "pbcopy", args: [] }];
  }

  return [
    { command: "wl-copy", args: [] },
    { command: "xclip", args: ["-selection", "clipboard"] },
    { command: "xsel", args: ["--clipboard", "--input"] },
  ];
}

async function writeClipboardText(text: string): Promise<void> {
  const commands = getClipboardCommands();
  let lastError: unknown = null;

  for (const command of commands) {
    try {
      await runClipboardCommand(command, text);
      return;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError ?? new Error("No clipboard command is available.");
}

function runClipboardCommand(command: ClipboardCommand, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, command.args, {
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });

    let stderr = "";

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderr.trim() || `${command.command} exited with ${code}`));
      }
    });

    child.stdin.end(text);
  });
}
