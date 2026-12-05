#!/usr/bin/env node
/*
 * rig-lane-pool — one OpenAI-compatible endpoint in front of N independent
 * upstream lanes. Each lane has its own quota; the pool multiplies capacity
 * instead of pretending a proxy pool restores a shared free-tier bucket.
 *
 *   node rig-lane-pool.cjs --listen 127.0.0.1:8084 --lanes lanes.json
 *
 * Routes: GET /v1/models, POST /v1/chat/completions (stream + non-stream),
 *         GET /pool/health
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");

// ---------- world values (operator owns these) ----------
const DEFAULT_LISTEN = "127.0.0.1:8084";
const DEFAULT_LANES = path.join(__dirname, "lanes.json");
const TOTAL_DEADLINE_MS = 150_000;   // whole client request across attempts
const ATTEMPT_TIMEOUT_MS = 120_000;  // one upstream attempt
const COOLDOWN_429_MS = 20_000;      // default if no retry-after
const COOLDOWN_5XX_MS = 5_000;
const COOLDOWN_4XX_MS = 60_000;
// ----------------------------------------------------------

function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const LISTEN = arg("listen", DEFAULT_LISTEN);
const LANES_FILE = arg("lanes", DEFAULT_LANES);

function log(...a) {
  process.stderr.write("[" + new Date().toISOString() + "] " + a.join(" ") + "\n");
}

/* ---------------- lane state ---------------- */

/** @typedef {{name:string, baseURL:string, apiKey:string, model:string,
 *             minIntervalMs:number, maxInflight:number}} LaneDef */

const state = new Map(); // name -> runtime state

function loadLanes() {
  const raw = JSON.parse(fs.readFileSync(LANES_FILE, "utf8"));
  const defs = raw.lanes || raw;
  for (const d of defs) {
    const prev = state.get(d.name);
    state.set(d.name, {
      def: d,
      inflight: 0,
      lastStart: 0,
      cooldownUntil: 0,
      ok: 0,
      fail: 0,
      lastError: "",
      lastLatency: 0,
      ...(prev ? { ok: prev.ok, fail: prev.fail, lastLatency: prev.lastLatency } : {}),
    });
  }
  for (const k of [...state.keys()]) {
    if (!defs.some((d) => d.name === k)) state.delete(k);
  }
}

/* ---------------- routing ---------------- */

function eligible(now) {
  const out = [];
  for (const s of state.values()) {
    if (s.cooldownUntil > now) continue;
    if (s.inflight >= (s.def.maxInflight || 4)) continue;
    out.push(s);
  }
  return out;
}

/** Lowest projected wait: time until the lane can start another request. */
function score(s, now) {
  const minInterval = s.def.minIntervalMs || 0;
  const freeAt = Math.max(now, s.lastStart + minInterval);
  return s.inflight * minInterval + (freeAt - now) + s.lastLatency * 0.25;
}

function pick(now, exclude) {
  return eligible(now)
    .filter((s) => !exclude.has(s.def.name))
    .sort((a, b) => score(a, now) - score(b, now))[0] || null;
}

function cool(s, ms, why) {
  s.cooldownUntil = Date.now() + ms;
  s.lastError = why;
  log(`lane ${s.def.name} cooling ${ms}ms: ${why}`);
}

function retryAfterMs(res) {
  const h = res.headers.get("retry-after");
  if (!h) return COOLDOWN_429_MS;
  const n = Number(h);
  if (Number.isFinite(n)) return Math.min(120_000, n * 1000);
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.min(120_000, Math.max(1000, t - Date.now())) : COOLDOWN_429_MS;
}

/* ---------------- upstream attempt ---------------- */

async function attempt(s, body, wantsStream, signal) {
  const url = s.def.baseURL.replace(/\/+$/, "") + "/chat/completions";
  const headers = {
    "content-type": "application/json",
    authorization: "Bearer " + s.def.apiKey,
    accept: wantsStream ? "text/event-stream" : "application/json",
  };
  const payload = JSON.stringify({ ...body, model: s.def.model, stream: wantsStream });
  const t0 = Date.now();
  s.inflight++;
  s.lastStart = t0;
  try {
    const res = await fetch(url, { method: "POST", headers, body: payload, signal });
    s.lastLatency = Date.now() - t0;
    return { res, t0 };
  } finally {
    s.inflight--;
  }
}

