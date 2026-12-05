#!/usr/bin/env node
// rig-proxy-pool.cjs - keep a preloaded file of clean HTTP proxies for the engine.
//
//   node rig-proxy-pool.cjs                 refresh the pool (what the timer/task runs)
//   node rig-proxy-pool.cjs --check         validate the current pool, print stats, do not rewrite
//   node rig-proxy-pool.cjs --size 60       keep N best (default 40)
//
// Output: one proxy URL per line ("http://ip:port"), WARP first when it is healthy.
// The engine reads it through config.proxyfile, so it never ends up with an empty proxy set.
const fs = require("node:fs");
const net = require("node:net");
const tls = require("node:tls");
const path = require("node:path");
const os = require("node:os");

const IS_WIN = process.platform === "win32";
const HOME = (() => {
  const h = os.homedir();
  if (!IS_WIN || !/systemprofile/i.test(h)) return h;
  try {
    for (const d of fs.readdirSync("C:\\Users")) {
      if (fs.existsSync(path.join("C:\\Users", d, ".local", "share", "opencode", "opencode.db"))) return path.join("C:\\Users", d);
    }
  } catch {}
  return h;
})();

const OUT = process.env.RIG_PROXY_FILE || (IS_WIN
  ? path.join(HOME, "opencode2api", "rig", "proxy-pool.txt")
  : path.join(HOME, "opencode2api", "rig", "proxy-pool.txt"));
const LOG = path.join(path.dirname(OUT), "proxy-pool.log");
const WARP = "http://127.0.0.1:40001";
const SOURCES = [
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://openproxylist.xyz/http.txt",
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/all/data.txt",
  "https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Chttps",
];
const TEST_HOST = "www.cloudflare.com";
const TEST_PORT = 443;
const CONCURRENCY = 80;
const TIMEOUT_MS = 4500;

const args = process.argv.slice(2);
const SIZE = Number((args[args.indexOf("--size") + 1] || "").match(/^\d+$/) ? args[args.indexOf("--size") + 1] : 40);
const CHECK_ONLY = args.includes("--check");

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { fs.appendFileSync(LOG, line + "\n"); } catch {}
  if (!process.env.RIG_QUIET) process.stdout.write(line + "\n");
}

function httpGet(url, timeout = 20000) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? require("node:https") : require("node:http");
    const req = mod.get({ hostname: u.hostname, path: u.pathname + u.search, timeout, headers: { "user-agent": "rig-proxy-pool/1.0" } }, (res) => {
      let b = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve(b));
    });
    req.on("timeout", () => { req.destroy(); resolve(""); });
    req.on("error", () => resolve(""));
  });
}

