"""Example: an agent keeps a shared log on a remoteSSD drive.

    export REMOTESSD_KEY=<agent key>   # REMOTESSD_URL defaults to https://app.remotessd.com
    python examples/agent_notes.py
"""
import socket
from datetime import datetime, timezone

from remotessd import Conflict, Drive

with Drive() as d:
    d.mkdir("/agents", parents=True)

    # Append a line without losing lines other agents add at the same time.
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    d.append("/agents/log.md", f"- {stamp} {socket.gethostname()} checked in\n")

    # The same thing by hand: read, change, save only if unchanged, retry on conflict.
    while True:
        text, version = d.read_text("/agents/log.md", with_version=True)
        try:
            d.safe_write("/agents/log.md", text + "- and wrote this line with an explicit safe write\n", version)
            break
        except Conflict:
            continue  # someone saved in between: read again and redo the change

    print(d.read_text("/agents/log.md"))
    for hit in d.search("checked in", path="/agents"):
        print(hit.path, hit.lines)
