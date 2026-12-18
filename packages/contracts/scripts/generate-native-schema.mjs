/**
 * Generate the protocol version 3 schema bundle.
 *
 * Version 2 keeps its own generator and its own bundle, so an existing client
 * is never handed a v3 definition. This writes a separate bundle for the
 * native methods.
 */
import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { tsImport } from "tsx/esm/api";
const contracts = await tsImport("../src/index.ts", import.meta.url);

const registry = z.registry();
const uri = id => "urn:ave:v3:" + id;
function reference(id, schema) {
  if (!registry.has(schema)) registry.add(schema, { id });
  return uri(registry.get(schema).id);
}

// Only the native definitions belong in this bundle. Importing the v2
// definitions here would let a v3 client see a v2 payload it never asked for.
for (const [name, schema] of Object.entries(contracts)) {
  if (name.startsWith("Native") && name.endsWith("Schema") && schema instanceof z.ZodType) {
    reference(name.slice(0, -"Schema".length), schema);
  }
}

const methods = {};
for (const [name, spec] of Object.entries(contracts.nativeOperations)) {
  methods[name] = {
    roles: ["viewer", "operator", "owner"].filter(r => contracts.nativePermitted(r, name)),
    input: reference(name + ".input", spec.input),
    output: reference(name + ".output", spec.output),
  };
}
const { schemas } = z.toJSONSchema(registry, { uri, target: "draft-2020-12", io: "input" });
const doc = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: uri("bundle"),
  "x-ave-methods": methods,
  $defs: schemas,
};
const generated = JSON.stringify(doc, null, 2) + "\n";
const dest = new URL("../src/v3.schema.json", import.meta.url);
if (process.argv.length === 3 && process.argv[2] === "--write") await writeFile(dest, generated);
else if (process.argv.length > 2 || (await readFile(dest, "utf8")) !== generated)
  throw new Error("v3 schema bundle is stale or invalid option. Run npm run generate:schema.");
console.log(Object.keys(schemas).length + " v3 definitions · " + Object.keys(methods).length + " methods");
