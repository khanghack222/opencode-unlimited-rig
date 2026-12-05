#!/usr/bin/env python3
"""Transparent retry proxy in front of opencode2api: on free-tier 429, rotate WARP registration."""
import json, subprocess, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UPSTREAM = "http://127.0.0.1:8082"
BIND = ("127.0.0.1", 8083)
WARP_PORT = "40001"
ROTATE_LOCK = threading.Lock()
LAST_ROTATE = [0.0]

def sh(args, timeout=40):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except Exception as e:
        print("warp cmd failed", args, e, flush=True)
        return None

def egress_ip():
    try:
        out = subprocess.run(["curl","-s","-m","10","-x",f"http://127.0.0.1:{WARP_PORT}",
                              "https://www.cloudflare.com/cdn-cgi/trace"], capture_output=True, text=True, timeout=15).stdout
        for line in out.splitlines():
            if line.startswith("ip="): return line[3:].strip()
    except Exception:
        pass
    return ""

def restart_backend():
    """A fresh opencode2api process mints a fresh anonymous identity -> fresh free-tier quota."""
    with ROTATE_LOCK:
        if time.time() - LAST_ROTATE[0] < 5:
            return True
        subprocess.run(["systemctl","--user","restart","opencode2api-rig"], capture_output=True, timeout=30)
        deadline = time.time() + 30
        while time.time() < deadline:
            time.sleep(1)
            try:
                urllib.request.urlopen(urllib.request.Request(UPSTREAM + "/v1/models",
                    headers={"Authorization": "Bearer rig-free"}), timeout=3)
                LAST_ROTATE[0] = time.time()
                print("backend restarted with fresh anonymous identity", flush=True)
                return True
            except Exception:
                continue
        LAST_ROTATE[0] = time.time()
        print("backend restart timeout", flush=True)
        return False

def rotate_warp():
    with ROTATE_LOCK:
        if time.time() - LAST_ROTATE[0] < 3:
            return egress_ip()
        old = egress_ip()
        base = ["sudo","-n","warp-cli","--accept-tos"]
        sh(base + ["disconnect"])
        sh(base + ["registration","delete"])
        sh(base + ["registration","new"])
        sh(base + ["mode","proxy"])
        sh(base + ["proxy","port",WARP_PORT])
        sh(base + ["connect"])
        for _ in range(20):
            time.sleep(1)
            ip = egress_ip()
            if ip and ip != old:
                LAST_ROTATE[0] = time.time()
                print(f"warp rotated {old} -> {ip}", flush=True)
                return ip
        LAST_ROTATE[0] = time.time()
        print(f"warp rotate timeout (old={old} ip={egress_ip()})", flush=True)
        return egress_ip()

def forward(path, body, headers, stream):
    req = urllib.request.Request(UPSTREAM + path, data=body, method="POST" if body is not None else "GET",
        headers={k: v for k, v in headers.items() if k.lower() in ("content-type","authorization","accept")})
    return urllib.request.urlopen(req, timeout=600)

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, fmt, *args): pass
    def _relay_once(self, body, stream):
        try:
            return forward(self.path, body, self.headers, stream)
        except urllib.error.HTTPError as e:
            return e
    def do_GET(self):
        try:
            hdrs = {k: v for k, v in self.headers.items() if k.lower() in ("authorization","accept")}
            with urllib.request.urlopen(urllib.request.Request(UPSTREAM + self.path, headers=hdrs), timeout=30) as r:
                data = r.read()
            self.send_response(r.status); self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(data))); self.end_headers(); self.wfile.write(data)
        except urllib.error.HTTPError as e:
            data = e.read() if e.fp else b"{}"
            self.send_response(e.code); self.send_header("Content-Type","application/json")
            self.send_header("Content-Length",str(len(data))); self.end_headers(); self.wfile.write(data)
    def do_POST(self):
        n = int(self.headers.get("Content-Length","0")); body = self.rfile.read(n)
        try: j = json.loads(body); stream = bool(j.get("stream"))
        except Exception: stream = False
        resp = self._relay_once(body, stream)
        if isinstance(resp, urllib.error.HTTPError) and resp.code in (429,402):
            raw = resp.read() if resp.fp else b""
            if b"usage limit" in raw or b"free tier" in raw or resp.code == 402:
                rotate_warp()
                restart_backend()
                for _ in range(2):
                    time.sleep(1)
                    resp = self._relay_once(body, stream)
                    if not isinstance(resp, urllib.error.HTTPError) or resp.code != 429:
                        break
                    raw = resp.read() if resp.fp else b""
            if isinstance(resp, urllib.error.HTTPError):
                self.send_response(resp.code)
                self.send_header("Content-Type", resp.headers.get("Content-Type","application/json") if resp.headers else "application/json")
                self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw); return
        self.send_response(resp.status if hasattr(resp,"status") else 200)
        self.send_header("Content-Type", resp.headers.get("Content-Type","application/json"))
        self.send_header("Cache-Control","no-store")
        if not stream:
            data = resp.read()
            self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data); return
        self.send_header("Connection","close"); self.end_headers()
        try:
            while True:
                chunk = resp.read(4096)
                if not chunk: break
                self.wfile.write(chunk); self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            resp.close()

if __name__ == "__main__":
    print(f"quota-proxy on {BIND[0]}:{BIND[1]} -> {UPSTREAM}, warp port {WARP_PORT}", flush=True)
    ThreadingHTTPServer(BIND, H).serve_forever()
