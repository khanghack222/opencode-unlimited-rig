# opencode-unlimited-rig

Bộ dựng "opencode unlimited" — chạy opencode với model free của opencode.ai, tự đổi danh tính + đổi IP egress khi hết quota free-tier, không dừng giữa request.

Hai nhánh, cùng một kiến trúc:

```
opencode  ──►  127.0.0.1:8083  (supervisor / quota-proxy)
                     │                │ 429 / 402 / "free usage limit"
                     │                ├─► xoay WARP registration  (IP egress mới)
                     │                └─► restart engine          (anonymous identity mới)
                     ▼
              127.0.0.1:8082  (opencode2api engine, channel=anonymous)
                     │
                     ▼
       https://opencode.ai/inference   qua proxy WARP 127.0.0.1:40001
```

- **Windows** (`windows/`): engine + supervisor viết bằng Node, WARP client có sẵn → proxy mode, Task Scheduler chạy khi logon.
- **Linux** (`linux/`): engine systemd user unit + `quota_proxy.py` (Python, quay `warp-cli` + restart unit qua `systemctl --user`).

Quota free-tier của opencode.ai gắn với **anonymous identity** (mint lúc engine khởi động) **và** IP egress. Vì vậy một lần chạm trần phải xoay cả hai: registration mới cho IP mới, engine restart cho identity mới. Supervisor làm đúng thứ tự đó rồi **retry lại đúng request** vừa fail — client không thấy lỗi.

## Windows — cài một lệnh

```powershell
# trên máy đích, trong thư mục chứa repo này
cd windows
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

`install.ps1` làm toàn bộ:

1. Copy `engine/config.json`, `engine/rig-supervisor.cjs` vào `%USERPROFILE%\opencode2api\rig`.
2. `fetch-engine.ps1`: tải `opencode2api.exe` (release `v1.5.2`, windows_amd64) nếu chưa có.
3. WARP → `mode proxy`, `proxy port 40001`, `connect`.
4. Backup `opencode.json`, trỏ provider `opencode` về `http://127.0.0.1:8083/v1` key `rig-free`, thêm model `deepseek-v4.1-flash-free`, gắn `instructions` = `RIG.md`, bật `compaction.auto`.
5. Đăng ký scheduled task `rig-unlimited` (AtLogOn, RunLevel Highest, tự restart) và chạy ngay.
6. Health check + một completion test thật.

Yêu cầu: Node LTS, Cloudflare WARP client (đã cài, đã connect một lần), quyền Administrator, `node` trong PATH.

## Windows — điều khiển

```powershell
# trạng thái engine + IP egress hiện tại
curl http://127.0.0.1:8083/rig/health

# xoay IP thủ công (mint registration mới)
node "$env:USERPROFILE\opencode2api\rig\rig-supervisor.cjs" --rotate
node "$env:USERPROFILE\opencode2api\rig\rig-supervisor.cjs" --status

# log
Get-Content "$env:USERPROFILE\opencode2api\rig\rig-supervisor.log" -Tail 30 -Wait

# restart toàn bộ
schtasks /end /TN rig-unlimited
schtasks /run /TN rig-unlimited
```

## Windows — khởi động cùng Windows, không cửa sổ

```powershell
cd windows
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-startup.ps1
```

`install-startup.ps1` mặc định **im lặng hoàn toàn**:

1. Task `rig-unlimited` — principal **SYSTEM**, trigger **At startup** + **At logon**, flag `Hidden`, restart 999 lần. Chạy trước khi đăng nhập, không có console nào hiện ra.
2. `rig-start-hidden.vbs` — double-click là chạy supervisor qua `wscript` với window style 0 (không nháy console), dùng khi muốn bật tay.
3. Startup folder: **không tạo shortcut**. Nếu vẫn muốn cửa sổ console (host supervisor hoặc tail log live) thì chạy lại với `-ShowConsole` — lúc đó mới có `Rig Unlimited.lnk` trỏ `rig-console.cmd`.

Kiểm tra không có cửa sổ nào:

