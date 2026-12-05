#!/usr/bin/env python3
"""rig-guard.py — one sweep that keeps the Linux rig responsive.

1. proxy health   : 8083 /rig/health dead -> systemctl --user restart rig-supervisor
2. log hygiene    : opencode.log > 32 MB -> rotate to .1
3. scratch sweep  : tool-output files older than 30 days removed; snapshot trees swept at most every 6h
4. db budget      : run rig-db-compact (WAL truncate every pass, vacuum only when TUI is closed)
"""
import json
import os
import subprocess
import sys
import time
import urllib.request

HOME = os.path.expanduser("~")
SHARE = os.path.join(HOME, ".local", "share", "opencode")
OCLOG = os.path.join(SHARE, "log", "opencode.log")
GLOG = os.path.join(SHARE, "rig-guard.log")
COMPACT = os.path.join(HOME, ".local", "bin", "rig-db-compact")
HEALTH = "http://127.0.0.1:8083/rig/health"
UNIT = "rig-supervisor.service"
LOG_MAX = 32 * 1024 * 1024
SCRATCH_DAYS = int(os.environ.get("RIG_SCRATCH_DAYS", "30"))
SNAPSHOT_EVERY = 6 * 3600


def log(msg):
    line = f"[{time.strftime('%Y-%m-%dT%H:%M:%S%z')}] {msg}"
    try:
        with open(GLOG, "a") as fh:
            fh.write(line + "\n")
    except OSError:
        pass
    print(line)


def mb(path):
    try:
        return round(os.path.getsize(path) / 1048576, 1)
    except OSError:
        return -1


def health(timeout=4):
    try:
        with urllib.request.urlopen(HEALTH, timeout=timeout) as r:
            return True, json.loads(r.read() or b"{}")
    except Exception:
        return False, {}


def rotate_log():
    size = mb(OCLOG)
    if size < 0:
        return "no opencode.log"
    if size * 1048576 < LOG_MAX:
        return f"opencode.log {size}MB ok"
    try:
        old = OCLOG + ".1"
        if os.path.exists(old):
            os.unlink(old)
        os.rename(OCLOG, old)
        open(OCLOG, "w").close()
        return f"opencode.log {size}MB -> rotated"
    except OSError as e:
        return f"rotate failed: {e}"


def sweep(directory, days, label):
    if not os.path.isdir(directory):
        return f"{label}: absent"
    cutoff = time.time() - days * 86400
    files = 0
    total = 0
    for root, _dirs, names in os.walk(directory):
        for n in names:
            p = os.path.join(root, n)
            try:
                st = os.stat(p)
            except OSError:
                continue
            if st.st_mtime < cutoff:
                total += st.st_size
                try:
                    os.unlink(p)
                    files += 1
                except OSError:
                    pass
    return f"{label}: removed {files} files ({total / 1048576:.1f}MB older than {days}d)"


IDLE_ROTATE_GAP = 8 * 60
SUP = os.path.join(HOME, "opencode2api", "rig", "rig-supervisor.cjs")


def prewarm(ok, body):
    if not ok or (body.get("activeStreams") or 0) > 0:
        return
    marker = os.path.join(SHARE, ".last-prewarm-rotate")
    try:
        last = float(open(marker).read().strip() or 0)
    except (OSError, ValueError):
        last = 0.0
    if time.time() - last < IDLE_ROTATE_GAP or not os.path.exists(SUP):
        return
    log("idle -> pre-rotating the WARP exit so the next request starts on a fresh IP")
    try:
        subprocess.run(["/usr/bin/node", SUP, "--rotate"], timeout=120)
        open(marker, "w").write(str(time.time()))
    except Exception as e:
        log(f"prewarm rotate failed: {e}")


def main():
    started = time.time()
    ok, body = health()
    prewarm(ok, body)
    if not ok:
        log("health: proxy dead -> restarting " + UNIT)
        subprocess.run(["systemctl", "--user", "restart", UNIT], timeout=60)
        for _ in range(20):
            time.sleep(1)
            ok, body = health(2)
            if ok:
                log("health: recovered")
                break
    else:
        st = body.get("stats") or {}
        log(f"health ok wal={mb(os.path.join(SHARE, 'opencode.db-wal'))}MB "
            f"streams={body.get('activeStreams')} restarts={st.get('engineRestarts', 0)} retries={st.get('retries', 0)}")

    log(rotate_log())
    log(sweep(os.path.join(SHARE, "tool-output"), SCRATCH_DAYS, "tool-output"))

    marker = os.path.join(SHARE, ".last-snapshot-sweep")
    try:
        last = float(open(marker).read().strip() or 0)
    except (OSError, ValueError):
        last = 0.0
    if time.time() - last > SNAPSHOT_EVERY:
        log(sweep(os.path.join(SHARE, "snapshot"), SCRATCH_DAYS, "snapshot"))
        try:
            open(marker, "w").write(str(time.time()))
        except OSError:
            pass
    else:
        log("snapshot: skipped (swept recently)")

    if os.path.exists(COMPACT):
        if not os.access(COMPACT, os.X_OK):
            cmd = ["python3", COMPACT]
        else:
            cmd = [COMPACT]
        try:
            out = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
            tail = (out.stdout or "").strip().splitlines()[-1:] or ["(no output)"]
            log("db-compact: " + tail[0])
        except Exception as e:
            log(f"db-compact failed: {e}")
    else:
        log("db-compact: missing " + COMPACT)

    log(f"sweep done in {int((time.time() - started) * 1000)}ms")


if __name__ == "__main__":
    if "--status" in sys.argv:
        ok, body = health()
        log("status: " + json.dumps({"ok": ok, "db": mb(os.path.join(SHARE, "opencode.db")),
                                     "wal": mb(os.path.join(SHARE, "opencode.db-wal"))}))
    else:
        main()
