import XLSX from "xlsx";
import process from "node:process";

const filePath = process.argv[2];
if (!filePath) {
  console.error("Usage: node scripts/inspect-xlsx.mjs <path-to-xlsx> [--fields col1,col2,...]");
  process.exit(1);
}

const fieldsArgIndex = process.argv.indexOf("--fields");
const onlyFields = fieldsArgIndex !== -1 ? process.argv[fieldsArgIndex + 1].split(",") : null;

const wb = XLSX.readFile(filePath, { cellDates: true });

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
