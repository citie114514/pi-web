#!/usr/bin/env node
"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getUnsupportedNodeVersionMessage, isNodeVersionSupported } = require("./node-version");

if (!isNodeVersionSupported(process.versions.node)) {
  console.error(getUnsupportedNodeVersionMessage(process.versions.node));
  process.exit(1);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getHelpText, parseCommandLine } = require("./pi-web-options");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getNextNodeArgs } = require("./pi-web-node-args");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ignoreClosedOutput, wireChildProcessLifecycle } = require("./process-lifecycle");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { preparePreviewSecrets } = require("./rotate-preview-secrets");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openInBrowser, openWhenServing } = require("./browser-opener");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createRunRecordTracker, getOpenUrl, getRunDir } = require("./run-records");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { checkStartPort, getPackageVersion, runCommand } = require("./pi-web-commands");
// WebPi addition: startup port selection, run before Next.js is spawned.
// See docs/webpi.md and lib/port-selection.test.mjs.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { findFreePort, resolveStartPort, MAX_PORT_ATTEMPTS } = require("./port-selection");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { formatReachableAddresses } = require("./network-addresses");

let launchOptions;
try {
  launchOptions = parseCommandLine();
} catch (error) {
  fs.writeSync(
    process.stderr.fd,
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}

if (launchOptions.help) {
  fs.writeSync(process.stdout.fd, getHelpText());
  process.exit(0);
}

if (launchOptions.command === "start") {
  startServer(launchOptions).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    exitWhenIdle(1);
  });
} else {
  runCommand(launchOptions).then(
    exitWhenIdle,
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      exitWhenIdle(1);
    },
  );
}

// Leave once the event loop drains instead of calling process.exit() right
// after a fetch(): on Windows, Node.js 23 up to 24.19 / 26.6 can then abort
// with a libuv assertion (UV_HANDLE_CLOSING, win/async.c) while background
// work from the fetch is still winding down (#1174, nodejs/node#56645). The
// unref'd timer only fires if something still holds the loop open.
function exitWhenIdle(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 2_000).unref();
}

/**
 * Start the server.
 *
 * WebPi addition: the port is resolved before Next.js is spawned. A port that
 * already serves a healthy WebPi is reused (the launcher prints where it is and
 * exits), a port owned by something else is skipped, and a port Next.js itself
 * refuses is never chosen. `WebPi ready at <url>` and
 * `WebPi is already running at <url>` are a contract shared with the desktop
 * shell and the `/webpi` Pi command — lib/webpi-extension.test.mjs asserts all
 * three agree, so change them together.
 */
