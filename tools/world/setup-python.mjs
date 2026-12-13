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

// The world-build Python environment is managed end to end by uv; pip is not
// part of the toolchain. requirements.txt stays the dependency definition
// consumed by `uv pip install -r`.
if (!hasCommand("uv")) {
  throw new Error("Required command is not available: uv (see https://docs.astral.sh/uv/)");
}
if (!fs.existsSync(python)) {
  console.log("Creating .venv-world with uv...");
  run("uv", ["venv", venv, "--python", PYTHON_VERSION]);
}
console.log("Installing world-build Python dependencies...");
run("uv", ["pip", "install", "-p", python, "-r", requirements]);
console.log(`Python environment ready: ${python}`);