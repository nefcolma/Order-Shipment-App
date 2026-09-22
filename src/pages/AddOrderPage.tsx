import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "../lib/api";
import { guessCarrierFromTrackingNumber } from "../../worker/lib/carrierGuess";

type Category = "SMART" | "LEGACY";
type CombinedIndividual = "COMBINED" | "INDIVIDUAL";

interface DetectMatch {
  orderId: string;
  contractNumber: string;
  name: string;
}

interface DetectResult {
  suggested: CombinedIndividual;
  basis: "ADDRESS_DATE" | "NONE";
  matches: DetectMatch[];
}

interface CreatedOrder {
  contract_number: string;
  order_status: string;
}

interface CreateResponse {
  order: CreatedOrder;
  shipment: { tracking_number: string | null } | null;
  easypostRegistered: boolean;
  easypostError: string | null;
  holdRuleAutoCreated: { state: string; nominalBusinessDays: number } | null;
}

function todayDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

const emptyForm = {
  contractNumber: "",
  category: "SMART" as Category,
  saleDate: todayDateKey(),
  purchaserName: "",
  shippingRecipientName: "",
  primaryStreetAddress: "",
  city: "",
  state: "",
  zip: "",
  primaryPhoneRaw: "",
  specialComments: "",
  trackingNumber: "",
  carrier: "",
};

/**
 * Manual order-entry tool for a real order that's simply missing from the
 * app — the exact gap this app's own reconciliation work (the 190+98
 * order recoveries, the Hoyt/Bauer direct-SQL fixes) kept running into.
 * Reachable as the first item under the Shipments dropdown, before "For
 * Shipping" (explicit request). Not mirrored to Smart Access — a mutation
 * tool has no read-only equivalent there, same precedent as CET Uploads/
 * Report History/Hold Rules.
 */
