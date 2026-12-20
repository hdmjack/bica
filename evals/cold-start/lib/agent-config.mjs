// Builds the opencode configuration the agent runs with inside the laptop container, and finds the
// credential for the model's provider without ever writing it to disk.
//
//   node agent-config.mjs <provider/model> <config-out.json>
//
// Prints two lines: the name of the environment variable that carries the key, and the key. Both
// are empty when the provider needs none. run.sh reads them straight into variables.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [model, outPath] = process.argv.slice(2);
if (!model || !model.includes('/') || !outPath) {
  console.error('usage: agent-config.mjs <provider/model> <config-out.json>');
  process.exit(64);
}
const provider = model.slice(0, model.indexOf('/'));

const config = {
  $schema: 'https://opencode.ai/config.json',
  share: 'disabled',
  autoupdate: false,
  // The container is the sandbox; a prompt nobody is there to answer would only stall the run.
  permission: { edit: 'allow', bash: 'allow', webfetch: 'allow' },
};

// A provider you defined yourself in your own opencode config (a custom endpoint, say) is carried
// over, with its key swapped for a reference to the environment.
const hostConfigPath =
  process.env.OPENCODE_CONFIG_SOURCE ??
  path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
let custom;
try {
  custom = JSON.parse(fs.readFileSync(hostConfigPath, 'utf8')).provider?.[provider];
} catch {
  custom = undefined;
}

// Providers opencode knows by itself read their key from these.
const BUILTIN_ENV = {
  openai: ['OPENAI_API_KEY'],
  google: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  alibaba: ['DASHSCOPE_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  xai: ['XAI_API_KEY'],
  opencode: ['OPENCODE_API_KEY'],
};

let envName = '';
let key = '';

if (custom !== undefined) {
  const block = structuredClone(custom);
  const literal = block.options?.apiKey;
  if (typeof literal === 'string' && !literal.startsWith('{')) {
    envName = 'EVAL_PROVIDER_API_KEY';
    key = process.env[envName] ?? literal;
    block.options.apiKey = `{env:${envName}}`;
  }
  config.provider = { [provider]: block };
} else {
  const found = (BUILTIN_ENV[provider] ?? []).find((n) => (process.env[n] ?? '') !== '');
  if (found !== undefined) {
    envName = found;
    key = process.env[found];
  } else if (provider !== 'opencode') {
    console.error(
      `No credentials for provider "${provider}". Either define it in ${hostConfigPath}, or set ` +
        `${(BUILTIN_ENV[provider] ?? ['its API key variable']).join(' or ')} before running.`,
    );
    process.exit(78);
  }
}

fs.writeFileSync(outPath, `${JSON.stringify(config, null, 2)}\n`);
process.stdout.write(`${envName}\n${key}\n`);
