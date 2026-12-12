#!/usr/bin/env node
import { runCli } from "./cli/sourcemaps.js";

void runCli(process.argv.slice(2), process.env, (m) => console.log(m)).then((code) => {
  process.exitCode = code;
});
