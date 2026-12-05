#!/usr/bin/env node
// rig-supervisor.cjs — keeps an opencode2api engine alive and mints a fresh free-tier
// identity + WARP exit whenever the upstream answers 429/402. Self-healing against hangs.
//
//   node rig-supervisor.cjs            run the supervisor (default)
//   node rig-supervisor.cjs --rotate   rotate the WARP registration once and exit
//   node rig-supervisor.cjs --status   print engine + warp state and exit
//
// Topology:  client -> 127.0.0.1:8083 (this file) -> 127.0.0.1:8082 (opencode2api) -> upstream
//            opencode2api egress goes through 127.0.0.1:40001 (Cloudflare WARP proxy mode)
//
// Hang guards
//   * HEAD_TIMEOUT_MS   : no upstream response headers   -> abort, recover, retry
//   * STALL_TIMEOUT_MS  : SSE with no bytes for this long -> destroy (client retries)
//   * WATCHDOG_MS       : /v1/models probe loop; dead engine is respawned when no stream runs
//   * WARP_CHECK_MS     : egress probe; two misses -> warp connect, then registration rotate
//   * engine restart while streams are active is deferred, never mid-stream

const { spawn, execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const tls = require("node:tls");

// ---- world values (change here only) -------------------------------------
const IS_WIN = process.platform === "win32";
const HERE = __dirname;
const ENGINE_EXE = process.env.RIG_ENGINE || path.join(HERE, IS_WIN ? "opencode2api.exe" : "opencode2api");
const ENGINE_CFG = path.join(HERE, "config.json");
const ENGINE_CFG_FALLBACK = path.join(HERE, "config-fallback.json");
const ENGINE_PORT = 8082;
const BIND_PORT = 8083;
const BIND_HOST = process.env.RIG_BIND_HOST || "127.0.0.1";
const WARP_EXE = process.env.RIG_WARP_BIN || (IS_WIN ? "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe" : "warp-cli");
// Linux warp-cli needs root; Windows talks to the service directly.
const WARP_CMD = IS_WIN ? [WARP_EXE] : ["sudo", "-n", WARP_EXE];
const WARP_PROXY_PORT = "40001";
const LOG_FILE = path.join(HERE, "rig-supervisor.log");

const MAX_ATTEMPTS = 3;          // keep recovery short: the client retries faster than we can rotate           // per client request, after each rotation
const ROTATE_COOLDOWN_MS = 12000; // never rotate twice inside this window
const HEAD_TIMEOUT_BASE_MS = 30000;   // + 8s per MB of request body
const HEAD_TIMEOUT_MAX_MS = 300000;
const STALL_TIMEOUT_MS = 90000;       // SSE silence window: no bytes for this long -> kill the stream
const REQUEST_MAX_MS = 20 * 60 * 1000; // hard ceiling for one attempt, stream or not
const TOTAL_DEADLINE_MS = 75000;     // whole client request, all attempts included
const BIG_BODY_BYTES = 512 * 1024;    // above this a resume is expensive: never rotate for it
const WARP_ROTATE_MIN_GAP_MS = 60000; // hard floor between registrations when requests are big
const WATCHDOG_MS = 8000;
const WARP_CHECK_MS = 30000;
const WARP_FAILS_BEFORE_ROTATE = 2;
const BODY_CAP = 32 * 1024 * 1024;

const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8, timeout: 0 });
const POOL_SCRIPT = path.join(HERE, "rig-proxy-pool.cjs");
const POOL_REFRESH_GAP_MS = 5 * 60 * 1000;
let lastPoolRefresh = 0;
const stats = { started: Date.now(), requests: 0, retries: 0, quotaHits: 0, engineRestarts: 0, warpRotations: 0, stalls: 0, lastError: "" };
// every live SSE is registered here; the counter is the map size, nothing else
const streams = new Map();
let streamSeq = 0;
const STREAM_MAX_MS = 120000;
Object.defineProperty(globalThis, "activeStreams", { get: () => streams.size });
function activeStreamsReset() { streams.clear(); }
let pendingRestart = false;
function purgeStaleStreams() {
  const now = Date.now();
  for (const [id, s] of streams) {
    if (now - s.at < STREAM_MAX_MS) continue;
    log(`stream ${id} exceeded ${STREAM_MAX_MS}ms, killing`);
    try { s.up.destroy(); } catch {}
    try { s.res.destroy(); } catch {}
    streams.delete(id);
  }
}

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
function fail(where, e) {
  stats.lastError = `${where}: ${e && e.message ? e.message : e}`;
  log("ERROR", stats.lastError);
}