```powershell
Get-Process node,cmd,conhost,wscript -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne 0 } | Select ProcessName,Id,MainWindowTitle
# rỗng = không có cửa sổ nào của rig
curl http://127.0.0.1:8083/rig/health
```

Lưu ý đã kiểm chứng trên box thật: `warp-cli` **chạy được dưới SYSTEM** (`status`, `registration show`, `registration delete` + `new` đều OK), nên task SYSTEM vẫn xoay được IP; egress thật đã đổi `2a09:bac5:d452:e6::17:38e` → `2a09:bac5:d455:263c::3cf:63`. Supervisor có guard: nếu 8083 đã có instance sống thì instance thứ hai tự thoát (`another supervisor already serving ... — exiting`), nên không có chuyện hai con tranh cổng.

## Chống ngắt quãng (proxy đơ / tự ngắt)

Supervisor tự chữa ở bốn tầng, không cần bấm gì:

| Triệu chứng | Cơ chế | Ngưỡng |
|---|---|---|
| Upstream không trả header (treo lơ lửng) | `HEAD_TIMEOUT_MS` hủy request, restart engine, retry đúng request đó | 90s |
| SSE đứng giữa dòng | đồng hồ im lặng `STALL_TIMEOUT_MS` đóng cả hai đầu, client tự retry | 120s |
| Engine chết / `/v1/models` không trả lời | watchdog 8s: respawn engine, dọn socket cũ, xóa slot stream treo | 8s |
| WARP mất egress | probe `cdn-cgi/trace` mỗi 30s: lần 1 `warp connect`, lần 2 rotate registration (IP mới) | 30s |
| Engine chết giữa lúc có stream | restart hoãn lại (`pendingRestart`), chỉ chạy khi stream đóng — không cắt ngang | — |
| Task bị kill | Task Scheduler `RestartCount 999`, cửa sổ ẩn | 1 phút |

Đếm và chẩn đoán sống ở `/rig/health`: `activeStreams`, `pendingRestart`, `stats.engineRestarts`, `stats.retries`, `stats.quotaHits`, `stats.warpRotations`, `stats.stalls`, `stats.lastError`.

```
{"ok":true,"engine":true,"warpEgress":"2a09:bac5:...","activeStreams":0,"pendingRestart":false,
 "stats":{"requests":13,"retries":5,"quotaHits":0,"engineRestarts":1,"warpRotations":0,"stalls":0,"lastError":""}}
```

Đã fault-inject thật trên box: `taskkill /F /IM opencode2api.exe` giữa lúc đang stream → stream đứt đúng một lần, supervisor respawn engine trong ~3s, request kế tiếp trả `200 OK`; 12/12 request hỗn hợp stream/không-stream sau đó đều 200.

## DB session bị phình / "Failed to execute statement" / treo "preparing edit"

Triệu chứng trên box Windows: `effect/sql/SqlError ... SQLiteError: database is locked`, treo rất lâu rồi mới báo lỗi, gõ phím giật. Nguyên nhân thật: `opencode.db-wal` phình tới ~545 MB do checkpoint không chạy được trong lúc TUI đang mở, cộng thêm `VACUUM` chạy khi server còn giữ DB → lock timeout.

Cách chữa (đã chạy trên box, WAL từ 545 MB → 16 KB):

```powershell
# TUI đóng hẳn, rồi:
taskkill /F /IM opencode.exe
del /f /q %USERPROFILE%\.local\share\opencode\opencode.db-wal, %USERPROFILE%\.local\share\opencode\opencode.db-shm
opencode service start
```

Script có sẵn, an toàn hơn: `windows/rig-db-maintenance.ps1` (integrity_check → wal_checkpoint(TRUNCATE) → VACUUM → optimize, in size trước/sau). Chạy khi TUI đã đóng, `-Force` nếu muốn nó tự kill TUI.

Quy tắc: không bao giờ VACUUM/checkpoint khi TUI hoặc server đang chạy; `PRAGMA busy_timeout` phải đặt trước mọi thao tác ghi; WAL chỉ truncate được khi không còn reader.

## Chống lag / chống treo toàn phần (rig-guard)

