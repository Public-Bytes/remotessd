# usage: sqlite.py <dir on a mount>
# SQLite with several writers on one mount: 4 threads in rollback-journal and in WAL mode, then
# 4 processes in WAL mode. Every insert must be there and the integrity check must pass.
import multiprocessing, os, sqlite3, sys, threading
d = sys.argv[1]; os.makedirs(d, exist_ok=True)
def fresh(p):
    for s in ("", "-wal", "-shm", "-journal"):
        try: os.remove(p + s)
        except FileNotFoundError: pass
def insert(p, k, n):
    c = sqlite3.connect(p, timeout=600)
    for j in range(n):
        with c: c.execute("insert into t(v) values (?)", (f"{k}-{j}",))
    c.close()
def check(p, label, want):
    c = sqlite3.connect(p)
    n = c.execute("select count(*) from t").fetchone()[0]; ok = c.execute("pragma integrity_check").fetchone()[0]
    c.close()
    good = n == want and ok == "ok"
    print(f"{'ok  ' if good else 'FAIL'} sqlite {label}: rows={n} (want {want}) integrity={ok}")
    return good
def setup(p, mode):
    fresh(p)
    c = sqlite3.connect(p); c.execute(f"pragma journal_mode={mode}"); c.execute("create table t(i integer primary key, v text)"); c.commit(); c.close()
if __name__ == "__main__":
    allok = True
    for mode in ("delete", "wal"):
        p = os.path.join(d, f"threads-{mode}.db"); setup(p, mode)
        ts = [threading.Thread(target=insert, args=(p, k, 15)) for k in range(4)]
        [t.start() for t in ts]; [t.join() for t in ts]
        allok &= check(p, f"{mode}, 4 threads", 60)
    p = os.path.join(d, "procs-wal.db"); setup(p, "wal")
    ps = [multiprocessing.Process(target=insert, args=(p, k, 25)) for k in range(4)]
    [x.start() for x in ps]; [x.join() for x in ps]
    allok &= check(p, "wal, 4 processes", 100)
    print("PASS sqlite" if allok else "FAIL sqlite")
    sys.exit(0 if allok else 1)
