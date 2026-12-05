#!/usr/bin/env node
// rig-supervisor.cjs — keeps an opencode2api engine alive and mints a fresh free-tier
// identity + WARP exit whenever the upstream answers 429/402.
//
//   node rig-supervisor.cjs            run the supervisor (default)
//   node rig-supervisor.cjs --rotate   rotate the WARP registration once and exit
//   node rig-supervisor.cjs --status   print engine + warp state and exit
//
// Topology:  client -> 127.0.0.1:8083 (this file) -> 127.0.0.1:8082 (opencode2api) -> upstream
//            opencode2api egress goes through 127.0.0.1:40001 (Cloudflare WARP proxy mode)

const { spawn, execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const tls = require("node:tls");

// ---- world values (change here only) -------------------------------------
const HERE = __dirname;
const ENGINE_EXE = path.join(HERE, "opencode2api.exe");
const ENGINE_CFG = path.join(HERE, "config.json");
const ENGINE_PORT = 8082;
const BIND_PORT = 8083;
const BIND_HOST = "127.0.0.1";
const WARP_EXE = "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe";
const WARP_PROXY_PORT = "40001";
const LOG_FILE = path.join(HERE, "rig-supervisor.log");
const MAX_ATTEMPTS = 4;          // per client request, after each rotation
const ROTATE_COOLDOWN_MS = 12000; // never rotate twice inside this window
const BODY_CAP = 32 * 1024 * 1024;

// ---- logging -------------------------------------------------------------
let logStream = null;
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  try {
    if (!logStream) logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });
    logStream.write(line + "\n");
  } catch {}
  if (!process.env.RIG_QUIET) process.stdout.write(line + "\n");
}

// ---- child process helpers ----------------------------------------------
function run(cmd, args, timeout = 45000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && err.code ? err.code : 0, out: String(stdout || "").trim(), err: String(stderr || "").trim() });
    });
  });
}
const warp = (...args) => run(WARP_EXE, ["--accept-tos", ...args]);

// ---- WARP ---------------------------------------------------------------
async function warpEgressIp() {
  // CONNECT through the local WARP HTTP proxy, then TLS, then read cf trace.
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: Number(WARP_PROXY_PORT), method: "CONNECT", path: "www.cloudflare.com:443", timeout: 15000 });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return resolve(""); }
      const t = tls.connect({ socket, servername: "www.cloudflare.com" }, () => {
        t.write("GET /cdn-cgi/trace HTTP/1.1\r\nHost: www.cloudflare.com\r\nConnection: close\r\n\r\n");
      });
      let buf = "";
      t.on("data", (d) => (buf += d.toString()));
      t.on("end", () => {
        const m = buf.match(/^ip=(\S+)/m);
        resolve(m ? m[1] : "");
      });
      t.on("error", () => resolve(""));
      setTimeout(() => { t.destroy(); resolve(""); }, 15000).unref?.();
    });
    req.on("timeout", () => { req.destroy(); resolve(""); });
    req.on("error", () => resolve(""));
    req.end();
  });
}

async function ensureWarpProxy() {
  const st = await warp("status");
  log("warp status:", st.out.replace(/\s+/g, " ") || st.err);
  await warp("mode", "proxy");
  await warp("proxy", "port", WARP_PROXY_PORT);
  await warp("connect");
  const ip = await warpEgressIp();
  log("warp egress:", ip || "(unreachable)");
  return ip;
}

let rotating = null;
let lastRotate = 0;

async function rotateWarp() {
  if (rotating) return rotating;
  rotating = (async () => {
    const wait = ROTATE_COOLDOWN_MS - (Date.now() - lastRotate);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const before = await warpEgressIp();
    log("rotate: registration delete/new");
    await warp("disconnect");
    await warp("registration", "delete");
    const reg = await warp("registration", "new");
    if (!reg.ok) log("rotate: registration new failed:", reg.err || reg.out);
    await warp("mode", "proxy");
    await warp("proxy", "port", WARP_PROXY_PORT);
    await warp("connect");
    let after = "";
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      after = await warpEgressIp();
      if (after) break;
    }
    lastRotate = Date.now();
    log(`rotate: egress ${before || "?"} -> ${after || "?"}`);
    return after;
  })().finally(() => { rotating = null; });
  return rotating;
}

// ---- engine lifecycle ---------------------------------------------------
let child = null;
let childStartedAt = 0;
let restarting = null;

function killStrayEngines() {
  return new Promise((resolve) => {
    execFile("taskkill", ["/F", "/IM", "opencode2api.exe"], { windowsHide: true }, () => resolve());
  });
}

function spawnEngine() {
  child = spawn(ENGINE_EXE, ["-config", ENGINE_CFG], {
    cwd: HERE,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  childStartedAt = Date.now();
  const pipe = (chunk) => {
    const text = chunk.toString().trimEnd();
    if (text) log("engine:", text.split("\n").slice(-2).join(" | "));
  };
  child.stdout.on("data", pipe);
  child.stderr.on("data", pipe);
  child.on("exit", (code, sig) => {
    log(`engine exited code=${code} sig=${sig}`);
    child = null;
  });
  log(`engine spawned pid=${child.pid}`);
}

function probeModels() {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port: ENGINE_PORT, path: "/v1/models", method: "GET", timeout: 4000, headers: { authorization: "Bearer rig-free" } },
      (res) => { res.resume(); resolve(res.statusCode === 200); },
    );
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function waitModels(ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await probeModels()) return true;
    await new Promise((r) => setTimeout(r, 700));
  }
  return false;
}

