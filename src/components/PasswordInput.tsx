import { useState, type InputHTMLAttributes } from "react";
import { clearInvalid, englishInvalid } from "../lib/formValidation";
import { EyeIcon, EyeOffIcon } from "./icons";

/**
 * A password box with a show/hide eye button, and validation messages in
 * English (see lib/formValidation.ts). Drop-in for `<input type="password">`.
 */
export default function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const [visible, setVisible] = useState(false);
  const { onInput, onInvalid, ...rest } = props;
  return (
    <div className="password-field">
      <input
        {...rest}
        type={visible ? "text" : "password"}
        onInvalid={(e) => {
          englishInvalid(e);
          onInvalid?.(e);
        }}
        onInput={(e) => {
          clearInvalid(e);
          onInput?.(e);
        }}
      />
      <button
        type="button"
        className="password-toggle"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? "Hide password" : "Show password"}
        title={visible ? "Hide password" : "Show password"}
      >
        {visible ? <EyeOffIcon /> : <EyeIcon />}
      </button>
    </div>
  );
}
