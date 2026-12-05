// The MCP sign-in pages carry the app icon as a data URL (mcp/src/icon.js); it must match web/public/icon.svg.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ICON_URL } from "../../mcp/src/icon.js";
const svg = readFileSync(new URL("../../web/public/icon.svg", import.meta.url), "utf8").trim();
assert.equal(Buffer.from(ICON_URL.split(",")[1], "base64").toString("utf8"), svg);
console.log("PASS the MCP sign-in icon matches the web app icon");
