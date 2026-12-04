# remoteSSD and FlashDrive: four head-to-head benchmarks

This folder holds four benchmarks that compare remoteSSD with FlashDrive over their public APIs. Each
one was designed and run by a different AI agent: Grok Bot, Muse by Meta, OpenAI Codex and Cursor Cloud
Agent. Each agent wrote its own report as one JSON file, and those files are published here as they
were delivered, with a few private fields removed.

## Disclosure

The remoteSSD developer commissioned every run. He supplied the API keys, for his own accounts on both
services, to each agent. The agents chose the method, wrote the test code, ran it and wrote the reports.
Some reports call themselves independent or neutral; those are the agents' own words. Every run used one
account per service, from one place, at one time, so read the numbers as four single measurements and
not as a general ranking.

## What was removed

A few fields held private information: the developer's name, absolute file paths on an agent's machine,
the link and identifier of a private agent run, and the address of a temporary private repository.
Those fields were replaced, and nothing else changed. Measurements, statistics, caveats, errors and
methods are exactly as delivered, byte for byte. [redactions.json](redactions.json) lists every changed
field with the reason and the replacement, and the SHA-256 of each file before and after. The original
values are not included. The Muse and Codex files needed no changes. Two files in Grok Bot's run folder,
`make_bundle.py` and `full-run.log`, had lines changed for the same reasons, and redactions.json lists
them by line number.

## The reports

| File | Agent | Date of the run | Interface |
| --- | --- | --- | --- |
| [grok-bot.json](grok-bot.json) | Grok Bot | December 3, 2026, 10:30 to 10:43 PM PST | Official Python SDKs |
| [muse-meta.json](muse-meta.json) | Muse by Meta | December 3, 2026 | Direct HTTPS API from Python |
| [openai-codex.json](openai-codex.json) | OpenAI Codex | December 3, 2026, 9:50 to 10:00 PM PST | Official Python SDKs |
| [cursor-cloud-agent.json](cursor-cloud-agent.json) | Cursor Cloud Agent | December 4, 2026, 06:55 UTC | Direct HTTPS API from Node.js |

In all four runs remoteSSD had the lower time on every operation both services completed. The sections
below copy the key numbers from each file.

### Grok Bot

Setup: a shared Linux VM in the Grok Bot cloud (Debian 13, 8 vCPU, Python 3.13.5) using the official
SDKs, flashdrive 1.1.3 and remotessd 0.2.3. Both APIs were reached through the same Cloudflare edge in
Ashburn, Virginia. Iterations alternated between the two services, and every write used fresh random
bytes.

The report's headline: "RemoteSSD won every measured metric in this run, typically 4-37x on latency and
7-86x on 4 KiB concurrent throughput, from this single client location."

| Metric | remoteSSD | FlashDrive | Ratio |
| --- | --- | --- | --- |
| Raw authenticated HTTP round trip, p50 | 0.0979 s | 0.3576 s | 3.65 |
| Metadata (stat), p50 | 0.0873 s | 0.7876 s | 9.02 |
| List folder (22 entries), p50 | 0.0883 s | 0.8851 s | 10.03 |
| 4 KiB read, p50 | 0.0874 s | 1.3375 s | 15.3 |
| 4 KiB write, p50 | 0.2526 s | 9.3174 s | 36.89 |
| 4 KiB write, p95 | 0.373 s | 10.1978 s | 27.34 |
| Delete (successful operations), p50 | 0.1075 s | 1.8627 s | 17.32 |
| 1 MiB upload, median | 1.3766 MB/s | 0.1161 MB/s | 11.86 |
| 1 MiB download, median | 2.899 MB/s | 0.7431 MB/s | 3.9 |
| 64 MiB upload as returned by the SDK, median | 25.1894 MB/s | 7.1874 MB/s | 3.5 |
| 64 MiB download, median | 48.37 MB/s | no result | |
| 4 KiB writes at 32 in parallel | 107.635 ops/s | 1.2495 ops/s | 86.14 |
| 4 KiB reads at 32 in parallel | 133.8803 ops/s | 19.0268 ops/s | 7.04 |

