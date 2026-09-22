/**
 * Guesses a shipment's carrier from its tracking number's own format —
 * the same 3 real-world rules already used successfully this session for
 * real production tracking-number fixes (the 37-order and 209-order
 * gap-fills, 2026-09-07/08), extracted into one shared function instead
 * of copy-pasted a third time (this project has had real bugs from
 * exactly that pattern before). A wrong guess is low-risk by design: it
 * only ever pre-fills a form field a human can still edit, or feeds a
 * best-effort EasyPost tracker registration that soft-fails gracefully
 * (worker/routes/shipments.ts's applyTrackingNumberToShipment) rather
 * than corrupting the tracking number itself.
 *
 * Deliberately in worker/lib/ rather than src/lib/: vitest.config.ts only
 * collects `worker/**\/*.test.ts`, so this also gets this project's own
 * automated test coverage. The frontend can still import it directly via
 * a relative path — already a proven pattern (src/pages/admin/
 * MasterlistImportPage.tsx imports worker/lib/masterlistImport.ts the
 * same way), bundled normally by Vite.
 */
export function guessCarrierFromTrackingNumber(trackingNumber: string): string | null {
  const t = trackingNumber.trim();
  if (/^1Z/i.test(t)) return "UPS";
  if (/^(94|93|92|82)\d{18,20}$/.test(t)) return "USPS";
  if (/^\d{12}$/.test(t)) return "FedEx";
  return null;
}
