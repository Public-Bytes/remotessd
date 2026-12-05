# remoteSSD and FlashDrive: four head-to-head API benchmarks

In December 2026 four AI agents each designed and ran a head-to-head benchmark of remoteSSD and
FlashDrive over their public APIs: Grok Bot, Muse by Meta, OpenAI Codex and Cursor Cloud Agent. Each
agent delivered its results as one JSON file, and all four are published in this folder.

## Results

remoteSSD was faster on every operation that both services completed in all four reports. The one
exception is an informational row in the Grok Bot run, the recursive delete of its benchmark folder,
which is listed in the Grok Bot table below. Writing a small file was 36.89 times faster at p50 in the
Grok Bot run, 35.19453208 times faster at the median in the OpenAI Codex run and 45.03 times faster on
average in the Cursor Cloud Agent run.

| Operation | Report | remoteSSD | FlashDrive | Faster | Ratio |
| --- | --- | --- | --- | --- | --- |
| Write a 4 KiB file, p50 | Grok Bot | 0.252592 s | 9.317365 s | remoteSSD | 36.89 |
| Write a 4 KiB file, p95 | Grok Bot | 0.372999 s | 10.197813 s | remoteSSD | 27.34 |
| Upload a 4 KiB file, median | OpenAI Codex | 208.2438 ms | 7329.0431 ms | remoteSSD | 35.19453208 |
| Write a new file of 4 to 1024 KiB, average of per-size medians | Cursor Cloud Agent | 175.231701 ms | 7890.126533 ms | remoteSSD | 45.03 |
| Read a 4 KiB file, p50 | Grok Bot | 0.087398 s | 1.337509 s | remoteSSD | 15.3 |
| Download a 4 KiB file, median | OpenAI Codex | 120.9592 ms | 1033.437 ms | remoteSSD | 8.5436825 |
| Read a file of 4 to 1024 KiB, average of per-size medians | Cursor Cloud Agent | 139.079008 ms | 481.865671 ms | remoteSSD | 3.46 |
| 4 KiB writes at 32 in parallel | Grok Bot | 107.635023 ops/s | 1.249544 ops/s | remoteSSD | 86.14 |
| 4 KiB reads at 32 in parallel | Grok Bot | 133.88029 ops/s | 19.026842 ops/s | remoteSSD | 7.04 |
| Create 20 small files | Muse by Meta | 3.09 s | 154.99 s | remoteSSD | |
| Restore an old version | Muse by Meta | 0.28 s | did not work | remoteSSD | |

The ratio is the one each report states: how many times better the faster service was. Muse by Meta
reports times and states no ratios.

### Grok Bot

Latency in seconds. The ratio is the report's `winners` ratio at p50.

| Operation | remoteSSD p50 | remoteSSD p95 | FlashDrive p50 | FlashDrive p95 | Faster | Ratio |
| --- | --- | --- | --- | --- | --- | --- |
| Authenticated HTTP round trip | 0.097858 | 0.115722 | 0.357632 | 0.399789 | remoteSSD | 3.65 |
| Metadata (stat) | 0.0873 | 0.103931 | 0.787611 | 0.924718 | remoteSSD | 9.02 |
| List folder (22 entries) | 0.088279 | 0.094565 | 0.885086 | 0.912439 | remoteSSD | 10.03 |
| 4 KiB read | 0.087398 | 0.140309 | 1.337509 | 1.757751 | remoteSSD | 15.3 |
| 4 KiB write | 0.252592 | 0.372999 | 9.317365 | 10.197813 | remoteSSD | 36.89 (27.34 at p95) |
| Delete (successful operations) | 0.107514 | 0.241495 | 1.862681 | 2.165401 | remoteSSD | 17.32 |
| Recursive delete of the benchmark folder (one timing each) | 8.978414 | 8.978414 | 3.403262 | 3.403262 | FlashDrive | not in `winners` |

Throughput. MB/s is bytes / 1e6 / median seconds, and ops/s is operations / batch wall time.

