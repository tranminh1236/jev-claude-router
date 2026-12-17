#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv } from "../src/env.mjs";
import { DRAIN_MS, defaultPort, startDaemon, stopDaemon, restartDaemon, daemonStatus, statePaths } from "../src/daemon.mjs";
import { installAgent, uninstallAgent, verifyAgent } from "../src/launchd.mjs";
import { preflight } from "../src/preflight.mjs";
import { routeClaude, unrouteClaude } from "../src/claude-settings.mjs";
import { USER_SETTINGS } from "../src/settings.mjs";

// Same as every other launcher: a manually-run `jev-daemon start` still needs the proxy's
// own JEV_API_KEY lookup to see ~/.jev-router.env, since nothing else loads it for this process.
loadEnv();

const args = process.argv.slice(2);
const command = args[0];
const foreground = args.includes("--foreground");

function flagValue(name, fallback) {
  const i = args.indexOf(name);
  return i === -1 || i === args.length - 1 ? fallback : args[i + 1];
}

const port = Number(flagValue("--port", defaultPort()));

/**
 * `start` and `stop` own the settings pointer, not just the process. A daemon that is up but
 * not referenced by `~/.claude/settings.json` routes nothing, and a daemon that is down but
 * still referenced sends every new session at a closed port - the two halves of the same
 * mistake, which is why both commands touch it. Both directions go through
 * claude-settings.mjs's bookkeeping, so `stop` takes out exactly what `start` put in and never
 * a key the user set themselves.
 */
function routeSettings(portUsed) {
  try {
    const { changed } = routeClaude({ file: USER_SETTINGS, bookkeeping: statePaths().install, port: portUsed });
    for (const key of changed) {
      process.stderr.write(`[jev-daemon] + ${key}\n`);
    }
    if (changed.length > 0) {
      process.stderr.write(`[jev-daemon] claude now routes through 127.0.0.1:${portUsed}\n`);
    }
    return true;
  } catch (err) {
    // Not fatal on purpose: the proxy is still useful to a client pointed at it by hand, and
    // refusing to serve because settings.json is unwritable would leave the port dead too.
    process.stderr.write(`[jev-daemon] could not point claude at this port: ${err.message}\n`);
    return false;
  }
}

function unrouteSettings() {
  try {
    const { restored } = unrouteClaude({ file: USER_SETTINGS, bookkeeping: statePaths().install });
    for (const key of restored) {
      process.stderr.write(`[jev-daemon] - ${key}\n`);
    }
    if (restored.length > 0) {
      process.stderr.write(`[jev-daemon] claude settings restored\n`);
    }
    return true;
  } catch (err) {
    process.stderr.write(`[jev-daemon] could not restore claude settings: ${err.message}\n`);
    return false;
  }
}

/**
 * Records that routing is off because someone asked for it, rather than because a process
 * died. Everything that can bring the daemon back on its own - the SessionStart hook held in a
 * live session's memory, launchd's RunAtLoad at login - consults this before re-patching, so
 * `stop` survives them. Only `start`/`restart`/`install` clear it.
 */
function markStopped() {
  const paths = statePaths();
  mkdirSync(paths.dir, { recursive: true });
  writeFileSync(paths.stopped, `${new Date().toISOString()}\n`);
}

function clearStopped() {
  rmSync(statePaths().stopped, { force: true });
}

async function cmdStart() {
  try {
    // Before startDaemon, not after: the supervised path routes from inside runForeground,
    // which reads this marker as it comes up. Not in --foreground mode, though - that mode is
    // whatever is supervising this daemon (launchd's RunAtLoad, the hook's revive), not the
    // person typing `start`, so it must inherit a stop rather than clear it.
    if (!foreground) clearStopped();
    const { port: boundPort, pid, already, via } = await startDaemon({ port, foreground });
    // In --foreground mode startDaemon never returns (see src/daemon.mjs) - it is the process
    // being supervised, so the routing below only runs for the detached path a human invokes
    // directly. The supervised path routes from inside runForeground, before it accepts a
    // connection, so exactly one of the two ever writes the patch for a given start.
    process.stderr.write(
      already
        ? `[jev-daemon] already running on port ${boundPort} (pid ${pid})\n`
        : `[jev-daemon] started on port ${boundPort} (pid ${pid}, via ${via})\n`,
    );
    routeSettings(boundPort);
    return true;
  } catch (err) {
    process.stderr.write(`[jev-daemon] ${err.message}\n`);
    return false;
  }
}

async function cmdStop() {
  const { stopped, via } = await stopDaemon();
  if (via === "none") {
    process.stderr.write(`[jev-daemon] not running\n`);
  } else if (stopped) {
    process.stderr.write(`[jev-daemon] stopped (${via})\n`);
    process.stderr.write(
      `[jev-daemon] replies already streaming finish first, for up to ${DRAIN_MS / 1000}s\n`,
    );
  } else {
    process.stderr.write(`[jev-daemon] could not stop it (${via}); see daemon.log\n`);
    // Still serving, so still the right thing for settings to point at - leave the patch alone.
    return false;
  }
  // Unconditional even when nothing was running: a daemon that died on its own leaves exactly
  // the same debris as one stopped by hand (settings still naming its port), and `stop` is the
  // command a person reaches for to clear that.
  unrouteSettings();
  markStopped();
  process.stderr.write(`[jev-daemon] routing stays off until \`jev-daemon start\`\n`);
  process.stderr.write(`[jev-daemon] sessions already open keep the old port until you restart them\n`);
  return true;
}

