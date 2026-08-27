// The 7 states this business actually operates/sells in (per the real CET
// file naming convention documented in CLAUDE.md: "SMART FILE_FL, AZ, NV,
// OR, WA, TX, & CA"). Shared by StateBreakdownChart.tsx (groups every other
// state into one "Others" row) and the Shipments state filter (same 7
// options + "Others") so the two can never drift apart the way duplicated
// candidate-query logic already has elsewhere in this project.
export const PRIMARY_STATES = ["CA", "TX", "FL", "AZ", "WA", "NV", "OR"] as const;
export type PrimaryState = (typeof PRIMARY_STATES)[number];

const PRIMARY_STATE_SET: ReadonlySet<string> = new Set(PRIMARY_STATES);

export function isPrimaryState(state: string): boolean {
  return PRIMARY_STATE_SET.has(state);
}
