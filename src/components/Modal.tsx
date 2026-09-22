import { useEffect, type ReactNode } from "react";

/**
 * First modal/dialog in this app (every confirm-style flow before this was
 * an inline expand-in-place card — DeleteOrderButton, ForShippingStatusCell,
 * EditableRemarks' popover). Built generically so it can be reused later,
 * not just for GenerateReportsPreviewModal.
 */
export default function Modal({
  onClose,
  children,
  labelledBy,
  width = "48rem",
  closeDisabled = false,
}: {
  onClose: () => void;
  children: ReactNode;
  labelledBy?: string;
  width?: string;
  /** Ignores Escape/backdrop-click while true — e.g. a request is in flight. */
  closeDisabled?: boolean;
}) {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !closeDisabled) onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose, closeDisabled]);

  return (
    <div className="modal-backdrop" onClick={() => !closeDisabled && onClose()}>
      <div
        className="card modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        style={{ width }}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
