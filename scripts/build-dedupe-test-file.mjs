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
    "Contract No.": "9999999999999",
    "Sale Date": "8/1/26",
    "Purchaser Name": "Test Purchaser",
    "Primary Street Address": "1 Test St",
    City: "Testville",
    State: "TX",
    Zip: "77000",
    "Primary Phone No.": "",
    "E-Mail Address": "",
    "Beneficiary Name": "",
    "Beneficiary -Last Name": "",
    "Beneficiary -First Name": "",
    "Beneficiary -Middle Name": "",
    "Beneficiary -Prefix": "",
    "Sale Entry": "8/2/26",
    "Sales type Cd": "Self-Generated",
    "Sales Status Cd": "Open",
    "Sales Need type Cd": "PN",
    "Special Comments": "",
    ...overrides,
  };
  return headers.map((h) => base[h] ?? "");
}

const rows = [
  row({ "Contract No.": "8476000147281" }), // duplicates an order already in the DB (operational file)
  row({ "Contract No.": "NEWDEDUPE0001", "Purchaser Name": "Alice InFile" }), // first occurrence, canonical
  row({ "Contract No.": "NEWDEDUPE0001", "Purchaser Name": "Alice InFile" }), // exact repeat -> DUPLICATE_IN_FILE
  row({ "Contract No.": "NEWDEDUPE0002", "Purchaser Name": "Bob Conflict", State: "TX" }),
  row({ "Contract No.": "NEWDEDUPE0002", "Purchaser Name": "Bob Conflict", State: "CA" }), // same contract, different state -> CONFLICTING_DUPLICATE
  row({ "Contract No.": "NEWDEDUPE0003", "Purchaser Name": "Carol Clean" }), // clean new row
];

const sheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, sheet, "Smart Contracts Details");
const out = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
const path = process.argv[2] ?? "dedupe-test.xlsx";
writeFileSync(path, out);
console.log("wrote", path);
