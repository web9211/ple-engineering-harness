import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(new URL('..', import.meta.url).pathname);
const targets = ['serve.mjs', 'src', 'scripts', 'tests'];
const files = [];

function walk(path) {
  for (const entry of readdirSync(path)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    const full = join(path, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full);
    else if (/\.(?:mjs|js)$/.test(entry)) files.push(full);
  }
}

for (const target of targets) {
  const path = join(root, target);
  if (!statSync(path).isDirectory()) files.push(path);
  else walk(path);
}

let failures = 0;
for (const file of [...new Set(files)].sort()) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    failures++;
    process.stderr.write(`${file}\n${result.stderr || result.stdout}`);
  }
}
if (failures) {
  process.stderr.write(`Syntax check failed for ${failures} file(s).\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`Syntax check passed for ${new Set(files).size} JavaScript file(s).\n`);
}
