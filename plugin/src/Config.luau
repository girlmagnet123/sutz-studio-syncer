--!nonstrict

local Config = {
	-- Protocol 2: message batches, path-only moves, digests and fragments that
	-- mark their own end. The daemon must be built from the same version.
	PROTOCOL_VERSION = 2,
	WS_URL = "ws://127.0.0.1:8181",
	-- Per-message logging is expensive in large places; toggle it in Settings.
	DEBUG = false,

	-- How many ports to probe upward from the WS_URL port when auto-discovering
	-- a free daemon. Each `sutz` instance binds the next free port, so this lets
	-- multiple Studios each pair with their own daemon automatically.
	PORT_SCAN_COUNT = 10,
	WS_CONNECT_TIMEOUT = 1.5,
	WS_SEND_ACK_TIMEOUT = 30,
	SNAPSHOT_ACK_TIMEOUT = 30,
	SNAPSHOT_MAX_BYTES = 48 * 1024 - 64,
	SNAPSHOT_MAX_RECORDS = 200,

	-- Seconds between reconnect attempts after the daemon connection drops.
	-- The last value repeats until the daemon is back.
	RECONNECT_DELAYS = { 1, 2, 4, 8, 15 },
	-- Quiet time after a burst of changes before Studio and the daemon compare
	-- what they each believe is synced.
	DIGEST_DELAY = 1,
	-- How often, in seconds, an idle session re-checks every tracked script
	-- against what the daemon was told, to catch a change it never saw.
	AUDIT_INTERVAL = 30,

	-- Keep the first version conservative. We can make this user-configurable
	-- after the daemon and installer are in place.
	SYNC_SERVICES = {
		Workspace = true,
		ReplicatedFirst = true,
		ReplicatedStorage = true,
		ServerScriptService = true,
		ServerStorage = true,
		StarterGui = true,
		StarterPack = true,
		StarterPlayer = true,
	},
}

return Config
