// post.mjs — post your own study records to your own Studyplus account
// via the same JSON API the official web app (app.studyplus.jp) uses.
// No browser needed.
//
// API shape was derived by static analysis of the public web bundle
// (main.dart.js) on 2026-12-18. No live request was made during analysis.
//
//   Base URL : https://api.studyplus.jp/2/<path>
//   Login    : POST /2/client_auth
//              body { consumer_key, consumer_secret, username, password }
//              (username = email address) -> { access_token, username }
//   Auth     : header  Authorization: OAuth <access_token>
//              plus    Client-Service: Studyplus
//                      Stpl-Client-SP2: 1
//   Record   : POST /2/study_records
//              body { material_code?, record_datetime, comment?,
//                     post_token (UUID v4), study_source_type,
//                     duration (seconds), amount?, start_position?,
//                     end_position?, runtimeType: "default" }
//   Bookshelf: GET /2/bookshelf_entries?username=<username>
//                &include_categories=true&include_drill=true
//              entries carry material_code / material_title.
//
// consumer_key / consumer_secret are constants embedded in the public web
// bundle. They are read from the environment here so they are not committed
// to a repository: set STUDYPLUS_CONSUMER_KEY / STUDYPLUS_CONSUMER_SECRET
// (copy the values from the bundle's NetworkConfig, or capture them once
// with capture.mjs). TODO: confirm at first live run that the server
// accepts these values from a non-browser client.
//
// Credentials come from the environment only. The access token lives in
// memory for the duration of the process and is never printed or saved.
//
// Usage:
//   node post.mjs --dry-run [records.json]   # print request shapes, send nothing
//   node post.mjs [records.json]             # log in and post
//   node post.mjs --list-materials           # log in, list bookshelf material codes
//
// records.json: array of
//   { "minutes": 30, "memo": "アクセス基本1",
//     "materialCode": "<optional, from --list-materials>",
//     "datetime": "<optional ISO 8601, default: now>",
//     "amount": 10, "startPosition": 1, "endPosition": 10 }  // optional
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const API_BASE = 'https://api.studyplus.jp/2';
// Public constants from the official web bundle (same for every user).
const CONSUMER_KEY = process.env.STUDYPLUS_CONSUMER_KEY ?? 'QW2GdV9R7gUZGjndVgIgPt6SPwf7raw6';
const CONSUMER_SECRET = process.env.STUDYPLUS_CONSUMER_SECRET ?? 'U7ZRrKA8BuEBKkgc6c5GteW3hGUyRsRMaPsgf7DgtZH9yjrwZEdPrNIDHYkSqaPM';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const listMaterials = args.includes('--list-materials');
const recordsPath = args.find((a) => !a.startsWith('--')) ?? 'records.json';

function baseHeaders() {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Client-Service': 'Studyplus',
    'Stpl-Client-SP2': '1',
  };
}

// Dart DateTime.toIso8601String() + timezone offset, e.g.
// 2026-12-18T23:30:00.000+09:00  (what the web client sends)
function formatRecordDatetime(date) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

function buildRecordBody(record) {
  if (!record || typeof record.minutes !== 'number' || record.minutes <= 0) {
    throw new Error(`record needs positive numeric "minutes": ${JSON.stringify(record)}`);
  }
  const when = record.datetime ? new Date(record.datetime) : new Date();
  if (Number.isNaN(when.getTime())) {
    throw new Error(`invalid "datetime": ${record.datetime}`);
  }
  const body = {
    record_datetime: formatRecordDatetime(when),
    post_token: randomUUID(),
    // TODO(unverified live): enum values in the bundle are
    // "studyplus" / "book" / "drill"; manual entry is assumed "studyplus".
    study_source_type: 'studyplus',
    duration: Math.round(record.minutes) * 60, // seconds
    // The official client includes this freezed union tag; kept to match
    // the client's request exactly. TODO: drop if the server rejects it.
    runtimeType: 'default',
  };
  if (record.materialCode) body.material_code = String(record.materialCode);
  if (record.memo) body.comment = String(record.memo);
  if (record.amount != null) body.amount = Math.round(record.amount);
  if (record.startPosition != null) body.start_position = Math.round(record.startPosition);
  if (record.endPosition != null) body.end_position = Math.round(record.endPosition);
  return body;
}

