--!nonstrict

local ScriptEditorService = game:GetService("ScriptEditorService")
local HttpService = game:GetService("HttpService")

local Config = require(script.Parent.Config)
local Protocol = require(script.Parent.Protocol)
local StudioScanner = require(script.Parent.StudioScanner)
local WebSocketClient = require(script.Parent.WebSocketClient)

local SyncSession = {}
SyncSession.__index = SyncSession

local function log(...)
	print("[Sutz Syncer]", ...)
end

local function debugLog(...)
	if Config.DEBUG then
		print("[Sutz Syncer:debug]", ...)
	end
end

-- While snapshot sources are streaming, let this many encoded bytes queue up
-- before pausing, and resume once the daemon has caught up to the low mark.
local SOURCE_BACKLOG_HIGH = 2 * 1024 * 1024
local SOURCE_BACKLOG_LOW = 512 * 1024
-- Longest stretch of snapshot work before yielding a frame back to Studio.
local SLICE_SECONDS = 0.01
-- Stop reconnecting automatically after this many connections in a row that
-- dropped before a snapshot could complete.
local MAX_UNSTABLE_DROPS = 3

function SyncSession.new()
	local self = setmetatable({}, SyncSession)

	self.client = nil
	self.running = false
	self.connecting = false
	self.connections = {}
	self.guidToInstance = {}
	self.instanceToGuid = {}
	self.lastError = nil
	self.connectedUrl = nil
	self.baseUrl = Config.WS_URL
	self.activityHandlers = {}
	self.stateHandlers = {}
	self.snapshotBatches = false
	self.snapshot = nil
	-- Whether this connection has begun / finished its first snapshot. Until
	-- one has begun, live changes are not sent: the snapshot reads the current
	-- state of every script anyway.
	self.snapshotStarted = false
	self.snapshotCompleted = false
	-- Set while many scripts are synced in one step, to log one line for all.
	self.bulkSync = false
	self.attachedInstances = {}
	self.instanceAncestors = {}
	self.ancestorWatchers = {}
	self.pendingInstances = {}
	self.flushScheduled = false

	-- What the daemon has been told: guid -> hash of (guid, class, path), plus
	-- the running count and XOR of those hashes. The daemon keeps the same
	-- summary, so two numbers show whether both sides agree on the script set.
	self.announced = {}
	self.announcedCount = 0
	self.announcedHash = 0
	self.digestToken = 0

	-- Source most recently written into a script from a file. A change signal
	-- that still shows this source is our own write, not a Studio edit.
	self.expectedSource = {}
	-- File-to-Studio changes are applied one at a time, in arrival order.
	self.inbox = {}
	self.inboxRunning = false

	self.autoReconnect = false
	self.reconnectToken = 0
	self.reconnectAttempt = 0
	self.unstableDrops = 0

	return self
end

local function stringifyList(...)
	local parts = {}
	for index = 1, select("#", ...) do
		table.insert(parts, tostring(select(index, ...)))
	end
	return table.concat(parts, " ")
end

local function trim(value)
	return string.gsub(tostring(value or ""), "^%s*(.-)%s*$", "%1")
end

local function preferIpv4Loopback(url)
	return (string.gsub(url, "^(wss?://)localhost([:/]?)", function(scheme, separator)
		return scheme .. "127.0.0.1" .. separator
	end))
end

local function makeWebSocketUrl(scheme, host, port)
	return string.format("%s://%s:%d", scheme or "ws", host or "127.0.0.1", port or 8181)
end

local function normalizeWebSocketUrl(url)
	local value = trim(url)

	if value == "" then
		return "ws://127.0.0.1:8181"
	end

	if string.match(value, "^%d+$") then
		return "ws://127.0.0.1:" .. value
	end

	local portOnly = string.match(value, "^:(%d+)$")
	if portOnly then
		return "ws://127.0.0.1:" .. portOnly
	end

	if string.match(value, "^https://") then
		return preferIpv4Loopback("wss://" .. string.sub(value, 9))
	end

	if string.match(value, "^http://") then
		return preferIpv4Loopback("ws://" .. string.sub(value, 8))
	end

	if string.match(value, "^wss?://") then
		return preferIpv4Loopback(value)
	end

	return preferIpv4Loopback("ws://" .. value)
end

local function parseUrl(url)
	local normalized = normalizeWebSocketUrl(url)
	local scheme, host, port = string.match(normalized, "^(wss?)://([^:/]+):(%d+)")

	if not host then
		scheme, host = string.match(normalized, "^(wss?)://([^:/]+)")
		port = nil
	end

	return host or "127.0.0.1", tonumber(port) or 8181, normalized, scheme or "ws"
end

function SyncSession.normalizeWebSocketUrl(url)
	return normalizeWebSocketUrl(url)
end

function SyncSession:setBaseUrl(url)
	self.baseUrl = normalizeWebSocketUrl(url)
	Config.WS_URL = self.baseUrl
	return self.baseUrl
end

function SyncSession:getBaseUrl()
	return self.baseUrl or Config.WS_URL
end

function SyncSession:getConnectedUrl()
	return self.connectedUrl
end

-- Probe http://host:port upward from the configured base port and return the
-- ws URL of the first daemon that has no Studio paired with it yet. This is how
-- a second Studio automatically lands on a second `sutz` instead of stealing
-- the first one.
function SyncSession:discoverFreeUrl(baseUrl)
	local host, basePort, _, wsScheme = parseUrl(baseUrl or self:getBaseUrl())
	local httpScheme = if wsScheme == "wss" then "https" else "http"
	local scanCount = math.max(1, Config.PORT_SCAN_COUNT or 1)
	local sawBusy = false
	local sawHttpResponse = false

	for offset = 0, scanCount - 1 do
		local port = basePort + offset
		local ok, body = pcall(function()
			return HttpService:GetAsync(string.format("%s://%s:%d/status", httpScheme, host, port))
		end)

		if ok then
			sawHttpResponse = true
			local decodedOk, status = pcall(function()
				return HttpService:JSONDecode(body)
			end)

			if decodedOk and type(status) == "table" and status.sutz then
				if status.paired then
					sawBusy = true
				else
					return makeWebSocketUrl(wsScheme, host, port), "ok"
				end
			end
		end
	end

	if sawBusy then
		return nil, "allBusy"
	end

	return nil, if sawHttpResponse then "none" else "probeFailed"
