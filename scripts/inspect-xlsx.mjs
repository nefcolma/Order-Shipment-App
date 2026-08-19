import XLSX from "xlsx";
import process from "node:process";
import { readFileSync } from "node:fs";

const filePath = process.argv[2];
if (!filePath) {
  console.error("Usage: node scripts/inspect-xlsx.mjs <path-to-xlsx> [--fields col1,col2,...]");
  process.exit(1);
}

const fieldsArgIndex = process.argv.indexOf("--fields");
const onlyFields = fieldsArgIndex !== -1 ? process.argv[fieldsArgIndex + 1].split(",") : null;

// XLSX.readFile()'s own path-based reader intermittently fails to access
// files in this environment; reading the buffer ourselves and passing it to
// XLSX.read() sidesteps whatever that is.
const wb = XLSX.read(readFileSync(filePath), { cellDates: true });

console.log("File:", filePath);

for (const sheetName of wb.SheetNames) {
  const sheet = wb.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" });
  const header = rows[0];
  console.log(`\n--- Sheet "${sheetName}" (${rows.length - 1} data rows) ---`);

  const colIndexes = onlyFields
    ? onlyFields.map((f) => header.findIndex((h) => h.trim().toLowerCase() === f.trim().toLowerCase()))
    : header.map((_, i) => i);

  const cols = onlyFields ?? header;
  console.log("Columns shown:", cols.map((c, i) => `${c}(idx ${colIndexes[i]})`).join(" | "));

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const vals = colIndexes.map((ci) => (ci === -1 ? "<col not found>" : JSON.stringify(row[ci])));
    console.log(`row ${r}:`, vals.join(" | "));
  }
}
