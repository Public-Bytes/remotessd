#!/usr/bin/env python3
import csv, sys, json, statistics as st, collections, os
import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot as plt
path = sys.argv[1]; base = os.path.splitext(path)[0]
rows = list(csv.DictReader(open(path)))
g = collections.defaultdict(list); errs = collections.Counter()
for r in rows:
    k = (r["service"], r["test"], int(r["bytes"]), int(r["concurrency"]))
    if r["ok"] == "1": g[k].append(float(r["seconds"]))
    else: errs[(r["service"], r["test"], r["error"][:90])] += 1
def pct(v, p):
    v = sorted(v); i = (len(v) - 1) * p; lo = int(i); hi = min(lo + 1, len(v) - 1)
    return v[lo] + (v[hi] - v[lo]) * (i - lo)
summary = []
for (svc, test, b, c), v in sorted(g.items()):
    if test in ("warmup",): continue
    d = dict(service=svc, test=test, bytes=b, concurrency=c, n=len(v), mean=st.mean(v), p50=pct(v, .5), p95=pct(v, .95), p99=pct(v, .99), min=min(v), max=max(v), stdev=st.pstdev(v))
    if test in ("upload", "download"): d["MBps_median"] = b / 1e6 / d["p50"]
    if test.endswith("_wall"): d["ops_per_s"] = c and (int(b / 4096) / v[0]); d["MBps_median"] = None
    summary.append(d)
json.dump(dict(summary=summary, errors=[dict(service=a, test=b, error=c, count=n) for (a, b, c), n in errs.items()]), open(base + "-summary.json", "w"), indent=1)
for d in summary:
    extra = f" {d['MBps_median']:.2f} MB/s" if d.get("MBps_median") else ""
    extra += f" {d['ops_per_s']:.2f} ops/s" if d.get("ops_per_s") else ""
    print(f"{d['service']:10} {d['test']:18} {d['bytes']:>10} c={d['concurrency']:<3} n={d['n']:<3} p50={d['p50']*1000:9.1f}ms p95={d['p95']*1000:9.1f}ms p99={d['p99']*1000:9.1f}ms{extra}")
print("errors:", dict(errs))
# chart
S = ["RemoteSSD", "FlashDrive"]; C = {"RemoteSSD": "#2b7bba", "FlashDrive": "#e8743b"}
look = {(d["service"], d["test"], d["bytes"], d["concurrency"]): d for d in summary}
fig, ax = plt.subplots(2, 2, figsize=(14, 10)); fig.suptitle("FlashDrive vs RemoteSSD — official Python SDKs, same box (Cloudflare IAD), Dec 3 2026", fontsize=13)
lat = [("ping_raw", 0, "raw auth RTT"), ("stat", 0, "stat/metadata"), ("list", 0, "list folder"), ("read_4k", 4096, "read 4 KiB"), ("write_4k", 4096, "write 4 KiB"), ("delete", 0, "delete")]
a = ax[0][0]; x = range(len(lat)); w = .38
for j, s in enumerate(S):
    p50 = [look.get((s, t, b, 1), {}).get("p50", 0) * 1000 for t, b, _ in lat]
    p95 = [look.get((s, t, b, 1), {}).get("p95", 0) * 1000 for t, b, _ in lat]
    bars = a.bar([i + (j - .5) * w for i in x], p50, w, color=C[s], label=f"{s} p50")
    a.errorbar([i + (j - .5) * w for i in x], p50, yerr=[[0]*len(p50), [max(0, q - p) for p, q in zip(p50, p95)]], fmt="none", ecolor="k", capsize=3)
    for bb, v in zip(bars, p50): a.text(bb.get_x() + bb.get_width()/2, v, f"{v:.0f}", ha="center", va="bottom", fontsize=7)
a.set_yscale("log"); a.set_xticks(list(x)); a.set_xticklabels([l for *_, l in lat], rotation=20); a.set_ylabel("ms (log), bar=p50, whisker=p95"); a.set_title("Single-op latency (lower is better)"); a.legend()
for k, (test, ttl) in enumerate([("upload", "Upload throughput"), ("download", "Download throughput")]):
    a = ax[0][1] if k == 0 else ax[1][0]
    sizes = sorted({d["bytes"] for d in summary if d["test"] == test})
    for j, s in enumerate(S):
        v = [look.get((s, test, b, 1), {}).get("MBps_median", 0) for b in sizes]
        bars = a.bar([i + (j - .5) * w for i in range(len(sizes))], v, w, color=C[s], label=s)
        for bb, val in zip(bars, v): a.text(bb.get_x() + bb.get_width()/2, val, f"{val:.1f}", ha="center", va="bottom", fontsize=8)
    a.set_xticks(range(len(sizes))); a.set_xticklabels([f"{b>>20} MiB" for b in sizes]); a.set_ylabel("MB/s (median, higher is better)"); a.set_title(ttl); a.legend()
a = ax[1][1]
for s in S:
    for test, ls in (("par_read_4k_wall", "-"), ("par_write_4k_wall", "--")):
        pts = sorted((d["concurrency"], d["ops_per_s"]) for d in summary if d["service"] == s and d["test"] == test)
        if pts: a.plot([p[0] for p in pts], [p[1] for p in pts], ls, marker="o", color=C[s], label=f"{s} {'read' if 'read' in test else 'write'}")
a.set_xscale("log", base=2); a.set_yscale("log"); a.set_xticks([1, 8, 32]); a.set_xticklabels(["1", "8", "32"]); a.set_xlabel("parallel requests"); a.set_ylabel("ops/s (log)"); a.set_title("4 KiB concurrency throughput (higher is better)"); a.legend(fontsize=8)
plt.tight_layout(); plt.savefig(base + "-chart.png", dpi=130); print("chart", base + "-chart.png")
