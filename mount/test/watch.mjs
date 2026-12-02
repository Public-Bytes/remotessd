// usage: node watch.mjs <dir> <poll|native>: a file watcher (chokidar 4) on a project, ignoring .git and
// node_modules, logging each event. Run it from a folder where chokidar is installed (npm i chokidar@4).
import chokidar from "chokidar";
const [dir, mode] = process.argv.slice(2);
let n = 0;
const w = chokidar.watch(dir, { ignored: (p) => /(^|\/)(\.git|node_modules)(\/|$)/.test(p), usePolling: mode === "poll", interval: 1000, ignoreInitial: true });
w.on("ready", () => console.log(new Date().toISOString(), mode, "ready, watching", Object.keys(w.getWatched()).length, "folders"));
w.on("all", (ev, p) => { n++; if (n < 200) console.log(new Date().toISOString(), mode, ev, p); });
