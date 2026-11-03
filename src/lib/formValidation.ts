import type { FormEvent } from "react";

/**
 * Browsers show their own validation bubble ("Please fill out this field",
 * "Increase the length to 12 characters…") in the browser's language — Spanish
 * on the team's machines — which breaks this app's rule that everything a
 * person reads is English. These handlers replace that text with English.
 *
 * Use as `onInvalid={englishInvalid}` + `onInput={clearInvalid}` on an input.
 * (onInvalid must set the message; onInput must clear it, or the input would
 * stay invalid after the person fixes it.)
 */
export function englishInvalid(e: FormEvent<HTMLInputElement>): void {
  const el = e.currentTarget;
  const v = el.validity;
  let message = "";
  if (v.valueMissing) message = el.type === "checkbox" ? "Please tick this box." : "Please fill out this field.";
  else if (v.typeMismatch) message = el.type === "email" ? "Please enter a valid email address." : "Please enter a valid value.";
  else if (v.tooShort) message = `Please use at least ${el.minLength} characters (you have entered ${el.value.length}).`;
  else if (v.patternMismatch) message = "Please match the requested format.";
  el.setCustomValidity(message);
}

export function clearInvalid(e: FormEvent<HTMLInputElement>): void {
  e.currentTarget.setCustomValidity("");
}
