'use strict';

const { Pool } = require('pg');
const { randomUUID } = require('crypto');
const { SCHEMA, COLLECTIONS, HttpError } = require('../schema');

// Tables are prefixed so the app can safely share a database with other things.
// Table and column names only ever come from SCHEMA (a fixed whitelist), never from user input;
// all values go through $n parameters.
const table = c => `ledger_${c}`;
const sqlType = f => (f.type === 'int' ? 'INTEGER' : f.type === 'list' ? "TEXT[] NOT NULL DEFAULT '{}'" : 'TEXT');
// ponytail: lists return at most this many rows; enough for a ledger, add paging if it ever grows past it.
const MAX_ROWS = 5000;

const clean = row => {
  const { is_deleted, ...rest } = row;
  return rest;
};

async function insert(q, c, row) {
  const cols = Object.keys(row);
  const params = cols.map((_, i) => `$${i + 1}`);
  const { rows } = await q.query(
    `INSERT INTO ${table(c)} (${cols.join(', ')}) VALUES (${params.join(', ')}) RETURNING *`,
    cols.map(k => row[k]),
  );
  return rows[0];
}

async function cascade(q, c, ids) {
  for (const child of SCHEMA[c].children) {
    const key = SCHEMA[child].parent.key;
    const r = await q.query(
      `UPDATE ${table(child)} SET is_deleted = TRUE, updated_at = NOW()
       WHERE ${key} = ANY($1::uuid[]) AND is_deleted = FALSE RETURNING id`,
      [ids],
    );
    if (r.rowCount) await cascade(q, child, r.rows.map(x => x.id));
  }
}

class PgStore {
  // label: "postgres" or "docker" (same engine, only the setup differs).
  constructor(pg, label) {
    this.pg = pg;
    this.label = label;
    this.pool = null;
  }

  describe() {
    const { host, port, database, user, ssl } = this.pg;
    return { type: this.label, host, port, database, user, ssl: !!ssl };
  }

  async init() {
    const { host, port, database, user, password, ssl } = this.pg;
    this.pool = new Pool({
      host, port: Number(port), database, user, password,
      ssl: ssl ? { rejectUnauthorized: true } : false,
      max: 5, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000,
    });
    this.pool.on('error', err => console.error('[pg] idle client error:', err.message));
    try {
      await this._tx(async q => {
        for (const c of COLLECTIONS) {
          const def = SCHEMA[c];
          const t = table(c);
          const parentCol = def.parent ? `, ${def.parent.key} UUID NOT NULL REFERENCES ${table(def.parent.coll)}(id)` : '';
          await q.query(`CREATE TABLE IF NOT EXISTS ${t} (
            id UUID PRIMARY KEY${parentCol},
            is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ)`);
          // Adds columns introduced by later versions of SCHEMA to existing tables.
          for (const f of def.fields) await q.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${f.name} ${sqlType(f)}`);
          if (def.parent) {
            await q.query(`CREATE INDEX IF NOT EXISTS ix_${t}_${def.parent.key} ON ${t} (${def.parent.key}) WHERE is_deleted = FALSE`);
          }
        }
      });
    } catch (e) {
      await this.close();
      throw e;
    }
  }

  async _tx(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async list(c, parentId) {
    const key = SCHEMA[c].parent?.key;
    const params = [];
    let where = 'is_deleted = FALSE';
    if (parentId && key) {
      params.push(parentId);
      where += ` AND ${key} = $1`;
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM ${table(c)} WHERE ${where} ORDER BY created_at, id LIMIT ${MAX_ROWS}`, params);
    return rows.map(clean);
  }

  async get(c, id) {
    const { rows } = await this.pool.query(`SELECT * FROM ${table(c)} WHERE id = $1 AND is_deleted = FALSE`, [id]);
    return rows[0] ? clean(rows[0]) : null;
  }

  async create(c, value, parentId) {
    const def = SCHEMA[c];
    const row = { id: randomUUID(), ...value };
    if (def.parent) {
      const p = await this.pool.query(
        `SELECT 1 FROM ${table(def.parent.coll)} WHERE id = $1 AND is_deleted = FALSE`, [parentId]);
      if (!p.rowCount) throw new HttpError(404, `${SCHEMA[def.parent.coll].label} not found`);
      row[def.parent.key] = parentId;
    }
    return clean(await insert(this.pool, c, row));
  }

  async update(c, id, value) {
    const cols = Object.keys(value);
    if (!cols.length) return this.get(c, id);
    const sets = cols.map((k, i) => `${k} = $${i + 2}`);
    const { rows } = await this.pool.query(
      `UPDATE ${table(c)} SET ${sets.join(', ')}, updated_at = NOW()
       WHERE id = $1 AND is_deleted = FALSE RETURNING *`,
      [id, ...cols.map(k => value[k])],
    );
    return rows[0] ? clean(rows[0]) : null;
  }

  // Soft delete in one transaction, cascading to children.
  async remove(c, id) {
    return this._tx(async q => {
      const r = await q.query(
        `UPDATE ${table(c)} SET is_deleted = TRUE, updated_at = NOW()
         WHERE id = $1 AND is_deleted = FALSE RETURNING id`, [id]);
      if (!r.rowCount) return false;
      await cascade(q, c, [id]);
      return true;
    });
  }

  // Import: soft-delete everything live, then insert the given rows (ids already assigned). All or nothing.
  async replaceAll(flat) {
    await this._tx(async q => {
      const data = COLLECTIONS.filter(c => !SCHEMA[c].keep);
      for (const c of [...data].reverse()) {
        await q.query(`UPDATE ${table(c)} SET is_deleted = TRUE, updated_at = NOW() WHERE is_deleted = FALSE`);
      }
      for (const c of data) for (const row of flat[c] || []) await insert(q, c, row);
    });
  }

  async exportAll() {
    const out = {};
    for (const c of COLLECTIONS) {
      const { rows } = await this.pool.query(`SELECT * FROM ${table(c)} WHERE is_deleted = FALSE ORDER BY created_at, id`);
      out[c] = rows.map(clean);
    }
    return out;
  }

  async close() {
    if (this.pool) {
      const p = this.pool;
      this.pool = null;
      await p.end();
    }
  }
}

module.exports = { PgStore };
