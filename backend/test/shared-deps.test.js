import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readlink, lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("../install-shared-deps.sh", import.meta.url));

test("shared installation keeps other sites intact and refuses a real local directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "arrowmatch-shared-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "site backend"), shared = join(root, "node_modules"), bin = join(root, "bin");
  await Promise.all([mkdir(app), mkdir(shared), mkdir(bin)]);
  await writeFile(join(shared, "other-site"), "preserve");
  await mkdir(join(shared, "existing-package"));
  await writeFile(join(shared, "existing-package/package.json"), '{"name":"existing-package","version":"1.2.3"}');
  await writeFile(join(app, "package.json"), '{"private":true}\n');
  await writeFile(join(app, "package-lock.json"), '{"lockfileVersion":3}\n');
  await writeFile(join(bin, "npm"), '#!/bin/bash\nset -eu\n[[ "$*" == "install --prefix "* ]]\nmkdir -p "$3/node_modules"\nprintf installed > "$3/node_modules/marker"\n', { mode: 0o755 });
  const env = { ...process.env, APP_DIR: app, NODE_MODULES_ROOT: shared, PATH: `${bin}:${process.env.PATH}` };
  const run = () => spawnSync("bash", [installer], { env, encoding: "utf8" });
  assert.equal(run().status, 0);
  assert.equal(await readlink(join(app, "node_modules")), shared);
  assert.equal(await readFile(join(app, "node_modules/marker"), "utf8"), "installed");
  assert.equal(await readFile(join(shared, "other-site"), "utf8"), "preserve");
  assert.equal(JSON.parse(await readFile(join(root, "package.json"), "utf8")).dependencies["existing-package"], "1.2.3");
  assert.equal(run().status, 0);
  const sharedManifest = await readFile(join(root, "package.json"), "utf8");
  await writeFile(join(app, "package.json"), '{"dependencies":{"existing-package":"2.0.0"}}');
  assert.notEqual(run().status, 0);
  assert.equal(await readFile(join(root, "package.json"), "utf8"), sharedManifest);
  await writeFile(join(app, "package.json"), '{"private":true}');
  await rm(join(app, "node_modules"));
  await mkdir(join(app, "node_modules"));
  await writeFile(join(app, "node_modules/keep"), "local");
  assert.notEqual(run().status, 0);
  assert.equal((await lstat(join(app, "node_modules"))).isDirectory(), true);
  assert.equal(await readFile(join(app, "node_modules/keep"), "utf8"), "local");
});

test("a failed shared install does not create a backend link", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "arrowmatch-shared-fail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "backend"), bin = join(root, "bin");
  await Promise.all([mkdir(app), mkdir(bin)]);
  for (const name of ["package.json", "package-lock.json"]) await writeFile(join(app, name), "{}");
  await writeFile(join(bin, "npm"), "#!/bin/bash\nexit 7\n", { mode: 0o755 });
  const result = spawnSync("bash", [installer], { env: { ...process.env, APP_DIR: app, NODE_MODULES_ROOT: join(root, "node_modules"), PATH: `${bin}:${process.env.PATH}` } });
  assert.notEqual(result.status, 0);
  await assert.rejects(lstat(join(app, "node_modules")), { code: "ENOENT" });
});