export default function AddOrderPage() {
  const [form, setForm] = useState(emptyForm);
  const [detectResult, setDetectResult] = useState<DetectResult | null>(null);
  const [combined, setCombined] = useState<CombinedIndividual>("INDIVIDUAL");
  const [overrideTouched, setOverrideTouched] = useState(false);
  const [carrierTouched, setCarrierTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function updateField<K extends keyof typeof emptyForm>(key: K, value: (typeof emptyForm)[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  // Auto-fills Carrier from Tracking Number, but never overwrites a value
  // the user has since edited by hand — same "don't stomp a manual
  // correction" rule the Combined/Individual control below uses.
  useEffect(() => {
    if (carrierTouched) return;
    const guess = form.trackingNumber ? guessCarrierFromTrackingNumber(form.trackingNumber) : null;
    if (guess) setForm((prev) => ({ ...prev, carrier: guess }));
  }, [form.trackingNumber, carrierTouched]);

  // Live-detect: 300ms debounce, matching the existing search-box
  // convention on the Shipments Dashboard. Fires once state+city+zip are
  // present — 2026-09-14: no longer needs a name field or a tracking
  // number first, since Combined/Individual is now decided purely by
  // Order Date + delivery address (see detect-grouping's own doc comment,
  // worker/routes/orders.ts) — a tracking number plays no part in the
  // determination at all anymore.
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const stateValid = /^[A-Z]{2}$/.test(form.state.trim().toUpperCase());
    const ready = stateValid && form.city.trim() && form.zip.trim();
    if (!ready) {
      setDetectResult(null);
      return;
    }
    debounceRef.current = setTimeout(() => {
      api
        .post<DetectResult>("/orders/detect-grouping", {
          category: form.category,
          purchaser_name: form.purchaserName.trim() || undefined,
          shipping_recipient_name: form.shippingRecipientName.trim(),
          primary_street_address: form.primaryStreetAddress.trim() || undefined,
          city: form.city.trim(),
          state: form.state.trim().toUpperCase(),
          zip: form.zip.trim(),
          sale_date: form.saleDate,
        })
        .then((res) => {
          setDetectResult(res);
          if (!overrideTouched) setCombined(res.suggested);
        })
        .catch(() => {
          // A failed live-detect call shouldn't block the form — the
          // real validation happens on submit regardless.
        });
    }, 300);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    form.category,
    form.purchaserName,
    form.shippingRecipientName,
    form.primaryStreetAddress,
    form.city,
    form.state,
    form.zip,
    form.saleDate,
  ]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setSubmitError(null);
    setSuccessBanner(null);
    try {
      const res = await api.post<CreateResponse>("/orders", {
        contract_number: form.contractNumber.trim(),
        category: form.category,
        purchaser_name: form.purchaserName.trim() || undefined,
        shipping_recipient_name: form.shippingRecipientName.trim(),
        sale_date: form.saleDate,
        primary_street_address: form.primaryStreetAddress.trim(),
        city: form.city.trim(),
        state: form.state.trim().toUpperCase(),
        zip: form.zip.trim(),
        primary_phone_raw: form.primaryPhoneRaw.trim() || undefined,
        special_comments: form.specialComments.trim() || undefined,
        tracking_number: form.trackingNumber.trim() || undefined,
        carrier: form.carrier.trim() || undefined,
        combined_override: overrideTouched ? combined : null,
      });

      const parts = [`Order ${res.order.contract_number} created — status: ${res.order.order_status.replace(/_/g, " ")}.`];
      if (res.shipment) {
        parts.push(res.easypostRegistered ? "Tracking number registered with EasyPost." : `Tracking number saved, but EasyPost registration failed: ${res.easypostError ?? "unknown error"}.`);
      }
      if (res.holdRuleAutoCreated) {
        parts.push(`No hold rule existed yet for ${res.holdRuleAutoCreated.state} — created one at ${res.holdRuleAutoCreated.nominalBusinessDays} nominal day(s); review it on Hold Rules.`);
      }
      setSuccessBanner(parts.join(" "));

      // Real workflow is fixing several missing orders in a row — clear
      // the form and go again rather than requiring a fresh page load.
      setForm(emptyForm);
      setDetectResult(null);
      setCombined("INDIVIDUAL");
      setOverrideTouched(false);
      setCarrierTouched(false);
    } catch (err) {
      setSubmitError(err instanceof ApiError ? err.message : "Could not create this order.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>Add Order</h1>
          <p className="ui-label">Manually add a real order that's missing from the app — not a replacement for CET/Masterlist imports.</p>
        </div>
      </div>

      <div className="card">
        {successBanner && <div className="banner banner-success">{successBanner}</div>}
        {submitError && <div className="banner banner-error">{submitError}</div>}

        <form onSubmit={handleSubmit}>
          <div className="stack" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(14rem, 1fr))", gap: "0 1.5rem" }}>
            <div className="field">
              <label>Order Number</label>
              <input required value={form.contractNumber} onChange={(e) => updateField("contractNumber", e.target.value)} />
            </div>
            <div className="field">
              <label>Category</label>
              <select value={form.category} onChange={(e) => updateField("category", e.target.value as Category)}>
                <option value="SMART">Smart</option>
                <option value="LEGACY">Legacy</option>
              </select>
            </div>
            <div className="field">
              <label>Order Date</label>
              <input type="date" required value={form.saleDate} onChange={(e) => updateField("saleDate", e.target.value)} />
            </div>

            <div className="field">
              <label>Bill To - Name</label>
              <input placeholder="Last, First Middle" value={form.purchaserName} onChange={(e) => updateField("purchaserName", e.target.value)} />
            </div>
            <div className="field">
              <label>Ship To - Name</label>
              <input required value={form.shippingRecipientName} onChange={(e) => updateField("shippingRecipientName", e.target.value)} />
            </div>
            <div className="field">
              <label>Phone Number</label>
              <input value={form.primaryPhoneRaw} onChange={(e) => updateField("primaryPhoneRaw", e.target.value)} />
            </div>

            <div className="field">
              <label>Street Address</label>
              <input required value={form.primaryStreetAddress} onChange={(e) => updateField("primaryStreetAddress", e.target.value)} />
            </div>
            <div className="field">
              <label>City</label>
              <input required value={form.city} onChange={(e) => updateField("city", e.target.value)} />
            </div>
            <div className="field">
              <label>State</label>
              <input
                required
                maxLength={2}
                style={{ textTransform: "uppercase" }}
                value={form.state}
                onChange={(e) => updateField("state", e.target.value.toUpperCase())}
              />
            </div>
            <div className="field">
              <label>ZIP Code</label>
              <input required value={form.zip} onChange={(e) => updateField("zip", e.target.value)} />
            </div>

            <div className="field">
              <label>Tracking Number (optional)</label>
              <input
                placeholder="Leave blank if not shipped yet"
                value={form.trackingNumber}
                onChange={(e) => updateField("trackingNumber", e.target.value)}
              />
            </div>
            <div className="field">
              <label>Carrier</label>
              <input
                placeholder="Auto-filled from Tracking Number"
                value={form.carrier}
                onChange={(e) => {
                  setCarrierTouched(true);
                  updateField("carrier", e.target.value);
                }}
              />
            </div>
          </div>

          <div className="field">
            <label>Remarks</label>
            <textarea rows={2} value={form.specialComments} onChange={(e) => updateField("specialComments", e.target.value)} />
          </div>

          <div className="field">
            <label>Combined / Individual</label>
            <div className="row" style={{ gap: "0.5rem", alignItems: "center" }}>
              <select
                value={combined}
                onChange={(e) => {
                  setCombined(e.target.value as CombinedIndividual);
                  setOverrideTouched(true);
                }}
                style={{ width: "auto" }}
              >
                <option value="INDIVIDUAL">Individual</option>
                <option value="COMBINED">Combined</option>
              </select>
              {overrideTouched ? (
                <>
                  <span className="ui-label">manually set</span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setOverrideTouched(false);
                      if (detectResult) setCombined(detectResult.suggested);
                    }}
                  >
                    Reset to auto-detected
                  </button>
                </>
              ) : (
                <span className="ui-label">
                  {detectResult
                    ? detectResult.matches.length > 0
                      ? `auto-detected — matches: ${detectResult.matches.map((m) => `${m.contractNumber} (${m.name})`).join(", ")}`
                      : "auto-detected — no match found"
                    : "not enough info yet"}
                </span>
              )}
            </div>
          </div>

          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? "Adding…" : "Add Order"}
          </button>
        </form>
      </div>
    </div>
  );
}