async function cmdRestart() {
  try {
    clearStopped();
    const { port: boundPort, pid, via } = await restartDaemon({ port });
    process.stderr.write(`[jev-daemon] restarted on port ${boundPort} (pid ${pid}, via ${via})\n`);
    routeSettings(boundPort);
    return true;
  } catch (err) {
    process.stderr.write(`[jev-daemon] ${err.message}\n`);
    return false;
  }
}

async function cmdStatus() {
  const status = await daemonStatus();
  if (status.running) {
    process.stderr.write(`[jev-daemon] running on port ${status.port} (pid ${status.pid}, via ${status.via})\n`);
  } else {
    process.stderr.write(`[jev-daemon] not running (port ${status.port})\n`);
  }

  const { ok, reasons } = verifyAgent({});
  process.stderr.write(
    existsSync(statePaths().stopped)
      ? `[jev-daemon] routing: off (stopped by hand; \`jev-daemon start\` turns it back on)\n`
      : `[jev-daemon] routing: on through 127.0.0.1:${status.port}\n`,
  );
  if (status.plist) {
    process.stderr.write(`[jev-daemon] launchd agent: ${status.plist}\n`);
  }
  if (!ok) {
    for (const reason of reasons) {
      process.stderr.write(`[jev-daemon] launchd agent problem: ${reason}\n`);
    }
    process.stderr.write(`[jev-daemon] re-run \`jev-daemon install\`\n`);
  }

  return status.running;
}

async function cmdInstall() {
  try {
    clearStopped();
    const { plist, patched } = await installAgent({ port });
    for (const key of patched.changed) {
      process.stderr.write(`[jev-daemon] + ${key}\n`);
    }
    for (const key of patched.skipped) {
      process.stderr.write(`[jev-daemon] = ${key} (already set, left alone)\n`);
    }
    process.stderr.write(`[jev-daemon] installed ${plist}\n`);
    process.stderr.write(`[jev-daemon] undo with: jev-daemon uninstall\n`);
    return true;
  } catch (err) {
    process.stderr.write(`[jev-daemon] install failed: ${err.message}\n`);
    return false;
  }
}

/**
 * What Claude Code's SessionStart hook actually invokes. Reads the hook's JSON off stdin
 * rather than argv - that's the contract the hook itself is written against - and never exits
 * nonzero: a nonzero exit from a SessionStart hook can block the session it's supposed to be
 * protecting, which is exactly the failure mode `preflight` (src/preflight.mjs) exists to avoid.
 */
async function cmdPreflight() {
  let input;
  try {
    // readFileSync(0, ...) rather than an async stream reader - this is a one-shot hook
    // invocation, not a long-lived process, so there's nothing to gain from not blocking here.
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    // Empty or malformed stdin (e.g. the hook invoked with nothing piped in during manual
    // testing) must not crash the hook - treat it as "no session info" and let preflight's own
    // probe decide the outcome.
    input = { session_id: null, cwd: null };
  }

  const daemonPaths = statePaths();
  const paths = {
    sessions: join(daemonPaths.dir, "sessions.json"),
    settings: USER_SETTINGS,
    bookkeeping: daemonPaths.install,
    stopped: daemonPaths.stopped,
  };

  const { notice } = await preflight({ input, port, paths });
  if (notice) process.stderr.write(`${notice}\n`);
  return true; // Always "ok" - see the doc comment above.
}

async function cmdUninstall() {
  try {
    const { restored } = await uninstallAgent({});
    for (const key of restored) {
      process.stderr.write(`[jev-daemon] - ${key}\n`);
    }
    // Uninstall is a stop too, and a more final one: leaving the marker off would let a session
    // that still has the hook in memory spawn an unsupervised daemon and patch settings back on.
    markStopped();
    process.stderr.write(`[jev-daemon] uninstalled\n`);
    return true;
  } catch (err) {
    process.stderr.write(`[jev-daemon] uninstall failed: ${err.message}\n`);
    return false;
  }
}

let ok;
switch (command) {
  case "start":
    ok = await cmdStart();
    break;
  case "stop":
    ok = await cmdStop();
    break;
  case "restart":
    ok = await cmdRestart();
    break;
  case "status":
    ok = await cmdStatus();
    break;
  case "install":
    ok = await cmdInstall();
    break;
  case "uninstall":
    ok = await cmdUninstall();
    break;
  case "preflight":
    ok = await cmdPreflight();
    break;
  default:
    process.stderr.write(
      `[jev-daemon] usage: jev-daemon <start|stop|restart|status|install|uninstall|preflight> [--foreground] [--port N]\n`,
    );
    ok = false;
}

if (!ok) process.exit(1);