| Operation | remoteSSD | FlashDrive | Faster | Ratio |
| --- | --- | --- | --- | --- |
| 1 MiB upload | 1.376608 MB/s | 0.11611 MB/s | remoteSSD | 11.86 |
| 1 MiB download | 2.899037 MB/s | 0.743119 MB/s | remoteSSD | 3.9 |
| 64 MiB upload, as returned by the SDK | 25.18937 MB/s | 7.18735 MB/s | remoteSSD | 3.5 |
| 64 MiB download | 48.371211 MB/s | no result | remoteSSD | |
| 4 KiB reads, 1 at a time | 10.063887 ops/s | 0.802646 ops/s | remoteSSD | 12.54 |
| 4 KiB writes, 1 at a time | 7.776496 ops/s | 0.106332 ops/s | remoteSSD | 73.13 |
| 4 KiB reads, 8 in parallel | 56.88272 ops/s | 5.667132 ops/s | remoteSSD | 10.04 |
| 4 KiB writes, 8 in parallel | 49.652433 ops/s | 0.837198 ops/s | remoteSSD | 59.31 |
| 4 KiB reads, 32 in parallel | 133.88029 ops/s | 19.026842 ops/s | remoteSSD | 7.04 |
| 4 KiB writes, 32 in parallel | 107.635023 ops/s | 1.249544 ops/s | remoteSSD | 86.14 |

### Muse by Meta

Time of the whole operation, in seconds.

| Operation | remoteSSD | FlashDrive | Faster |
| --- | --- | --- | --- |
| Create 20 small files | 3.09 | 154.99 | remoteSSD |
| List the folder | 0.1 | 0.3 | remoteSSD |
| Read 20 small files | 1.84 | 9.51 | remoteSSD |
| Update 20 small files | 3.15 | 48.36 | remoteSSD |
| Search for a phrase in 5 files (both found 5 of 5) | 0.15 | 1.11 | remoteSSD |
| Write a 10 MiB file | 4.49 | 14.44 | remoteSSD |
| Read a 10 MiB file | 4.39 | 6.19 | remoteSSD |
| Move 10 files | 1.48 | 22.11 | remoteSSD |
| Save the same file 20 times | 3.04 | 52.02 | remoteSSD |
| Create 10 files in parallel | 3.04 | 17.98 | remoteSSD |
| Restore an old version | 0.28 | did not work | remoteSSD |
| Delete and undelete | 0.39 | 1.08 (delete worked, undelete did not) | remoteSSD |

### OpenAI Codex

Latency in milliseconds. The ratio is FlashDrive's median divided by remoteSSD's median, as the report
states it. The report gives p95 for groups of at least 20 samples.

| Operation | Samples per service | remoteSSD median | remoteSSD p95 | FlashDrive median | FlashDrive p95 | Faster | Ratio |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Upload a 4 KiB file | 24 | 208.2438 | 538.90238 | 7329.0431 | 8357.87577 | remoteSSD | 35.19453208 |
| Download a 4 KiB file | 24 | 120.9592 | 235.76796 | 1033.437 | 1424.23089 | remoteSSD | 8.5436825 |
| List a folder with 24 files | 24 | 61.13815 | 115.44747 | 791.03085 | 911.70623 | remoteSSD | 12.93841652 |
| Read a 4 KiB range from a 16 MiB file | 24 | 261.01915 | 518.70102 | 1016.606 | 1224.89862 | remoteSSD | 3.89475638 |
| Upload a 16 MiB file | 5 | 7961.2388 | | 47699.749 | | remoteSSD | 5.99149833 |
| Download a 16 MiB file | 5 | 1895.4668 | | 2731.4104 | | remoteSSD | 1.44102255 |
| Download 24 files with 8 workers | 5 | 704.7018 | | 3872.4464 | | remoteSSD | 5.49515611 |
| Per-file download within 8-worker batches | 120 | 186.06975 | 574.34353 | 1057.48805 | 1627.07751 | remoteSSD | 5.68328839 |

Throughput at the median.

| Operation | remoteSSD | FlashDrive | Faster |
| --- | --- | --- | --- |
| Upload a 16 MiB file | 2.00973748 MiB/s | 0.33543153 MiB/s | remoteSSD |
| Download a 16 MiB file | 8.44119243 MiB/s | 5.85777956 MiB/s | remoteSSD |
| Download 24 files with 8 workers | 34.05695856 files/s | 6.19763259 files/s | remoteSSD |

