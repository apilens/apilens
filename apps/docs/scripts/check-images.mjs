// Every screenshot in the docs has a light and a dark picture (ThemeImage in components/mdx.tsx):
// fails when a page uses a plain Markdown image from /images/, or a ThemeImage whose
// `<name>.png` or `<name>-dark.png` is missing from public/.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const problems = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.mdx?$/.test(name)) check(path);
  }
}

function check(file) {
  const text = readFileSync(file, "utf8");
  const where = file.slice(root.length);
  for (const m of text.matchAll(/!\[[^\]]*\]\((\/images\/[^)]+)\)/g)) {
    problems.push(`${where}: ${m[1]} is one picture; use <ThemeImage src="${m[1]}" alt="…" /> with a -dark.png beside it`);
  }
  for (const m of text.matchAll(/<ThemeImage\s+src="([^"]+)"/g)) {
    const light = m[1];
    const dark = light.replace(/\.png$/, "-dark.png");
    for (const p of [light, dark]) if (!existsSync(join(root, "public", p))) problems.push(`${where}: ${p} is missing`);
  }
}

walk(join(root, "content"));
if (problems.length) {
  console.error(`Screenshots need a light and a dark picture:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