end

function SyncSession:getCandidateUrls(baseUrl)
	local host, basePort, _, wsScheme = parseUrl(baseUrl or self:getBaseUrl())
	local scanCount = math.max(1, Config.PORT_SCAN_COUNT or 1)
	local urls = {}

	for offset = 0, scanCount - 1 do
		table.insert(urls, makeWebSocketUrl(wsScheme, host, basePort + offset))
	end

	return urls
end

function SyncSession:isRunning()
	return self.running
end

function SyncSession:onActivity(callback)
	table.insert(self.activityHandlers, callback)
end

function SyncSession:onStateChanged(callback)
	table.insert(self.stateHandlers, callback)
end

function SyncSession:emitActivity(...)
	local text = stringifyList(...)
	for _, callback in ipairs(self.activityHandlers) do
		task.spawn(callback, text)
	end
end

function SyncSession:emitState()
	for _, callback in ipairs(self.stateHandlers) do
		task.spawn(callback, self.running, self.lastError, self.connectedUrl)
	end
end

function SyncSession:send(message)
	if not self.client then
		return false
	end

	return self.client:send(message)
end

function SyncSession:indexInstance(instance)
	if not StudioScanner.isScript(instance) or not StudioScanner.isIncluded(instance) then
		return nil
	end
	local guid = StudioScanner.getGuid(instance)
	if guid then
		self.guidToInstance[guid] = instance
		self.instanceToGuid[instance] = guid
	end

	return guid
end

-- Record that the daemon is being told about this script. Always called in
-- the same step that queues the message, so the summary and the message
-- stream can never drift apart.
function SyncSession:announce(guid, hash)
	local previous = self.announced[guid]
	if previous == hash then
		return
	end
	if previous then
		self.announcedHash = bit32.bxor(self.announcedHash, previous)
	else
		self.announcedCount += 1
	end
	self.announced[guid] = hash
	self.announcedHash = bit32.bxor(self.announcedHash, hash)
end

function SyncSession:forget(guid)
	local previous = self.announced[guid]
	if not previous then
		return false
	end
	self.announced[guid] = nil
	self.announcedCount -= 1
	self.announcedHash = bit32.bxor(self.announcedHash, previous)
	return true
end

function SyncSession:resetAnnounced()
	self.announced = {}
	self.announcedCount = 0
	self.announcedHash = 0
end

-- Compare every tracked script with what the daemon was told about it. This
-- does not rely on any change event having fired: a script that was removed,
-- renamed or moved without this session noticing is found here and queued.
-- O(tracked scripts), spread over frames; unrelated instances are never visited.
function SyncSession:auditTracked(isCurrent)
	local tracked = {}
	for instance in pairs(self.attachedInstances) do
		table.insert(tracked, instance)
	end

	-- Findings are kept aside until the whole pass has finished. An audit that
	-- is superseded part-way leaves nothing behind for the next one to skip.
	local stale = {}
	local sliceStart = os.clock()
	for _, instance in ipairs(tracked) do
		if self.attachedInstances[instance] then
			local record = StudioScanner.toRecord(instance, false)
			local announced = self.announced[self.instanceToGuid[instance]]
			if not record
				or StudioScanner.recordDigest(record.guid, record.className, record.path) ~= announced then
				table.insert(stale, instance)
			end
		end
		if os.clock() - sliceStart > SLICE_SECONDS then
			task.wait()
			if not isCurrent() then
				return 0
			end
			sliceStart = os.clock()
		end
	end
	for _, instance in ipairs(stale) do
		self.pendingInstances[instance] = true
	end
	return #stale
end

-- Once changes settle: audit the tracked scripts, then send the daemon the
-- summary of what it should hold. If the daemon's own summary differs it asks
-- for a fresh snapshot. Repeats on a slow heartbeat, so a missed event is
-- corrected even when nothing else happens afterwards.
function SyncSession:scheduleDigest(delay)
	self.digestToken += 1
	local token = self.digestToken
	local client = self.client
	task.delay(delay or Config.DIGEST_DELAY or 1, function()
		local function isCurrent()
			return token == self.digestToken and self.running and self.client == client
				and self.snapshotCompleted and not self.snapshot
		end
		if not isCurrent() then
			return
		end

		local stale = self:auditTracked(isCurrent)
		if not isCurrent() then
			return
		end
		if stale > 0 then
			debugLog("Audit found", stale, "script(s) out of date; resyncing them.")
			-- Sends the corrections and schedules the next digest.
			self:flushPending(client)
			return
		end

		client:post({
			type = Protocol.ClientMessage.DIGEST,
			count = self.announcedCount,
			hash = self.announcedHash,
		})
		self:scheduleDigest(Config.AUDIT_INTERVAL or 30)
	end)
end

function SyncSession:isSnapshotCurrent(state)
	return self.running and self.client == state.client and state.client.connected
		and self.snapshot == state and not state.cancelled and not state.error
end

function SyncSession:failSnapshot(state, reason)
	state.error = tostring(reason)
	-- A cancelled worker must never close the replacement connection/snapshot.
	if self.snapshot ~= state or self.client ~= state.client then
		return false
	end
	self.lastError = "Snapshot failed: " .. state.error
	warn("[Sutz Syncer]", self.lastError)
	self:emitActivity(self.lastError)
	-- Closing also discards the daemon's incomplete transaction. It must not
	-- prune files or accept live edits against a half-received snapshot.
	self:connectionLost(true)
	return false
end

