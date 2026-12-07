#!/usr/bin/env node
// RainDrop: one-off probe of the Xweather endpoints used by the XW weather provider.
// Saves the raw responses (with credentials removed) to probe-output/ so the provider
// can be checked against real data. Costs about 25 Xweather accesses.
//
// Usage (from the RainDrop-Weather folder):
//   node tools/xweather-probe.mjs [lat,lon]
// The key is read from the XWEATHER_API_KEY environment variable, or from a file named
// xweather.key in this folder containing CLIENT_ID:CLIENT_SECRET (git ignores that file).

import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
let key = (process.env.XWEATHER_API_KEY || "").trim();
const keyFile = path.join(root, "xweather.key");
if (!key && fs.existsSync(keyFile)) key = fs.readFileSync(keyFile, "utf8").trim();
const match = /^([A-Za-z0-9_-]{8,64})\s*[:,]\s*([A-Za-z0-9_-]{8,128})$/.exec(key);
if (!match) {
	console.error("No valid key. Create xweather.key in this folder containing CLIENT_ID:CLIENT_SECRET.");
	process.exit(1);
}
const [, clientId, clientSecret] = match;
const loc = (process.argv[2] || "42,-75").replace(/\s+/g, "");
if (!/^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(loc)) {
	console.error("Location must be lat,lon, for example 32.78,-96.80");
	process.exit(1);
}

const pad = n => String(n).padStart(2, "0");
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = new Date();
const daysAgo = n => { const d = new Date(today); d.setDate(d.getDate() - n); return ymd(d); };

const probes = [
	["summary_to_today", `conditions/summary/${loc}`, `from=${daysAgo(7)}&to=${ymd(today)}`],
	["summary_to_yesterday", `conditions/summary/${loc}`, `from=${daysAgo(7)}&to=${daysAgo(1)}`],
	["summary_relative", `conditions/summary/${loc}`, `from=-7days&to=now`],
	["conditions", `conditions/${loc}`, `plimit=1`],
	["forecasts", `forecasts/${loc}`, `filter=day&limit=7`],
];

const outDir = path.join(root, "probe-output");
fs.mkdirSync(outDir, { recursive: true });
const redact = text => text.split(clientSecret).join("[SECRET]").split(clientId).join("[CLIENT_ID]");

for (const [name, endpoint, params] of probes) {
	const url = `https://data.api.xweather.com/${endpoint}?${params}&client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}`;
	let status = 0, body = "";
	try {
		const res = await fetch(url);
		status = res.status;
		body = await res.text();
	} catch (err) {
		body = JSON.stringify({ fetchError: String(err) });
	}
	const record = { name, endpoint, params, status, requestedAt: new Date().toISOString(), body: (() => { try { return JSON.parse(redact(body)); } catch { return redact(body); } })() };
	fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(record, null, 2));
	let summary = `HTTP ${status}`;
	try {
		const parsed = JSON.parse(body);
		const r = Array.isArray(parsed.response) ? parsed.response[0] : parsed.response;
		summary += parsed.success ? `, ${r?.periods?.length ?? 0} periods` : `, error: ${parsed.error?.code} ${parsed.error?.description || ""}`;
	} catch { /* not JSON */ }
	console.log(`${name.padEnd(22)} ${summary}`);
}
console.log(`\nSaved to ${outDir} (your key is not in these files).`);
