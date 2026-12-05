#!/usr/bin/env python3
"""rig-db-compact.py — keep the opencode session DB bounded (Linux side).

    python3 rig-db-compact.py                 auto (TUI-aware)
    python3 rig-db-compact.py --full          force checkpoint+vacuum
    python3 rig-db-compact.py --prune 90      drop sessions untouched 90+ days, then vacuum

TUI open  -> PASSIVE checkpoint + optimize only (VACUUM needs the write lock)
TUI closed-> TRUNCATE checkpoint + VACUUM + optimize
WAL > 64 MB -> always try TRUNCATE
DB > 1.2 GB -> warn; with --prune N it actually shrinks
"""
import os
import sqlite3
import subprocess
import sys
import time

BASE = os.path.expanduser("~/.local/share/opencode/opencode.db")
LOG = os.path.expanduser("~/.local/share/opencode/rig-db-compact.log")
WAL_WARN_MB = 64
DB_WARN_MB = 1200

ARGS = sys.argv[1:]
FORCE = "--full" in ARGS
PRUNE_DAYS = 0
if "--prune" in ARGS:
    try:
        PRUNE_DAYS = int(ARGS[ARGS.index("--prune") + 1])
    except (IndexError, ValueError):
        PRUNE_DAYS = 0


def log(msg):
    line = f"[{time.strftime('%Y-%m-%dT%H:%M:%S%z')}] {msg}"
    try:
        with open(LOG, "a") as fh:
            fh.write(line + "\n")
    except OSError:
        pass
    print(line)


def mb(path):
    try:
        return round(os.path.getsize(path) / 1048576, 1)
    except OSError:
        return 0.0


def tui_running():
    try:
        out = subprocess.run(["pgrep", "-x", "opencode"], capture_output=True, text=True, timeout=10)
        return out.returncode == 0
    except Exception:
        return False


def main():
    before = {"db": mb(BASE), "wal": mb(BASE + "-wal")}
    log(f"start db={before['db']}MB wal={before['wal']}MB pruneDays={PRUNE_DAYS} force={FORCE}")
    tui = tui_running()
    log(f"tui_running={tui}")

    try:
        c = sqlite3.connect(BASE, timeout=20)
    except sqlite3.Error as e:
        log(f"open failed: {e}")
        return 1
    c.execute("PRAGMA busy_timeout=20000")

    try:
        log("wal_checkpoint: " + str(c.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchall()))
    except sqlite3.Error as e:
        log(f"wal_checkpoint skipped: {e}")

    if PRUNE_DAYS > 0:
        cutoff = int((time.time() - PRUNE_DAYS * 86400) * 1000)
        removed = 0
        try:
            ids = [r[0] for r in c.execute(
                "select id from session_v2 where parent_id is null and coalesce(time_updated,0) < ?", (cutoff,))]
            for sid in ids:
                for t in ("part", "message", "session_part", "session_message", "todo", "blob_v2", "blob_ref", "session_share"):
                    try:
                        removed += c.execute(f"delete from {t} where session_id=?", (sid,)).rowcount or 0
                    except sqlite3.Error:
                        pass
                for t in ("session_v2", "session"):
                    try:
                        c.execute(f"delete from {t} where id=?", (sid,))
                    except sqlite3.Error:
                        pass
            c.commit()
            log(f"pruned {len(ids)} sessions older than {PRUNE_DAYS}d, {removed} rows")
        except sqlite3.Error as e:
            log(f"prune failed: {e}")

    if not tui or FORCE:
        try:
            c.execute("vacuum")
            log("vacuum ok")
        except sqlite3.Error as e:
            log(f"vacuum skipped: {e}")
    else:
        log("vacuum skipped: TUI is open")
    try:
        c.execute("PRAGMA optimize")
    except sqlite3.Error:
        pass
    c.commit()
    c.close()

    after = {"db": mb(BASE), "wal": mb(BASE + "-wal")}
    log(f"done db={after['db']}MB wal={after['wal']}MB (wal {before['wal']} -> {after['wal']})")
    if after["db"] > DB_WARN_MB:
        log(f"WARN db over {DB_WARN_MB}MB — consider: rig-db-compact.py --prune 90")
    return 2 if after["wal"] > WAL_WARN_MB else 0


if __name__ == "__main__":
    raise SystemExit(main())
