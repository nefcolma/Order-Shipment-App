import { useEffect, useId, useState, type FormEvent } from "react";
import { api, ApiError } from "../lib/api";
import Modal from "./Modal";
import { PencilIcon } from "./icons";
import { formatDateMMDDYYYY } from "../lib/dateFormat";
import { US_STATE_CODES, phoneDigits } from "../../worker/lib/addressEdit";

/** What the address editor needs from a Shipments row (every tab has these fields). */
export interface EditableAddressOrder {
  /** The order's own id (not the shipment's). */
  orderId: string;
  contractNumber: string;
  shipToName: string;
  street: string | null;
  city: string | null;
  state: string;
  zip: string | null;
  phone: string | null;
  /** Reserved in a shipping batch — its report was generated from the old address, so editing waits until the batch is voided. */
  batched: boolean;
  /** The package already went out — the dialog says editing only corrects our record. */
  alreadyShipped: boolean;
  /** When the address was last edited here (the row is highlighted burgundy for it); shown in the pencil's tooltip. */
  editedAt?: string | null;
}

const oneLine = (v: string) => v.replace(/\s+/g, " ").trim();

/** What the server says happened to the hold after a state change. */
interface HoldResult {
  recalculated: boolean;
  note: string;
  eligibleShipAt: string;
}

/**
 * "Ship To Address 1" cell with an edit (pencil) button: opens a dialog to correct the street, city, state, ZIP and
 * phone after the order is already in the app. A REASON is required and the change goes to the Audit Log
 * (worker/routes/orders.ts, PATCH /:orderId/address). Changing the STATE recalculates the hold period of an order
 * that hasn't shipped (the server decides; the result is shown before the dialog closes).
 *
 * Staff only: the restricted Billing profile and the Smart Access realm get the plain text instead.
 */
export default function EditableAddressCell({ order, onSaved }: { order: EditableAddressOrder; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span className="row" style={{ flexWrap: "nowrap", gap: "0.35rem" }}>
        <span>{order.street ?? "—"}</span>
        <button
          type="button"
          className="icon-btn"
          disabled={order.batched}
          aria-label={`Edit the delivery address of order ${order.contractNumber}`}
          title={
            order.batched
              ? "Reserved in a shipping batch — void the batch first to change its delivery details."
              : order.editedAt
                ? `Edit the delivery details — address, state, phone (already edited on ${formatDateMMDDYYYY(order.editedAt)})`
                : "Edit the delivery details — address, state, phone"
          }
          onClick={() => setOpen(true)}
        >
          <PencilIcon />
        </button>
      </span>
      {open && (
        <EditAddressModal
          order={order}
          onClose={() => setOpen(false)}
          onSaved={() => {
            setOpen(false);
            onSaved();
          }}
        />
      )}
    </>
  );
}