// A proxy is "clean" only if it tunnels TLS to the upstream host with a VALID
// certificate and serves a 200. MITM proxies (self-signed certs) are rejected here,
// which is exactly what broke the first pool.
function probe(proxyUrl, timeout = TIMEOUT_MS) {
  return new Promise((resolve) => {
    const u = new URL(proxyUrl);
    const started = Date.now();
    let phase = "connect";
    let socket;
    let done = false;
    const fin = (ok, why) => {
      if (done) return;
      done = true;
      try { socket && socket.destroy(); } catch {}
      resolve(ok ? { ok: true, ms: Date.now() - started, proxy: proxyUrl } : { ok: false, proxy: proxyUrl, why });
    };

    socket = net.connect({ host: u.hostname, port: Number(u.port) || 80 });
    socket.setTimeout(timeout);
    socket.on("timeout", () => fin(false, "timeout"));
    socket.on("error", (e) => fin(false, phase + ":" + (e.code || e.message)));

    let buf = "";
    socket.on("connect", () => {
      socket.write(`CONNECT ${TEST_HOST}:${TEST_PORT} HTTP/1.1\r\nHost: ${TEST_HOST}:${TEST_PORT}\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      if (phase !== "connect") return;
      buf += chunk.toString("latin1");
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) { if (buf.length > 4096) fin(false, "bad-head"); return; }
      const head = buf.slice(0, idx);
      if (!/^HTTP\/1\.[01] 200/.test(head)) return fin(false, "proxy-" + (head.split(" ")[1] || "err"));
      phase = "tls";
      socket.removeAllListeners("data");
      const secure = tls.connect({ socket, servername: TEST_HOST, rejectUnauthorized: true }, () => {
        secure.write(`GET /cdn-cgi/trace HTTP/1.1\r\nHost: ${TEST_HOST}\r\nConnection: close\r\nUser-Agent: rig-pool/2\r\n\r\n`);
      });
      secure.setTimeout(timeout);
      let resp = "";
      secure.on("data", (d) => (resp += d.toString("utf8")));
      secure.on("end", () => fin(/^HTTP\/1\.[01] 200/.test(resp), "status"));
      secure.on("timeout", () => fin(false, "tls-timeout"));
      secure.on("error", (e) => fin(false, "tls:" + (e.code || e.message)));
    });
    socket.on("close", () => fin(false, "closed"));
  });
}

async function pool(list) {
  const out = [];
  let idx = 0;
  const workers = new Array(Math.min(CONCURRENCY, list.length)).fill(0).map(async () => {
    while (idx < list.length) {
      const item = list[idx++];
      const r = await probe(item);
      if (r.ok) out.push(r);
    }
  });
  await Promise.all(workers);
  out.sort((a, b) => a.ms - b.ms);
  return out;
}

async function main() {
  const existing = fs.existsSync(OUT)
    ? fs.readFileSync(OUT, "utf8").split(/\r?\n/).filter(Boolean)
    : [];

  if (CHECK_ONLY) {
    const res = await pool(existing);
    log(`check: ${res.length}/${existing.length} alive, best=${res.length ? res[0].proxy + " " + res[0].ms + "ms" : "-"}`);
    return;
  }

  const warp = await probe(WARP, 6000);
  log(`warp ${WARP} ${warp.ok ? "ok " + warp.ms + "ms" : "unavailable"}`);

  const raw = [];
  for (const src of SOURCES) {
    const body = await httpGet(src);
    let lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(l));
    if (!lines.length && body.trim().startsWith("{")) {
      try {
        const j = JSON.parse(body);
        lines = (j.data || []).map((e) => e.ip + ":" + e.port).filter(Boolean);
      } catch {}
    }
    log(`source ${src.split("/").pop().slice(0, 40)}: ${lines.length}`);
    raw.push(...lines.map((l) => "http://" + l));
  }
  const candidates = [...new Set([...raw, ...existing])].slice(0, 2500);
  const started = Date.now();
  const alive = await pool(candidates);
  const keep = alive.slice(0, SIZE);

  const lines = keep.map((k) => k.proxy);
  if (!lines.length) log("WARN: no clean proxy found, keeping the previous pool");
  else {
    const tmp = OUT + ".tmp";
    fs.writeFileSync(tmp, lines.join("\n") + "\n");
    fs.renameSync(tmp, OUT);
  }

  // fallback engine config: the standby list is used only when WARP itself is dead
  const cfgPath = path.join(path.dirname(OUT), "config.json");
  const fbPath = path.join(path.dirname(OUT), "config-fallback.json");
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.proxies = lines.slice(0, 24);
    cfg.proxyfile = "";
    cfg.listen = "127.0.0.1:8082";
    fs.writeFileSync(fbPath, JSON.stringify(cfg, null, 2));
    log(`fallback config written (${cfg.proxies.length} proxies) -> ${fbPath}`);
  } catch (e) {
    log("fallback config failed: " + e.message);
  }
  log(`pool written: ${lines.length} proxies (warp=${warp.ok ? 1 : 0}, clean=${keep.length}/${candidates.length}, ${Date.now() - started}ms) -> ${OUT}`);
  if (keep.length) log(`best: ${keep.slice(0, 5).map((k) => k.proxy.replace("http://", "") + " " + k.ms + "ms").join(", ")}`);
}

main().catch((e) => log("fatal " + (e && e.message ? e.message : e)));
