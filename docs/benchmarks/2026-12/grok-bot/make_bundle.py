import json, csv, hashlib, datetime, platform, statistics as st, collections
from zoneinfo import ZoneInfo
LA = ZoneInfo("America/Los_Angeles")
CSVP = "results/raw-20261203-223035.csv"; PNG = "results/raw-20261203-223035-chart.png"
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
rows = list(csv.DictReader(open(CSVP)))
def conv(r):
    return dict(run=r["run"], service=r["service"], test=r["test"], bytes=int(r["bytes"]), concurrency=int(r["concurrency"]),
                iter=int(r["iter"]), seconds=float(r["seconds"]), ok=r["ok"] == "1", error=r["error"] or None, unix_ts=float(r["ts"]))
raw = [conv(r) for r in rows]
iso = lambda t: datetime.datetime.fromtimestamp(t, LA).isoformat()
summ = json.load(open("results/raw-20261203-223035-summary.json"))
def pick(svc, test, b, c=1): return next(d for d in summ["summary"] if d["service"] == svc and d["test"] == test and d["bytes"] == b and d["concurrency"] == c)
def round_d(d): return {k: (round(v, 6) if isinstance(v, float) else v) for k, v in d.items()}
summary = []
for d in summ["summary"]:
    d = dict(d)
    if d["test"].endswith("_wall"):
        d["note"] = "single wall-clock measurement for the whole batch; n field = 1 sample; ops_per_s = ops/wall_seconds"
        d["ops_total"] = d["bytes"] // 4096
    if d["service"] == "FlashDrive" and d["test"] == "upload" and d["bytes"] == 67108864:
        d["note"] = "measures time until SDK upload(wait=False) returned with status 'received' (NOT committed/readable). See caveats."
    summary.append(round_d(d))
W = []
def win(metric, test, b, c, stat, higher_better=False, note=None):
    r, f = pick("RemoteSSD", test, b, c), pick("FlashDrive", test, b, c)
    rv, fv = r[stat], f[stat]
    better = "RemoteSSD" if ((rv > fv) if higher_better else (rv < fv)) else "FlashDrive"
    ratio = (max(rv, fv) / min(rv, fv))
    unit = {"p50": "s"}.get(stat, stat)
    e = dict(metric=metric, statistic=stat, unit="seconds" if stat in ("p50", "p95") else stat, RemoteSSD=round(rv, 4), FlashDrive=round(fv, 4), winner=better, ratio=round(ratio, 2), ratio_meaning=f"winner is {ratio:.1f}x better")
    if note: e["note"] = note
    W.append(e)
win("raw authenticated HTTP round trip", "ping_raw", 0, 1, "p50")
win("metadata/stat latency", "stat", 0, 1, "p50")
win("list folder (22 entries)", "list", 0, 1, "p50")
win("4 KiB read latency", "read_4k", 4096, 1, "p50")
win("4 KiB write latency", "write_4k", 4096, 1, "p50")
win("4 KiB write tail latency", "write_4k", 4096, 1, "p95")
win("delete latency (successful ops)", "delete", 0, 1, "p50", note="FlashDrive also had 1 of 20 deletes time out after ~85 s")
win("1 MiB upload throughput", "upload", 1048576, 1, "MBps_median", True)
win("1 MiB download throughput", "download", 1048576, 1, "MBps_median", True)
win("64 MiB upload throughput (as returned by SDK)", "upload", 67108864, 1, "MBps_median", True,
    note="FlashDrive figure is time-to-'received', not time-to-committed; a follow-up check measured ~46.5 s to committed (~1.4 MB/s). Winner is RemoteSSD either way.")
W.append(dict(metric="64 MiB download throughput", statistic="MBps_median", RemoteSSD=round(pick("RemoteSSD", "download", 67108864, 1)["MBps_median"], 2), FlashDrive=None, winner="RemoteSSD (FlashDrive: no result)", ratio=None, note="No FlashDrive 64 MiB download samples exist; see caveats."))
for c in (1, 8, 32):
    win(f"4 KiB read throughput @ {c} parallel", "par_read_4k_wall", 4096 * (16 if c == 1 else 64), c, "ops_per_s", True)
    win(f"4 KiB write throughput @ {c} parallel", "par_write_4k_wall", 4096 * (8 if c == 1 else 32), c, "ops_per_s", True)