// ---- child process helpers ----------------------------------------------
function run(cmd, args, timeout = 45000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && err.code ? err.code : 0, out: String(stdout || "").trim(), err: String(stderr || "").trim() });
    });
  });
}
const warp = (...args) => run(WARP_CMD[0], [...WARP_CMD.slice(1), "--accept-tos", ...args]);

// ---- WARP ---------------------------------------------------------------
function warpEgressIp() {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: Number(WARP_PROXY_PORT), method: "CONNECT", path: "www.cloudflare.com:443", timeout: 15000 });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return resolve(""); }
      const t = tls.connect({ socket, servername: "www.cloudflare.com" }, () => {
        t.write("GET /cdn-cgi/trace HTTP/1.1\r\nHost: www.cloudflare.com\r\nConnection: close\r\n\r\n");
      });
      let buf = "";
      t.on("data", (d) => (buf += d.toString()));
      t.on("end", () => { const m = buf.match(/^ip=(\S+)/m); resolve(m ? m[1] : ""); });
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
    quotaBlockedUntil = 0;            // fresh registration = fresh quota window
    stats.warpRotations++;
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
    if (IS_WIN) return execFile("taskkill", ["/F", "/IM", "opencode2api.exe"], { windowsHide: true }, () => resolve());
    execFile("pkill", ["-x", "opencode2api"], () => resolve());
  });
}

let fallbackMode = false;
let warpBurnedUntil = 0;
const GATE_FAST_FAIL = process.env.RIG_FAST_FAIL === "1";   // default: always try upstream
let quotaBlockedUntil = 0;   // after a failed recovery, answer 429 instantly for a while   // a rotation that still hit quota means WARP exits are spent for a while

