// MM/DD/YYYY display for the Shipments tables' date columns (Order Date,
// Expected Ship Date, Processed Date), per explicit user request — shared
// by the staff/worker page and the Smart Access mirror so the format can
// never drift between them. Takes the first 10 chars so it works
// uniformly whether the source is a plain "YYYY-MM-DD" (sale_date) or a
// full ISO instant ("YYYY-MM-DDTHH:mm:ss.sssZ" — eligible_ship_at,
// label_created_at).
export function formatDateMMDDYYYY(dateStr: string): string {
  const [year, month, day] = dateStr.slice(0, 10).split("-");
  return `${month}/${day}/${year}`;
}
