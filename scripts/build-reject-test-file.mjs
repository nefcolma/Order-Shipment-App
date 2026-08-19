import XLSX from "xlsx";
import { writeFileSync } from "node:fs";

const headers = [
  "Contract No.", "Sale Date", "Purchaser Name", "Primary Street Address", "City",
  "State", "Zip", "Primary Phone No.", "E-Mail Address", "Beneficiary Name",
  "Beneficiary -Last Name", "Beneficiary -First Name", "Beneficiary -Middle Name",
  "Beneficiary -Prefix", "Sale Entry", "Sales type Cd", "Sales Status Cd",
  "Sales Need type Cd", "Special Comments",
];

function row(overrides) {
  const base = {
    "Contract No.": "8888800000001",
    "Sale Date": "8/1/26",
    "Purchaser Name": "Reject Test",
    "Primary Street Address": "1 Reject St",
    City: "Testville",
    State: "TX",
    Zip: "77000",
    "Primary Phone No.": "", "E-Mail Address": "", "Beneficiary Name": "",
    "Beneficiary -Last Name": "", "Beneficiary -First Name": "",
    "Beneficiary -Middle Name": "", "Beneficiary -Prefix": "",
    "Sale Entry": "8/2/26",
    "Sales type Cd": "Self-Generated", "Sales Status Cd": "Open",
    "Sales Need type Cd": "PN", "Special Comments": "",
    ...overrides,
  };
  return headers.map((h) => base[h] ?? "");
}

const rows = [
  row({ "Contract No.": "8888800000001" }), // valid
  row({ "Contract No.": "8888800000002", State: "" }), // missing required State -> should reject WHOLE file
];

const sheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, sheet, "Smart Contracts Details");
const out = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
const path = process.argv[2] ?? "reject-test.xlsx";
writeFileSync(path, out);
console.log("wrote", path);
