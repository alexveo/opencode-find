const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function parseSimpleToml(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (value.startsWith("[") && value.endsWith("]")) {
      value = value
        .slice(1, -1)
        .split(",")
        .map((item) => item.trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
    }
    out[key] = value;
  }
  return out;
}

const pkg = JSON.parse(read("package.json"));
const manifest = parseSimpleToml(read("gui/plugin.toml"));

assert.equal(pkg.name, "opencode-find");
assert.equal(pkg.version, "0.1.0");
assert.equal(pkg.license, "MIT");
assert.equal(pkg.type, "module");
assert.equal(pkg.main, undefined, "GUI-only package has no server main");
assert.deepEqual(pkg.exports, { "./gui-experimental": "./gui/plugin.toml" });
assert.ok(Array.isArray(pkg.files));
assert.ok(pkg.files.includes("gui"));
assert.ok(pkg.files.includes("src"));
assert.ok(pkg.files.includes("README.md"));
assert.equal(pkg.engines && pkg.engines.node, ">=22.13.0");

assert.equal(manifest.id, "opencode-find");
assert.equal(manifest.version, pkg.version, "plugin.toml and package.json versions stay in sync");
assert.equal(manifest.contract, "1.22");
assert.equal(manifest.entry, "init.js");
assert.deepEqual(manifest.capabilities, ["process"]);
assert.deepEqual(manifest.os, ["macos", "linux"]);

assert.equal(fs.existsSync(path.join(root, "init.js")), false, "root init.js duplicate removed");
assert.equal(fs.existsSync(path.join(root, "plugin.toml")), false, "root plugin.toml duplicate removed");

const required = [
  "gui/plugin.toml",
  "gui/init.js",
  "gui/find-helper-source.js",
  "gui/dictation-helper-source.js",
  "gui/icons/find.svg",
  "gui/icons/mic.svg",
  "src/find.mjs",
  "src/dictation-helper.mjs",
  "README.md",
  "LICENSE",
  "scripts/embed-helper.mjs",
];
for (const rel of required) assert.ok(fs.existsSync(path.join(root, rel)), `missing ${rel}`);

// Generated helper sources must exactly match their canonical helper files.
for (const [sourceRel, generatedRel] of [
  ["src/find.mjs", "gui/find-helper-source.js"],
  ["src/dictation-helper.mjs", "gui/dictation-helper-source.js"],
]) {
  const helperSourceModule = { exports: {} };
  const helperModuleCode = read(generatedRel);
  new Function("module", "exports", helperModuleCode)(helperSourceModule, helperSourceModule.exports);
  assert.equal(helperSourceModule.exports, read(sourceRel), `${generatedRel} is in sync with ${sourceRel}`);
}

// Icons are simple sanitized currentColor SVGs.
for (const iconRel of ["gui/icons/find.svg", "gui/icons/mic.svg"]) {
  const icon = read(iconRel);
  assert.ok(icon.includes("<svg"), `${iconRel} has svg`);
  assert.ok(icon.includes('viewBox="0 0 16 16"'), `${iconRel} has 16pt viewBox`);
  assert.ok(icon.includes("currentColor"), `${iconRel} uses currentColor`);
  assert.ok(!/<script/i.test(icon), `${iconRel} has no script`);
  assert.ok(!/javascript:/i.test(icon), `${iconRel} has no javascript URL`);
  assert.ok(!/\shref\s*=/i.test(icon), `${iconRel} has no href`);
  assert.ok(!/foreignObject/i.test(icon), `${iconRel} has no foreignObject`);
}

// No shipped file contains machine-specific absolute home paths.
const shippedText = [
  "package.json",
  "README.md",
  "gui/plugin.toml",
  "gui/init.js",
  "gui/find-helper-source.js",
  "gui/dictation-helper-source.js",
  "gui/icons/find.svg",
  "gui/icons/mic.svg",
  "src/find.mjs",
  "src/dictation-helper.mjs",
];
for (const rel of shippedText) {
  const text = read(rel);
  assert.ok(!text.includes("/Users/"), `${rel} contains a /Users/ path`);
  assert.ok(!text.includes("/home/"), `${rel} contains a /home/ path`);
  if (rel !== "README.md") {
    assert.ok(!text.includes("~/.local/bin"), `${rel} depends on ~/.local/bin`);
  }
}

const packed = execFileSync("npm", ["pack", "--dry-run", "--json"], {
  cwd: root,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
const packInfo = JSON.parse(packed)[0];
const packedPaths = packInfo.files.map((file) => file.path);
const allowed = (p) =>
  p === "package.json" ||
  p === "README.md" ||
  p === "README.ru.md" ||
  p === "LICENSE" ||
  p.startsWith("gui/") ||
  p.startsWith("src/");
for (const rel of required.filter((p) => !p.startsWith("scripts/"))) {
  assert.ok(packedPaths.includes(rel), `npm pack missing ${rel}`);
}
for (const p of packedPaths) {
  assert.ok(allowed(p), `unexpected packed file ${p}`);
  assert.ok(!p.startsWith("test/"), `test file packed: ${p}`);
  assert.ok(!p.startsWith("scripts/"), `script file packed: ${p}`);
}

console.log("package checks passed");
