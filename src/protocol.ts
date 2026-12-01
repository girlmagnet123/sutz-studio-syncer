// Protocol 2 adds message batches, path-only moves, digests and fragments
// that mark their own end. A protocol 1 plugin is still accepted.
export const PROTOCOL_VERSION = 2;

export const ClientMessageType = {
  Hello: "hello",
  Snapshot: "snapshot",
  SnapshotStart: "snapshotStart",
  SnapshotChunk: "snapshotChunk",
  SnapshotEnd: "snapshotEnd",
  MessageChunk: "messageChunk",
  Batch: "batch",
  ScriptChanged: "scriptChanged",
  InstanceChanged: "instanceChanged",
  InstanceMoved: "instanceMoved",
  InstanceRemoved: "instanceRemoved",
  PatchApplied: "patchApplied",
  Digest: "digest",
  CopyToClipboard: "copyToClipboard",
  Pong: "pong",
} as const;

export const ServerMessageType = {
  RequestSnapshot: "requestSnapshot",
  MessageAck: "messageAck",
  SnapshotAck: "snapshotAck",
  SnapshotError: "snapshotError",
  PatchScript: "patchScript",
  UpsertScript: "upsertScript",
  ClipboardResult: "clipboardResult",
  Ping: "ping",
  Disconnect: "disconnect",
  Busy: "busy",
} as const;

export type ScriptClassName = "Script" | "LocalScript" | "ModuleScript";

export function isScriptClassName(value: unknown): value is ScriptClassName {
  return value === "Script" || value === "LocalScript" || value === "ModuleScript";
}

export interface StudioInstanceRecord {
  guid: string;
  className: string;
  name: string;
  path: string[];
  parentGuid?: string;
  source?: string;
}

export type ClientMessage =
  | {
      type: typeof ClientMessageType.MessageChunk;
      messageId: string;
      sequence: number;
      // Protocol 1 announces the fragment count up front. Protocol 2 marks the
      // last fragment instead, so fragment sizes can adapt while sending.
      total?: number;
      final?: boolean;
      data: string;
    }
  | {
      // Several complete messages packed into one acknowledged wire message.
      type: typeof ClientMessageType.Batch;
      messages: ClientMessage[];
    }
  | {
      type: typeof ClientMessageType.Hello;
      protocolVersion: number;
      client: string;
    }
  | {
      type: typeof ClientMessageType.Snapshot;
      instances: StudioInstanceRecord[];
    }
  | {
      type: typeof ClientMessageType.SnapshotStart;
      snapshotId: string;
    }
  | {
      type: typeof ClientMessageType.SnapshotChunk;
      snapshotId: string;
      sequence: number;
      instances: StudioInstanceRecord[];
    }
  | {
      type: typeof ClientMessageType.SnapshotEnd;
      snapshotId: string;
      chunks: number;
      instanceCount: number;
    }
  | {
      type: typeof ClientMessageType.ScriptChanged;
      guid: string;
      path: string[];
      className: string;
      source: string;
    }
  | {
      type: typeof ClientMessageType.InstanceChanged;
      instance: StudioInstanceRecord;
    }
  | {
      // Path-only change: the daemon already holds this script's source.
      type: typeof ClientMessageType.InstanceMoved;
      guid: string;
      path: string[];
    }
  | {
      type: typeof ClientMessageType.InstanceRemoved;
      guid: string;
    }
  | {
      // Studio's answer to a patchScript, in order with its other messages.
      type: typeof ClientMessageType.PatchApplied;
      guid: string;
      ok: boolean;
    }
  | {
      // Order-independent summary of every script Studio has announced.
      type: typeof ClientMessageType.Digest;
      count: number;
      hash: number;
    }
  | {
      type: typeof ClientMessageType.CopyToClipboard;
      text: string;
      requestId?: string;
    }
  | {
      type: typeof ClientMessageType.Pong;
    };

export type ServerMessage =
  | {
      type: typeof ServerMessageType.RequestSnapshot;
      protocol: number;
      snapshotBatches: true;
      messageChunks: true;
      messageAcks: true;
      messageBatches: true;
    }
  | {
      type: typeof ServerMessageType.MessageAck;
      sequence: number;
    }
  | {
      type: typeof ServerMessageType.SnapshotAck;
      snapshotId: string;
      sequence: number;
    }
  | {
      type: typeof ServerMessageType.SnapshotError;
      snapshotId?: string;
      error: string;
    }
  | {
      type: typeof ServerMessageType.PatchScript;
      guid: string;
      source: string;
    }
  | {
      type: typeof ServerMessageType.UpsertScript;
      path: string[];
      className: ScriptClassName;
      source: string;
    }
  | {
      type: typeof ServerMessageType.ClipboardResult;
      ok: boolean;
      requestId?: string;
      error?: string;
    }
  | {
      type: typeof ServerMessageType.Ping;
    }
  | {
      type: typeof ServerMessageType.Disconnect;
    }
  | {
      type: typeof ServerMessageType.Busy;
    };

// FNV-1a over UTF-8 bytes. The plugin computes the same value in Luau.
export function fnv1a(text: string): number {
  const bytes = Buffer.from(text, "utf8");
  let hash = 0x811c9dc5;
  for (let index = 0; index < bytes.length; index++) {
    hash = Math.imul(hash ^ bytes[index], 0x01000193) >>> 0;
  }
  return hash;
}

// One element of the digest: identifies a script and where it lives.
export function recordDigest(guid: string, className: string, path: readonly string[]): number {
  return fnv1a(`${guid}\0${className}\0${path.join("\0")}`);
}
