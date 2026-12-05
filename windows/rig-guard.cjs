// rig-guard.cjs — one sweep that keeps the whole rig responsive.
//
//   node rig-guard.cjs            run one sweep
//   node rig-guard.cjs --status   print state only
//
// What it does, in order (each step guarded, one failure never stops the sweep):
//   1. proxy health  -> 8083 /rig/health dead  = restart scheduled task rig-unlimited
//   2. log hygiene   -> opencode.log over 32 MB = rotate to .1 (keeps one old file)
//   3. scratch sweep -> tool-output / snapshot files older than 14 days removed
//   4. db budget     -> run rig-db-compact.cjs (WAL truncate every pass, vacuum when TUI closed)
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("os");
const path = require("node:path");

const HOME = (() => {
  const h = os.homedir();
  if (!/systemprofile/i.test(h)) return h;
  try {
    for (const d of fs.readdirSync("C:\\Users")) {
      if (fs.existsSync(path.join("C:\\Users", d, ".local", "share", "opencode", "opencode.db"))) return path.join("C:\\Users", d);
    }
  } catch {}
  return h;
})();

const SHARE = path.join(HOME, ".local", "share", "opencode");
const LOG_DIR = path.join(SHARE, "log");
const OCLOG = path.join(LOG_DIR, "opencode.log");
const COMPACT = path.join(HOME, "opencode2api", "rig", "rig-db-compact.cjs");
const GLOG = path.join(SHARE, "rig-guard.log");
const LOG_MAX = 32 * 1024 * 1024;
const SCRATCH_DAYS = Number(process.env.RIG_SCRATCH_DAYS || 30);
const SNAPSHOT_EVERY_MS = 6 * 3600 * 1000; // snapshot trees are 20k+ files: sweep them rarely
const HEALTH_URL = "http://127.0.0.1:8083/rig/health";
const TASK = "rig-unlimited";

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { fs.appendFileSync(GLOG, line + "\n"); } catch {}
  process.stdout.write(line + "\n");
}
const mb = (p) => { try { return +(fs.statSync(p).size / 1048576).toFixed(1); } catch { return -1; } };

function health(timeout = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    const req = http.request(HEALTH_URL, { method: "GET", timeout }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => { try { fin({ ok: res.statusCode === 200, body: JSON.parse(b) }); } catch { fin({ ok: false }); } });
    });
    req.on("timeout", () => { req.destroy(); fin({ ok: false }); });
    req.on("error", () => fin({ ok: false }));
    req.end();
  });
}

function rotateLog() {
  const size = mb(OCLOG);
  if (size < 0) return "no opencode.log";
  if (size * 1048576 < LOG_MAX) return `opencode.log ${size}MB ok`;
  try {
    const old = OCLOG + ".1";
    if (fs.existsSync(old)) fs.unlinkSync(old);
    fs.renameSync(OCLOG, old);
    fs.writeFileSync(OCLOG, "");
    return `opencode.log ${size}MB -> rotated`;
  } catch (e) {
    return `rotate failed: ${e.message.slice(0, 60)}`;
  }
}

function sweepDir(dir, days, label) {
  if (!fs.existsSync(dir)) return `${label}: absent`;
  const cutoff = Date.now() - days * 86400000;
  let files = 0, bytes = 0;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      try {
        const st = fs.statSync(p);
        if (st.mtimeMs < cutoff) { bytes += st.size; fs.unlinkSync(p); files++; }
      } catch {}
    }
  };
  walk(dir);
  return `${label}: removed ${files} files (${(bytes / 1048576).toFixed(1)}MB older than ${days}d)`;
}