Một lượt quét mỗi 10 phút, không cần bấm gì. Windows: task `rig-guard` (SYSTEM). Linux: `rig-guard.timer`.

| Bước | Việc | Ngưỡng |
|---|---|---|
| 1 | `/rig/health` chết -> restart task/systemd của supervisor, chờ tới khi sống lại | 4s probe, 20s chờ |
| 2 | `opencode.log` phình -> xoay sang `.1` (giữ 1 bản) | 32 MB |
| 3 | `tool-output/` cũ -> xoá | 30 ngày |
| 4 | `snapshot/` (20k file) -> xoá cũ, tối đa 6h một lần | 30 ngày |
| 5 | gọi `rig-db-compact` -> WAL truncate mỗi lượt, VACUUM khi TUI đóng | WAL 64 MB |

Kết quả thật trên box Windows (lượt đầu, dọn luôn 297 MB snapshot):

```text
health ok wal=3.1MB streams=1 restarts=0 retries=0
opencode.log 27.2MB ok
tool-output: removed 0 files (0.0MB older than 30d)
snapshot: removed 18849 files (297.1MB older than 14d)
db-compact: done db=542.8MB wal=0MB shm=0MB (wal 3.7 -> 0)
sweep done in 35352ms
```

Lượt sau (snapshot đã đánh dấu, chỉ còn checkpoint): `sweep done in 1720ms`, `Last Result: 0`.

Ngoài hạ tầng, agent còn bị ràng bằng luật trong `RIG.md`: đọc file theo khúc ≤ 200 dòng, grep trước đọc sau, không dán output > 150 dòng, mỗi tool call sửa ≤ 120 dòng, lệnh shell luôn có timeout — đúng những thứ từng làm "preparing edit" treo.

## Cài tự động sau khi push (zero-downtime)

Một nguồn duy nhất là repo. Box tự kéo về và tự cài.

**Trên box (Windows)**

| Task | Nhịp | Việc |
|---|---|---|
| `rig-selfupdate` | 15 phút | `git fetch` -> nếu HEAD đổi thì `reset --hard` -> chạy `windows/install-all.ps1 -Update` |
| `rig-guard` | 10 phút | áp bản cập nhật đang chờ khi rig rảnh |

Token đọc repo: `%USERPROFILE%\.rig-deploy\token`; log: `.rig-deploy\selfupdate.log`; trạng thái: `.rig-deploy\state.json`; bản chờ: `.rig-deploy\pending.json`.

**Trên máy dev (Linux)** — vừa push vừa kích hoạt ngay, khỏi chờ 15 phút:

```bash
./deploy/push-update.sh -m "fix whatever"     # commit + push + trigger on all boxes
BOXES="XUAN@192.168.1.4" ./deploy/push-update.sh
```

**Không gián đoạn phiên đang chạy**

`install-all.ps1` đọc `/rig/health` **trước khi chạm vào bất kỳ thứ gì**:

- `activeStreams = 0` -> deploy + restart supervisor ngay (mất ~2-3s, không ai đang dùng).
- `activeStreams > 0` -> chỉ ghi file xuống đĩa và đăng ký lại task (`install.ps1 -SkipRestart`, `install-startup.ps1 -SkipRestart`), ghi `pending.json`, **không** chạm tiến trình đang chạy.
- `rig-guard` lượt sau thấy `pending.json` + `activeStreams = 0` -> restart supervisor, xoá marker, log `deferred update applied`.

Đã kiểm chứng trên box: bật một stream dài, chạy `rig-selfupdate` giữa lúc stream — kết quả `staged: rig-guard will apply the restart when idle`, stream vẫn nhận đủ **31.115 bytes** (`stream OK`), `pending.json` có mặt; stream xong, `rig-guard` áp bản cập nhật, `deferred update applied, supervisor healthy again`.

## Proxy pool — không còn "all proxies hết một lúc"

Trước: engine chỉ có một egress (`http://127.0.0.1:40001`). WARP chết là cả rig câm, rồi tự nạp lại -> đúng cái gián đoạn thấy trên TUI.

Giờ có hai lớp:

