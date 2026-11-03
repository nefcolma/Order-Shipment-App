#!/usr/bin/env node
// Re-use an EXISTING temporary verification account instead of creating a new one every time
// (each new account stays on the Users page forever, because it becomes the author of audit rows).
//
//   node scripts/temp-account.mjs enable  tmp-billing-excl-1023@example.com --password-file PATH [--profile BILLING] [--role ADMIN] [--local]
//   node scripts/temp-account.mjs disable tmp-billing-excl-1023@example.com [--local]
//
// enable : gives the account a NEW random password (written to PATH, never printed), turns it on,
//          and sets its access profile / role. Fails if the account doesn't exist — it never creates one.
// disable: turns it off, clears profile/role back to plain OPERATIONS, deletes its sessions and login
//          attempts, and replaces its password with a throw-away one nobody knows.
//
// Only accounts named tmp-*@example.com can be touched. Runs against production D1 unless --local.
import { execFileSync } from "node:child_process";
import { pbkdf2Sync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DB = "order-shipment-db";
const [, , command, email, ...rest] = process.argv;

function arg(name) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}
const local = rest.includes("--local");

if (!["enable", "disable"].includes(command ?? "") || !/^tmp-[a-z0-9-]+@example\.com$/.test(email ?? "")) {
  console.error("Usage: temp-account.mjs enable|disable tmp-<name>@example.com [--password-file PATH] [--profile BILLING] [--role ADMIN] [--local]");
  process.exit(2);
}

// Same format as worker/lib/passwords.ts: pbkdf2$<iterations>$<saltB64>$<hashB64>
function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(password, salt, 100_000, 32, "sha256");
  return `pbkdf2$100000$${salt.toString("base64")}$${hash.toString("base64")}`;
}
const newPassword = () => `Tmp-${randomBytes(6).toString("hex")}-Aa1!`;

function runSql(sql) {
  const dir = mkdtempSync(join(tmpdir(), "temp-account-"));
  const file = join(dir, "q.sql");
  writeFileSync(file, sql);
  try {
    // The output is not parsed: against production wrangler mixes progress lines ("├ Checking if
    // file needs uploading") into stdout. The outcome is checked afterwards with a plain SELECT.
    execFileSync("npx", ["wrangler", "d1", "execute", DB, local ? "--local" : "--remote", "--file", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Read-only query (wrangler's --file output carries no row counts, so existence and the final
// state are checked with plain SELECTs).
function query(sql) {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, local ? "--local" : "--remote", "--command", sql, "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out)[0]?.results ?? [];
}

function requireExisting() {
  if (query(`SELECT id FROM users WHERE email = '${email}'`).length !== 1) {
    console.error(`No existing account ${email}. This script never creates accounts — pick one that exists.`);
    process.exit(1);
  }
}

const idOf = `(SELECT id FROM users WHERE email = '${email}')`;

if (command === "enable") {
  const passwordFile = arg("password-file");
  if (!passwordFile) {
    console.error("enable needs --password-file PATH (the new password is written there, not printed).");
    process.exit(2);
  }
  const profile = arg("profile");
  const role = arg("role") ?? "OPERATIONS";
  if (profile && profile !== "BILLING") throw new Error("--profile can only be BILLING");
  if (!["OPERATIONS", "ADMIN"].includes(role)) throw new Error("--role must be OPERATIONS or ADMIN");

  requireExisting(); // before changing anything
  const password = newPassword();
  runSql(
    `UPDATE users SET password_hash = '${hashPassword(password)}', active = 1, role = '${role}', ` +
      `access_profile = ${profile ? `'${profile}'` : "NULL"}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE email = '${email}';\n` +
      `DELETE FROM login_attempts WHERE email = '${email}';\n`,
  );
  const [row] = query(`SELECT active, role, access_profile FROM users WHERE email = '${email}'`);
  if (!row || row.active !== 1 || row.role !== role || (row.access_profile ?? null) !== (profile ?? null)) {
    console.error(`Update did not take effect for ${email}: ${JSON.stringify(row)}`);
    process.exit(1);
  }
  writeFileSync(passwordFile, password, { mode: 0o600 });
  console.log(`enabled ${email} (role ${role}, profile ${profile ?? "none"}) on ${local ? "LOCAL" : "PRODUCTION"}; password written to ${passwordFile}`);
} else {
  requireExisting();
  runSql(
    `UPDATE users SET active = 0, role = 'OPERATIONS', access_profile = NULL, password_hash = '${hashPassword(newPassword())}', ` +
      `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE email = '${email}';\n` +
      `DELETE FROM sessions WHERE user_id = ${idOf};\n` +
      `DELETE FROM login_attempts WHERE email = '${email}';\n`,
  );
  const [row] = query(`SELECT active, access_profile, (SELECT COUNT(*) FROM sessions WHERE user_id = users.id) AS sessions FROM users WHERE email = '${email}'`);
  if (!row || row.active !== 0 || row.access_profile !== null || row.sessions !== 0) {
    console.error(`Disable did not take effect for ${email}: ${JSON.stringify(row)}`);
    process.exit(1);
  }
  console.log(`disabled ${email} on ${local ? "LOCAL" : "PRODUCTION"}; sessions cleared, password replaced with an unknown one`);
}
