import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(join(repoRoot, ".github/workflows/auto-release.yml"), "utf8");

test("auto-release runs after CI succeeded on main, or on demand", () => {
  assert.match(workflow, /^name: Auto release$/m);
  assert.match(workflow, /workflow_run:/);
  assert.match(workflow, /workflows: \["CI"\]/);
  assert.match(workflow, /types: \[completed\]/);
  assert.match(workflow, /branches: \[main\]/);
  assert.match(workflow, /workflow_dispatch:/);
  // A failed merge must never cut a tag.
  assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'success'/);
});

test("auto-release tags only what CI tested and only when the version is new", () => {
  assert.match(workflow, /ref: \$\{\{ github\.event\.workflow_run\.head_sha \|\| 'main' \}\}/);
  assert.match(workflow, /git tag --list "v\$\{version\}-webpi\.\*"/);
  assert.match(workflow, /tag="v\$\{version\}-webpi\.1"/);
  assert.match(workflow, /git push origin "\$tag"/);
  assert.match(workflow, /permissions:\n\s+contents: write/);
});

test("the upstream sync runs daily, so a new upstream version is seen within a day", () => {
  const sync = readFileSync(join(repoRoot, ".github/workflows/upstream-sync.yml"), "utf8");
  assert.match(sync, /- cron: "0 3 \* \* \*"/);
});
