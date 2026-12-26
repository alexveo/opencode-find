import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const helpers = [
  ["src/find.mjs", "gui/find-helper-source.js"],
  ["src/dictation-helper.mjs", "gui/dictation-helper-source.js"],
];

for (const [sourceRel, outputRel] of helpers) {
  const source = readFileSync(join(root, sourceRel), "utf8");
  const output = `// Generated from ${sourceRel} by scripts/embed-helper.mjs; do not edit.\nmodule.exports = ${JSON.stringify(source)};\n`;
  writeFileSync(join(root, outputRel), output);
  console.log(`embedded ${sourceRel} -> ${outputRel}:`, source.length, "chars");
}
