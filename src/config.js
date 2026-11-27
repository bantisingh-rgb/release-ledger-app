'use strict';

const fs = require('fs');
const path = require('path');
const { HttpError } = require('./schema');
const { JsonStore } = require('./stores/jsonStore');
const { PgStore } = require('./stores/pgStore');

const ROOT = path.resolve(__dirname, '..');
// Holds the chosen storage (and the PostgreSQL password), so it is git-ignored and owner-only.
const CONFIG_FILE = path.join(ROOT, 'config.json');
const DEFAULT_JSON = 'data/ledger.json';
// Must match docker-compose.yml.
const DOCKER_PG = { host: '127.0.0.1', port: 5433, database: 'ledger', user: 'ledger', password: 'ledger', ssl: false };

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`config.json is unreadable: ${e.message}`);
  }
}

async function saveConfig(cfg) {
  await fs.promises.writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

// Validates the setup form body and turns it into a config object.
function buildConfig(body) {
  const type = body?.type;
  if (type === 'json') {
    const p = String(body.path ?? '').trim() || DEFAULT_JSON;
    if (!/\.json$/i.test(p)) throw new HttpError(400, 'Check the highlighted fields', { path: 'Must end with .json' });
    return { type, path: p };
  }
  if (type === 'docker') return { type, pg: { ...DOCKER_PG } };
  if (type === 'postgres') {
    const pg = body.pg && typeof body.pg === 'object' ? body.pg : {};
    const s = k => String(pg[k] ?? '').trim();
    const port = Number(s('port') || 5432);
    const errors = {};
    for (const k of ['host', 'database', 'user']) if (!s(k)) errors[k] = 'Required';
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'Must be 1-65535';
    if (Object.keys(errors).length) throw new HttpError(400, 'Check the highlighted fields', errors);
    return {
      type,
      pg: { host: s('host'), port, database: s('database'), user: s('user'), password: String(pg.password ?? ''), ssl: !!pg.ssl },
    };
  }
  throw new HttpError(400, 'Choose json, docker or postgres');
}

function createStore(cfg) {
  if (cfg?.type === 'json') return new JsonStore(path.resolve(ROOT, cfg.path));
  if (cfg?.type === 'postgres' || cfg?.type === 'docker') return new PgStore(cfg.pg, cfg.type);
  throw new Error(`Unknown storage type in config.json: ${cfg?.type}`);
}

module.exports = { ROOT, CONFIG_FILE, DEFAULT_JSON, DOCKER_PG, loadConfig, saveConfig, buildConfig, createStore };
