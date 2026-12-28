// Checks the data type registry and the test fixtures against Google's definition of the Health API.
// Usage: node scripts/check-schema.mjs [discovery.json]
import { readFile } from "node:fs/promises";
import { camelName, DATA_TYPES } from "../dist/types.js";
import * as fixtures from "../test/fixtures.mjs";

const DISCOVERY = "https://health.googleapis.com/$discovery/rest?version=v4";
const { schemas } = process.argv[2]
  ? JSON.parse(await readFile(process.argv[2], "utf8"))
  : await (await fetch(DISCOVERY)).json();

const problems = [];
const TYPE_OF = { integer: "number", number: "number", string: "string", boolean: "boolean" };

function check(value, schema, path) {
  if (schema.$ref) schema = { type: "object", properties: schemas[schema.$ref].properties };
  if (schema.type === "array") {
    if (!Array.isArray(value)) return problems.push(`${path} must be a list`);
    return value.forEach((item, i) => check(item, schema.items, `${path}[${i}]`));
  }
  if (schema.type === "object") {
    for (const [key, child] of Object.entries(value)) {
      const property = schema.properties?.[key];
      if (property) check(child, property, `${path}.${key}`);
      else problems.push(`${path}.${key} does not exist`);
    }
    return;
  }
  if (schema.format === "double" && ["NaN", "Infinity", "-Infinity"].includes(value)) return;
  if (typeof value !== TYPE_OF[schema.type]) problems.push(`${path} must be a ${schema.type}`);
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${path} has no value ${value}`);
}

const field = (schema, name) => schemas[schema].properties[camelName(name)];

for (const [name, type] of Object.entries(DATA_TYPES)) {
  const record = { reconcile: "ReconciledDataPoint", list: "DataPoint" }[type.records];
  if (record && !field(record, name)) problems.push(`${record} has no ${name}`);
  if (type.rollup !== "none")
    for (const schema of ["DailyRollupDataPoint", "RollupDataPoint"])
      if (!field(schema, name)) problems.push(`${schema} has no ${name}`);
}
for (const [name, values] of Object.entries(fixtures.records)) check(values, { type: "array", items: field("DataPoint", name) }, name);
for (const [name, days] of Object.entries(fixtures.daily))
  for (const [day, value] of Object.entries(days)) check(value, field("DailyRollupDataPoint", name), `${name} on ${day}`);
check(fixtures.profile, { $ref: "Profile" }, "profile");
check(fixtures.settings, { $ref: "Settings" }, "settings");
check(fixtures.identity, { $ref: "Identity" }, "identity");
check(fixtures.devices, { type: "array", items: { $ref: "PairedDevice" } }, "devices");

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`${Object.keys(DATA_TYPES).length} data types and all fixtures match the Google Health API.`);
