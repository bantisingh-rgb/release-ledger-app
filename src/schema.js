'use strict';

// Single source of truth for every collection: drives validation, the PostgreSQL tables
// (src/stores/pgStore.js) and the generated forms in the browser (GET /api/schema).

const VIA_SUGGEST = ['merge', 'squash', 'rebase', 'fast-forward', 'cherry-pick', 'direct-push'];

// Values below are passed to git as arguments, so they must not look like options or ranges.
const REF_RE = /^(?!-)(?!.*\.\.)[\w./-]+$/;
const URL_RE = /^(https:\/\/|ssh:\/\/|git@)[^\s]+$/i;
const PATH_RE = /^(?!-)[^\r\n\0]+$/;
// "<target branch>=<how it got there>", e.g. yap-sandbox=merge. Targets are whatever each user configures.
const IN_TARGET_RE = /^[^=\s]+=[^=\s]+$/;
// Ticket line: "<ticket id>" or "<ticket id> <link>" (link opens from the ledger).
const TICKET_RE = /^[^\s]{1,50}( +https?:\/\/\S+)?$/i;
const ticketId = line => String(line).trim().split(/\s+/)[0];
const ticketUrl = line => String(line).trim().split(/\s+/)[1] || null;

const SCHEMA = {
  items: {
    label: 'Item',
    parent: null,
    children: ['branches'],
    fields: [
      { name: 'title', label: 'Title', type: 'text', required: true, max: 200 },
      { name: 'kind', label: 'Kind', type: 'enum', options: ['feature', 'ticket', 'branch'], required: true },
      { name: 'status', label: 'Status', type: 'enum', options: ['in-progress', 'in-qa', 'done', 'on-hold', 'dropped'], required: true },
      { name: 'slug', label: 'Slug', type: 'text', max: 100, hint: 'Short id used in the exported data.js, e.g. montypay-qr-payment' },
      { name: 'tickets', label: 'Tickets', type: 'list', pattern: TICKET_RE, patternMsg: 'Use: ticket number, optionally a space and its https:// link', hint: 'One ticket per line, optionally followed by its link, e.g.\n81529 https://erp.example.com/ticket/81529\n70679' },
      { name: 'owner', label: 'Owner', type: 'text', max: 100 },
      { name: 'summary', label: 'Summary', type: 'textarea', max: 4000 },
    ],
  },
  branches: {
    label: 'Branch',
    parent: { coll: 'items', key: 'item_id' },
    children: ['commits', 'merges'],
    fields: [
      { name: 'repo', label: 'Repo', type: 'text', required: true, max: 100, hint: 'e.g. yallapay-e-wallet-backend' },
      { name: 'branch', label: 'Branch', type: 'text', required: true, max: 200 },
      { name: 'tip', label: 'Tip commit', type: 'text', max: 40 },
      { name: 'cut_parent', label: 'Cut from (parent branch)', type: 'text', max: 200 },
      { name: 'fork_point', label: 'Fork point', type: 'text', max: 40 },
      { name: 'notes', label: 'Notes', type: 'list', hint: 'One note per line' },
      { name: 'owner', label: 'Created by', type: 'enum', options: ['', 'me', 'other'], hint: 'Filled in by git sync (me = you created it). Change it if it is wrong; sync does not overwrite it.' },
      { name: 'skip_targets', label: 'Not required for targets', type: 'list', split: /[\s,]+/, pattern: REF_RE, patternMsg: 'Invalid branch name', hint: 'Target branches this branch never goes to (e.g. a sandbox-only fix: yap-production). Its commits show "Not required" there.' },
    ],
  },
  commits: {
    label: 'Commit',
    parent: { coll: 'branches', key: 'branch_id' },
    children: [],
    fields: [
      { name: 'hash', label: 'Hash', type: 'text', required: true, max: 40 },
      { name: 'message', label: 'Message', type: 'textarea', required: true, max: 1000 },
      { name: 'author', label: 'Author', type: 'text', max: 100 },
      { name: 'committed_at', label: 'Committed at', type: 'datetime' },
      { name: 'pushed_at', label: 'Pushed at', type: 'datetime' },
      { name: 'changes', label: 'Changes', type: 'list', hint: 'One change per line' },
      { name: 'files', label: 'Files changed', type: 'int' },
      { name: 'insertions', label: 'Insertions', type: 'int' },
      { name: 'deletions', label: 'Deletions', type: 'int' },
      { name: 'in_targets', label: 'In target branches', type: 'list', pattern: IN_TARGET_RE, patternMsg: 'Use target=via', hint: 'One per line: target=via, e.g. yap-sandbox=merge, main=cherry-pick, release=n/a. Missing = not there yet.' },
    ],
  },
  merges: {
    label: 'Merge',
    parent: { coll: 'branches', key: 'branch_id' },
    children: [],
    fields: [
      { name: 'target', label: 'Target branch', type: 'text', required: true, max: 200 },
      { name: 'via', label: 'Via', type: 'text', required: true, max: 30, suggest: VIA_SUGGEST },
      { name: 'pr', label: 'PR number', type: 'text', max: 20 },
      { name: 'merge_commit', label: 'Merge commit', type: 'text', max: 40 },
      { name: 'merged_at', label: 'Merged at', type: 'datetime' },
    ],
  },
  todos: {
    label: 'TODO',
    parent: null,
    children: [],
    fields: [
      { name: 'title', label: 'Title', type: 'text', required: true, max: 300 },
      { name: 'severity', label: 'Severity', type: 'enum', options: ['critical', 'high', 'medium', 'low'], required: true, default: 'medium' },
      { name: 'status', label: 'Status', type: 'enum', options: ['open', 'done', 'dismissed'], required: true },
      { name: 'detail', label: 'Detail', type: 'textarea', max: 4000 },
      { name: 'repo', label: 'Implement in repo', type: 'text', max: 100 },
      { name: 'branch', label: 'Implement in branch', type: 'text', max: 200 },
      { name: 'wait_repo', label: 'Wait for repo', type: 'text', max: 100, hint: 'Optional: turn red once this branch is merged' },
      { name: 'wait_branch', label: 'Wait for branch', type: 'text', max: 200 },
      { name: 'wait_target', label: 'Wait for merge into', type: 'text', max: 200, hint: 'Target branch name. Empty = any target' },
      { name: 'added_at', label: 'Added at', type: 'datetime' },
    ],
  },
  // Git sync settings. keep = not touched by ledger import (import replaces ledger data only).
  repos: {
    label: 'Repo',
    parent: null,
    children: [],
    keep: true,
    fields: [
      { name: 'url', label: 'GitHub repo URL', type: 'text', required: true, max: 500, pattern: URL_RE, patternMsg: 'Must start with https://, ssh:// or git@', hint: 'e.g. https://github.com/<org>/<repo>.git' },
      { name: 'targets', label: 'Target branches', type: 'list', required: true, split: /[\s,]+/, pattern: REF_RE, patternMsg: 'Invalid branch name', hint: 'Branches your work gets merged into, e.g. yap-sandbox, yap-production (comma or one per line)' },
      { name: 'path', label: 'Local clone folder', type: 'text', max: 500, pattern: PATH_RE, patternMsg: 'Must not start with -', hint: 'Leave empty: your clone of this URL is found automatically' },
      // Set by the server from the URL (last path segment); shown in the ledger as the repo name.
      { name: 'name', label: 'Repo name', type: 'text', max: 100, hidden: true },
    ],
  },
};

