#!/usr/bin/env node
import path from "node:path";
import { SutzDaemon } from "./daemon.js";

const port = Number(process.env.SUTZ_PORT ?? 8181);
const host = process.env.SUTZ_HOST ?? "127.0.0.1";
const syncDir = process.env.SUTZ_SYNC_DIR ?? "sync";
const portScanCount = Number(process.env.SUTZ_PORT_SCAN ?? 10);

if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`Invalid SUTZ_PORT: ${process.env.SUTZ_PORT}`);
}

// A snapshot deletes every .luau file in the sync folder that Studio does not
// have. Pointing it at the project itself would delete that project's scripts.
const fromSyncDir = path.relative(path.resolve(syncDir), process.cwd());
if (process.env.SUTZ_ALLOW_UNSAFE_SYNC_DIR !== "1"
  && !fromSyncDir.startsWith("..") && !path.isAbsolute(fromSyncDir)) {
  console.error(
    `SUTZ_SYNC_DIR (${path.resolve(syncDir)}) is the folder sutz is running in, or one above it. `
      + "Use a dedicated folder such as ./sync, or set SUTZ_ALLOW_UNSAFE_SYNC_DIR=1 to override.",
  );
  process.exit(1);
}

const daemon = new SutzDaemon({ host, port, syncDir, portScanCount });

try {
  await daemon.start();
} catch (error) {
  if (isNodeError(error) && error.code === "EADDRINUSE") {
    console.error(
      `Ports ${host}:${port}-${port + portScanCount - 1} are all in use. ` +
        `Stop an existing daemon, raise SUTZ_PORT_SCAN, or set SUTZ_PORT to another base port.`,
    );
    process.exit(1);
  }

  throw error;
}

let stopping = false;
const stop = async (signal: string): Promise<void> => {
  if (stopping) {
    return;
  }

  stopping = true;
  console.log(`Received ${signal}; shutting down.`);
  await daemon.stop();
  process.exit(0);
};

process.on("SIGINT", () => {
  void stop("SIGINT");
});

process.on("SIGTERM", () => {
  void stop("SIGTERM");
});

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