### Cursor Cloud Agent

Create a new file, then read it back. Median of 3 rounds per size, in milliseconds.

| Size | remoteSSD write | FlashDrive write | remoteSSD read | FlashDrive read |
| --- | --- | --- | --- | --- |
| 4 KiB | 169.19695199999296 | 7890.540873999953 | 86.23942299982446 | 456.0716250000496 |
| 64 KiB | 165.4352470000049 | 7788.24590499994 | 109.17247199995472 | 473.2278070000575 |
| 256 KiB | 173.90430599994033 | 7873.175898999989 | 182.60379100001956 | 473.65871800002424 |
| 1024 KiB | 192.39029799996388 | 8008.543455000108 | 178.30034500002512 | 524.5045330000266 |

Throughput at the median, in megabits per second.

| Size | remoteSSD write | FlashDrive write | remoteSSD read | FlashDrive read |
| --- | --- | --- | --- | --- |
| 4 KiB | 0.19366779136778636 | 0.004152820512973139 | 0.3799654364578332 | 0.07184836373014093 |
| 64 KiB | 3.169143272110474 | 0.06731785390384436 | 4.802382783823173 | 1.10789770221583 |
| 256 KiB | 12.059229861742006 | 0.26636671489409625 | 11.484712275222016 | 4.427559169300232 |
| 1024 KiB | 43.602032364446856 | 1.0474573868688444 | 47.04762629594922 | 15.993394665284187 |

remoteSSD was faster on every write and every read at every size. The report's verdict names
remoteSSD the winner, with a write ratio of 45.03 and a read ratio of 3.46 over the average of the
per-size medians.

## Methodology

All four runs used the remoteSSD team's accounts on both services, reached through each service's
public API.

**Grok Bot** ([grok-bot.json](grok-bot.json)). Grok Bot designed and ran this benchmark on December 3,
2026, from 10:30:39 to 10:42:59 PM PST (run `20261203-223035`). The client was a Linux VM in the Grok
Bot cloud (Debian 13, x86_64, 8 vCPU, Python 3.13.5) using the official Python SDKs, flashdrive 1.1.3
and remotessd 0.2.3, with one pooled client per service. Both APIs were reached through Cloudflare's
edge in Ashburn, Virginia. Iterations alternated between the two services, and every write used fresh
random bytes. The operations were an authenticated round trip, stat, list, 4 KiB read, write and
delete, 1 MiB and 64 MiB upload and download, and 4 KiB reads and writes 1, 8 and 32 at a time. Each
service had 30 samples for the round trip, stat and 4 KiB read, 20 for the 4 KiB write, list and
delete, 5 for each 1 MiB transfer, 3 for each 64 MiB transfer, and batches of 16 or 64 reads and 8 or
32 writes for the parallel tests. The report holds all 785 raw measurements, and the full run is in
[grok-bot/](grok-bot/).

**Muse by Meta** ([muse-meta.json](muse-meta.json)). Muse, a Meta AI system, designed and ran this
benchmark on December 3, 2026. The client was a Linux VM (x86_64, Python 3.12) that called both HTTPS
APIs directly with httpx, using the same test code and timing method for both services. The workload
was a fresh scratch folder on each drive with 20 files of 1 KiB, one 10 MiB file and 12 operations in a
fixed order, the same for both services. Each operation was timed once as a whole, and every read back
was checked with SHA-256.

**OpenAI Codex** ([openai-codex.json](openai-codex.json)). OpenAI Codex designed, ran and analyzed this
benchmark on December 3, 2026, from 9:50:57 to 10:00:47 PM PST. The client was an Apple silicon Mac
(macOS 26.7.3, Python 3.13.14) using the official Python SDKs, flashdrive 1.1.3 and remotessd 0.2.3,
with one persistent client per service, warmed up before measurement. Trials were paired, the order of
the services alternated within each workload, both services received identical synthetic payloads, every
full download was checked with SHA-256 and every range read was compared byte for byte. The operations
were 4 KiB upload and download, a list of 24 files, a 4 KiB range read from a 16 MiB file, 16 MiB upload
and download, and 24 files downloaded by 8 workers. Each service had 24 samples per small operation, 5
per 16 MiB transfer, 5 batches and 120 per-file downloads within those batches. The report holds all 462
raw samples (231 matched pairs).

