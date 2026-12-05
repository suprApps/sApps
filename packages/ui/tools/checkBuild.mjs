// TASK-UI-051: build the app and fail if the build warns about an import it could not resolve or a
// name a module does not export. Vite only warns on these, so a plain `vite build` stays green.
// Run with `pnpm -F @sapps/ui build:check`.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(join(root, "package.json"));
const vite = join(dirname(require.resolve("vite/package.json")), "bin", "vite.js");

const run = spawnSync(process.execPath, [vite, "build"], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", VITE_CONFIG_NATIVE_IGNORE_WARNING: "true" },
});
const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;

const UNRESOLVED = [
  /could not be resolved/i,
  /failed to resolve/i,
  /unresolved import/i,
  /is not exported by/i,
  /"[^"]+" is not exported/i,
  /treating it as an external dependency/i,
];

const hits = output.split(/\r?\n/).filter((line) => UNRESOLVED.some((re) => re.test(line)));
if (run.status !== 0) {
  process.stdout.write(output);
  console.error(`checkBuild: vite build failed (exit ${run.status}).`);
  process.exit(1);
}
if (hits.length > 0) {
  console.error("checkBuild: the build has unresolved imports:");
  for (const line of hits) console.error(`  ${line.trim()}`);
  process.exit(1);
}
console.log("checkBuild: build is clean (no unresolved imports).");