function SyncSession:sendSnapshotStep(state, sequence, message, encoded)
	if not self:isSnapshotCurrent(state) then
		return false, state.error or "Snapshot cancelled."
	end
	state.waitingFor = sequence
	state.acknowledged = false
	local ok, err, bytes
	if encoded then
		ok, err, bytes = state.client:sendEncoded(encoded)
	else
		ok, err, bytes = state.client:send(message)
	end
	if not ok then
		return false, err or "Could not send snapshot."
	end
	state.totalBytes += bytes or 0
	debugLog("Snapshot message:", state.id, "sequence", sequence, bytes, "bytes")
	local deadline = os.clock() + (Config.SNAPSHOT_ACK_TIMEOUT or 30)
	while self:isSnapshotCurrent(state) and not state.acknowledged do
		if os.clock() >= deadline then
			return false, "Daemon did not acknowledge snapshot sequence " .. tostring(sequence)
				.. ". Rebuild/restart the daemon and reconnect."
		end
		task.wait(0.03)
	end
	if not self:isSnapshotCurrent(state) then
		return false, state.error or "Snapshot cancelled."
	end
	state.waitingFor = nil
	return true
end

function SyncSession:markSnapshotDirty(instance)
	local state = self.snapshot
	if not state or not StudioScanner.isScript(instance) then
		return false
	end
	state.dirtyInstances[instance] = true
	return true
end

function SyncSession:reconcileSnapshot(state)
	-- Keep only an instance set, not a copy of every intermediate event/source.
	-- Events during a yield go into the next pass, which reads the latest state.
	while next(state.dirtyInstances) do
		local dirtyInstances = state.dirtyInstances
		state.dirtyInstances = {}
		self.bulkSync = true
		for instance in pairs(dirtyInstances) do
			if not self:isSnapshotCurrent(state) then
				self.bulkSync = false
				return false, state.error or "Snapshot cancelled."
			end
			local synced, ok, err = pcall(self.syncInstance, self, instance, state.client, true)
			if not synced or not ok then
				self.bulkSync = false
				return false, (if synced then err else ok) or "Could not reconcile a script changed during snapshot."
			end
		end
		self.bulkSync = false
		if state.client.pendingBytes > SOURCE_BACKLOG_HIGH and not state.client:waitForDrain(SOURCE_BACKLOG_LOW) then
			return false, state.error or "Daemon connection is closed."
		end
	end
	-- No yield between the last empty check above and the caller clearing
	-- self.snapshot, so no event can fall between snapshot and live modes.
	return self:isSnapshotCurrent(state), state.error
end