function spawnEngine() {
  const cfg = fallbackMode && fs.existsSync(ENGINE_CFG_FALLBACK) ? ENGINE_CFG_FALLBACK : ENGINE_CFG;
  if (fallbackMode) log("engine starting in FALLBACK mode:", cfg);
  child = spawn(ENGINE_EXE, ["-config", cfg], { cwd: HERE, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  childStartedAt = Date.now();
  const pipe = (chunk) => {
    const text = chunk.toString().trimEnd();
    if (text) log("engine:", text.split("\n").slice(-2).join(" | "));
  };
  child.stdout.on("data", pipe);
  child.stderr.on("data", pipe);
  child.on("exit", (code, sig) => { log(`engine exited code=${code} sig=${sig}`); child = null; });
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
  if (activeStreams > 0) { pendingRestart = true; log("engine restart deferred, active streams =", activeStreams); return false; }
  restarting = (async () => {
    log("engine restart:", reason);
    stats.engineRestarts++;
    if (child) { try { child.kill("SIGKILL"); } catch {} child = null; }
    // every socket the old engine held is gone; do not let them hold the counter
    if (streams.size) log(`engine restart: dropping ${streams.size} stream slots`);
    for (const [id, st] of streams) {
      try { st.up.destroy(); } catch {}
      try {
        if (!st.res.writableEnded) {
          st.res.write('data: {"error":{"message":"rig-supervisor: engine restarting, please retry","type":"upstream_error"}}\n\n');
          st.res.end();
        }
      } catch {}
      streams.delete(id);
    }
    streams.clear();
    activeStreamsReset();
    await killStrayEngines();
    await new Promise((r) => setTimeout(r, 500));
    spawnEngine();
    const ok = await waitModels(30000);
    log("engine ready:", ok);
    if (!ok) throw new Error("engine did not come up on /v1/models");
    return true;
  })().finally(() => { restarting = null; });
  try { return await restarting; } catch (e) { fail("restartEngine", e); return false; }
}

// ---- proxy pool ---------------------------------------------------------
function refreshPool(reason) {
  if (!fs.existsSync(POOL_SCRIPT)) return Promise.resolve("no pool script");
  const wait = POOL_REFRESH_GAP_MS - (Date.now() - lastPoolRefresh);
  if (wait > 0) return Promise.resolve("throttled");
  lastPoolRefresh = Date.now();
  log("refreshing proxy pool:", reason);
  return new Promise((resolve) => {
    execFile(process.execPath, [POOL_SCRIPT], { cwd: HERE, timeout: 300000, windowsHide: true }, (err, out) => {
      const tail = String(out || "").trim().split("\n").slice(-1)[0] || (err ? err.message : "done");
      log("pool:", tail);
      resolve(tail);
    });
  });
}

// ---- quota detection ----------------------------------------------------
const QUOTA_RE = /usage limit|free tier|free usage|insufficient|quota|upstream_error/i;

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

function forward(body, headers, res) {
  return new Promise((resolve) => {
    const h = { ...headers };
    delete h.host;
    delete h["content-length"];
    if (body.length) h["content-length"] = String(body.length);

    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };

    const headMs = Math.min(HEAD_TIMEOUT_MAX_MS, HEAD_TIMEOUT_BASE_MS + Math.floor(body.length / (1024 * 1024)) * 8000);
    const up = http.request(
      { host: "127.0.0.1", port: ENGINE_PORT, path: res.rigPath, method: res.rigMethod, headers: h, agent: keepAliveAgent },
      (upstream) => {
        clearTimeout(headTimer);
        const status = upstream.statusCode || 502;
        const ctype = String(upstream.headers["content-type"] || "");
        const streaming = ctype.includes("text/event-stream");
        if (looksLikeQuota(status, null) || (streaming && status >= 400)) {
          const chunks = [];
          upstream.on("data", (c) => chunks.push(c));
          upstream.on("end", () => done({ quota: true, status, headers: upstream.headers, body: Buffer.concat(chunks) }));
          upstream.on("error", () => done({ quota: true, status, headers: {}, body: Buffer.alloc(0) }));
          return;
        }
        if (streaming) {
          const sid = ++streamSeq;
          streams.set(sid, { at: Date.now(), up: upstream, res });
          if (!res.headersSent) res.writeHead(status, upstream.headers);
          let stall;
          const killer = () => {
            stats.stalls++;
            log(`stream stalled ${STALL_TIMEOUT_MS}ms -> SSE error event (no socket reset)`);
            try { upstream.destroy(); } catch {}
            try {
              if (!res.writableEnded) {
                res.write('data: {"error":{"message":"rig-supervisor: upstream stalled, please retry","type":"upstream_error"}}\n\n');
                res.end();
              }
            } catch {}
          };
          const armStall = () => {
            clearTimeout(stall);
            stall = setTimeout(killer, STALL_TIMEOUT_MS);
          };
          armStall();
          upstream.on("data", armStall);
          upstream.pipe(res);
          const finish = () => {
            clearTimeout(stall);
            streams.delete(sid);
            if (pendingRestart && streams.size === 0) { pendingRestart = false; restartEngine("deferred restart (all streams closed)"); }
            done({ streamed: true });
          };
          upstream.on("end", finish);
          upstream.on("close", finish);
          res.on("close", finish);
          res.on("finish", finish);
          upstream.on("error", () => { clearTimeout(stall); try { res.destroy(); } catch {} finish(); });
          return;
        }
        const chunks = [];
        upstream.on("data", (c) => chunks.push(c));
        upstream.on("end", () => {
          const buf = Buffer.concat(chunks);
          const isQuota = looksLikeQuota(status, buf);
          const txt = buf.toString("utf8");
          const poolDead = !isQuota && status >= 500 && /proxy/i.test(txt);
          done({ quota: isQuota, proxyPool: poolDead, status, headers: upstream.headers, body: buf });
        });
        upstream.on("error", (e) => done({ retry: true, status: 502, reason: "upstream error " + e.message }));
      },
    );

    // hard ceiling for one upstream attempt
    const maxTimer = setTimeout(() => {
      log(`attempt exceeded ${REQUEST_MAX_MS}ms, aborting`);
      try { up.destroy(new Error("request max lifetime")); } catch {}
      done({ retry: true, status: 504, reason: "request max lifetime" });
    }, REQUEST_MAX_MS);
    maxTimer.unref?.();

    // no headers within HEAD_TIMEOUT_MS -> the engine (or the upstream leg) is hung
    const headTimer = setTimeout(() => {
      log(`upstream head timeout (${headMs}ms, body=${body.length}B), aborting`);
      try { up.destroy(new Error("head timeout")); } catch {}
      done({ retry: true, status: 504, reason: "head timeout" });
    }, headMs);

    up.on("error", (e) => { clearTimeout(headTimer); clearTimeout(maxTimer); done({ retry: true, status: 502, reason: "connect error " + e.message }); });
    up.on("close", () => { clearTimeout(maxTimer); });
    up.end(body.length ? body : undefined);
  });
}

async function handle(req, res) {
  const started = Date.now();
  const url = new URL(req.url, "http://127.0.0.1");

  if (url.pathname === "/rig/health") {
    const models = await probeModels();
    const ip = await warpEgressIp();
    const payload = JSON.stringify({
      ok: models, engine: models, warpEgress: ip, pid: process.pid,
      uptime: Math.round(process.uptime()), activeStreams, pendingRestart,
      stats: { ...stats, uptimeMs: Date.now() - stats.started },
    });
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(payload);
  }

  stats.requests++;
  const deadline = Date.now() + TOTAL_DEADLINE_MS;
  if (GATE_FAST_FAIL && Date.now() < quotaBlockedUntil) {
    res.writeHead(429, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "rig-supervisor: free tier cooling down, retry in " + Math.ceil((quotaBlockedUntil - Date.now()) / 1000) + "s", type: "quota" } }));
  }
  let body;
  try { body = await readBody(req); } catch (e) { res.writeHead(413); return res.end(String(e.message)); }

  let streamStarted = false;
  let quotaTries = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (Date.now() > deadline && attempt > 1) {
      log("total deadline hit, answering now");
      if (!streamStarted) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rig-supervisor: recovery budget spent, retry", type: "quota" } }));
      }
      return;
    }
    res.rigPath = req.url;
    res.rigMethod = req.method;
    const r = await forward(body, req.headers, res);
    if (r.streamed) { log(`${req.method} ${url.pathname} 200 streamed attempt=${attempt} ${Date.now() - started}ms`); return; }
    if (r.quota) {
      stats.quotaHits++;
      quotaTries++;
      if (quotaTries > 1) {
        quotaBlockedUntil = Date.now() + 45000;
        log("quota after one recovery -> cooling down 45s, answering 429 immediately");
        // rotation already cost ~10s; hand the 429 back so the client retries on its own schedule
        log("quota after 2 recoveries -> failing fast");
        if (!streamStarted) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "rig-supervisor: free tier exhausted, retry shortly", type: "quota" } }));
        }
        return;
      }
      // two quota answers in one request after a rotation: stop trusting WARP for 10 minutes
      if (attempt >= 2 && Date.now() - lastRotate < 120000) {
        warpBurnedUntil = Date.now() + 10 * 60 * 1000;
        log("marking WARP exits burned for 10 minutes");
      }
    }
    if (!r.quota && !r.retry && !r.proxyPool) {
      quotaBlockedUntil = 0;          // quota works again: drop the cooldown immediately
      const status = r.status || 200;
      if (!res.headersSent) res.writeHead(status, r.headers);
      res.end(r.body);
      log(`${req.method} ${url.pathname} ${status} attempt=${attempt} ${Date.now() - started}ms`);
      return;
    }
    if (r.retry) { stats.retries++; fail("forward", r.reason); if (streamStarted) return; }
    if (r.proxyPool) { stats.retries++; log("engine says every proxy is dead -> refreshing the pool"); }
    if (attempt > 1) await new Promise((r2) => setTimeout(r2, Math.min(3000, 300 * attempt)));
    log(`${req.method} ${url.pathname} ${r.quota ? "quota" : "retry"} status=${r.status} attempt=${attempt} body=${body.length}`);

    const big = body.length >= BIG_BODY_BYTES;
    try {
      if (r.quota && !fallbackMode && Date.now() < warpBurnedUntil && fs.existsSync(ENGINE_CFG_FALLBACK)) {
        log("WARP exits are burned -> straight to FALLBACK pool");
        fallbackMode = true;
        await restartEngine("quota (warp burned)");
        continue;
      }
      if (r.quota && attempt >= 2 && !fallbackMode && fs.existsSync(ENGINE_CFG_FALLBACK)) {
        // rotating the WARP registration stopped helping -> go out through the preloaded clean pool
        fallbackMode = true;
        log("quota persists after rotation -> switching engine to FALLBACK (clean proxy pool)");
        await restartEngine("quota fallback");
        continue;
      }
      if (r.proxyPool) {
        if (!fallbackMode) { fallbackMode = true; log("switching engine to FALLBACK proxy config"); }
        await refreshPool("engine reported all proxies unavailable");
        await restartEngine("proxy pool empty");
      } else if (r.retry) {
        // a hang is not a quota problem: one cheap retry, then a restart, never a rotate
        if (attempt >= 2) await restartEngine("upstream hang");
      } else if (r.quota) {
        // long conversations are pricey to resume: prefer the engine's own exit rotation
        const gapOk = Date.now() - lastRotate > WARP_ROTATE_MIN_GAP_MS;
        if (!big && gapOk) { await rotateWarp(); warpBurnedUntil = 0; }
        else log(`quota on ${big ? "big body" : "recent rotation"} — restarting engine only`);
        await restartEngine(big ? "quota (identity only)" : "quota hit");
      }
    } catch (e) { fail("recovery", e); }
  }
  if (!streamStarted) {
    res.writeHead(429, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "rig-supervisor: still blocked after recovery attempts", type: "upstream_error" } }));
  }
}