**Cursor Cloud Agent** ([cursor-cloud-agent.json](cursor-cloud-agent.json)). Cursor Cloud Agent
designed and ran this benchmark on December 4, 2026, at 06:55 UTC. The client was a Cursor Cloud Agent
VM in the US running Node.js v22.23.5, calling each product's documented HTTPS API to create a new file
and read it back. A remoteSSD write is one `POST /d/-/write` and a read is one `GET /d/-/read`. A
FlashDrive write is the Uploads API sequence of prepare, transfer, upload of the bytes and complete, and
a read is one `GET .../documents/{document_id}/source`. Payloads were 4, 64, 256 and 1024 KiB of random
bytes, with 3 interleaved rounds per size for each service. The report gives the median per size and
keeps every sample.

## Check the numbers yourself

Run this from the repository root (Node.js 22 or later, no other dependencies):

```sh
node docs/benchmarks/2026-12/verify.mjs
```

It prints one line per check and exits with an error if any check fails. It checks:

- Grok Bot: the SHA-256 of both embedded scripts, and of the published CSV, chart, summary file and
  scripts in [grok-bot/](grok-bot/) against the hashes in `artifacts`. It checks that the CSV is exactly
  the 785 rows in `raw_rows`, written the way `bench.py` writes them. It recomputes every statistic in
  `summary_stats` from the CSV the way `analyze.py` does (n, mean, p50, p95, p99, min, max, stdev, and
  MB/s or ops/s where present) and compares them to the report within 5e-7, because the report rounds
  to 6 decimals, and to the published summary file within a relative 1e-9. It also checks the folder's
  `SHA256SUMS`.
- Muse by Meta: the SHA-256 of the embedded support module and script, over their UTF-8 text.
- OpenAI Codex: `integrity.recorded_run_canonical_sha256`, using the encoding the file states (Python
  `json.dumps` with sorted keys, compact separators and ASCII escapes), and the SHA-256 of each embedded
  file.
- Cursor Cloud Agent: the report records no hashes of its own, so the script skips it.
- [redactions.json](redactions.json), which lists the few fields replaced for privacy with before and
  after hashes: the published SHA-256 of every file and every replacement value.

To rerun a benchmark, follow the reproduction section of its report with your own account and key on
each service. Each run creates a scratch folder on each drive and removes it at the end.

- Grok Bot (`reproduction`): create a Python virtual environment, install
  `flashdrive==1.1.3 remotessd==0.2.3 httpx matplotlib`, take `bench.py` and `analyze.py` from
  [grok-bot/](grok-bot/) (or from `artifacts.scripts` in the report), set `FD_KEY` and `RSSD_KEY`
  to your keys, run `python bench.py` (about 13 minutes, or `BENCH_SCALE=smoke` for about 2), then
  `python analyze.py results/raw-<run>.csv`.
- Muse by Meta (`how_to_reproduce`): on Linux with Python 3.12, install httpx and the flashdrive SDK,
  save `reproduction_support_module` as `bench_common.py` and `reproduction_script` as `bench_api.py`,
  and run the script with your remoteSSD key and then your FlashDrive key on standard input, one per
  line. It prints one line per test and writes `/tmp/api_results.json`.
- OpenAI Codex (`reproduction`): save the file as `flashdrive-vs-remotessd-benchmark.json`, run the
  `extract` step to write `audit.py`, `benchmark.py` and `requirements.txt`, and run the
  `offline_verification` step to check the archive with its own Python verifier. For a live run, follow
  `live_steps`: create the environment with uv, install the pinned requirements, run `benchmark.py`
  (it asks for your keys at hidden prompts) and summarize with `audit.py summarize`.
- Cursor Cloud Agent (`reproduction`): use `reproduction.minimalCurlSketch` and the request sequences
  in `methodology.operations`, with the same sizes and round counts.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
