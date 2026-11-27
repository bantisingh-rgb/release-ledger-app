'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { randomUUID } = require('crypto');
const { SCHEMA, COLLECTIONS, HttpError } = require('../schema');

// Copy out so callers can never mutate the in-memory data, and hide the soft-delete flag.
const clean = row => {
  const copy = JSON.parse(JSON.stringify(row));
  delete copy.is_deleted;
  return copy;
};

// All data lives in memory and is written to one JSON file after every change.
// Writes are queued and atomic (temp file + rename), so a crash never leaves half a file.
class JsonStore {
  constructor(file) {
    this.file = file;
    this.data = null;
    this.queue = Promise.resolve();
  }

  describe() {
    return { type: 'json', path: this.file };
  }

  async init() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    let data = {};
    try {
      data = JSON.parse(await fsp.readFile(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`Cannot read ${this.file}: ${e.message}`);
    }
    for (const c of COLLECTIONS) if (!Array.isArray(data[c])) data[c] = [];
    this.data = data;
    await this._save();
  }

  _save() {
    const json = JSON.stringify(this.data, null, 2);
    const tmp = `${this.file}.tmp`;
    const p = this.queue.then(async () => {
      await fsp.writeFile(tmp, json, 'utf8');
      await fsp.rename(tmp, this.file);
    });
    this.queue = p.catch(() => {});
    return p;
  }

  _find(c, id) {
    return this.data[c].find(r => r.id === id && !r.is_deleted) || null;
  }

  _live(c) {
    return this.data[c].filter(r => !r.is_deleted);
  }

  async list(c, parentId) {
    const key = SCHEMA[c].parent?.key;
    return this._live(c).filter(r => !parentId || !key || r[key] === parentId).map(clean);
  }

  async get(c, id) {
    const r = this._find(c, id);
    return r ? clean(r) : null;
  }

  async create(c, value, parentId) {
    const parent = SCHEMA[c].parent;
    const row = { id: randomUUID() };
    if (parent) {
      if (!this._find(parent.coll, parentId)) throw new HttpError(404, `${SCHEMA[parent.coll].label} not found`);
      row[parent.key] = parentId;
    }
    Object.assign(row, value, { is_deleted: false, created_at: new Date().toISOString(), updated_at: null });
    this.data[c].push(row);
    await this._save();
    return clean(row);
  }

  async update(c, id, value) {
    const r = this._find(c, id);
    if (!r) return null;
    Object.assign(r, value, { updated_at: new Date().toISOString() });
    await this._save();
    return clean(r);
  }

  // Soft delete, cascading to children (item -> branches -> commits/merges).
  async remove(c, id) {
    const r = this._find(c, id);
    if (!r) return false;
    const now = new Date().toISOString();
    const cascade = (coll, ids) => {
      for (const child of SCHEMA[coll].children) {
        const key = SCHEMA[child].parent.key;
        const hit = this.data[child].filter(x => !x.is_deleted && ids.has(x[key]));
        for (const x of hit) { x.is_deleted = true; x.updated_at = now; }
        if (hit.length) cascade(child, new Set(hit.map(x => x.id)));
      }
    };
    r.is_deleted = true;
    r.updated_at = now;
    cascade(c, new Set([id]));
    await this._save();
    return true;
  }

  // Import: soft-delete everything live, then add the given rows (ids already assigned).
  async replaceAll(flat) {
    const now = new Date().toISOString();
    for (const c of COLLECTIONS) {
      if (SCHEMA[c].keep) continue;
      for (const r of this.data[c]) if (!r.is_deleted) { r.is_deleted = true; r.updated_at = now; }
      for (const r of flat[c] || []) this.data[c].push({ ...r, is_deleted: false, updated_at: null });
    }
    await this._save();
  }

  async exportAll() {
    const out = {};
    for (const c of COLLECTIONS) out[c] = this._live(c).map(clean);
    return out;
  }

  async close() {
    await this.queue;
  }
}

module.exports = { JsonStore };
