// Regenerate src/player/webapp-html.ts from index.html, sw.js, manifest.json,
// Tv pages, and PWA icons so Worker-served and static copies stay identical;
// run via `npm run build:webapp`.
import { readFileSync, writeFileSync } from "node:fs";

const html = readFileSync("index.html", "utf8").replace(/\r\n/g, "\n");
const sw = readFileSync("sw.js", "utf8").replace(/\r\n/g, "\n");
const manifest = readFileSync("manifest.json", "utf8").replace(/\r\n/g, "\n");
const tvHtml = readFileSync("Tv/index.html", "utf8").replace(/\r\n/g, "\n");
const tvRemoteHtml = readFileSync("Tv/remote/index.html", "utf8").replace(/\r\n/g, "\n");
const icon192 = readFileSync("icons/icon-192.png").toString("base64");
const icon512 = readFileSync("icons/icon-512.png").toString("base64");
writeFileSync(
  "src/player/webapp-html.ts",
  `export const FILMATY_WEBAPP_HTML = ${JSON.stringify(html)};\n` +
    `export const FILMATY_SW_JS = ${JSON.stringify(sw)};\n` +
    `export const FILMATY_MANIFEST_JSON = ${JSON.stringify(manifest)};\n` +
    `export const FILMATY_TV_HTML = ${JSON.stringify(tvHtml)};\n` +
    `export const FILMATY_TV_REMOTE_HTML = ${JSON.stringify(tvRemoteHtml)};\n` +
    `export const FILMATY_ICON_192_B64 = ${JSON.stringify(icon192)};\n` +
    `export const FILMATY_ICON_512_B64 = ${JSON.stringify(icon512)};\n`,
);