/* ---------------- server ---------------- */

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  if (req.method === "GET" && req.url.startsWith("/pool/health")) {
    const now = Date.now();
    const lanes = [...state.values()].map((s) => ({
      name: s.def.name,
      model: s.def.model,
      baseURL: s.def.baseURL,
      inflight: s.inflight,
      cooldownMs: Math.max(0, s.cooldownUntil - now),
      ok: s.ok,
      fail: s.fail,
      lastLatencyMs: s.lastLatency,
      lastError: s.lastError,
    }));
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: lanes.some((l) => l.cooldownMs === 0), lanes }, null, 2));
  }

  if (req.method === "GET" && req.url.startsWith("/v1/models")) {
    const ids = [...state.values()].map((s) => ({ id: s.def.model, object: "model", owned_by: s.def.name }));
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ object: "list", data: ids }));
  }

  if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "not found", type: "invalid_request" } }));
  }

  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 32 * 1024 * 1024) {
      res.writeHead(413, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "body too large", type: "invalid_request" } }));
    }
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "invalid json", type: "invalid_request" } }));
  }
  const wantsStream = body.stream === true;
  const deadline = Date.now() + TOTAL_DEADLINE_MS;
  const tried = new Set();
  let lastErr = "no lane";

  while (Date.now() < deadline) {
    const now = Date.now();
    const lane = pick(now, tried);
    if (!lane) {
      // everything is cooling or busy: wait for the earliest cooldown of an untried lane
      const waiting = [...state.values()]
        .filter((s) => !tried.has(s.def.name))
        .map((s) => s.cooldownUntil - now)
        .filter((ms) => ms > 0);
      if (!waiting.length) break;
      const wait = Math.min(3000, Math.min(...waiting));
      await new Promise((r) => setTimeout(r, Math.max(50, wait)));
      continue;
    }
    tried.add(lane.def.name);
    const ctrl = new AbortController();
    const kill = setTimeout(() => ctrl.abort(), Math.min(ATTEMPT_TIMEOUT_MS, deadline - Date.now()));
    try {
      const { res: up } = await attempt(lane, body, wantsStream, ctrl.signal);
      clearTimeout(kill);

      if (up.status === 429) {
        const ms = retryAfterMs(up);
        await up.body?.cancel().catch(() => {});
        lane.fail++;
        cool(lane, ms, "429");
        lastErr = "429 on " + lane.def.name;
        continue;
      }
      if (up.status >= 500) {
        await up.body?.cancel().catch(() => {});
        lane.fail++;
        cool(lane, COOLDOWN_5XX_MS, "http " + up.status);
        lastErr = "http " + up.status + " on " + lane.def.name;
        continue;
      }
      if (!wantsStream) {
        const text = await up.text();
        if (!up.ok) {
          lane.fail++;
          cool(lane, COOLDOWN_4XX_MS, "http " + up.status);
          lastErr = "http " + up.status + " on " + lane.def.name + ": " + text.slice(0, 120);
          continue;
        }
        lane.ok++;
        res.writeHead(up.status, {
          "content-type": up.headers.get("content-type") || "application/json",
          "x-rig-lane": lane.def.name,
          "x-rig-latency-ms": String(Date.now() - t0),
        });
        return res.end(text);
      }

      // streaming: hand off the SSE body as-is
      if (!up.ok) {
        const text = await up.text();
        lane.fail++;
        cool(lane, COOLDOWN_4XX_MS, "http " + up.status);
        lastErr = "http " + up.status + " on " + lane.def.name + ": " + text.slice(0, 120);
        continue;
      }
      lane.ok++;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-rig-lane": lane.def.name,
      });
      const reader = up.body.getReader();
      let closed = false;
      req.on("close", () => { closed = true; ctrl.abort(); });
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (closed) break;
          res.write(value);
        }
      } catch (e) {
        // client went away or upstream aborted mid-stream
        log("stream error lane " + lane.def.name + ": " + e.message);
      }
      return res.end();
    } catch (e) {
      clearTimeout(kill);
      lane.fail++;
      cool(lane, COOLDOWN_5XX_MS, e.message);
      lastErr = e.message;
    }
  }

  res.writeHead(429, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "rig-lane-pool: all lanes busy/limited (" + lastErr + ")", type: "upstream_error" } }));
});

loadLanes();
try {
  fs.watchFile(LANES_FILE, { interval: 5000 }, () => {
    try { loadLanes(); log("lanes reloaded"); } catch (e) { log("reload failed: " + e.message); }
  });
} catch {}

const [host, port] = LISTEN.split(":");
server.listen(Number(port || 8084), host || "127.0.0.1", () => {
  log(`rig-lane-pool on http://${LISTEN}/v1  (${state.size} lanes)`);
  for (const s of state.values()) log(`  ${s.def.name}: ${s.def.baseURL} model=${s.def.model}`);
});

const shutdown = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
