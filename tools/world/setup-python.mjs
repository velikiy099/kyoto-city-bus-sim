#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveRoot, run } from "./lib.mjs";

const PYTHON_VERSION = "3.15";
const venv = resolveRoot(".venv-world");
const python = process.platform === "win32"
  ? path.join(venv, "Scripts", "python.exe")
  : path.join(venv, "bin", "python3");
const requirements = resolveRoot("tools/world/requirements.txt");

function hasCommand(command) {
  const probe = process.platform === "win32" ? "where" : "sh";
  const args = process.platform === "win32" ? [command] : ["-c", `command -v ${command}`];
  return spawnSync(probe, args, { encoding: "utf8" }).status === 0;
}

// Default: create the venv and install dependencies with uv (no pip inside the
// venv). requirements.txt stays the single dependency definition so the pip
// fallback path below installs from the exact same file.
if (!fs.existsSync(python)) {
  if (hasCommand("uv")) {
    console.log("Creating .venv-world with uv...");
    run("uv", ["venv", venv, "--python", PYTHON_VERSION]);
  } else {
    console.log("uv not found; falling back to python3 -m venv...");
    run("python3", ["-m", "venv", venv]);
  }
}
console.log("Installing world-build Python dependencies...");
if (hasCommand("uv")) {
  run("uv", ["pip", "install", "-p", python, "-r", requirements]);
} else {
  run(python, ["-m", "pip", "install", "--disable-pip-version-check", "-r", requirements]);
}
console.log(`Python environment ready: ${python}`);