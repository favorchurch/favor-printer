import { describe, expect, it } from "vitest";

import { CUT_LABELS_DIALOG, cutLabelsFromResponse } from "./setupChoice";

describe("the cut-labels dialog", () => {
  const modeOf = (label: string) => cutLabelsFromResponse(CUT_LABELS_DIALOG.buttons.indexOf(label));

  it("sends tear-off for No, cutter mode for Yes, and nothing for Cancel", () => {
    expect(modeOf("No, tear off")).toBe(false);
    expect(modeOf("Yes, cut")).toBe(true);
    expect(modeOf("Cancel")).toBeNull();
  });

  it("makes No the default and Cancel the answer for Escape", () => {
    expect(CUT_LABELS_DIALOG.buttons[CUT_LABELS_DIALOG.defaultId]).toBe("No, tear off");
    expect(CUT_LABELS_DIALOG.buttons[CUT_LABELS_DIALOG.cancelId]).toBe("Cancel");
  });
});
