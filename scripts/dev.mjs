#!/usr/bin/env node
// `pnpm dev`: the web app (:3000) and the agent, run together and torn down together.
//
// Replaces `pnpm --parallel`, under which a restart of one could leave the agent running as an
// orphan that still held :8080 and logged nowhere: an app answering 200 beside an agent nobody
// could observe. Here:
//   - start refuses while something already holds the agent port, and names the pid;
//   - each child runs in its own process group, and when either exits (or this runner gets
//     Ctrl-C / SIGTERM / SIGHUP) both whole groups are stopped;
//   - the agent's output goes to the terminal and to agent/.dev.log;
//   - the agent watches this runner's pid (SHADE_DEV_PARENT_PID) and exits if it disappears,
//     so even a SIGKILLed runner leaves no orphan behind.
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function agentPort() {
  if (process.env.AGENT_PORT) return Number(process.env.AGENT_PORT);
  const envFile = path.join(root, "agent", ".env");
  const m = existsSync(envFile) ? readFileSync(envFile, "utf8").match(/^\s*AGENT_PORT\s*=\s*"?(\d+)"?/m) : null;
  return m ? Number(m[1]) : 8080;
}

/** True when something accepts connections on the port. */
function portTaken(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
    s.setTimeout(1000, () => (s.destroy(), resolve(false)));
  });
}

function holderOf(port) {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

const port = agentPort();
if (await portTaken(port)) {
  const pids = holderOf(port);
  console.error(`[dev] Port ${port} (the agent's) is already in use${pids.length ? ` by pid ${pids.join(", ")}` : ""}.`);
  console.error(`[dev] Probably an agent left over from an earlier run. Stop it${pids.length ? ` (kill ${pids.join(" ")})` : ""} and run pnpm dev again.`);
  process.exit(1);
}

const agentLog = createWriteStream(path.join(root, "agent", ".dev.log"), { flags: "a" });
agentLog.write(`\n==== pnpm dev started ${new Date().toISOString()} (runner pid ${process.pid}) ====\n`);

const children = new Map();
let stopping = false;

function start(name, filter, logFile) {
  const child = spawn("pnpm", ["--filter", filter, "dev"], {
    cwd: root,
    detached: true, // its own process group, so the whole pnpm → tsx/next → node tree can be stopped
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1", SHADE_DEV_PARENT_PID: String(process.pid) },
  });
  const prefix = `[${name}] `;
  for (const stream of [child.stdout, child.stderr]) {
    let buf = "";
    stream.on("data", (chunk) => {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        (stream === child.stderr ? process.stderr : process.stdout).write(prefix + line + "\n");
        logFile?.write(line + "\n");
      }
    });
  }
  child.on("exit", (code, signal) => {
    children.delete(name);
    if (stopping) return;
    console.error(`[dev] ${name} exited (${signal ?? `code ${code}`}); stopping the rest so nothing is left running.`);
    void stopAll(code ?? 1);
  });
  children.set(name, child);
}

function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

async function stopAll(exitCode) {
  if (stopping) return;
  stopping = true;
  for (const c of children.values()) killGroup(c, "SIGTERM");
  const deadline = Date.now() + 5000;
  while (children.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  for (const c of children.values()) killGroup(c, "SIGKILL");
  agentLog.end();
  process.exit(exitCode);
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => void stopAll(0));

start("app", "./app");
start("agent", "./agent", agentLog);
console.log(`[dev] web on :3000, agent health on :${port}; agent log: agent/.dev.log (Ctrl-C stops both)`);
