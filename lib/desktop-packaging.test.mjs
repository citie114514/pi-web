import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const packageJson = require("../package.json");
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const readRepoFile = (relativePath) => readFileSync(join(repoRoot, relativePath), "utf8");

const build = packageJson.build;

function targetNames(platform) {
  return (build[platform].target ?? []).map((entry) => String(entry.target));
}

test("the release ships a Windows installer and a portable archive", () => {
  assert.deepEqual(targetNames("win"), ["nsis", "portable"]);
  // Linux/mac targets may stay in the config, but the workflow only builds Windows.
});

test("the release workflow builds Windows only", () => {
  // Linux and macOS were dropped: the macOS arm64 runner kept failing to be
  // acquired and every attempt lost the dmg/zip. The workflow now has a single
  // Windows job and no matrix.
  const workflow = readRepoFile(".github/workflows/desktop-release.yml");
  assert.match(workflow, /runs-on: windows-latest/);
  assert.doesNotMatch(workflow, /ubuntu-22\.04/);
  assert.doesNotMatch(workflow, /macos-/);
  assert.doesNotMatch(workflow, /matrix\./);
  assert.match(workflow, /npx electron-builder --win/);
});

test("artifact names separate the installer from the portable build", () => {
  assert.equal(build.nsis.artifactName, "WebPi-Desktop-Setup-${version}-${arch}.${ext}");
  assert.equal(build.dmg.artifactName, "WebPi-Desktop-Setup-${version}-${arch}.${ext}");
  assert.equal(build.portable.artifactName, "WebPi-Desktop-Portable-${version}-${arch}.${ext}");
  assert.match(build.artifactName, /^WebPi-Desktop-\$\{version\}-\$\{os\}-\$\{arch\}/);
});

test("the installer stays per-user so it needs no administrator rights", () => {
  assert.equal(build.nsis.oneClick, false);
  assert.equal(build.nsis.perMachine, false);
  assert.equal(build.nsis.allowToChangeInstallationDirectory, true);
});

test("Linux packaging carries the metadata a desktop entry needs", () => {
  assert.equal(build.linux.category, "Development");
  assert.match(build.linux.maintainer, /<\S+@\S+>/, "deb needs a maintainer with an email");
  assert.equal(build.linux.desktop.entry.Name, "WebPi Desktop");
  assert.ok(Array.isArray(build.deb.depends) && build.deb.depends.includes("libgtk-3-0"));
});

test("packaging keeps the application tree on disk for the server process", () => {
  assert.equal(build.asar, false, "next start and node-pty need a real filesystem");
  assert.equal(build.npmRebuild, false, "node-pty uses Node-API prebuilds");
  assert.equal(build.extraMetadata.main, "desktop/main.js");
  assert.deepEqual(build.directories, { output: "release", buildResources: "desktop/assets" });
});

test("the packaged app ships the shell, the launcher, and the built web app", () => {
  for (const entry of ["desktop/**/*", "bin/**/*", "public/**/*", ".next/**/*", "next.config.ts", "package.json"]) {
    assert.ok(build.files.includes(entry), `missing packaged entry ${entry}`);
  }
  for (const excluded of ["!.next/cache/**", "!.next/dev/**", "!**/*.map"]) {
    assert.ok(build.files.includes(excluded), `missing exclusion ${excluded}`);
  }
});

test("portable archives are produced by the repository, not the platform", () => {
  assert.equal(packageJson.scripts["desktop:portable"], "node desktop/make-portable.mjs");
  assert.equal(packageJson.scripts["desktop:release"], "electron-builder && node desktop/make-portable.mjs");
  assert.equal(existsSync(join(repoRoot, "desktop/make-portable.mjs")), true);

  const script = readRepoFile("desktop/make-portable.mjs");
  assert.match(script, /PORTABLE_MARKER/, "the archive must carry the portable marker");
  assert.match(script, /createHash\("sha256"\)/, "the archive must be published with a checksum");
  assert.match(script, /SHA256SUMS\.txt/);
});

test("the packaged-app smoke test finds its artifact instead of hardcoding a name", () => {
  const workflow = readRepoFile(".github/workflows/desktop-release.yml");
  const yaml = require("js-yaml");
  const doc = yaml.load(workflow);

  // Renaming the desktop product once broke every smoke step: the commands
  // spelled out `WebPi.exe` / `WebPi.app` while electron-builder had started
  // writing `WebPi Desktop.exe` / `WebPi Desktop.app`. The lookup now lives in
  // one script that every runner calls.
  const smokeStep = doc.jobs.build.steps.find((step) => step.name === "Smoke-test the packaged application");
  assert.equal(smokeStep.shell, "bash");
  assert.match(String(smokeStep.run), /bash desktop\/smoke-packaged\.sh/);

  const script = readRepoFile("desktop/smoke-packaged.sh");
  assert.match(script, /release\/win-unpacked\/\*\.exe/);
  assert.match(script, /release\/\*-linux-\*\.AppImage/);
  assert.match(script, /release\/mac\*\/\*\.app/);
  // No artifact path may spell the product name out.
  assert.doesNotMatch(script, /[A-Za-z]+\.(exe|app|AppImage)\b(?! )/, "no product-named artifact paths");
});

test("the release workflow packages and publishes the Windows build", () => {
  const workflow = readRepoFile(".github/workflows/desktop-release.yml");
  assert.match(workflow, /runs-on: windows-latest/);
  assert.match(workflow, /npx electron-builder --win/);
  assert.match(workflow, /node desktop\/make-portable\.mjs/);
  assert.match(workflow, /softprops\/action-gh-release/);
  assert.match(workflow, /SHA256SUMS\.txt/);
});

test("the release publishes every archive the build produces", () => {
  const workflow = readRepoFile(".github/workflows/desktop-release.yml");

  // The macOS zip target writes release/*.zip, which is not under portable/.
  assert.match(workflow, /^\s*release\/\*\.zip\s*$/m, "macOS zip artifacts must be uploaded");
  assert.match(workflow, /^\s*release\/portable\/\*\.zip\s*$/m);

  // upload-artifact keeps the path below the common parent, so the portable
  // archives arrive in a subdirectory while release assets are flat. Without
  // this step the release silently shipped without a single portable archive.
  assert.match(workflow, /find \. -mindepth 2 -type f -exec mv -f \{\} \. \\;/);
  const release = workflow.slice(workflow.indexOf("download-artifact"));
  assert.ok(
    release.indexOf("Flatten the downloaded artifacts") < release.indexOf("action-gh-release"),
    "the flatten step must run before publishing",
  );
});
