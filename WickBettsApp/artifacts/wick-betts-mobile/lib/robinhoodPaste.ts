// Paste-back Robinhood sign-in: which text to submit (robinhoodPaste.test.ts).

/** True when the text holds both the code and the complete state (the server's states are 24 characters). */
export function hasSignInCode(text: string): boolean {
  return /[?&]code=[^&\s]+/.test(text) && /[?&]state=[^&\s]{24,}/.test(text);
}

/** The address in the box wins over the clipboard, which may hold something else by now. */
export function addressToSubmit(box: string, clipboard: string): string {
  if (hasSignInCode(box)) return box.trim();
  if (hasSignInCode(clipboard)) return clipboard.trim();
  return box.trim() || clipboard.trim();
}