async function restartEngine(reason) {
  if (restarting) return restarting;
  restarting = (async () => {
    log("engine restart:", reason);
    if (child) {
      try { child.kill("SIGKILL"); } catch {}
      child = null;
    }
    await killStrayEngines();
    await new Promise((r) => setTimeout(r, 500));
    spawnEngine();
    const ok = await waitModels(30000);
    log("engine ready:", ok);
    if (!ok) throw new Error("engine did not come up on /v1/models");
  })().finally(() => { restarting = null; });
  return restarting;
}

// ---- quota detection ----------------------------------------------------
const QUOTA_RE = /usage limit|free tier|free usage|insufficient|quota|402|upstream_error/i;

function looksLikeQuota(status, body) {
  if (status === 429 || status === 402) return true;
  if (!body || body.length > 8192) return false;
  return QUOTA_RE.test(body.toString("utf8"));
}

// ---- http plumbing ------------------------------------------------------
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > BODY_CAP) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function forward(body, headers, res, onStreamStart) {
  return new Promise((resolve) => {
    const h = { ...headers };
    delete h.host;
    delete h["content-length"];
    if (body.length) h["content-length"] = String(body.length);
    const up = http.request(
      { host: "127.0.0.1", port: ENGINE_PORT, path: res.rigPath, method: res.rigMethod, headers: h },
      (upstream) => {
        const status = upstream.statusCode || 502;
        const ctype = String(upstream.headers["content-type"] || "");
        const streaming = ctype.includes("text/event-stream");
        if (looksLikeQuota(status, null) || (streaming && status >= 400)) {
          const chunks = [];
          upstream.on("data", (c) => chunks.push(c));
          upstream.on("end", () => resolve({ quota: true, status, headers: upstream.headers, body: Buffer.concat(chunks) }));
          upstream.on("error", () => resolve({ quota: true, status, headers: {}, body: Buffer.alloc(0) }));
          return;
        }
        if (streaming) {
          onStreamStart();
          res.writeHead(status, upstream.headers);
          upstream.pipe(res);
          upstream.on("end", () => resolve({ quota: false, streamed: true }));
          upstream.on("error", () => { try { res.destroy(); } catch {} resolve({ quota: false, streamed: true }); });
          return;
        }
        const chunks = [];
        upstream.on("data", (c) => chunks.push(c));
        upstream.on("end", () => {
          const buf = Buffer.concat(chunks);
          resolve({ quota: looksLikeQuota(status, buf), status, headers: upstream.headers, body: buf });
        });
        upstream.on("error", () => resolve({ quota: false, status: 502, headers: {}, body: Buffer.from("upstream error") }));
      },
    );
    up.on("error", (e) => resolve({ quota: false, status: 502, headers: {}, body: Buffer.from("upstream connect error: " + e.message) }));
    up.end(body.length ? body : undefined);
  });
}

async function handle(req, res) {
  const started = Date.now();
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/rig/health") {
    const models = await probeModels();
    const ip = await warpEgressIp();
    const payload = JSON.stringify({ ok: models, engine: models, warpEgress: ip, pid: process.pid, uptime: Math.round(process.uptime()) });
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(payload);
  }
  let body;
  try { body = await readBody(req); } catch (e) { res.writeHead(413); return res.end(String(e.message)); }

  let streamStarted = false;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    res.rigPath = req.url;
    res.rigMethod = req.method;
    const r = await forward(body, req.headers, res, () => { streamStarted = true; });
    if (r.streamed) { log(`${req.method} ${url.pathname} 200 streamed attempt=${attempt} ${Date.now() - started}ms`); return; }
    if (!r.quota) {
      const status = r.status || 200;
      res.writeHead(status, r.headers);
      res.end(r.body);
      log(`${req.method} ${url.pathname} ${status} attempt=${attempt} ${Date.now() - started}ms`);
      return;
    }
    log(`${req.method} ${url.pathname} quota hit status=${r.status} attempt=${attempt}`);
    try {
      await rotateWarp();
      await restartEngine("quota hit");
    } catch (e) {
      log("recovery failed:", e.message);
    }
  }
  if (!streamStarted) {
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "rig-supervisor: quota still blocked after rotations", type: "upstream_error" } }));
  }
}

// ---- boot ---------------------------------------------------------------
async function boot() {
  log("rig-supervisor boot", process.version);
  await killStrayEngines();
  try { await ensureWarpProxy(); } catch (e) { log("warp setup error:", e.message); }
  spawnEngine();
  if (!(await waitModels(30000))) log("engine did not report /v1/models in 30s; watchdog will retry");

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log("handler error:", e.stack || e.message);
      try { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: String(e.message) } })); } catch {}
    });
  });
  server.keepAliveTimeout = 120000;
  server.requestTimeout = 0;
  server.listen(BIND_PORT, BIND_HOST, () => log(`listening on http://${BIND_HOST}:${BIND_PORT}`));

  setInterval(async () => {
    if (restarting) return;
    if (!child) { await restartEngine("watchdog: engine gone"); return; }
    if (Date.now() - childStartedAt < 20000) return;
    if (!(await probeModels())) await restartEngine("watchdog: /v1/models dead");
  }, 8000);
}

const arg = process.argv[2];
if (arg === "--rotate") {
  rotateWarp().then((ip) => { log("rotate done:", ip || "no egress"); process.exit(0); });
} else if (arg === "--status") {
  (async () => {
    const models = await probeModels();
    const ip = await warpEgressIp();
    log(`engine=${models} warp=${ip || "?"}`);
    process.exit(0);
  })();
} else {
  boot();
}
