/**
 * The tray menu's "Cut labels automatically?" dialog. Electron reports the index of the button pressed,
 * so the button list, the default and the mapping below must change together.
 */
export const CUT_LABELS_DIALOG: { buttons: string[]; defaultId: number; cancelId: number } = {
  buttons: ["No, tear off", "Yes, cut", "Cancel"],
  defaultId: 0,
  cancelId: 2,
};

/** true for "Yes, cut" (cutter mode), false for "No, tear off" (tear-off mode), null for Cancel. */
export function cutLabelsFromResponse(response: number): boolean | null {
  if (response === CUT_LABELS_DIALOG.cancelId) return null;
  return response === 1;
}