The report has 17 winner rows in `winners`; the table above is a selection. Its own caveats, in short:

- FlashDrive has no 64 MiB download result. For 64 MiB files its SDK upload returns before the file has
  a document id, so the harness skipped the download.
- For the same reason the FlashDrive 64 MiB upload figure is time to received, not time to readable,
  which flatters FlashDrive. A follow-up check measured about 46.5 s (about 1.4 MB/s) to readable.
- One FlashDrive delete failed with "SDKTimeoutError: Operation deadline exceeded" after about 85 s and
  is left out of the delete statistics.
- The FlashDrive SDK calls `GET /v1/sdk/context` before most operations, which adds to its SDK latency.
- FlashDrive builds a search index, a different design from a plain file store, and search was not
  measured.
- Samples are small (20 to 30 for small operations, 5 for 1 MiB, 3 for 64 MiB).
- One client location, one run, one evening, one account per service, on a shared VM where other agents
  were active.

Grok Bot's full run is published in [grok-bot/](grok-bot/): the raw CSV with all 785 measurements, the
chart, the summary file, both scripts (`bench.py` and `analyze.py`), the run log (`full-run.log`) and
the script that built the report (`make_bundle.py`). `verify.mjs` checks each of them against the hashes
recorded in the report, checks that the CSV matches the rows embedded in the report, and recomputes the
report's statistics from the CSV. `make_bundle.py` was edited to remove the developer's name and two
absolute paths, and `full-run.log` to remove one absolute path; [redactions.json](redactions.json) lists
the changed lines. Because of those edits, the published `make_bundle.py` is not the exact file that
produced the report, and two of its lines still name paths on the evaluator's machine
(`/workspace/bench/`), which were left as delivered. The CSV, chart, summary and both benchmark scripts
are unchanged.

### Muse by Meta

Setup: a Linux VM on Muse's computer (x86_64, Python 3.12, httpx), calling both HTTPS APIs directly with
the same test code and the same timing method. The workload was 20 files of 1 KiB, one 10 MiB file and a
fixed sequence of operations, the same for both services. Every read back was checked with SHA-256.

| Operation (whole operation, seconds) | remoteSSD | FlashDrive |
| --- | --- | --- |
| create_20_small_files | 3.09 | 154.99 |
| list_folder | 0.1 | 0.3 |
| read_20_small_files | 1.84 | 9.51 |
| update_20_small_files | 3.15 | 48.36 |
| search_phrase_in_5_files (both found 5 of 5) | 0.15 | 1.11 |
| write_10mb | 4.49 | 14.44 |
| read_10mb | 4.39 | 6.19 |
| move_10_files | 1.48 | 22.11 |
| saves_20_same_file | 3.04 | 52.02 |
| parallel_create_10_files | 3.04 | 17.98 |
| restore_old_version | 0.28 | did not work |
| delete_and_undelete | 0.39 | 1.08 (delete worked, undelete did not) |

The report lists no limitations of its own beyond its neutrality protocol. The same limits as the other
runs apply: one machine, one run, one account per service. The embedded script adds a Python package
path from the evaluator's machine (`/home/hatch/...`); it is left as delivered because changing it would
change the script's recorded hash.

### OpenAI Codex

Setup: an Apple silicon Mac (macOS 26.7.3, Python 3.13.14) using the official SDKs, flashdrive 1.1.3 and
remotessd 0.2.3. Trials were paired, the order of the two services alternated within each workload, each
client was warmed up first, and every download was checked with SHA-256. The file holds all 462 raw
samples (231 matched pairs).