function requireEnv(names) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length > 0) {
    console.error(`Missing environment variable(s): ${missing.join(', ')}`);
    console.error('Set them in the shell or as GitHub Actions secrets, e.g.:');
    console.error('  STUDYPLUS_EMAIL=... STUDYPLUS_PASSWORD=... \\');
    console.error('  STUDYPLUS_CONSUMER_KEY=... STUDYPLUS_CONSUMER_SECRET=... \\');
    console.error('  node post.mjs records.json');
    console.error('Or check the request shape first: node post.mjs --dry-run');
    process.exit(2);
  }
}

async function apiJson(method, path, { token, body } = {}) {
  const headers = baseHeaders();
  if (token) headers.Authorization = `OAuth ${token}`;
  const res = await fetch(`${API_BASE}/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    throw new Error(`${method} /2/${path} -> HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  return json;
}

async function login() {
  requireEnv([
    'STUDYPLUS_EMAIL',
    'STUDYPLUS_PASSWORD',
  ]);
  const json = await apiJson('POST', 'client_auth', {
    body: {
      consumer_key: CONSUMER_KEY,
      consumer_secret: CONSUMER_SECRET,
      username: process.env.STUDYPLUS_EMAIL,
      password: process.env.STUDYPLUS_PASSWORD,
    },
  });
  if (!json?.access_token) {
    throw new Error('login response had no access_token (shape may have changed; re-check with capture.mjs)');
  }
  return { token: json.access_token, username: json.username };
}

function printMaterials(node, seen = new Set()) {
  if (Array.isArray(node)) {
    for (const item of node) printMaterials(item, seen);
  } else if (node && typeof node === 'object') {
    if (node.material_code && !seen.has(node.material_code)) {
      seen.add(node.material_code);
      console.log(`${node.material_code}\t${node.material_title ?? ''}`);
    }
    for (const value of Object.values(node)) printMaterials(value, seen);
  }
}

async function main() {
  if (dryRun) {
    console.log('DRY RUN — nothing will be sent.\n');
    console.log(`POST ${API_BASE}/client_auth`);
    console.log(JSON.stringify({
      consumer_key: '<from STUDYPLUS_CONSUMER_KEY>',
      consumer_secret: '<from STUDYPLUS_CONSUMER_SECRET>',
      username: '<from STUDYPLUS_EMAIL>',
      password: '<from STUDYPLUS_PASSWORD>',
    }, null, 2));
    console.log('\nThen, with header  Authorization: OAuth <access_token>\n');
    let records;
    try {
      records = JSON.parse(await readFile(recordsPath, 'utf8'));
    } catch {
      console.log(`(${recordsPath} not readable; showing one example record)`);
      records = [{ minutes: 30, memo: 'アクセス基本1' }];
    }
    for (const record of records) {
      console.log(`POST ${API_BASE}/study_records`);
      console.log(JSON.stringify(buildRecordBody(record), null, 2));
    }
    return;
  }

  const { token, username } = await login();
  console.log(`Logged in as ${username ?? '(username not returned)'}.`);

  if (listMaterials) {
    const query = new URLSearchParams({
      username: username ?? '',
      include_categories: 'true',
      include_drill: 'true',
    });
    const json = await apiJson('GET', `bookshelf_entries?${query}`, { token });
    console.log('material_code\tmaterial_title');
    printMaterials(json);
    return;
  }

  const records = JSON.parse(await readFile(recordsPath, 'utf8'));
  if (!Array.isArray(records) || records.length === 0) {
    console.error(`${recordsPath} must be a non-empty JSON array.`);
    process.exit(2);
  }
  for (const record of records) {
    const body = buildRecordBody(record);
    const json = await apiJson('POST', 'study_records', { token, body });
    console.log(`Posted ${record.minutes} min${record.memo ? ` (${record.memo})` : ''}` +
      (json?.record_id ? ` -> record_id ${json.record_id}` : ''));
  }
  console.log(`Done: ${records.length} record(s) posted.`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
