import smartCremationLogo from "../assets/smart-cremation-logo.png";
import updUrnsLogo from "../assets/upd-urns-logo.png";

/** Replaces the old plain-text "Smart Cremation" sidebar title — shared by the staff Layout and its Smart Access mirror. Hidden entirely while the sidebar is collapsed, same as the text it replaced. */
export default function BrandLogos() {
  return (
    <div className="stack" style={{ gap: "0.3rem", padding: "0 var(--space-2)" }}>
      <img src={smartCremationLogo} alt="Smart Cremation" style={{ height: "1.35rem", width: "auto", maxWidth: "100%", objectFit: "contain" }} />
      <img src={updUrnsLogo} alt="UPD Urns" style={{ height: "1.75rem", width: "auto", objectFit: "contain" }} />
    </div>
  );
}