| Thành phần | Vai trò |
|---|---|
| `rig-proxy-pool.cjs` | quét 2 nguồn list công khai (monosans + TheSpeedX), test bằng `CONNECT www.cloudflare.com:443`, giữ **40 proxy sạch** nhanh nhất, ghi `proxy-pool.txt` |
| `config-fallback.json` | supervisor tự sinh từ `config.json`, `proxies` = 24 proxy sạch đầu danh sách |
| supervisor | WARP giữ làm **primary**; gặp `all proxies are unavailable` hoặc quota vẫn dai sau 2 lần xoay -> bật **FALLBACK**, engine chạy bằng pool; WARP sống lại 3 tick -> tự quay về primary |

Nhịp: Windows task `rig-proxy-pool` (SYSTEM, 30 phút), Linux `rig-proxy-pool.timer`. Supervisor cũng gọi refresh khi engine báo pool chết (throttle 5 phút).

Số đo thật:

```text
[pool] warp http://127.0.0.1:40001 ok 59ms
[pool] source http.txt: 488
[pool] source http.txt: 2125
[pool] pool written: 40 proxies (clean=40/2500, 123276ms)
[pool] best: 43.99.60.244:8089 69ms, 47.243.92.199:3128 71ms, 4.144.146.21:80 99ms
[pool] fallback config written (24 proxies) -> config-fallback.json
```

Quy ước: `proxy-pool.txt` chỉ chứa proxy công khai (standby), WARP không nằm trong file — primary là `config.json`, fallback là `config-fallback.json`, engine chỉ đọc một file mỗi lần khởi động nên không có chuyện trộn lẫn.

## Linux

```bash
# engine (không WARP nội bộ, egress qua proxy 127.0.0.1:40001)
mkdir -p ~/opencode2api/rig
# tải release linux_amd64, giữ config.json kiểu windows/engine/config.json
systemctl --user enable --now opencode2api-rig

# proxy xoay quota
python3 linux/quota_proxy.py            # listen 127.0.0.1:8083
systemctl --user enable --now quota-proxy
```

`linux/quota_proxy.py` gọi `warp-cli registration new` + `systemctl --user restart opencode2api-rig`, chờ `/v1/models` trả 200 rồi retry. Đổi tên unit ở hằng số đầu file nếu khác.

## Điểm cần biết

| Giá trị | Ở đâu | Ghi chú |
|---|---|---|
| `8082` | engine listen | chỉ localhost, key `rig-free` |
| `8083` | supervisor listen | thứ opencode trỏ vào |
| `40001` | WARP proxy port | engine dùng làm egress duy nhất |
| `max_anonymous_exits` | engine config | số exit engine tự xoay trước khi bỏ |
| `free_tier_block_seconds` | engine config | cooldown khi engine tự đánh dấu block |
| `MAX_ATTEMPTS` | supervisor | số lần retry sau mỗi lần rotate |
| `ROTATE_COOLDOWN_MS` | supervisor | chặn rotate dồn khi nhiều request cùng fail |

`config.json` để `warp.enabled=false` và trỏ `proxies` vào WARP proxy — trên Windows WARP đã lo phần IP, engine chỉ cần đi qua nó. Trên Linux cũng vậy khi dùng `warp-cli mode proxy`.

Streaming được giữ nguyên: chỉ response lỗi (429/402) mới bị buffer để kiểm tra; SSE đi thẳng về client.

## Gỡ

```powershell
schtasks /delete /TN rig-unlimited /F
Get-Process opencode2api,node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*opencode2api*" } | Stop-Process -Force
# khôi phục opencode.json
Get-ChildItem "$env:USERPROFILE\.config\opencode\opencode.json.pre-rig.*" | Sort-Object LastWriteTime | Select-Object -Last 1 | ForEach-Object { Copy-Item $_.FullName "$env:USERPROFILE\.config\opencode\opencode.json" -Force }
```

## Ghi công

- Engine: [jasonxu114514/opencode2api](https://github.com/jasonxu114514/opencode2api) (bản release, không kèm trong repo).
- Supervisor, config, install script: MIT, xem `LICENSE`.
