import { parseArgs } from "node:util";
import { generateKey } from "../gateway/auth.ts";

const { values } = parseArgs({
  options: {
    id: { type: "string" },
    /** Print one JSON object, for scripts. */
    json: { type: "boolean", default: false },
  },
});
if (!values.id) {
  console.error("usage: node src/bin/keygen.ts --id <name for this key> [--json]");
  process.exit(2);
}

const { key, sha256 } = generateKey();
const entry = { id: values.id, sha256 };
if (values.json) {
  console.log(JSON.stringify({ key, entry }));
} else {
  console.log(`key (shown only now; give it to the client): ${key}`);
  console.log(`add to "keys" in the config:                  ${JSON.stringify(entry)}`);
}
