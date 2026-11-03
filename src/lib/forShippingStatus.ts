// The rule itself lives in worker/lib/forShippingStatus.ts so the server-side Excel export of
// For Shipping prints exactly the label the screen shows (2026-10-28). Re-exported here so the
// staff page and the Smart Access mirror keep importing it from the same place.
export { forShippingDisplayStatus } from "../../worker/lib/forShippingStatus";
export type { ForShippingStatusFields } from "../../worker/lib/forShippingStatus";
