// Replaces the provider key with a placeholder in every file of a result directory. The agent holds
// the key in its environment, and nothing stops it printing `env` into its own transcript.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const secret = process.env.EVAL_SCRUB ?? '';
if (!dir || secret.length < 8) {
  process.exit(0);
}
let hits = 0;
for (const name of fs.readdirSync(dir)) {
  const file = path.join(dir, name);
  if (!fs.statSync(file).isFile()) continue;
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes(secret)) {
    fs.writeFileSync(file, text.split(secret).join('[provider-key-removed]'));
    hits += 1;
  }
}
if (hits > 0) {
  console.error(`[cold-start] removed the provider key from ${hits} result file(s)`);
}
