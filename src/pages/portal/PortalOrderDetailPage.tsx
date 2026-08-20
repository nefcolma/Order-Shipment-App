import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, ApiError } from "../../lib/api";

const SUPPORT_EMAIL = "smartcontractservice@smartcremation.com";

interface CustomerOrderDetail {
  id: string;
  contractNumber: string;
  shippingRecipientName: string;
  primaryStreetAddress: string | null;
  secondaryAddress: string | null;
  city: string | null;
  state: string;
  zip: string | null;
  saleDate: string | null;
  stage: "BEFORE" | "DURING" | "AFTER";
  friendlyStatus: string;
  canCancel: boolean;
  carrier: string | null;
  trackingNumber: string | null;
}

export default function PortalOrderDetailPage() {
  const { orderId } = useParams<{ orderId: string }>();
  const navigate = useNavigate();
  const [order, setOrder] = useState<CustomerOrderDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  function load() {
    setError(null);
    api
      .get<CustomerOrderDetail>(`/customer/orders/${orderId}`)
      .then(setOrder)
      .catch(() => setError("No pudimos cargar este pedido."));
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId]);

  async function handleCancel() {
    if (!order) return;
    setCanceling(true);
    setCancelError(null);
    try {
      await api.post(`/customer/orders/${order.id}/cancel`);
      setConfirming(false);
      setMenuOpen(false);
      load();
    } catch (err) {
      setCancelError(err instanceof ApiError ? err.message : "No pudimos cancelar el envío.");
    } finally {
      setCanceling(false);
    }
  }

  if (error) {
    return (
      <div className="stack">
        <div className="error-state">{error}</div>
        <button type="button" className="btn" onClick={() => navigate("/portal")}>
          Volver a mis compras
        </button>
      </div>
    );
  }

  if (!order) {
    return (
      <div className="stack">
        <div className="skeleton" style={{ height: "2rem" }} />
        <div className="skeleton" style={{ height: "6rem" }} />
      </div>
    );
  }

  const address = [order.primaryStreetAddress, order.secondaryAddress, [order.city, order.state, order.zip].filter(Boolean).join(", ")]
    .filter(Boolean)
    .join(" — ");

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <p className="ui-label">Orden {order.contractNumber}</p>
          <h1 style={{ fontSize: "1.5rem" }}>{order.friendlyStatus}</h1>
        </div>

        {order.stage === "BEFORE" && order.canCancel && (
          <div style={{ position: "relative" }}>
            <button type="button" className="btn" onClick={() => setMenuOpen((v) => !v)}>
              Más opciones ▾
            </button>
            {menuOpen && (
              <div
                className="card"
                style={{ position: "absolute", right: 0, top: "2.75rem", zIndex: 1, padding: "0.5rem", minWidth: "12rem" }}
              >
                <button
                  type="button"
                  className="btn btn-danger"
                  style={{ width: "100%" }}
                  onClick={() => {
                    setMenuOpen(false);
                    setConfirming(true);
                  }}
                >
                  Cancelar el envío
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {order.stage === "DURING" && (
        <div className="card stack">
          {order.trackingNumber && (
            <p className="ui-label">
              {order.carrier ?? "Transportista"} · Guía: {order.trackingNumber}
            </p>
          )}
          <div className="banner">
            ¿Necesitas ayuda? Escríbenos a <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
          </div>
        </div>
      )}

      {confirming && (
        <div className="card stack">
          <p>¿Seguro que deseas cancelar el envío de este pedido? Esta acción no se puede deshacer.</p>
          {cancelError && <div className="banner banner-error">{cancelError}</div>}
          <div className="row">
            <button type="button" className="btn" onClick={() => setConfirming(false)} disabled={canceling}>
              Volver
            </button>
            <button type="button" className="btn btn-danger" onClick={handleCancel} disabled={canceling}>
              {canceling ? "Cancelando…" : "Sí, cancelar el envío"}
            </button>
          </div>
        </div>
      )}

      <div className="card stack">
        <h3>Detalle de la compra</h3>
        <div>
          <p className="ui-label">Número de orden</p>
          <p>{order.contractNumber}</p>
        </div>
        <div>
          <p className="ui-label">Destinatario</p>
          <p>{order.shippingRecipientName}</p>
        </div>
        {address && (
          <div>
            <p className="ui-label">Dirección de envío</p>
            <p>{address}</p>
          </div>
        )}
        {order.saleDate && (
          <div>
            <p className="ui-label">Fecha de compra</p>
            <p>{order.saleDate}</p>
          </div>
        )}
      </div>
    </div>
  );
}
