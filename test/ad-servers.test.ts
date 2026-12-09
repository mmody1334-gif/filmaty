import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

for (const file of ["index.html", "Tv/index.html"]) {
  test(file + ": no retired embed builders, popup providers or ad-server fallback", () => {
    const html = readFileSync(file, "utf8");
    assert.doesNotMatch(html, /buildAdServers|loadEmbedFallback|player\.vidzee\.wtf|vidsrc\.to\/embed/i);
    // Movie/episode playback has no iframe navigation. Only the intentional
    // YouTube trailer is permitted to navigate the player iframe.
    const assignments = [...html.matchAll(/(?:videoIframe|tvFrame)\.src\s*=\s*([^;]+);/g)].map(m=>m[1]);
    assert.equal(assignments.length, 1);
    assert.match(assignments[0], /^\x60https:\/\/www\.youtube\.com\/embed\//);
    assert.match(html,/function readResolveEnvelope\(/);
  });
}