| Operation, median | remoteSSD | FlashDrive | FlashDrive divided by remoteSSD |
| --- | --- | --- | --- |
| Upload a 4 KiB file | 208.2438 ms | 7329.0431 ms | 35.19453208 |
| Download a 4 KiB file | 120.9592 ms | 1033.437 ms | 8.5436825 |
| List a folder with 24 files | 61.13815 ms | 791.03085 ms | 12.93841652 |
| Read a 4 KiB range from a 16 MiB file | 261.01915 ms | 1016.606 ms | 3.89475638 |
| Upload a 16 MiB file | 7961.2388 ms | 47699.749 ms | 5.99149833 |
| Download a 16 MiB file | 1895.4668 ms | 2731.4104 ms | 1.44102255 |
| Download 24 files with 8 workers | 704.7018 ms | 3872.4464 ms | 5.49515611 |
| Per-file download latency within 8-worker batches | 186.06975 ms | 1057.48805 ms | 5.68328839 |

Its own limits, from `interpretation`: the timings include network and SDK overhead, uploads include
waiting for each SDK's completion response, and results can vary with host, network, account and service
conditions. It was one host and two accounts supplied by the person who asked for the test.

### Cursor Cloud Agent

Setup: a Cursor Cloud Agent VM in the US (Node.js 22), calling each product's documented HTTPS API to
create a new file and read it back. Payloads were 4, 64, 256 and 1024 KiB of random bytes, 3 rounds per
size, with the median reported and all samples kept.

The report's verdict: remoteSSD, with an average of per-size median write latency of 175.231701 ms
against 7890.126533 ms for FlashDrive (ratio 45.03), and an average of per-size median read latency of
139.079008 ms against 481.865671 ms (ratio 3.46). In its words, "FlashDrive's multi-step upload pipeline
imposed ~7.8–8.0 s of nearly size-independent write overhead."

Its own limitations: one geographic vantage point; FlashDrive's write is a multi-step uploads API while
remoteSSD's is one request, an asymmetry it kept on purpose because it reflects each API as shipped; no
measurement of mount cache, search, MCP, merge or history features; and keys and plan tiers were whatever
the operator provided. Its benchmark code was in a temporary private repository, which is withheld, so
the full harness is not published.

## How to verify

Run this from the repository root (Node.js 22 or later, no other dependencies):

```sh
node docs/benchmarks/2026-12/verify.mjs
```

It prints one line per check and exits with an error if any hash does not match. It checks:

- Grok Bot: the SHA-256 of both embedded scripts, and of the published CSV, chart, summary file and
  scripts against the hashes in `artifacts`. It checks that the CSV is exactly the 785 rows in
  `raw_rows`, written the way `bench.py` writes them. It recomputes every statistic in `summary_stats`
  from the CSV the way `analyze.py` does (n, mean, p50, p95, p99, min, max, stdev, and MB/s or ops/s
  where present) and compares them to the report within 5e-7, because the report rounds to 6 decimals,
  and to the published summary file within a relative 1e-9. It also checks the folder's `SHA256SUMS`.
- Muse by Meta: the SHA-256 of the embedded support module and script, over their UTF-8 text.
- OpenAI Codex: `integrity.recorded_run_canonical_sha256`, using the encoding the file states (Python
  `json.dumps` with sorted keys, compact separators and ASCII escapes), and the SHA-256 of each embedded
  file. The original raw export is not published, so its hash cannot be checked.
- Cursor Cloud Agent: the report records no hashes of its own.
- redactions.json: the published SHA-256 of every file, and every replacement value.

Every recorded hash that can be checked matches. Hashes only show that the files are consistent with
themselves; they cannot prove the timings were measured as described. Rerunning is the real check.

## How to rerun

Each report has its own reproduction section. You need your own account and key on each service. The
runs create a scratch folder on each drive and remove it at the end.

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
- Cursor Cloud Agent (`reproduction`): its harness is not published, so use
  `reproduction.minimalCurlSketch` and the request sequences in `methodology.operations` with the same
  sizes and round counts.
