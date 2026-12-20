// Prepares a LibreChat checkout to talk to wms-mini.
// Usage: node librechat/setup.mjs [path-to-LibreChat]   (default: ../LibreChat next to wms-mini)
// - copies librechat.yaml and docker-compose.override.yaml (with the path to this wms-mini filled in)
// - creates .env from .env.example with fresh random secrets; an existing .env only gets missing wms-mini keys
// API keys stay "user_provided": each user enters their own key in the LibreChat UI, so no key lives in any file.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Chat footer: links to the chat guide and the warehouse screens (markdown; | separates footer parts).
const FOOTER = '"[Hướng dẫn](http://localhost:3333/guide) | [Màn hình kho](http://localhost:3333)"';
const here = dirname(fileURLToPath(import.meta.url));
const target = resolve(process.argv[2] ?? join(here, '..', '..', 'LibreChat'));

if (!existsSync(join(target, 'docker-compose.yml'))) {
  console.error(`Not a LibreChat checkout: ${target}`);
  process.exit(1);
}

copyFileSync(join(here, 'librechat.yaml'), join(target, 'librechat.yaml'));
const wmsMiniDir = relative(target, join(here, '..')).replaceAll('\\', '/');
const override = readFileSync(join(here, 'docker-compose.override.yaml'), 'utf8').replace('__WMS_MINI_DIR__', wmsMiniDir);
writeFileSync(join(target, 'docker-compose.override.yaml'), override);
console.log(`copied librechat.yaml and docker-compose.override.yaml (wms-mini build path: ${wmsMiniDir})`);

const envPath = join(target, '.env');
// Added to an existing .env when missing; a new .env gets them through envFromExample.
const WMS_ENV = () => ({ WMS_DB_PASSWORD: hex(24), CUSTOM_FOOTER: FOOTER });
if (existsSync(envPath)) {
  const env = readFileSync(envPath, 'utf8');
  const missing = Object.entries(WMS_ENV()).filter(([key]) => !new RegExp(`^${key}=`, 'm').test(env));
  if (missing.length === 0) console.log('.env already exists: left untouched (delete it to regenerate secrets).');
  else {
    writeFileSync(envPath, `${env.trimEnd()}\n\n# wms-mini\n${missing.map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
    console.log(`.env already exists: added ${missing.map(([k]) => k).join(', ')}.`);
  }
} else {
  writeFileSync(envPath, envFromExample(readFileSync(join(target, '.env.example'), 'utf8')));
  console.log('created .env with new secrets');
}
console.log(`\nNext: cd "${target}" && docker compose up -d --build`);
console.log('  chat: http://localhost:3080   warehouse: http://localhost:3333');
console.log('  first token: docker compose exec wms-mini yarn cli token create <user> STOREKEEPER');

function envFromExample(example) {
  const values = {
    CREDS_KEY: hex(32),
    CREDS_IV: hex(16),
    JWT_SECRET: hex(32),
    JWT_REFRESH_SECRET: hex(32),
    MEILI_MASTER_KEY: hex(16),
    ADMIN_PANEL_SESSION_SECRET: hex(32),
    ANTHROPIC_API_KEY: 'user_provided',
    OPENAI_API_KEY: 'user_provided',
    GOOGLE_KEY: 'user_provided',
    ANTHROPIC_MODELS: 'claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5',
    MCP_SANDBOX_FRAME_ANCESTORS: 'http://localhost:3080',
    ...WMS_ENV(),
    UID: '0',
    GID: '0',
  };
  let env = example;
  for (const [key, value] of Object.entries(values)) {
    const line = new RegExp(`^#? ?${key}=.*$`, 'm');
    env = line.test(env) ? env.replace(line, `${key}=${value}`) : `${env}\n${key}=${value}\n`;
  }
  return env;
}

function hex(bytes) {
  return randomBytes(bytes).toString('hex');
}
