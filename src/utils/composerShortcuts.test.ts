import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shouldAbortOnGlobalEscape, shouldRemoveAttachmentOnBackspace } from "./composerShortcuts.js";

describe("shouldRemoveAttachmentOnBackspace", () => {
  it("returns true when input is empty and at least one attachment exists", () => {
    assert.equal(
      shouldRemoveAttachmentOnBackspace({
        key: "Backspace",
        isComposing: false,
        valueLength: 0,
        attachmentCount: 2,
        hasMetaOrCtrlOrAlt: false,
      }),
      true
    );
  });

  it("returns false when text is present, no attachments exist, composing, or modifier held", () => {
    assert.equal(
      shouldRemoveAttachmentOnBackspace({
        key: "Backspace",
        isComposing: false,
        valueLength: 1,
        attachmentCount: 1,
        hasMetaOrCtrlOrAlt: false,
      }),
      false
    );
    assert.equal(
      shouldRemoveAttachmentOnBackspace({
        key: "Backspace",
        isComposing: false,
        valueLength: 0,
        attachmentCount: 0,
        hasMetaOrCtrlOrAlt: false,
      }),
      false
    );
    assert.equal(
      shouldRemoveAttachmentOnBackspace({
        key: "Backspace",
        isComposing: true,
        valueLength: 0,
        attachmentCount: 1,
        hasMetaOrCtrlOrAlt: false,
      }),
      false
    );
    assert.equal(
      shouldRemoveAttachmentOnBackspace({
        key: "Backspace",
        isComposing: false,
        valueLength: 0,
        attachmentCount: 1,
        hasMetaOrCtrlOrAlt: true,
      }),
      false
    );
  });
});

describe("shouldAbortOnGlobalEscape", () => {
  it("returns true when running with no overlays and outside terminal/inputs", () => {
    assert.equal(
      shouldAbortOnGlobalEscape({
        key: "Escape",
        defaultPrevented: false,
        isComposing: false,
        running: true,
        hasOpenOverlay: false,
        insideTerminal: false,
        insideEditableInput: false,
      }),
      true
    );
  });

  it("returns false when idle, overlay open, composing, already handled, or inside terminal/input", () => {
    const base = {
      key: "Escape",
      defaultPrevented: false,
      isComposing: false,
      running: true,
      hasOpenOverlay: false,
      insideTerminal: false,
      insideEditableInput: false,
    };
    assert.equal(shouldAbortOnGlobalEscape({ ...base, running: false }), false);
    assert.equal(shouldAbortOnGlobalEscape({ ...base, hasOpenOverlay: true }), false);
    assert.equal(shouldAbortOnGlobalEscape({ ...base, isComposing: true }), false);
    assert.equal(shouldAbortOnGlobalEscape({ ...base, defaultPrevented: true }), false);
    assert.equal(shouldAbortOnGlobalEscape({ ...base, insideTerminal: true }), false);
    assert.equal(shouldAbortOnGlobalEscape({ ...base, insideEditableInput: true }), false);
  });
});
