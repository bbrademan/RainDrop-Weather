// Run: node --test deploy/keys/viridrop-keys.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleRegister, handleRotate, loadRegistry, saveRegistry, sha256 } from "./viridrop-keys.mjs";

const DEVICE = "F0F5BD0C1FCC";
const KEY1 = "OT" + "1".repeat(30);
const KEY2 = "OT" + "2".repeat(30);
const SECRET = "a".repeat(64);

test("register stores a hash of the secret, never the secret", () => {
	const reg = { devices: {} };
	assert.deepEqual(handleRegister(reg, { device: DEVICE.toLowerCase(), key: KEY1, secret: SECRET, note: "bench" }), [200, { ok: true }]);
	assert.equal(reg.devices[DEVICE].key, KEY1);
	assert.equal(reg.devices[DEVICE].secretHash, sha256(SECRET));
	assert.ok(!JSON.stringify(reg).includes(SECRET));
});

test("register refuses duplicates and bad input", () => {
	const reg = { devices: {} };
	handleRegister(reg, { device: DEVICE, key: KEY1, secret: SECRET });
	assert.equal(handleRegister(reg, { device: DEVICE, key: KEY2, secret: SECRET })[0], 409);
	assert.equal(handleRegister(reg, { device: DEVICE, key: KEY2, secret: SECRET, replace: true })[0], 200);
	assert.equal(handleRegister(reg, { device: "001122334455", key: KEY2, secret: SECRET })[0], 409); // key in use
	assert.equal(handleRegister(reg, { device: "nope", key: KEY1, secret: SECRET })[0], 400);
	assert.equal(handleRegister(reg, { device: DEVICE, key: "OTxyz", secret: SECRET })[0], 400);
	assert.equal(handleRegister(reg, { device: DEVICE, key: KEY1, secret: "short" })[0], 400);
});

test("rotate needs the device secret and the current key", () => {
	const reg = { devices: {} };
	handleRegister(reg, { device: DEVICE, key: KEY1, secret: SECRET });
	assert.equal(handleRotate(reg, { device: DEVICE, secret: "b".repeat(64), oldKey: KEY1, newKey: KEY2 })[0], 403);
	assert.equal(handleRotate(reg, { device: "001122334455", secret: SECRET, newKey: KEY2 })[0], 403);
	assert.equal(handleRotate(reg, { device: DEVICE, secret: SECRET, oldKey: KEY2, newKey: KEY2 })[0], 409);
	assert.deepEqual(handleRotate(reg, { device: DEVICE, secret: SECRET, oldKey: KEY1, newKey: KEY2 }), [200, { ok: true }]);
	assert.equal(reg.devices[DEVICE].key, KEY2);
});

test("saving writes the relay's key list", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vdkeys-"));
	const reg = { devices: {} };
	handleRegister(reg, { device: DEVICE, key: KEY1, secret: SECRET });
	saveRegistry(reg, path.join(dir, "registry.json"), path.join(dir, "registry-keys"));
	assert.equal(fs.readFileSync(path.join(dir, "registry-keys"), "utf8"), KEY1 + "\n");
	assert.equal(loadRegistry(path.join(dir, "registry.json")).devices[DEVICE].key, KEY1);
});
