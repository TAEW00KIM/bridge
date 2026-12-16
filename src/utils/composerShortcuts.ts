export interface BackspaceAttachmentCheck {
  key: string;
  isComposing: boolean;
  valueLength: number;
  attachmentCount: number;
  hasMetaOrCtrlOrAlt: boolean;
}

/** Remove the last attachment when Backspace is pressed in an empty composer input. */
export function shouldRemoveAttachmentOnBackspace(input: BackspaceAttachmentCheck): boolean {
  if (input.key !== "Backspace") return false;
  if (input.isComposing || input.hasMetaOrCtrlOrAlt) return false;
  return input.valueLength === 0 && input.attachmentCount > 0;
}

export interface GlobalEscapeAbortCheck {
  key: string;
  defaultPrevented: boolean;
  isComposing: boolean;
  running: boolean;
  hasOpenOverlay: boolean;
  insideTerminal: boolean;
  insideEditableInput: boolean;
}

/** Decide whether a window-level Escape key press should abort the active running turn. */
export function shouldAbortOnGlobalEscape(input: GlobalEscapeAbortCheck): boolean {
  if (input.key !== "Escape") return false;
  if (input.defaultPrevented || input.isComposing) return false;
  if (!input.running || input.hasOpenOverlay) return false;
  if (input.insideTerminal || input.insideEditableInput) return false;
  return true;
}
