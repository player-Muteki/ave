import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { tsImport } from "tsx/esm/api";
const contracts = await tsImport("../src/index.ts", import.meta.url);

// Reuse a definition when multiple methods share the same Zod object.
// Binary bodies are part of the record framing, never a JSON field.
const registry = z.registry();
const uri = id => "urn:ave:v2:" + id;
function reference(id, schema) {
  if (!registry.has(schema)) registry.add(schema, { id });
  return uri(registry.get(schema).id);
}
// Only the definitions version 2 uses belong in this bundle. A native
// definition would otherwise be published to a client that can never call it,
// and the two protocols would stop being separable by looking at the bundle.
const NATIVE_DEFINITION = /^Native/;
for (const [name, schema] of Object.entries(contracts)) {
  if (name.endsWith("Schema") && schema instanceof z.ZodType && !NATIVE_DEFINITION.test(name))
    reference(name.slice(0, -"Schema".length), schema);
}

const methods = {};
for (const [name, spec] of Object.entries(contracts.operations)) {
  methods[name] = {
    roles: ["viewer", "operator", "owner"].filter(r => contracts.permitted(r, name)),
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
const dest = new URL("../src/v2.schema.json", import.meta.url);
if (process.argv.length === 3 && process.argv[2] === "--write") await writeFile(dest, generated);
else if (process.argv.length > 2 || (await readFile(dest, "utf8")) !== generated)
  throw new Error("Schema bundle is stale or invalid option. Run npm run generate:schema.");
console.log(Object.keys(schemas).length + " v2 definitions · " + Object.keys(methods).length + " methods");
