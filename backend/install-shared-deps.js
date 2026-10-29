import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, lstatSync, symlinkSync, unlinkSync } from "node:fs";
import { resolve, dirname, basename, isAbsolute, join } from "node:path";
import { execFileSync } from "node:child_process";

const [appArg, root] = process.argv.slice(2);
if (!root || !isAbsolute(root) || basename(root) !== "node_modules")
  throw new Error("NODE_MODULES_ROOT must be an absolute node_modules path");
const app = resolve(appArg), link = join(app, "node_modules"), prefix = dirname(root);
let existingLink;
try { existingLink = lstatSync(link); } catch (error) { if (error.code !== "ENOENT") throw error; }
if (existingLink && !existingLink.isSymbolicLink())
  throw new Error("Move the existing backend/node_modules directory to shared storage first");
const manifestPath = join(prefix, "package.json");
const previous = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
const manifest = previous ? JSON.parse(previous) : { name: "shared-server-dependencies", private: true };
const dependencies = { ...manifest.dependencies };
const installed = {};
if (existsSync(root)) {
  for (const entry of readdirSync(root).filter((name) => !name.startsWith("."))) {
    const names = entry.startsWith("@")
      ? readdirSync(join(root, entry)).map((name) => `${entry}/${name}`)
      : [entry];
    for (const name of names) {
      const path = join(root, name, "package.json");
      if (!existsSync(path)) continue;
      const pkg = JSON.parse(readFileSync(path, "utf8"));
      if (pkg.version) {
        installed[name] = pkg.version;
        dependencies[name] ??= pkg.version;
      }
    }
  }
}
const wanted = JSON.parse(readFileSync(join(app, "package.json"), "utf8")).dependencies ?? {};
for (const [name, version] of Object.entries(wanted)) {
  if ((dependencies[name] && dependencies[name] !== version) ||
      (installed[name] && installed[name] !== version))
    throw new Error(`Shared dependency conflict: ${name}; align the site and shared versions first`);
  dependencies[name] = version;
}
mkdirSync(prefix, { recursive: true });
writeFileSync(manifestPath, JSON.stringify({ ...manifest, dependencies }, null, 2) + "\n");
try {
  execFileSync("npm", ["install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund"], { stdio: "inherit" });
} catch (error) {
  if (previous === null) unlinkSync(manifestPath);
  else writeFileSync(manifestPath, previous);
  process.exitCode = 1;
  throw error;
}
if (existingLink) unlinkSync(link);
symlinkSync(root, link, "dir");
