import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const torrentJsPath = path.resolve(__dirname, "../node_modules/webtorrent/lib/torrent.js");

if (!fs.existsSync(torrentJsPath)) {
  process.exit(0);
}

const source = fs.readFileSync(torrentJsPath, "utf8");
const target = "arr2hex(parsedTorrent.infoHash)";
const replacement =
  '(typeof parsedTorrent.infoHash === "string" ? parsedTorrent.infoHash : arr2hex(parsedTorrent.infoHash))';

if (source.includes(target)) {
  const patched = source.split(target).join(replacement);
  fs.writeFileSync(torrentJsPath, patched, "utf8");
  console.log("[PTQVI POSTINSTALL] ✔ Parche aplicado a webtorrent/lib/torrent.js (Node v26 infoHash fix).");
} else {
  console.log("[PTQVI POSTINSTALL] ✔ webtorrent/lib/torrent.js ya se encuentra parchado.");
}