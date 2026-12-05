// rig-db-compact.cjs — keep the opencode session DB bounded.
//
//   node rig-db-compact.cjs              auto mode (what the scheduled task runs)
//   node rig-db-compact.cjs --full       force checkpoint+vacuum even if the TUI is open (busy_timeout guards)
//   node rig-db-compact.cjs --prune 90   additionally drop part rows of sessions untouched for 90+ days, then vacuum
//
// Policy
//   TUI running  -> only PASSIVE checkpoint + PRAGMA optimize (never VACUUM: it needs the write lock)
//   TUI closed   -> TRUNCATE checkpoint + VACUUM + optimize
//   WAL > 64 MB  -> always attempt a TRUNCATE checkpoint (that is the file that actually blows up)
//   DB  > 1.2 GB -> warn in the log; with --prune N it actually shrinks
//
// Exit codes: 0 ok, 1 could not open, 2 budget still over after the run
const { DatabaseSync } = require("node:sqlite");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const args = process.argv.slice(2);

// SYSTEM runs with homedir = ...\systemprofile, so resolve the real profile explicitly.
function resolveBase() {
  const i = args.indexOf("--db");
  if (i >= 0 && args[i + 1]) return args[i + 1];
  if (process.env.RIG_OPENCODE_DB) return process.env.RIG_OPENCODE_DB;
  const home = os.homedir();
  if (!/systemprofile/i.test(home)) {
    const p = path.join(home, ".local", "share", "opencode", "opencode.db");
    if (fs.existsSync(p)) return p;
  }
  try {
    for (const d of fs.readdirSync("C:\\Users")) {
      const p = path.join("C:\\Users", d, ".local", "share", "opencode", "opencode.db");
      if (fs.existsSync(p)) return p;
    }
  } catch {}
  return path.join(home, ".local", "share", "opencode", "opencode.db");
}

const BASE = resolveBase();
const LOG = path.join(path.dirname(BASE), "rig-db-compact.log");
const WAL_WARN = 64 * 1024 * 1024;
const DB_WARN = 1200 * 1024 * 1024;

const FORCE = args.includes("--full");
const pruneIdx = args.indexOf("--prune");
const PRUNE_DAYS = pruneIdx >= 0 ? Number(args[pruneIdx + 1] || 0) : 0;

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { fs.appendFileSync(LOG, line + "\n"); } catch {}
  process.stdout.write(line + "\n");
}
const mb = (p) => { try { return +(fs.statSync(p).size / 1048576).toFixed(1); } catch { return 0; } };
const sizes = () => ({ db: mb(BASE), wal: mb(BASE + "-wal"), shm: mb(BASE + "-shm") });

function tuiRunning() {
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq opencode.exe", "/NH"], { encoding: "utf8", windowsHide: true });
    return /opencode\.exe/i.test(out);
  } catch {
    return false;
  }
}

function run() {
  const before = sizes();
  log(`db_path=${BASE}`);
  log(`start db=${before.db}MB wal=${before.wal}MB pruneDays=${PRUNE_DAYS || 0} force=${FORCE}`);

  const tui = tuiRunning();
  log(`tui_running=${tui}`);

  let db;
  try {
    db = new DatabaseSync(BASE);
  } catch (e) {
    log(`open failed: ${e.message}`);
    return 1;
  }
  db.exec("PRAGMA busy_timeout=20000");

  // 1. WAL is the file that grows without bound -> always try to truncate it
  try {
    const r = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
    log(`wal_checkpoint: ${JSON.stringify(r)}`);
  } catch (e) {
    log(`wal_checkpoint skipped: ${e.message.slice(0, 120)}`);
  }

  // 2. optional pruning of very old rows (only when asked)
  if (PRUNE_DAYS > 0) {
    const cutoff = Date.now() - PRUNE_DAYS * 86400000;
    let removed = 0;
    try {
      const ids = db.prepare(
        "select s.id from session_v2 s where s.parent_id is null and coalesce(s.time_updated,0) < ?").all(cutoff).map((r) => r.id);
      for (const id of ids) {
        for (const t of ["part", "message", "session_part", "session_message", "todo", "blob_v2", "blob_ref", "session_share"]) {
          try { removed += db.prepare(`delete from ${t} where session_id = ?`).run(id).changes || 0; } catch {}
        }
        try { db.prepare("delete from session_v2 where id=?").run(id); } catch {}
        try { db.prepare("delete from session where id=?").run(id); } catch {}
      }
      log(`pruned ${ids.length} sessions older than ${PRUNE_DAYS}d, ${removed} rows`);
    } catch (e) {
      log(`prune failed: ${e.message.slice(0, 120)}`);
    }
  }

  // 3. VACUUM only when nobody else holds the write path
  if (!tui || FORCE) {
    try { db.exec("VACUUM"); log("vacuum ok"); } catch (e) { log(`vacuum skipped: ${e.message.slice(0, 120)}`); }
  } else {
    log("vacuum skipped: TUI is open");
  }
  try { db.exec("PRAGMA optimize"); } catch {}
  db.close();

  const after = sizes();
  log(`done db=${after.db}MB wal=${after.wal}MB shm=${after.shm}MB (wal ${before.wal} -> ${after.wal})`);
  if (after.db > DB_WARN / 1048576) log(`WARN db over ${DB_WARN / 1048576}MB — consider: node rig-db-compact.cjs --prune 90`);
  return after.wal > WAL_WARN / 1048576 ? 2 : 0;
}

process.exit(run());