// ---- boot ---------------------------------------------------------------
function supervisorAlive() {
  return new Promise((resolve) => {
    const req = http.request({ host: BIND_HOST, port: BIND_PORT, path: "/rig/health", method: "GET", timeout: 3000 }, (r) => {
      let buf = "";
      r.on("data", (c) => (buf += c));
      r.on("end", () => resolve(r.statusCode === 200 && buf.includes('"ok":true')));
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function boot() {
  log("rig-supervisor boot", process.version);
  if (await supervisorAlive()) { log(`another supervisor already serving ${BIND_HOST}:${BIND_PORT} — exiting`); process.exit(0); }
  await killStrayEngines();
  try { await ensureWarpProxy(); } catch (e) { fail("warp setup", e); }
  spawnEngine();
  if (!(await waitModels(30000))) log("engine did not report /v1/models in 30s; watchdog will retry");

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      fail("handler", e);
      if (res.headersSent) { try { res.destroy(); } catch {} return; }
      try { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: String(e.message) } })); } catch {}
    });
  });
  server.keepAliveTimeout = 120000;
  server.requestTimeout = 0;
  server.headersTimeout = 150000;
  server.on("error", (e) => {
    if (e && e.code === "EADDRINUSE") { log(`port ${BIND_PORT} busy — exiting`); if (child) { try { child.kill("SIGKILL"); } catch {} } process.exit(0); }
    fail("server", e);
  });
  server.listen(BIND_PORT, BIND_HOST, () => log(`listening on http://${BIND_HOST}:${BIND_PORT}`));

  // engine watchdog
  let deadFor = 0;
  setInterval(async () => {
    if (restarting) return;
    if (!child) { await restartEngine("watchdog: engine gone"); return; }
    if (Date.now() - childStartedAt < 20000) return;
    purgeStaleStreams();
    const ok = await probeModels();
    if (ok) { deadFor = 0; }
    else {
      deadFor += WATCHDOG_MS;
      // a dead engine cannot serve the sockets we think are streaming: drop them
      if (deadFor >= WATCHDOG_MS * 2 && streams.size > 0) {
        log(`watchdog: clearing ${streams.size} stale stream slots`);
        for (const [id, st] of streams) {
          try { st.up.destroy(); } catch {}
          try {
            if (!st.res.writableEnded) {
              st.res.write('data: {"error":{"message":"rig-supervisor: engine lost, please retry","type":"upstream_error"}}\n\n');
              st.res.end();
            }
          } catch {}
          streams.delete(id);
        }
      }
      await restartEngine("watchdog: /v1/models dead");
      return;
    }
    if (pendingRestart) { pendingRestart = false; await restartEngine("deferred restart"); }
  }, WATCHDOG_MS);

  // warp watchdog
  let warpFails = 0;
  let warpHealthyTicks = 0;
  setInterval(async () => {
    const ip = await warpEgressIp();
    if (ip) {
      warpFails = 0;
      warpHealthyTicks++;
      if (fallbackMode && warpHealthyTicks >= 3) {
        fallbackMode = false;
        log("WARP healthy again -> engine back to primary config");
        await restartEngine("warp recovered");
      }
      return;
    }
    warpHealthyTicks = 0;
    warpFails++;
    log(`warp egress unreachable (${warpFails})`);
    if (warpFails === 1) { await warp("connect"); return; }
    if (warpFails >= WARP_FAILS_BEFORE_ROTATE) { warpFails = 0; await rotateWarp(); }
  }, WARP_CHECK_MS);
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
  process.on("uncaughtException", (e) => fail("uncaught", e));
  process.on("unhandledRejection", (e) => fail("unhandled", e));
  boot();
}