async function applyDeferredUpdate(h) {
  const pending = path.join(HOME, ".rig-deploy", "pending.json");
  if (!fs.existsSync(pending)) return;
  if (!h.ok) return;                       // never switch while the proxy is down either
  if ((h.body && h.body.activeStreams) > 0) return;
  const s = (h.body && h.body.stats) || {};
  if ((s.requests || 0) > 0 && Date.now() - (s.started + (s.uptimeMs || 0)) > 0) {
    // stats.uptimeMs is process uptime; nothing else to check here
  }
  log("deferred update found and the rig is idle -> restarting supervisor task");
  try { execFileSync("schtasks", ["/End", "/TN", TASK], { windowsHide: true, timeout: 20000 }); } catch {}
  await new Promise((r) => setTimeout(r, 1500));
  try { execFileSync("schtasks", ["/Run", "/TN", TASK], { windowsHide: true, timeout: 20000 }); } catch {}
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const again = await health(2000);
    if (again.ok) { log("deferred update applied, supervisor healthy again"); break; }
  }
  try { fs.unlinkSync(pending); } catch {}
}

const IDLE_ROTATE_GAP_MS = 8 * 60 * 1000;

async function prewarmExit(h) {
  if (!h.ok) return;
  const idle = ((h.body && h.body.activeStreams) || 0) === 0;
  if (!idle) return;
  const marker = path.join(SHARE, ".last-prewarm-rotate");
  let last = 0;
  try { last = Number(fs.readFileSync(marker, "utf8")); } catch {}
  if (Date.now() - last < IDLE_ROTATE_GAP_MS) return;
  log("idle -> pre-rotating the WARP exit so the next request starts on a fresh IP");
  try {
    execFileSync(process.execPath, [path.join(HOME, "opencode2api", "rig", "rig-supervisor.cjs"), "--rotate"], { windowsHide: true, timeout: 120000 });
    fs.writeFileSync(marker, String(Date.now()));
  } catch (e) { log("prewarm rotate failed: " + String(e.message).slice(0, 80)); }
}

async function sweep() {
  const started = Date.now();
  const h = await health();
  await applyDeferredUpdate(h);
  await prewarmExit(h);
  if (!h.ok) {
    log("health: proxy dead -> restarting task " + TASK);
    try { execFileSync("schtasks", ["/Run", "/TN", TASK], { windowsHide: true, timeout: 30000 }); } catch (e) { log("restart failed: " + e.message.slice(0, 80)); }
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const again = await health(2000);
      if (again.ok) { log("health: recovered"); break; }
    }
  } else {
    const s = h.body && h.body.stats ? h.body.stats : {};
    log(`health ok wal=${mb(path.join(SHARE, "opencode.db-wal"))}MB streams=${h.body.activeStreams} restarts=${s.engineRestarts || 0} retries=${s.retries || 0}`);
  }

  log(rotateLog());
  log(sweepDir(path.join(SHARE, "tool-output"), SCRATCH_DAYS, "tool-output"));
  {
    const marker = path.join(SHARE, ".last-snapshot-sweep");
    let last = 0;
    try { last = Number(fs.readFileSync(marker, "utf8")); } catch {}
    if (Date.now() - last > SNAPSHOT_EVERY_MS) {
      log(sweepDir(path.join(SHARE, "snapshot"), SCRATCH_DAYS, "snapshot"));
      try { fs.writeFileSync(marker, String(Date.now())); } catch {}
    } else {
      log("snapshot: skipped (swept recently)");
    }
  }

  if (fs.existsSync(COMPACT)) {
    const r = spawnSync(process.execPath, [COMPACT], { encoding: "utf8", windowsHide: true, timeout: 600000 });
    const tail = String(r.stdout || "").trim().split("\n").slice(-1)[0] || "(no output)";
    log("db-compact: " + tail);
  } else {
    log("db-compact: missing " + COMPACT);
  }
  log(`sweep done in ${Date.now() - started}ms`);
}

(async () => {
  if (process.argv.includes("--status")) {
    const h = await health();
    log("status: " + JSON.stringify({ ok: h.ok, wal: mb(path.join(SHARE, "opencode.db-wal")), db: mb(path.join(SHARE, "opencode.db")) }));
    return;
  }
  await sweep();
})();