function EditAddressModal({ order, onClose, onSaved }: { order: EditableAddressOrder; onClose: () => void; onSaved: () => void }) {
  const formId = useId();
  const titleId = useId();
  const [street, setStreet] = useState(order.street ?? "");
  const [city, setCity] = useState(order.city ?? "");
  const [zip, setZip] = useState(order.zip ?? "");
  const [state, setState] = useState(order.state);
  const [phone, setPhone] = useState(order.phone ?? "");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set after a save that changed the state: what happened to the hold, shown before the dialog closes.
  const [holdResult, setHoldResult] = useState<HoldResult | null>(null);

  const stateChanged = state !== order.state;
  const changed =
    oneLine(street) !== oneLine(order.street ?? "") ||
    oneLine(city) !== oneLine(order.city ?? "") ||
    oneLine(zip) !== oneLine(order.zip ?? "") ||
    stateChanged ||
    phoneDigits(phone) !== phoneDigits(order.phone);
  const complete = oneLine(street) !== "" && oneLine(city) !== "" && oneLine(zip) !== "" && oneLine(reason).length >= 3;
  const onFile = [order.street, order.city, [order.state, order.zip].filter(Boolean).join(" ")].filter((p) => p && p.trim()).join(", ");
  // A code not in the list (bad data) stays selectable so the dialog never silently changes it.
  const stateOptions: readonly string[] = (US_STATE_CODES as readonly string[]).includes(order.state) ? US_STATE_CODES : [order.state, ...US_STATE_CODES];

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!changed || !complete || saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.patch<{ hold: HoldResult | null }>(`/orders/${order.orderId}/address`, {
        primary_street_address: street,
        city,
        state,
        zip,
        primary_phone_raw: phone,
        reason,
      });
      if (res.hold) {
        setHoldResult(res.hold);
        setSaving(false);
      } else {
        onSaved();
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save the address.");
      setSaving(false);
    }
  }

  return (
    <Modal onClose={holdResult ? onSaved : onClose} labelledBy={titleId} width="34rem" closeDisabled={saving}>
      <div>
        <h2 id={titleId} style={{ fontSize: "1.25rem" }}>
          Edit delivery details
        </h2>
        <p className="ui-label">
          Order {order.contractNumber} · {order.shipToName}
        </p>
      </div>
      <div className="modal-body-scroll">
        <form id={formId} onSubmit={save}>
          {order.alreadyShipped && (
            <div className="banner banner-warning">
              This order has already shipped. Changing the address here only corrects our record — it does not redirect the package.
            </div>
          )}
          <p className="micro-copy" style={{ marginBottom: "var(--space-3)" }}>
            On file: {onFile || "—"}
          </p>
          <div className="field">
            <label htmlFor={`${formId}-street`}>Address 1 (street, with apartment or unit)</label>
            <input id={`${formId}-street`} autoFocus value={street} maxLength={200} onChange={(e) => setStreet(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={`${formId}-city`}>City</label>
            <input id={`${formId}-city`} value={city} maxLength={100} onChange={(e) => setCity(e.target.value)} />
          </div>
          <div className="row" style={{ alignItems: "flex-start", flexWrap: "nowrap" }}>
            <div className="field" style={{ flex: "0 0 7rem" }}>
              <label htmlFor={`${formId}-state`}>State</label>
              <select id={`${formId}-state`} value={state} disabled={holdResult !== null} onChange={(e) => setState(e.target.value)}>
                {stateOptions.map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label htmlFor={`${formId}-zip`}>ZIP code</label>
              <input id={`${formId}-zip`} value={zip} maxLength={10} inputMode="numeric" onChange={(e) => setZip(e.target.value)} />
            </div>
          </div>
          {stateChanged && !holdResult && <StateChangeNotice orderId={order.orderId} state={state} />}
          <div className="field">
            <label htmlFor={`${formId}-phone`}>Phone</label>
            <input id={`${formId}-phone`} value={phone} maxLength={40} inputMode="tel" onChange={(e) => setPhone(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={`${formId}-reason`}>Reason for the change (required)</label>
            <textarea
              id={`${formId}-reason`}
              rows={2}
              value={reason}
              maxLength={500}
              placeholder="For example: the apartment number was wrong in the CET file."
              onChange={(e) => setReason(e.target.value)}
              style={{ resize: "vertical" }}
            />
          </div>
          <p className="micro-copy">This is recorded in the Audit Log with your name, the reason, and the details before and after.</p>
          {error && (
            <div className="banner banner-error" style={{ marginTop: "var(--space-3)", marginBottom: 0 }}>
              {error}
            </div>
          )}
        </form>
      </div>
      {holdResult ? (
        <>
          <div className={`banner ${holdResult.recalculated ? "banner-success" : "banner-warning"}`} style={{ marginBottom: 0 }}>
            Saved. {holdResult.note}
            {holdResult.recalculated && (
              <>
                {" "}
                New Expected Ship Date: <strong>{formatDateMMDDYYYY(holdResult.eligibleShipAt)}</strong>.
              </>
            )}
          </div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="btn btn-primary" onClick={onSaved}>
              Done
            </button>
          </div>
        </>
      ) : (
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={!changed || !complete || saving}>
            {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      )}
    </Modal>
  );
}

interface StateChangePreview {
  currentEligibleShipAt: string;
  willRecalculate: boolean;
  note: string | null;
  holdStartDateKey?: string;
  holdDays?: number;
  newEligibleShipAt?: string;
  placeholderRule?: boolean;
}

/**
 * Shown the moment a new state is picked (2026-11-25, explicit request): the state sets the hold period, so tell the
 * user — before saving — whether the order's Expected Ship Date changes and to what. Asks the server, which computes
 * it exactly like the save does (GET /orders/:id/state-change-preview; nothing is written).
 */
function StateChangeNotice({ orderId, state }: { orderId: string; state: string }) {
  const [preview, setPreview] = useState<StateChangePreview | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setPreview(null);
    setFailed(false);
    api
      .get<StateChangePreview>(`/orders/${orderId}/state-change-preview?state=${encodeURIComponent(state)}`)
      .then((res) => live && setPreview(res))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [orderId, state]);

  if (failed) {
    return (
      <div className="banner banner-warning" role="status">
        The state sets the hold period: changing it to {state} can change this order's Expected Ship Date. You'll see the
        result after saving.
      </div>
    );
  }
  if (!preview) {
    return (
      <div className="banner banner-warning" role="status">
        Checking how the change to {state} affects the Expected Ship Date…
      </div>
    );
  }
  if (!preview.willRecalculate || !preview.newEligibleShipAt) {
    return (
      <div className="banner banner-warning" role="status">
        The Expected Ship Date stays {formatDateMMDDYYYY(preview.currentEligibleShipAt)}. {preview.note}
      </div>
    );
  }
  const same = preview.newEligibleShipAt === preview.currentEligibleShipAt;
  return (
    <div className="banner banner-warning" role="status">
      {same ? (
        <>
          Changing the state to {state} keeps the Expected Ship Date at{" "}
          <strong>{formatDateMMDDYYYY(preview.newEligibleShipAt)}</strong> ({state} also holds {preview.holdDays} day(s)).
        </>
      ) : (
        <>
          <strong>The Expected Ship Date will change</strong> because the state changes: from{" "}
          {formatDateMMDDYYYY(preview.currentEligibleShipAt)} to <strong>{formatDateMMDDYYYY(preview.newEligibleShipAt)}</strong>{" "}
          ({state} holds {preview.holdDays} day(s) from the Order Date
          {preview.holdStartDateKey ? ` ${formatDateMMDDYYYY(preview.holdStartDateKey)}` : ""}).
        </>
      )}
      {preview.placeholderRule && (
        <> {state} has no hold rule yet — saving creates a {preview.holdDays}-day placeholder to review on Hold Rules.</>
      )}
    </div>
  );
}

