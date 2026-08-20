import XLSX from "xlsx";
import { readFileSync } from "node:fs";

const wb = XLSX.read(readFileSync(process.argv[2]), { cellDates: true });
const sheet = wb.Sheets[wb.SheetNames[0]];

for (const addr of ["A1", "A2", "A5", "A8"]) {
  const cell = sheet[addr];
  console.log(addr, JSON.stringify(cell));
}