// Parents before children: the order tables are created and imports are inserted.
const COLLECTIONS = ['items', 'branches', 'commits', 'merges', 'todos', 'repos'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const isCollection = c => Object.prototype.hasOwnProperty.call(SCHEMA, c);
const isEmpty = v => v === null || v === undefined || v === '';

function coerce(f, v) {
  if (v !== null && typeof v === 'object' && !(f.type === 'list' && Array.isArray(v))) return { error: 'Invalid value' };
  switch (f.type) {
    case 'int': {
      if (isEmpty(v)) return { value: null };
      const n = Number(v);
      return Number.isInteger(n) && n >= 0 && n <= 1e9 ? { value: n } : { error: 'Must be a whole number, 0 or more' };
    }
    case 'list': {
      if (isEmpty(v)) return { value: [] };
      // split: optional extra separator for lists of single words (e.g. branch names: comma, space or new line).
      const sep = f.split || /\r?\n/;
      const out = (Array.isArray(v) ? v : [v]).flatMap(x => String(x ?? '').split(sep)).map(x => x.trim()).filter(Boolean);
      if (out.length > 100) return { error: 'At most 100 lines' };
      if (out.some(x => x.length > 1000)) return { error: 'Each line must be 1000 characters or less' };
      const bad = f.pattern && out.find(x => !f.pattern.test(x));
      if (bad) return { error: `${f.patternMsg || 'Invalid value'}: ${bad}` };
      return { value: out };
    }
    case 'enum': {
      if (isEmpty(v)) return { value: f.options.includes('') ? '' : null };
      const s = String(v);
      return f.options.includes(s) ? { value: s } : { error: `Must be one of: ${f.options.filter(Boolean).join(', ')}` };
    }
    case 'datetime': {
      if (isEmpty(v)) return { value: null };
      const s = String(v).trim();
      return DATETIME_RE.test(s) ? { value: s } : { error: 'Use ISO format, e.g. 2026-11-27T10:30:00+05:30' };
    }
    default: { // text, textarea
      if (isEmpty(v)) return { value: null };
      const s = String(v).trim();
      if (!s) return { value: null };
      const max = f.max ?? (f.type === 'textarea' ? 4000 : 300);
      if (s.length > max) return { error: `At most ${max} characters` };
      return !f.pattern || f.pattern.test(s) ? { value: s } : { error: f.patternMsg || 'Invalid value' };
    }
  }
}

// partial = true: only fields present in input are validated and returned (used by updates).
function validate(coll, input, { partial = false } = {}) {
  const value = {};
  const errors = {};
  const src = input && typeof input === 'object' ? input : {};
  for (const f of SCHEMA[coll].fields) {
    if (partial && !Object.prototype.hasOwnProperty.call(src, f.name)) continue;
    const r = coerce(f, src[f.name]);
    if (r.error) errors[f.name] = r.error;
    else if (f.required && (r.value === null || r.value === '' || (Array.isArray(r.value) && !r.value.length))) errors[f.name] = 'Required';
    else value[f.name] = r.value;
  }
  return { ok: Object.keys(errors).length === 0, value, errors };
}

module.exports = { SCHEMA, COLLECTIONS, UUID_RE, HttpError, isCollection, validate, ticketId, ticketUrl };
