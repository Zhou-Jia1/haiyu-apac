"use strict";
const fs = require("fs");
const path = require("path");
function resolvePython(root = path.resolve(__dirname, "../..")) {
  if (process.env.PYTHON_EXE) return process.env.PYTHON_EXE;
  const candidate = path.join(
    root,
    ".venv",
    process.platform === "win32" ? "Scripts" : "bin",
    process.platform === "win32" ? "python.exe" : "python",
  );
  return fs.existsSync(candidate) ? candidate : "python";
}
module.exports = { resolvePython };
