#!/usr/bin/env node
/**
 * Replace the Odoo API key safely (2026-11-25: Odoo started rejecting the old key —
 * "authentication failed" on Billing / Invoices / Inventory).
 *
 *   node scripts/set-odoo-key.mjs
 *
 * The person running it TYPES the key into this terminal; it is never printed, never written to a
 * command line, a log or a temp file, and never passes through a chat. The script:
 *   1. asks for the Odoo login (Enter keeps the current one) and the API key (hidden input);
 *   2. checks it against Odoo FIRST, read-only (`authenticate` + one `search_count` on the Smart
 *      Orders invoices) — if Odoo rejects it, nothing anywhere is changed;
 *   3. stores it as the production Worker secret ODOO_API_KEY (and ODOO_USERNAME if it changed)
 *      through `wrangler secret put`, fed through stdin;
 *   4. updates .dev.vars (gitignored, local dev) with the same values.
 *
 * It must run in a real terminal (hidden typing needs one). Nothing is ever written to Odoo.
 */
import { readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEV_VARS = join(ROOT, ".dev.vars");

function fail(message) {
  console.error(`\n✗ ${message}\nNothing was changed.`);
  process.exit(1);
}

function readDevVars() {
  if (!existsSync(DEV_VARS)) fail(".dev.vars not found in the project folder.");
  const vars = {};
  for (const line of readFileSync(DEV_VARS, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) vars[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return vars;
}

function askVisible(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    }),
  );
}

/** Reads one line without echoing it (shows nothing at all, not even asterisks). */
function askHidden(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          fail("Cancelled.");
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function odooCall(url, service, method, args) {
  const res = await fetch(`${url.replace(/\/$/, "")}/jsonrpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: 1 }),
  });
  if (!res.ok) throw new Error(`Odoo answered HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.data?.message ?? body.error.message ?? "Odoo error");
  return body.result;
}

function wranglerSecretPut(name, value) {
  return new Promise((resolve, reject) => {
    const child = spawn("npx", ["wrangler", "secret", "put", name], {
      cwd: ROOT,
      stdio: ["pipe", "inherit", "inherit"],
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`wrangler exited with code ${code}`))));
    child.stdin.end(value);
  });
}

function updateDevVars(updates) {
  const lines = readFileSync(DEV_VARS, "utf8").split("\n");
  const seen = new Set();
  const out = lines.map((line) => {
    const m = line.match(/^([A-Z0-9_]+)=/);
    if (m && m[1] in updates) {
      seen.add(m[1]);
      return `${m[1]}=${updates[m[1]]}`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(updates)) if (!seen.has(k)) out.push(`${k}=${v}`);
  writeFileSync(DEV_VARS, out.join("\n"));
  chmodSync(DEV_VARS, 0o600);
}

async function main() {
  if (!process.stdin.isTTY) fail("Run this in a terminal window (hidden typing needs one).");
  const vars = readDevVars();
  const url = vars.ODOO_URL;
  const db = vars.ODOO_DB;
  if (!url || !db) fail("ODOO_URL / ODOO_DB are missing from .dev.vars.");

  console.log(`\nOdoo: ${url}  (database ${db})`);
  console.log("The key you type is hidden and is never shown, logged or saved anywhere but the secret stores.\n");

  const typedUser = await askVisible(`Odoo login [Enter = keep ${vars.ODOO_USERNAME ?? "current"}]: `);
  const username = typedUser || vars.ODOO_USERNAME;
  if (!username) fail("An Odoo login is required.");
  let apiKey = await askHidden("New Odoo API key (hidden): ");
  if (apiKey.length < 20) fail("That doesn't look like an Odoo API key (too short).");

  console.log("\nChecking the key with Odoo (read-only)…");
  let uid;
  try {
    uid = await odooCall(url, "common", "authenticate", [db, username, apiKey, {}]);
  } catch (e) {
    fail(`Could not reach Odoo: ${e.message}`);
  }
  if (!uid) fail("Odoo rejected this login + key. Check you copied the whole key and that it belongs to this login.");
  let invoiceCount;
  try {
    invoiceCount = await odooCall(url, "object", "execute_kw", [
      db,
      uid,
      apiKey,
      "account.move",
      "search_count",
      [[["move_type", "=", "out_invoice"], ["state", "=", "posted"], ["source_id.name", "=", "Smart Orders"]]],
    ]);
  } catch (e) {
    fail(`The key logs in but can't read invoices (${e.message}). The app needs read access to Invoicing.`);
  }
  console.log(`✓ Accepted by Odoo (user id ${uid}); it can read invoices (${invoiceCount} Smart Orders invoices).`);

  console.log("\nSaving it as the production secret (Cloudflare)…");
  try {
    await wranglerSecretPut("ODOO_API_KEY", apiKey);
    if (username !== vars.ODOO_USERNAME) await wranglerSecretPut("ODOO_USERNAME", username);
  } catch (e) {
    fail(`Cloudflare didn't accept the secret: ${e.message}. The app keeps the old key.`);
  }

  updateDevVars({ ODOO_API_KEY: apiKey, ...(username !== vars.ODOO_USERNAME ? { ODOO_USERNAME: username } : {}) });
  apiKey = "";
  console.log("✓ Local .dev.vars updated too.");
  console.log("\nDone. In the app, open Billing and press \"Sync now\" (or wait for the automatic check).");
  process.exit(0);
}

main().catch((e) => fail(e.message));
