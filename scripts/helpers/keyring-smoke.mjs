// Started only by check_keyring.py. Test no real profiles, accounts or network providers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { AsyncEntry } from "@napi-rs/keyring";
import { sha256Bytes, sha256Json } from "@ave/cas";
import { KeyringStore, PiModels } from "../../services/daemon/dist/pi/models.js";
import { CredentialEntry } from "../../services/daemon/dist/credential-entry.js";

const home = process.env.HOME;
const root = process.env.AVE_HOME;
assert.ok(home?.includes("ave-vault-") && root === join(home, "studio") && process.env.DBUS_SESSION_BUS_ADDRESS);
const config = join(home, "worker.json");
const spec = { id: "asr", label: "ASR", revision: "1", tasks: ["transcribe"], endpoint: "https://media.invalid/asr" };
await writeFile(config, JSON.stringify([spec]));
const samples = Array.from({ length: 4 }, () => randomUUID());
function check(data) {
  for (const sample of samples) assert.ok(!data.includes(sample), "Credential leaked from system keyring");
}
function cli(command, provider, input = "") {
  const result = spawnSync(process.execPath, ["services/daemon/dist/cli.js", command, provider], {
    input, encoding: "utf8", timeout: 20000, env: { ...process.env, AVE_CLOUD_WORKERS: config },
  });
  check(result.stdout + result.stderr);
  assert.equal(result.status, 0, command + " failed");
}

const service = { linux: { store: "secret-service" } };
const credentials = new AsyncEntry("AVE.Pi", sha256Bytes(Buffer.from(root)).slice(0, 24), service);
const worker = new AsyncEntry("AVE.Worker", sha256Json([root, spec.id, spec.endpoint]), service);
assert.ok(!await credentials.getPassword() && !await worker.getPassword());
cli("key", "openai", samples[0]);
assert.ok((await credentials.getPassword())?.includes(samples[0]));
cli("key", "google", samples[1]);
const catalog = await new PiModels(root).catalog();
check(JSON.stringify(catalog));
assert.ok(catalog.models.some(m => m.provider === "openai"));
assert.ok(catalog.models.some(m => m.provider === "google"));
assert.ok((await new KeyringStore(root).read("openai"))?.key === samples[0]);
assert.ok(!(await new KeyringStore(root + "-other").read("openai")));
cli("worker-key", spec.id, samples[2]);
assert.ok(await worker.getPassword() === samples[2]);
const long = samples[2].repeat(180);
cli("worker-key", spec.id, long);
check(await worker.getPassword());
assert.ok(await new CredentialEntry("AVE.Worker", sha256Json([root, spec.id, spec.endpoint])).getPassword() === long);
cli("key", "openai", long);
check(await credentials.getPassword());
assert.ok((await new KeyringStore(root).read("openai"))?.key === long);
assert.ok((await new KeyringStore(root).read("google"))?.key === samples[1]);
check(JSON.stringify(await new PiModels(root).catalog()));
cli("worker-forget", spec.id);
assert.ok(!await worker.getPassword());
cli("key-forget", "openai");
assert.ok(!await new KeyringStore(root).read("openai"));
assert.ok((await new KeyringStore(root).read("google"))?.key === samples[1]);
cli("key", "google", samples[3]);
assert.ok((await new KeyringStore(root).read("google"))?.key === samples[3]);
cli("key-forget", "google");
assert.ok(!await credentials.getPassword());
cli("key-forget", "google");
for (const file of await readdir(root, { recursive: true, withFileTypes: true })) {
  if (file.isFile()) check(await readFile(join(file.parentPath, file.name)));
}
console.log("Secret Service persistence, root isolation, large credentials, replacement, redaction and removal verified.");