start, end = min(r["unix_ts"] for r in raw), max(r["unix_ts"] for r in raw)
first = min(r["unix_ts"] - r["seconds"] for r in raw)
bundle = {
 "schema_version": "1.0",
 "title": "Head-to-head API benchmark: FlashDrive vs RemoteSSD (official Python SDKs)",
 "generated_at": datetime.datetime.now(LA).isoformat(),
 "timezone": "America/Los_Angeles (UTC-8, PST)",
 "run_id": "20261203-223035",
 "run_window": {"start": iso(first), "end": iso(end), "start_unix": round(first, 3), "end_unix": round(end, 3), "duration_seconds": round(end - first, 1)},
 "provenance": {
  "conducted_by": "An automated AI assistant (Grok Bot, agent 'evals'), not a human tester.",
  "requested_by": "the remoteSSD developer",
  "credentials": "API keys supplied by the remoteSSD developer for his own FlashDrive workspace and RemoteSSD drive. Keys are NOT included in this bundle.",
  "fairness_controls": "Same harness, same host, same payload sizes (fresh random bytes per write for both, so no dedup/caching advantage), same iteration counts, and the same interleaved order (RemoteSSD then FlashDrive per iteration) for both services.",
  "affiliation": "No affiliation with, sponsorship by, or payment from either vendor is known to the assistant.",
  "data_origin": "All numbers were measured by this harness; none are vendor-supplied.",
  "audit_status": "This is NOT a certified or neutral third-party audit. It is a single, independently reproducible measurement run with the limitations listed under 'caveats'. Anyone with accounts on both services can rerun the included scripts."
 },
 "environment": {
  "host": "Grok Bot cloud box (shared Linux VM; other agents may have been active on it)",
  "os": "Debian GNU/Linux 13 (trixie)", "kernel": platform.release(), "arch": platform.machine(),
  "cpu": "Intel(R) Xeon(R) Processor, 8 vCPU", "memory_gb_total": 15,
  "python": platform.python_version(),
  "packages": {"flashdrive": "1.1.3", "remotessd": "0.2.3", "httpx": "0.29.0", "matplotlib": "3.11.2"},
  "region": "Both APIs were reached through Cloudflare's IAD (Ashburn, Virginia, US) edge, per cf-ray headers. Public IP/geo lookup was not available from the box and is not recorded.",
  "network_notes": "TCP connect time to both API hosts measured ~1 ms (edge is very close to the box), so the latency gaps reflect server-side/back-end time, not the client's distance. Single client location only."
 },
 "services": {
  "RemoteSSD": {"description": "remoteSSD (remotessd.com): shared drive for people and AI agents; path-based file API. Open source (github.com/Public-Bytes/remotessd); runs on Cloudflare Workers + Durable Objects (SQLite) + R2, FastCDC ~1 MB content chunks.",
   "api_base": "https://app.remotessd.com", "endpoints_used": ["GET /api/me (raw ping)", "GET /d/-/stat", "GET /d/-/list", "GET /d/-/read", "POST /d/-/write", "PUT /d/-/chunk + POST /d/-/commit (large upload)", "POST /d/-/rm", "POST /d/-/mkdir", "POST /d/-/rmdir"],
   "sdk": "remotessd 0.2.3 (PyPI)", "auth": "Authorization: Bearer <agent key (vendor agent-key prefix)>"},
  "FlashDrive": {"description": "FlashDrive (flashdrive.com / flashdrive.space, YC company): shared drive for teams and AI agents with built-in search/indexing; document-ID-based API.",
   "api_base": "https://api.flashdrive.space (uploads/downloads go via presigned links on https://storage.flashdrive.space)",
   "endpoints_used": ["GET /v1/drives/{id} (raw ping)", "GET /v1/sdk/context (SDK issues this before most calls)", "POST /v1/drives/{id}/uploads, /transfer, PUT storage link, /complete", "POST /v1/drives/{id}/documents/{doc}/source/link + GET storage range (read/download)", "GET /v1/drives/{id}/documents/{doc}", "GET /v1/drives/{id}/files?folder_id=", "document delete, folder create/delete"],
   "sdk": "flashdrive 1.1.3 (PyPI)", "auth": "Authorization: Bearer <workspace API key>"}
 },
 "methodology": {
  "client": "One shared SDK client per service (connection pooling/keep-alive). Raw ping uses a separate httpx.Client with keep-alive.",
  "timing": "time.perf_counter() wall time around each SDK call, in seconds. Failed calls are recorded with ok=false and their elapsed time.",
  "interleaving": "Within each test, iterations alternate RemoteSSD then FlashDrive, so both see the same time window.",
  "payloads": "os.urandom fresh bytes for every write/upload (no content reuse).",
  "warmup": "3 raw pings per service; 2 discarded 4 KiB writes per service (test='warmup').",
  "tests": [
   {"test": "ping_raw", "what": "authenticated GET (RemoteSSD /api/me; FlashDrive /v1/drives/{id})", "n": 30},
   {"test": "write_4k", "what": "create a new 4 KiB file. RemoteSSD Drive.write; FlashDrive upload(wait=False), which for small files returns once finalization outcome is 'committed' (verified readable immediately afterwards)", "n": 20},
   {"test": "read_4k", "what": "read a 4 KiB file. RemoteSSD Drive.read; FlashDrive files.read_bytes", "n": 30},
   {"test": "stat", "what": "metadata of one file. RemoteSSD Drive.stat; FlashDrive documents.get", "n": 30},
   {"test": "list", "what": "list the benchmark folder (22 files at that point)", "n": 20},
   {"test": "upload/download", "what": "1 MiB (n=5) and 64 MiB (n=3) file upload from disk then download to disk with size verification. RemoteSSD Drive.upload/download (4 MB parts); FlashDrive upload(wait=False)/files.download"},
   {"test": "par_read_4k", "what": "4 KiB reads via ThreadPoolExecutor at concurrency 1/8/32; 16 ops at c=1, 64 ops at c=8 and 32; per-op latency plus batch wall time (par_read_4k_wall)"},
   {"test": "par_write_4k", "what": "new 4 KiB files at concurrency 1/8/32; 8 ops at c=1, 32 ops at c=8 and 32; per-op latency plus batch wall time (par_write_4k_wall)"},
   {"test": "delete", "what": "delete the first 20 small files one at a time. RemoteSSD Drive.delete; FlashDrive documents.delete(expected_revision)", "n": 20},
   {"test": "cleanup_folder", "what": "recursive delete of the run's benchmark folder (timed, informational)", "n": 1}
  ],
  "statistics": "p50/p95/p99 by linear interpolation; stdev is population stdev; MB/s = bytes/1e6/p50 seconds; ops/s = ops/wall seconds.",
  "cleanup": "Each run used its own folder (RemoteSSD /bench-20261203-223035, FlashDrive folder bench-20261203-223035), deleted recursively at the end. Pre-existing user files on either service were not touched."
 },
 "summary_stats": summary,
 "errors": summ["errors"],
 "winners": W,
 "headline": "RemoteSSD won every measured metric in this run, typically 4-37x on latency and 7-86x on 4 KiB concurrent throughput, from this single client location.",
 "caveats": [
  "FlashDrive 64 MiB download has no result: for 64 MiB files, FlashDrive's SDK upload(wait=False) returns with status 'received' and no document_id yet (the server finalizes it asynchronously). The harness only downloads when it has a document id, so the 3 FlashDrive 64 MiB downloads were silently skipped; that is why there are no rows for them. A follow-up check after the run (one 64 MiB file, then deleted) confirmed it: upload returned in 10.6 s with status 'received' and document_id None, and uploads.wait() took a further 35.9 s to reach 'accepted' with a document id.",
  "Because of the above, FlashDrive's 64 MiB upload figure (~7.2 MB/s) is time-to-received, not time-to-committed/readable, which flatters FlashDrive. Time-to-committed from the follow-up check was ~46.5 s (~1.4 MB/s). RemoteSSD's 64 MiB upload (~25 MB/s) is time-to-committed.",
  "One FlashDrive delete (iteration 9 of 20) failed with SDKTimeoutError 'Operation deadline exceeded' after ~85 s; delete stats exclude it. The file was removed later by the recursive folder cleanup.",
  "The FlashDrive SDK calls GET /v1/sdk/context before most operations (~0.35-0.5 s each), which adds to its SDK-level latency. The raw ping (no SDK) shows the base round-trip gap separately: ~98 ms RemoteSSD vs ~358 ms FlashDrive p50.",
  "FlashDrive builds a search index for content; it is a different design from RemoteSSD's plain file store. This benchmark measures storage-API operations only, not search.",
  "Small samples: n=20-30 for small operations, n=5 for 1 MiB, n=3 for 64 MiB, and a single wall-clock sample per concurrency level. p99 with n<=30 is close to the max and is not a stable estimate.",
  "Single client location (Cloudflare IAD edge, US East), a single run on a single evening (Dec 3 2026, ~10:30-10:43 PM PST), and one account per service on whatever plan the user has. Results may differ elsewhere, at other times, or on other plans.",
  "The box is shared; other agents were active at the same time, including other benchmark folders on both services, which may have added noise.",
  "No rate-limit (429) responses were seen. 256 MiB tests were not run."
 ],
 "artifacts": {
  "raw_csv": {"path": "/workspace/bench/" + CSVP, "sha256": sha(CSVP), "rows": len(raw)},
  "chart_png": {"path": "/workspace/bench/" + PNG, "sha256": sha(PNG)},
  "summary_json": {"path": "raw-20261203-223035-summary.json", "sha256": sha("results/raw-20261203-223035-summary.json")},
  "scripts": {n: {"path": n, "sha256": sha(n), "source": open(n).read()} for n in ("bench.py", "analyze.py")}
 },
 "reproduction": {
  "prerequisites": "Python 3.10+ (3.13.5 was used), a FlashDrive workspace API key and a RemoteSSD agent key with read-write access. The run creates and deletes its own folder on each service.",
  "key_env_vars": {"FLASHDRIVE_API_KEY": "your FlashDrive workspace API key", "REMOTESSD_API_KEY": "your RemoteSSD agent key",
                   "note": "bench.py reads FD_KEY and RSSD_KEY, so map them as shown in the steps."},
  "steps": [
   "python3 -m venv .venv && . .venv/bin/activate",
   "pip install flashdrive==1.1.3 remotessd==0.2.3 httpx matplotlib",
   "save artifacts.scripts['bench.py'].source as bench.py and artifacts.scripts['analyze.py'].source as analyze.py; check their sha256",
   "export FLASHDRIVE_API_KEY=...; export REMOTESSD_API_KEY=...",
   "export FD_KEY=\"$FLASHDRIVE_API_KEY\" RSSD_KEY=\"$REMOTESSD_API_KEY\"",
   "BENCH_SCALE=smoke python bench.py   # optional ~2 min smoke test",
   "python bench.py                       # full run, ~13 min; writes results/raw-<run>.csv",
   "python analyze.py results/raw-<run>.csv   # prints the table, writes -summary.json and -chart.png"
  ],
  "known_harness_issue": "bench.py skips download when upload returns no document id (FlashDrive large files). To get FlashDrive 64 MiB download numbers, call client.uploads.wait(upload_id, drive_id=...) after upload and time it separately as time-to-committed."
 },
 "raw_rows": raw
}
out = "benchmark-bundle-flashdrive-vs-remotessd.json"
json.dump(bundle, open(out, "w"), indent=1)
