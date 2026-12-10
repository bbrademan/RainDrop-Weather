// ViriDrop key service: registers controllers' remote-access keys and lets a controller replace
// its own key. Runs on the Droplet behind Caddy at https://cloud.viridrop.com/keys/...
// No dependencies (Node 22+). Run: node viridrop-keys.mjs  (settings from the environment below)
//
//   POST /keys/register  Authorization: Bearer <admin token>
//        {"device":"F0F5BD0C1FCC","key":"OT…30 hex","secret":"64 hex","note":"…","replace":false}
//        Used by the factory provisioning tool. The secret is stored only as a SHA-256 hash.
//   POST /keys/rotate    {"device":"…","secret":"…","oldKey":"OT…","newKey":"OT…"}
//        Used by a controller (from its owner's home network) to replace its key. Proof is the
//        device secret, which never leaves the controller.
//   GET  /keys/health    {"ok":true,"devices":N}
//
// Files: REGISTRY (JSON, the record) and KEYS_FILE (one key per line, read by the relay).
// Writing KEYS_FILE makes systemd restart the relay (viridrop-relay-reload.path).
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PORT = Number(process.env.KEYS_PORT || 3102);
const HOST = process.env.KEYS_HOST || "127.0.0.1";
const DATA_DIR = process.env.KEYS_DATA_DIR || "/var/lib/viridrop-relay";
const REGISTRY = path.join(DATA_DIR, "registry.json");
const KEYS_FILE = path.join(DATA_DIR, "registry-keys");
const ADMIN_TOKEN_FILE = process.env.KEYS_ADMIN_TOKEN_FILE || "/etc/viridrop-relay/admin-token";

const KEY_RE = /^OT[0-9a-f]{30}$/;
const SECRET_RE = /^[0-9a-f]{64}$/;
const DEVICE_RE = /^[0-9A-F]{12}$/;
const MAX_BODY = 2048;

export function sha256(text) {
	return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function sameText(a, b) {
	const x = Buffer.from(String(a)), y = Buffer.from(String(b));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function loadRegistry(file = REGISTRY) {
	try {
		const data = JSON.parse(fs.readFileSync(file, "utf8"));
		if (data && typeof data.devices === "object") return data;
	} catch (e) {
		if (e.code !== "ENOENT") throw e;
	}
	return { devices: {} };
}

export function saveRegistry(registry, file = REGISTRY, keysFile = KEYS_FILE) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = file + ".tmp";
	fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + "\n", { mode: 0o640 });
	fs.renameSync(tmp, file);
	// Written in place (not renamed) so systemd's PathChanged= sees the close-after-write.
	const keys = Object.values(registry.devices).map(d => d.key).sort().join("\n") + "\n";
	fs.writeFileSync(keysFile, keys, { mode: 0o640 });
}

function keyInUse(registry, key) {
	return Object.values(registry.devices).some(d => d.key === key);
}

// Pure request logic, so it can be tested without a server.
export function handleRegister(registry, body, now = new Date()) {
	const device = String(body.device || "").toUpperCase();
	if (!DEVICE_RE.test(device)) return [400, { ok: false, reason: "device" }];
	if (!KEY_RE.test(body.key || "")) return [400, { ok: false, reason: "key" }];
	if (!SECRET_RE.test(body.secret || "")) return [400, { ok: false, reason: "secret" }];
	const existing = registry.devices[device];
	if (existing && !body.replace) return [409, { ok: false, reason: "device already registered" }];
	if (keyInUse(registry, body.key) && !(existing && existing.key === body.key)) {
		return [409, { ok: false, reason: "key in use" }];
	}
	registry.devices[device] = {
		key: body.key,
		secretHash: sha256(body.secret),
		note: String(body.note || "").slice(0, 80),
		registered: now.toISOString(),
	};
	return [200, { ok: true }];
}

export function handleRotate(registry, body, now = new Date()) {
	const device = String(body.device || "").toUpperCase();
	const entry = DEVICE_RE.test(device) ? registry.devices[device] : undefined;
	if (!entry || !SECRET_RE.test(body.secret || "") || !sameText(entry.secretHash, sha256(body.secret))) {
		return [403, { ok: false, reason: "not allowed" }];
	}
	if (!KEY_RE.test(body.newKey || "")) return [400, { ok: false, reason: "key" }];
	if (body.oldKey && body.oldKey !== entry.key) return [409, { ok: false, reason: "old key does not match" }];
	if (keyInUse(registry, body.newKey)) return [409, { ok: false, reason: "key in use" }];
	entry.key = body.newKey;
	entry.rotated = now.toISOString();
	return [200, { ok: true }];
}

// Simple limits: per client address, and failed rotate attempts per device.
const hits = new Map();
const failures = new Map();
function tooMany(map, id, limit, windowMs) {
	const now = Date.now();
	const list = (map.get(id) || []).filter(t => now - t < windowMs);
	map.set(id, list);
	return list.length >= limit;
}
function record(map, id) {
	const list = map.get(id) || [];
	list.push(Date.now());
	map.set(id, list);
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", c => {
			size += c.length;
			if (size > MAX_BODY) { reject(new Error("too large")); req.destroy(); return; }
			chunks.push(c);
		});
		req.on("end", () => {
			try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
			catch { reject(new Error("bad json")); }
		});
		req.on("error", reject);
	});
}

function send(res, status, value) {
	res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
	res.end(JSON.stringify(value));
}

export function createServer() {
	return http.createServer(async (req, res) => {
		const client = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
		const url = new URL(req.url, "http://localhost");
		try {
			if (req.method === "GET" && url.pathname === "/keys/health") {
				return send(res, 200, { ok: true, devices: Object.keys(loadRegistry().devices).length });
			}
			if (req.method !== "POST" || !["/keys/register", "/keys/rotate"].includes(url.pathname)) {
				return send(res, 404, { ok: false, reason: "not found" });
			}
			if (tooMany(hits, client, 30, 60_000)) return send(res, 429, { ok: false, reason: "slow down" });
			record(hits, client);
			const body = await readBody(req);
			const registry = loadRegistry();
			let result;
			if (url.pathname === "/keys/register") {
				let token = "";
				try { token = fs.readFileSync(ADMIN_TOKEN_FILE, "utf8").trim(); } catch { /* none */ }
				const given = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
				if (!token || !sameText(token, given)) return send(res, 401, { ok: false, reason: "not allowed" });
				result = handleRegister(registry, body);
			} else {
				const device = String(body.device || "").toUpperCase();
				if (tooMany(failures, device, 5, 3_600_000)) return send(res, 429, { ok: false, reason: "too many attempts" });
				result = handleRotate(registry, body);
				if (result[0] === 403) record(failures, device);
			}
			if (result[0] === 200) saveRegistry(registry);
			console.log(`${url.pathname} ${String(body.device || "").toUpperCase()} -> ${result[0]}`);
			return send(res, result[0], result[1]);
		} catch (err) {
			return send(res, 400, { ok: false, reason: err.message === "too large" ? "too large" : "bad request" });
		}
	});
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
	createServer().listen(PORT, HOST, () => console.log(`ViriDrop key service on ${HOST}:${PORT}`));
}
