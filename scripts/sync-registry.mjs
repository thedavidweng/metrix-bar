#!/usr/bin/env node
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BUILDER_URL = "https://metrix.bar/dashboards/build.js";
const BUILDER_SHA256 = "df9802af1f409aafb3d2b100bc3146e0317c59ae996c1611fd19f2ed7f7b69cb";
const REGISTRY_ID = "thedavidweng";
const REGISTRY_NAME = "David Weng's Dashboards";
const README_FILES = ["magpie/README.md", "magpie/README.zh-CN.md"];
const DIRECT_INSTALL_RE = /metrixbar:\/\/install\?url=([^&\s)]+)&sha256=([0-9a-f]{64})/g;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");

if (process.argv.some((arg) => arg === "--help" || arg === "-h")) {
  console.log("Usage: node scripts/sync-registry.mjs [--check]");
  process.exit(0);
}

async function fetchBuilder() {
  const response = await fetch(BUILDER_URL);
  if (!response.ok) {
    throw new Error(`failed to fetch ${BUILDER_URL}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== BUILDER_SHA256) {
    throw new Error(`builder SHA-256 mismatch: expected ${BUILDER_SHA256}, got ${digest}`);
  }
  return bytes;
}

function runBuilder(builderPath, outputDir) {
  const result = spawnSync(
    process.execPath,
    [builderPath, "--input", root, "--output", outputDir, "--id", REGISTRY_ID, "--name", REGISTRY_NAME],
    { cwd: root, encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`builder failed (${result.status}):\n${result.stdout}${result.stderr}`);
  }
}

function dashboardShaForDirectInstall(encodedUrl, registry) {
  const fileUrl = decodeURIComponent(encodedUrl);
  const dashboard = registry.dashboards.find((entry) => fileUrl.endsWith(`/${entry.file}`));
  if (!dashboard) {
    throw new Error(`direct-install URL does not match a registry dashboard: ${fileUrl}`);
  }
  return dashboard.sha256;
}

async function isLegacyBuilderDefaultDrift(currentText, generatedText) {
  try {
    const current = JSON.parse(currentText);
    const generated = JSON.parse(generatedText);
    for (const [index, dashboard] of generated.dashboards.entries()) {
      const committed = current.dashboards[index];
      if (!committed || dashboard.window_style !== "immersive" || committed.window_style !== "standard") continue;
      const barPath = path.resolve(root, dashboard.file);
      if (!barPath.startsWith(root + path.sep)) continue;
      const barSource = await readFile(barPath, "utf8");
      const rootTag = barSource.match(/^\s*<bar\b[\s\S]*?>/);
      if (!rootTag || /\swindow-style\s*=/.test(rootTag[0])) continue;
      dashboard.window_style = committed.window_style;
    }
    return JSON.stringify(current) === JSON.stringify(generated);
  } catch {
    return false;
  }
}

function syncReadme(text, registry, file) {
  let count = 0;
  const updated = text.replace(DIRECT_INSTALL_RE, (link, encodedUrl) => {
    count += 1;
    return link.replace(/sha256=[0-9a-f]{64}$/, `sha256=${dashboardShaForDirectInstall(encodedUrl, registry)}`);
  });
  if (count !== 1) {
    throw new Error(`${file}: expected exactly one direct-install sha256 link, found ${count}`);
  }
  return updated;
}

async function writeOrCheck(file, expected, changed, isToleratedDrift = async () => false) {
  const current = await readFile(file, "utf8");
  if (current === expected) return;
  if (check) {
    if (!(await isToleratedDrift(current, expected))) {
      changed.push(path.relative(root, file));
    }
    return;
  }
  await writeFile(file, expected);
  changed.push(path.relative(root, file));
}

const tempDir = await mkdtemp(path.join(tmpdir(), "metrix-registry-"));
try {
  const builderPath = path.join(tempDir, "build.js");
  const outputDir = path.join(tempDir, "out");
  await writeFile(builderPath, await fetchBuilder());
  runBuilder(builderPath, outputDir);

  const generatedIndex = await readFile(path.join(outputDir, "index.json"), "utf8");
  const registry = JSON.parse(generatedIndex);
  const changed = [];
  await writeOrCheck(path.join(root, "index.json"), generatedIndex, changed, isLegacyBuilderDefaultDrift);

  for (const readme of README_FILES) {
    const file = path.join(root, readme);
    const expected = syncReadme(await readFile(file, "utf8"), registry, readme);
    await writeOrCheck(file, expected, changed);
  }

  if (check) {
    if (changed.length > 0) {
      console.error(`registry outputs are stale: ${changed.join(", ")}`);
      console.error("run `mise run sync-registry` and commit the result");
      process.exit(1);
    }
    console.log("registry outputs are current");
  } else if (changed.length > 0) {
    console.log(`updated: ${changed.join(", ")}`);
  } else {
    console.log("registry outputs already current");
  }
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