function SyncSession:sendSnapshot()
	if not self.running or not self.client then
		return false
	end
	-- A closed socket has had its capabilities reset; that is a lost
	-- connection, not an old daemon.
	if not self.client.connected then
		return false
	end
	if not self.snapshotBatches or not self.client.messageChunks or not self.client.messageAcks
		or self.client.daemonProtocol < Config.PROTOCOL_VERSION then
		self.lastError = "This daemon is older than the plugin. Run npm run build, restart sutz, and reconnect."
		warn("[Sutz Syncer]", self.lastError)
		self:emitActivity(self.lastError)
		-- Retrying cannot fix a version mismatch.
		self.autoReconnect = false
		self:shutdown()
		return false
	end

	if self.snapshot then
		self.snapshot.cancelled = true
	end
	local state = {
		id = HttpService:GenerateGUID(false),
		client = self.client,
		dirtyInstances = {},
		totalBytes = 0,
	}
	self.snapshot = state
	self.snapshotStarted = true
	-- The daemon replaces everything it knows when this snapshot commits.
	self:resetAnnounced()
	local completed, result = pcall(function()
		local ok, err = self:sendSnapshotStep(state, -1, {
			type = Protocol.ClientMessage.SNAPSHOT_START,
			snapshotId = state.id,
		})
		if not ok then
			return self:failSnapshot(state, err)
		end

		local maxBytes = math.min(Config.SNAPSHOT_MAX_BYTES or 48 * 1024 - 64, 48 * 1024 - 64)
		local maxRecords = math.min(Config.SNAPSHOT_MAX_RECORDS or 200, 200)
		local records = {}
		local recordBytes = 0
		local sequence = 0
		local instanceCount = 0
		local scripts = {}
		-- Discovery already indexed scripts and installed their listeners. Copy
		-- that small set so yielding for acknowledgements never rescans the map.
		local snapshotInstances = {}
		for instance in pairs(self.attachedInstances) do
			table.insert(snapshotInstances, instance)
		end
		local prefix = ""
		local function updatePrefix()
			local header = HttpService:JSONEncode({
				type = Protocol.ClientMessage.SNAPSHOT_CHUNK,
				snapshotId = state.id,
				sequence = sequence,
			})
			prefix = string.sub(header, 1, -2) .. ',"instances":['
		end
		updatePrefix()
		local function flush()
			if #records == 0 then
				return true
			end
			local encoded = prefix .. table.concat(records, ",") .. "]}"
			assert(#encoded <= maxBytes, "Snapshot chunk exceeded its byte limit.")
			local sent, sendError = self:sendSnapshotStep(state, sequence, nil, encoded)
			if not sent then
				err = sendError
				return false
			end
			instanceCount += #records
			sequence += 1
			records = {}
			recordBytes = 0
			updatePrefix()
			return true
		end

		local function appendRecord(record, instance)
			if not self:isSnapshotCurrent(state) then
				err = state.error or "Snapshot cancelled."
				return false
			end
			self.guidToInstance[record.guid] = instance
			self.instanceToGuid[instance] = record.guid
			scripts[instance] = true
			local encoded = HttpService:JSONEncode(record)
			local separatorBytes = if #records > 0 then 1 else 0
			if #records >= maxRecords or #prefix + recordBytes + separatorBytes + #encoded + 2 > maxBytes then
				if not flush() then
					return false
				end
			end
			if #prefix + #encoded + 2 > maxBytes then
				err = "Instance metadata cannot fit in a 48 KiB snapshot batch: " .. table.concat(record.path, "/")
					.. " (" .. tostring(#encoded) .. " bytes). Shorten its name/path and retry."
				return false
			end
			if #records > 0 then
				recordBytes += 1
			end
			table.insert(records, encoded)
			recordBytes += #encoded
			self:announce(record.guid, StudioScanner.recordDigest(record.guid, record.className, record.path))
			return true
		end
		local scanned = true
		for _, instance in ipairs(snapshotInstances) do
			local record = StudioScanner.toRecord(instance, false)
			if record then
				if not appendRecord(record, instance) then
					scanned = false
					break
				end
			else
				self:markSnapshotDirty(instance)
			end
		end
		if not scanned or not flush() then
			return self:failSnapshot(state, err or "Snapshot traversal failed.")
		end
		ok, err = self:sendSnapshotStep(state, sequence, {
			type = Protocol.ClientMessage.SNAPSHOT_END,
			snapshotId = state.id,
			chunks = sequence,
			instanceCount = instanceCount,
		})
		if not ok then
			return self:failSnapshot(state, err)
		end

		-- Sources are posted without waiting on each one, so the transport packs
		-- many scripts into every 48 KiB round trip.
		local scriptCount = 0
		local sliceStart = os.clock()
		for instance in pairs(scripts) do
			if not self:isSnapshotCurrent(state) then
				return self:failSnapshot(state, state.error or "Snapshot cancelled.")
			end
			local record = StudioScanner.toRecord(instance, true)
			if record then
				local posted, postError = state.client:post({
					type = Protocol.ClientMessage.SCRIPT_CHANGED,
					guid = record.guid,
					path = record.path,
					className = record.className,
					source = record.source,
				})
				if not posted then
					return self:failSnapshot(state, postError or "Could not queue a script source.")
				end
				scriptCount += 1
				if state.client.pendingBytes > SOURCE_BACKLOG_HIGH
					and not state.client:waitForDrain(SOURCE_BACKLOG_LOW) then
					return self:failSnapshot(state, state.error or "Daemon connection is closed.")
				end
			end
			if os.clock() - sliceStart > SLICE_SECONDS then
				task.wait()
				sliceStart = os.clock()
			end
		end
		if not state.client:flush() then
			return self:failSnapshot(state, state.error or "Daemon connection is closed.")
		end
		ok, err = self:reconcileSnapshot(state)
		if not ok then
			return self:failSnapshot(state, err or "Snapshot cancelled.")
		end
		self.snapshot = nil
		self.snapshotCompleted = true
		self.reconnectAttempt = 0
		self.unstableDrops = 0
		self:scheduleDigest()
		log("Snapshot sent:", instanceCount, "script records in", sequence, "batches;", scriptCount, "sources")
		self:emitActivity("Snapshot sent:", instanceCount, "script records in", sequence, "batches;", scriptCount,
			"sources;", state.totalBytes, "metadata bytes")
		return true
	end)
	if not completed then
		return self:failSnapshot(state, result)
	end
	return result
end

function SyncSession:findInstanceByPath(path)
	local current = game

	for index, segment in ipairs(path) do
		local nextInstance = nil

		if index == 1 then
			local ok, service = pcall(function()
				return game:GetService(segment)
			end)
			if ok then
				nextInstance = service
			end
		end

		if not nextInstance then
			nextInstance = current:FindFirstChild(segment)
		end

		if not nextInstance then
			return nil
		end

		current = nextInstance
	end

	return current
end

local function isScriptClass(className)
	return className == "Script" or className == "LocalScript" or className == "ModuleScript"
end

function SyncSession:findOrCreateParent(path)
	if type(path) ~= "table" or #path < 2 then
		return nil, "Path must include a service and script name."
	end

	local ok, current = pcall(function()
		return game:GetService(path[1])
	end)

	if not ok or not current then
		return nil, string.format("Unknown service: %s", tostring(path[1]))
	end

	for index = 2, #path - 1 do
		local segment = path[index]
		if type(segment) ~= "string" or segment == "" then
			return nil, "Path contains an empty folder name."
		end

		local child = current:FindFirstChild(segment)
		if not child then
			child = Instance.new("Folder")
			child.Name = segment
			child.Parent = current
		end

		current = child
	end

	return current, nil
end

-- Changes coming from files yield while Studio applies them. Running them one
-- at a time keeps two quick saves of the same file in the order they happened.
function SyncSession:enqueueInbound(handler, message)
	table.insert(self.inbox, { handler = handler, message = message, client = self.client })
	if self.inboxRunning then
		return
	end
	self.inboxRunning = true
	task.spawn(function()
		while #self.inbox > 0 do
			local jobs = self.inbox
			self.inbox = {}
			for _, job in ipairs(jobs) do
				if self.running and self.client == job.client then
					local ok, err = pcall(job.handler, self, job.message)
					if not ok then
						warn("[Sutz Syncer] Could not apply a change from disk:", err)
						self:emitActivity("Change from disk failed:", tostring(err))
					end
				end
			end
		end
		self.inboxRunning = false
	end)
end

function SyncSession:applyPatch(message)
	local guid = message.guid
	local source = message.source

	if type(guid) ~= "string" or type(source) ~= "string" then
		return
	end

	-- Every patch is answered, in order with everything else Studio sends. The
	-- daemon uses the answer to tell a Studio edit made before the patch landed
	-- (which the patch has replaced) from one made after it.
	local client = self.client
	local function answer(applied)
		if client and self.client == client then
			client:post({ type = Protocol.ClientMessage.PATCH_APPLIED, guid = guid, ok = applied })
		end
	end

	local instance = self.guidToInstance[guid]
	if not instance or not StudioScanner.isScript(instance) then
		warn("[Sutz Syncer] Cannot patch script; GUID not found:", guid)
		answer(false)
		return
	end

	local ok, err = pcall(function()
		ScriptEditorService:UpdateSourceAsync(instance, function()
			-- Recorded at the moment of the write, so the change signal it causes
			-- is recognised as ours whenever that signal happens to run.
			self.expectedSource[instance] = source
			return source
		end)
	end)
	answer(ok)

	if ok then
		self:markSnapshotDirty(instance)
		debugLog("Patched script:", instance:GetFullName())
		self:emitActivity("Patched from file:", instance:GetFullName())
	else
		self.expectedSource[instance] = nil
		warn("[Sutz Syncer] Failed to patch script:", err)
		self:emitActivity("Patch failed:", tostring(err))
	end
end

function SyncSession:upsertScript(message)
	local scriptPath = message.path
	local className = message.className
	local source = message.source

	if type(scriptPath) ~= "table" or not isScriptClass(className) or type(source) ~= "string" then
		self:emitActivity("Ignored invalid upsertScript message.")
		return
	end

	local parent, parentError = self:findOrCreateParent(scriptPath)
	if not parent then
		warn("[Sutz Syncer] Could not create script from file:", parentError)
		self:emitActivity("Create from file failed:", parentError)
		return
	end

	local scriptName = scriptPath[#scriptPath]
	if type(scriptName) ~= "string" or scriptName == "" then
		self:emitActivity("Create from file failed: empty script name.")
		return
	end

	local instance = parent:FindFirstChild(scriptName)
	if instance and not StudioScanner.isScript(instance) then
		local messageText = string.format("Path already exists and is not a script: %s", instance:GetFullName())
		warn("[Sutz Syncer]", messageText)
		self:emitActivity("Create from file failed:", messageText)
		return
	end

	if instance and instance.ClassName ~= className then
		local messageText = string.format(
			"Path already exists as %s, not %s: %s",
			instance.ClassName,
			className,
			instance:GetFullName()
		)
		warn("[Sutz Syncer]", messageText)
		self:emitActivity("Create from file failed:", messageText)
		return
	end

	local created = false
	local ok, err = pcall(function()
		if not instance then
			local newScript = Instance.new(className)
			newScript.Name = scriptName
			-- Give the script its source before it enters the tree, so the first
			-- thing Studio reports about it already matches the file.
			local assigned = pcall(function()
				newScript.Source = source
			end)
			self.expectedSource[newScript] = source
			newScript.Parent = parent
			instance = newScript
			created = true
			if assigned then
				return
			end
		end

		ScriptEditorService:UpdateSourceAsync(instance, function()
			self.expectedSource[instance] = source
			return source
		end)
	end)

	if not ok then
		if instance then
			self.expectedSource[instance] = nil
		end
		warn("[Sutz Syncer] Failed to create script from file:", err)
		self:emitActivity("Create from file failed:", tostring(err))
		return
	end

	-- Tell the daemon which script now backs that file, with its final source.
	self:attachInstance(instance)
	self:refreshAncestorWatchers(instance)
	if not self:markSnapshotDirty(instance) then
		self:syncInstance(instance, self.client, true)
		self:scheduleDigest()
	end

	local verb = created and "Created from file:" or "Updated from file:"
	self:emitActivity(verb, table.concat(scriptPath, "/"))
end

function SyncSession:onStudioScriptChanged(instance)
	if not self.running or not StudioScanner.isScript(instance) then
		return
	end

	-- A script written from a file reports a change too. While its source is
	-- still exactly what the file held, there is nothing to send back; sending
	-- it could overwrite a newer save of that file.
	local expected = self.expectedSource[instance]
	if expected ~= nil then
		if instance.Source == expected then
			return
		end
		self.expectedSource[instance] = nil
	end

	if self:markSnapshotDirty(instance) then
		return
	end
	-- The first snapshot has not begun; it will read this source itself.
	if not self.snapshotStarted then
		return
	end

	local client = self.client
	local record = StudioScanner.toRecord(instance)
	if not client or not record then
		return
	end

	self:indexInstance(instance)
	self:announce(record.guid, StudioScanner.recordDigest(record.guid, record.className, record.path))
	client:post({
		type = Protocol.ClientMessage.SCRIPT_CHANGED,
		guid = record.guid,
		path = record.path,
		className = record.className,
		source = record.source,
	})
	self:emitActivity("Studio script changed:", table.concat(record.path, "/"))
end

function SyncSession:refreshAncestorWatchers(instance)
	local previous = self.instanceAncestors[instance] or {}
	local ancestors = {}
	if self.attachedInstances[instance] and StudioScanner.isIncluded(instance) then
		local ancestor = instance.Parent
		while ancestor and ancestor ~= game do
			ancestors[ancestor] = true
			local watcher = self.ancestorWatchers[ancestor]
			if not watcher then
				watcher = { scripts = {}, connections = {} }
				self.ancestorWatchers[ancestor] = watcher
				local function changed()
					-- The set contains only relevant scripts, even when this model
					-- also contains millions of unrelated objects.
					for descendant in pairs(watcher.scripts) do
						self:onInstanceChanged(descendant)
					end
				end
				table.insert(watcher.connections, ancestor:GetPropertyChangedSignal("Name"):Connect(changed))
				table.insert(watcher.connections, ancestor:GetPropertyChangedSignal("Parent"):Connect(changed))
			end
			watcher.scripts[instance] = true
			ancestor = ancestor.Parent
		end
	end
	for ancestor in pairs(previous) do
		if not ancestors[ancestor] then
			local watcher = self.ancestorWatchers[ancestor]
			if watcher then
				watcher.scripts[instance] = nil
				if not next(watcher.scripts) then
					for _, connection in ipairs(watcher.connections) do
						connection:Disconnect()
					end
					self.ancestorWatchers[ancestor] = nil
				end
			end
		end
	end
	self.instanceAncestors[instance] = if next(ancestors) then ancestors else nil
end

function SyncSession:detachInstance(instance, keepGuid)
	local connections = self.attachedInstances[instance]
	if connections then
		for _, connection in ipairs(connections) do
			connection:Disconnect()
		end
		self.attachedInstances[instance] = nil
	end
	self:refreshAncestorWatchers(instance)
	self.pendingInstances[instance] = nil
	self.expectedSource[instance] = nil
	if not keepGuid then
		local guid = self.instanceToGuid[instance]
		self.instanceToGuid[instance] = nil
		if guid then
			self.guidToInstance[guid] = nil
		end
	end
end

-- Bring the daemon up to date with one script's current state. Called after
-- Parent/Name events settle, and while reconciling a completed snapshot.
--
-- Nothing in here yields: the script's state is read, this session's
-- bookkeeping is updated and the message is queued in a single step. A script
-- that is deleted and restored (or the reverse) while earlier messages are
-- still in flight therefore cannot end up tracked on one side only.
function SyncSession:syncInstance(instance, client, withSource)
	if not StudioScanner.isScript(instance) then
		return true
	end
	client = client or self.client
	if not client then
		return false, "Daemon connection is closed."
	end

	local record = StudioScanner.toRecord(instance, false)
	if record then
		self:attachInstance(instance)
		self:refreshAncestorWatchers(instance)
		self.guidToInstance[record.guid] = instance
		self.instanceToGuid[instance] = record.guid

		local hash = StudioScanner.recordDigest(record.guid, record.className, record.path)
		local known = self.announced[record.guid]
		if known and not withSource then
			if known == hash then
				return true
			end
			-- The daemon already holds the source: a rename or move is just a
			-- new path, however large the script is.
			self:announce(record.guid, hash)
			if not self.bulkSync then
				self:emitActivity("Script moved:", table.concat(record.path, "/"))
			end
			return client:post({
				type = Protocol.ClientMessage.INSTANCE_MOVED,
				guid = record.guid,
				path = record.path,
			})
		end

		record.source = instance.Source
		self:announce(record.guid, hash)
		if not self.bulkSync then
			self:emitActivity("Script synced:", table.concat(record.path, "/"))
		end
		return client:post({
			type = Protocol.ClientMessage.INSTANCE_CHANGED,
			instance = record,
		})
	end

	-- The script is gone from the synced services. Its debug id is still
	-- readable, so the removal can always be named even if the index lost it.
	local guid = self.instanceToGuid[instance] or StudioScanner.getGuid(instance)
	self:detachInstance(instance)
	if guid and self:forget(guid) then
		if not self.bulkSync then
			self:emitActivity("Script removed:", instance.Name)
		end
		return client:post({ type = Protocol.ClientMessage.INSTANCE_REMOVED, guid = guid })
	end
	return true
end

function SyncSession:onInstanceChanged(instance)
	if not self.running or not StudioScanner.isScript(instance) then
		return
	end
	-- Never dropped: a change either joins the running snapshot's reconcile set
	-- or the next flush.
	if self:markSnapshotDirty(instance) then
		return
	end
	-- Before this connection's first snapshot there is nothing to update yet:
	-- that snapshot walks every tracked script and reads its current state.
	if not self.snapshotStarted then
		return
	end
	self.pendingInstances[instance] = true
	if self.flushScheduled then
		return
	end
	self.flushScheduled = true
	local client = self.client
	task.defer(function()
		if not self.running or self.client ~= client then
			return
		end
		self.flushScheduled = false
		self:flushPending(client)
	end)
end

function SyncSession:flushPending(client)
	local pending = self.pendingInstances
	self.pendingInstances = {}
	local count = 0
	for _ in pairs(pending) do
		count += 1
	end
	if count == 0 then
		return
	end
	-- Renaming a folder above thousands of scripts is one line, not thousands.
	local bulk = count > 20
	self.bulkSync = bulk
	-- Removals go out before additions and moves, so a script that replaces
	-- another under the same name never has its file taken away afterwards.
	for pass = 1, 2 do
		for instance in pairs(pending) do
			if not self.running or self.client ~= client then
				self.bulkSync = false
				return
			end
			local live = StudioScanner.isIncluded(instance)
			if (pass == 1) ~= live and not self:markSnapshotDirty(instance) then
				-- One script failing must not lose the rest of the batch.
				local ok, err = pcall(self.syncInstance, self, instance, client)
				if not ok then
					warn("[Sutz Syncer] Could not sync a script change:", err)
				end
			end
		end
	end
	self.bulkSync = false
	if bulk then
		self:emitActivity("Synced changes to", count, "scripts")
	end
	self:scheduleDigest()
end

function SyncSession:attachInstance(instance)
	if not StudioScanner.isScript(instance) or not StudioScanner.isIncluded(instance)
		or self.attachedInstances[instance] then
		return
	end
	local connections = {}
	self.attachedInstances[instance] = connections
	self:indexInstance(instance)
	self:refreshAncestorWatchers(instance)
	table.insert(connections, instance:GetPropertyChangedSignal("Name"):Connect(function()
		self:onInstanceChanged(instance)
	end))
	table.insert(connections, instance:GetPropertyChangedSignal("Parent"):Connect(function()
		self:onInstanceChanged(instance)
	end))
	table.insert(connections, instance:GetPropertyChangedSignal("Source"):Connect(function()
		self:onStudioScriptChanged(instance)
	end))
end

function SyncSession:attachExistingListeners()
	local client = self.client
	StudioScanner.visitScripts(function(instance)
		if not self.running or self.client ~= client then
			return false
		end
		self:attachInstance(instance)
		return true
	end, nil, function()
		return self.running and self.client == client
	end)
end

function SyncSession:handleMessage(message)
	if type(message) ~= "table" or type(message.type) ~= "string" then
		return
	end

	debugLog("Received:", message.type)

	if message.type == Protocol.ServerMessage.REQUEST_SNAPSHOT then
		self.snapshotBatches = message.snapshotBatches == true
		if self.client then
			self.client.messageChunks = message.messageChunks == true
		end
		self:emitActivity("Daemon requested snapshot")
		local client = self.client
		task.spawn(function()
			if self.client == client then
				self:sendSnapshot()
			end
		end)
	elseif message.type == Protocol.ServerMessage.SNAPSHOT_ACK then
		local state = self.snapshot
		if state and message.snapshotId == state.id and message.sequence == state.waitingFor then
			state.acknowledged = true
		end
	elseif message.type == Protocol.ServerMessage.SNAPSHOT_ERROR then
		local state = self.snapshot
		if state and (message.snapshotId == nil or message.snapshotId == state.id) then
			state.error = tostring(message.error or "Daemon rejected the snapshot.")
		end
	elseif message.type == Protocol.ServerMessage.PATCH_SCRIPT then
		self:enqueueInbound(self.applyPatch, message)
	elseif message.type == Protocol.ServerMessage.UPSERT_SCRIPT then
		self:enqueueInbound(self.upsertScript, message)
	elseif message.type == Protocol.ServerMessage.PING then
		if self.client then
			self.client:post({ type = Protocol.ClientMessage.PONG })
		end
	elseif message.type == Protocol.ServerMessage.DISCONNECT then
		-- The daemon is shutting down, usually to be restarted.
		self.lastError = "The daemon shut down."
		self:emitActivity(self.lastError)
		self:connectionLost(true)
	elseif message.type == Protocol.ServerMessage.BUSY then
		self.lastError = "That daemon is already paired with another Studio. Reconnect to pair with a free one."
		warn("[Sutz Syncer]", self.lastError)
		self.autoReconnect = false
		self:shutdown()
	end
end

function SyncSession:connectToUrl(url)
	local client = WebSocketClient.new(url)
	local handshakeEvent = Instance.new("BindableEvent")
	local queuedMessages = {}
	local forwarding = false
	local resolved = false
	local accepted = false
	local failureReason = nil

	local function finish(ok, reason)
		if resolved then
			return
		end

		resolved = true
		accepted = ok == true
		failureReason = reason
		handshakeEvent:Fire()
	end

	client:onMessage(function(message)
		if not forwarding then
			if type(message) == "table" and message.type == Protocol.ServerMessage.BUSY then
				finish(false, "busy")
			else
				table.insert(queuedMessages, message)
				finish(true, "ok")
			end
			return
		end

		if self.client == client then
			self:handleMessage(message)
		end
	end)

	client:onClose(function()
		if not forwarding then
			finish(false, "closed")
		elseif self.running and self.client == client then
			log("Daemon connection closed")
			self.lastError = "Daemon connection closed."
			self:emitActivity(self.lastError)
			self:connectionLost(true)
		end
	end)

	client:onError(function(err)
		if not forwarding then
			finish(false, tostring(err))
		elseif self.client == client then
			warn("[Sutz Syncer] WebSocket error:", err)
			self.lastError = tostring(err)
			self:emitActivity("WebSocket error:", tostring(err))
			if self.running then
				self:connectionLost(true)
			else
				self:emitState()
			end
		end
	end)

	if not client:connect() then
		client:close()
		handshakeEvent:Destroy()
		return false, failureReason or "connectFailed"
	end

	local sent = client:send({
		type = Protocol.ClientMessage.HELLO,
		protocolVersion = Config.PROTOCOL_VERSION,
		client = "roblox-studio-plugin",
	})

	if not sent then
		client:close()
		handshakeEvent:Destroy()
		return false, "sendFailed"
	end

	task.delay(Config.WS_CONNECT_TIMEOUT or 1.5, function()
		finish(false, "timeout")
	end)

	if not resolved then
		handshakeEvent.Event:Wait()
	end
	handshakeEvent:Destroy()

	if not accepted then
		client:close()
		return false, failureReason or "connectFailed"
	end

	self.client = client

	local function enableForwarding()
		forwarding = true
	end

	return true, "ok", queuedMessages, enableForwarding
end

-- Connect because the user asked to. A session that was established this way
-- reconnects by itself if the connection later drops.
function SyncSession:start(baseUrl)
	if self.running then
		return true
	end

	-- A manual connect replaces any automatic attempt, pending or in flight.
	self.autoReconnect = false
	self.reconnectToken += 1
	local token = self.reconnectToken
	while self.connecting do
		task.wait()
	end
	-- Stopped (or started again) while waiting for that attempt to wind down.
	if token ~= self.reconnectToken then
		return false
	end
	if self.running then
		return true
	end

	local connected = self:connect(baseUrl or Config.WS_URL, false)
	if connected then
		self.autoReconnect = true
		self.reconnectAttempt = 0
		self.unstableDrops = 0
	end
	return connected
end

function SyncSession:connect(baseUrl, quiet)
	if self.running then
		return true
	end
	if self.connecting then
		return false
	end

	self.connecting = true
	local ok, result = pcall(self.connectNow, self, baseUrl, quiet, self.reconnectToken)
	self.connecting = false
	if not ok then
		-- Leave nothing half-started behind.
		self:shutdown()
		self.lastError = tostring(result)
		warn("[Sutz Syncer] Could not connect:", self.lastError)
		return false
	end
	return result
end

-- `quiet` is an automatic reconnect attempt: it only pairs with a daemon that
-- answers the discovery probe, and it does not report "no daemon" each time.
function SyncSession:connectNow(baseUrl, quiet, token)
	self.lastError = nil
	self.client = nil
	self.snapshotBatches = false
	self.snapshotStarted = false
	self.snapshotCompleted = false

	local configuredUrl = self:setBaseUrl(baseUrl or Config.WS_URL)
	local discoveredUrl, reason = self:discoverFreeUrl(configuredUrl)
	local candidateUrls = {}

	if discoveredUrl then
		table.insert(candidateUrls, discoveredUrl)
		for _, url in ipairs(self:getCandidateUrls(configuredUrl)) do
			if url ~= discoveredUrl then
				table.insert(candidateUrls, url)
			end
		end
	elseif quiet then
		self.lastError = "Waiting for a `sutz` daemon to reconnect to."
		return false
	elseif reason == "allBusy" then
		self.lastError = "Every running `sutz` is already paired with a Studio. Run `sutz` again in another terminal, then connect."
		warn("[Sutz Syncer]", self.lastError)
		self.connectedUrl = nil
		self:emitState()
		return false
	else
		candidateUrls = self:getCandidateUrls(configuredUrl)
		debugLog("HTTP discovery failed; trying WebSocket ports directly.")
	end

	local connectedUrl = nil
	local queuedMessages = nil
	local enableForwarding = nil
	local sawBusy = false

	for _, url in ipairs(candidateUrls) do
		if token ~= self.reconnectToken then
			return false
		end
		log("Connecting to", url)
		self:emitActivity("Connecting to", url)

		local connected, failure, messages, forward = self:connectToUrl(url)
		if connected then
			connectedUrl = url
			queuedMessages = messages or {}
			enableForwarding = forward
			break
		elseif failure == "busy" then
			sawBusy = true
			debugLog("Daemon busy:", url)
		else
			debugLog("Connection attempt failed:", url, tostring(failure))
		end
	end

	-- Stopped, or replaced by a manual connect, while this attempt was yielding.
	if token ~= self.reconnectToken then
		if self.client then
			self.client:close()
			self.client = nil
		end
		return false
	end

	if not connectedUrl then
		if sawBusy or reason == "allBusy" then
			self.lastError = "Every running `sutz` is already paired with a Studio. Run `sutz` again in another terminal, then connect."
		else
			self.lastError = "No `sutz` daemon found. Run `sutz` in a terminal first."
		end
		if not quiet then
			warn("[Sutz Syncer]", self.lastError)
			self.connectedUrl = nil
			self:emitState()
		end
		return false
	end

	self.connectedUrl = connectedUrl
	self.running = true
	self:emitState()

	-- Service-level events also catch scripts moved back from an excluded
	-- service. game.DescendantAdded alone misses moves within the same game.
	for serviceName, enabled in pairs(Config.SYNC_SERVICES) do
		if enabled then
			local ok, service = pcall(function()
				return game:GetService(serviceName)
			end)
			if ok and service then
				table.insert(self.connections, service.DescendantAdded:Connect(function(instance)
					if not StudioScanner.isScript(instance) then
						return
					end
					self:attachInstance(instance)
					self:onInstanceChanged(instance)
				end))
				table.insert(self.connections, service.DescendantRemoving:Connect(function(instance)
					if not StudioScanner.isScript(instance) then
						return
					end
					-- Changes are coalesced/deferred until Parent has settled.
					self:onInstanceChanged(instance)
				end))
			end
		end
	end
	self:attachExistingListeners()

	-- Scanning a large place yields. Until forwarding is on, a close or error
	-- is not routed to this session, so check for one here.
	if not self.client or not self.client.connected then
		self.lastError = "The daemon connection closed while Studio was being scanned."
		self:emitActivity(self.lastError)
		self:connectionLost(true)
		return false
	end

	if enableForwarding then
		enableForwarding()
	end

	for _, message in ipairs(queuedMessages or {}) do
		self:handleMessage(message)
	end
	if not self.running then
		return false
	end

	log("Sync started")
	self:emitActivity("Sync started")
	return true
end

function SyncSession:isReconnecting()
	return self.autoReconnect and not self.running
end

-- The connection ended without the user asking. Tear the session down and,
-- unless told otherwise, keep trying to get it back: every reconnect starts
-- with a full snapshot, so nothing changed in the meantime is missed.
function SyncSession:connectionLost(retry)
	if not self.running and not self.client then
		return
	end

	local shouldRetry = retry == true and self.running and self.autoReconnect
	local gaveUp = false
	if shouldRetry then
		if self.snapshotCompleted then
			self.unstableDrops = 0
		else
			self.unstableDrops += 1
			if self.unstableDrops >= MAX_UNSTABLE_DROPS then
				self.autoReconnect = false
				shouldRetry = false
				gaveUp = true
			end
		end
	end

	self:shutdown()

	if gaveUp then
		self:emitActivity("Reconnecting keeps failing, so automatic retries stopped. Press Connect to try again.")
	elseif shouldRetry then
		self:scheduleReconnect()
	end
end

function SyncSession:scheduleReconnect()
	self.reconnectToken += 1
	local token = self.reconnectToken
	local delays = Config.RECONNECT_DELAYS or { 1, 2, 4, 8, 15 }
	self.reconnectAttempt += 1
	local delay = delays[math.min(self.reconnectAttempt, #delays)]
	if self.reconnectAttempt <= #delays then
		self:emitActivity(string.format("Reconnecting in %d second(s)...", delay))
	end

	task.delay(delay, function()
		if token ~= self.reconnectToken or not self.autoReconnect or self.running then
			return
		end
		if self:connect(self.baseUrl, true) then
			self:emitActivity("Reconnected. Studio is being resynced.")
			return
		end
		if token == self.reconnectToken and self.autoReconnect and not self.running then
			self:scheduleReconnect()
		end
	end)
end

-- Disconnect because the user asked to. Also cancels automatic reconnects.
function SyncSession:stop()
	self.autoReconnect = false
	self.reconnectToken += 1
	self:shutdown()
end

function SyncSession:shutdown()
	if not self.running and not self.client then
		return
	end

	self.running = false
	if self.snapshot then
		self.snapshot.cancelled = true
	end
	self.snapshot = nil
	self.snapshotBatches = false
	self.snapshotStarted = false
	self.snapshotCompleted = false
	self.bulkSync = false

	for _, connection in ipairs(self.connections) do
		connection:Disconnect()
	end
	self.connections = {}
	for _, connections in pairs(self.attachedInstances) do
		for _, connection in ipairs(connections) do
			connection:Disconnect()
		end
	end
	for _, watcher in pairs(self.ancestorWatchers) do
		for _, connection in ipairs(watcher.connections) do
			connection:Disconnect()
		end
	end

	if self.client then
		self.client:close()
	end

	self.client = nil
	self.guidToInstance = {}
	self.instanceToGuid = {}
	self.attachedInstances = {}
	self.instanceAncestors = {}
	self.ancestorWatchers = {}
	self.pendingInstances = {}
	self.flushScheduled = false
	self.expectedSource = {}
	self.inbox = {}
	self.digestToken += 1
	self:resetAnnounced()
	self.connectedUrl = nil

	log("Sync stopped")
	self:emitActivity("Sync stopped")
	self:emitState()
end

return SyncSession