async function startServer({ port, hostname, openBrowser }) {
  ignoreClosedOutput();
  const pkgDir = path.join(__dirname, "..");
  const nextDir = path.join(pkgDir, ".next");

  // Resolve next's CLI entry directly to avoid relying on .bin symlinks (which
  // may not exist when installed via npx).
  let nextBin;
  try {
    nextBin = require.resolve("next/dist/bin/next", { paths: [pkgDir] });
  } catch {
    // Fallback: locate next package root and derive the bin path manually.
    try {
      const nextPkg = require.resolve("next/package.json", { paths: [pkgDir] });
      nextBin = path.join(path.dirname(nextPkg), "dist", "bin", "next");
    } catch {
      nextBin = path.join(pkgDir, "node_modules", "next", "dist", "bin", "next");
    }
  }

  const loopbackHostnames = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  const passwordEnabled = Boolean(process.env.PI_WEB_PASSWORD);

  if (!fs.existsSync(nextDir)) {
    console.error("Build artifacts not found. Please report this issue.");
    process.exit(1);
  }

  // WebPi addition: a port that already serves this app is reported instead of
  // starting a second instance. Upstream's checkStartPort covers the "another
  // program holds it" case; resolveStartPort additionally skips ports Next
  // itself refuses and ports a dead process left locked.
  const targetPort = port === "0" ? await findFreePort(hostname) : port;
  const blocked = await checkStartPort({ port: targetPort, hostname, openBrowser }).catch(() => null);
  if (blocked !== null) {
    exitWhenIdle(blocked);
    return;
  }
  let resolved;
  try {
    resolved = await resolveStartPort({ host: hostname, port: targetPort });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    exitWhenIdle(1);
    return;
  }

  if (!resolved) {
    console.error(
      `No usable port found after ${MAX_PORT_ATTEMPTS} attempts starting at ${targetPort}. Stop the process using it, or pass --port <port> where <port> is a free port Next.js also accepts.`,
    );
    exitWhenIdle(1);
    return;
  }

  const url = getOpenUrl(hostname, resolved.port);

  if (resolved.alreadyRunning) {
    console.log(`WebPi is already running at ${url}`);
    console.log("Stop it first, or pass --port <port> to run another instance.");
    if (openBrowser) openInBrowser(url);
    return;
  }

  if (resolved.port !== targetPort) {
    console.warn(`Port ${targetPort} is in use; starting WebPi on ${resolved.port} instead.`);
  }

  // Fail closed even on loopback: Next caches these files at startup, and a
  // published previewModeId would defeat the password and origin checks.
  if (!preparePreviewSecrets(nextDir)) return;

  if (!loopbackHostnames.has(hostname)) {
    if (passwordEnabled) {
      console.warn(
        `Warning: WebPi is listening on ${hostname} with password authentication over HTTP. Use HTTPS or a trusted VPN to protect the password in transit.`,
      );
    } else {
      console.warn(
        `Warning: WebPi is listening on ${hostname} without authentication. Only use this on a trusted network.`,
      );
    }
  }

  const nextArgs = ["start", "-p", String(resolved.port)];
  nextArgs.push("-H", hostname);

  // Always run next's JS entry with node directly — avoids .bin symlink issues
  // and path-with-spaces problems on Windows when shell: true is used.
  // Prefer the machine's pi over the bundled copy for runtime `require`s (the
  // extensions under ~/.pi/agent/extensions expect the local install).
  // NODE_OPTIONS is parsed with its own quoting rules, and backslashes are
  // escape characters there, so the hook path is written with forward slashes
  // (Node accepts them on Windows) and quoted because the packaged app lives
  // under "WebPi Desktop".
  const preferLocalPiHook = path.join(__dirname, "prefer-local-pi.cjs").replaceAll("\\", "/");
  const nodeOptions = [process.env.NODE_OPTIONS, `--require "${preferLocalPiHook}"`]
    .filter(Boolean)
    .join(" ");

  // Nothing is sent over the IPC channel: the OS closes it however this
  // launcher ends, SIGKILL included, and the server then shuts itself down
  // instead of running on with nobody to stop it (lib/server-process.ts).
  // windowsHide: a launcher without a console (pm2, a Scheduled Task) would
  // otherwise give the server a visible console window of its own, and closing
  // it kills the server. Started from a terminal, the server still shares it.
  const child = spawn(process.execPath, getNextNodeArgs(nextBin, nextArgs), {
    cwd: pkgDir,
    stdio: ["inherit", "pipe", "inherit", "ipc"],
    env: { ...process.env, PI_WEB_HOSTNAME: hostname, PI_WEB_LAUNCHER_IPC: "1", NODE_OPTIONS: nodeOptions },
    windowsHide: true,
  });
  wireChildProcessLifecycle(child);

  // Port 0 lets the OS pick a port we never learn, so such a server gets no record.
  const runRecord = createRunRecordTracker({
    dir: getRunDir,
    record: {
      pid: process.pid,
      nextPid: child.pid,
      port: Number(resolved.port),
      hostname,
      url: getOpenUrl(hostname, resolved.port),
      version: getPackageVersion(pkgDir),
      startedAt: new Date().toISOString(),
    },
  });

  let serverReady = false;
  // Next.js repeats the `-H` value in its own "Network:" line, which a wildcard
  // bind makes unusable; name the interfaces and their addresses instead.
  const reachable = formatReachableAddresses(hostname, resolved.port);

  child.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text);
    if (!serverReady && text.includes("Ready")) {
      serverReady = true;
      if (reachable) process.stdout.write(`${reachable}\n`);
      // The record needs no wait: status, stop and open list a record only
      // once its URL answers. The browser waits for the first page.
      if (String(resolved.port) !== "0") runRecord.markReady();
      // WebPi contract line: the desktop app and the /webpi extension wait for
      // exactly this line (see desktop/launcher.js and lib/webpi-extension.test.mjs).
      console.log(`WebPi ready at ${url}`);
      if (openBrowser) openWhenServing({ hostname, port: String(resolved.port), url });
    }
  });
}
