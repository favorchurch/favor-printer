import { describe, expect, it } from "vitest";

import { createPrefsStore, DEFAULT_PREFS, parsePrefs, type PrefsFileSystem } from "./prefs";

function memoryFs(initial: string | null = null) {
  let content = initial;
  const writes: string[] = [];
  const fs: PrefsFileSystem = {
    read: async () => content,
    write: async (_file, data) => {
      content = data;
      writes.push(data);
    },
  };
  return { fs, writes, content: () => content };
}

describe("parsePrefs", () => {
  it("falls back to defaults for anything that is not an object", () => {
    for (const raw of [null, undefined, 42, "x", []]) expect(parsePrefs(raw)).toEqual(DEFAULT_PREFS);
  });

  it("keeps valid values", () => {
    const prefs = {
      openAtLogin: false,
      channel: "preview",
      selectedPrinterId: "usb://z/1",
      queue: "Favor_S1",
      pairedUsbSerial: null,
      label: "Front desk",
      printerName: "Lobby Zebra",
      campusId: 7,
      revoked: true,
      setupComplete: true,
      cutLabels: true,
      appliedCutModes: { Favor_S1: true, Backup: false },
    };
    expect(parsePrefs(prefs)).toEqual(prefs);
  });

  it("drops each invalid field on its own", () => {
    expect(
      parsePrefs({ openAtLogin: "yes", channel: "nightly", selectedPrinterId: 5, queue: "", label: "x".repeat(500), printerName: "x".repeat(500), campusId: "7", revoked: "true", setupComplete: 1, cutLabels: "yes", appliedCutModes: [true] }),
    ).toEqual(DEFAULT_PREFS);
  });

  it("keeps cut labels off unless it is stored as true", () => {
    expect(DEFAULT_PREFS.cutLabels).toBe(false);
    expect(parsePrefs({}).cutLabels).toBe(false);
    expect(parsePrefs({ cutLabels: 1 }).cutLabels).toBe(false);
    expect(parsePrefs({ cutLabels: true }).cutLabels).toBe(true);
  });

  it("keeps the last cut mode per queue only where it is a boolean under a usable name", () => {
    expect(DEFAULT_PREFS.appliedCutModes).toEqual({});
    expect(parsePrefs({}).appliedCutModes).toEqual({});
    expect(parsePrefs({ appliedCutModes: { Favor_S1: true, Backup: false, Damaged: "yes", Other: 1, Missing: null, "": true } }).appliedCutModes)
      .toEqual({ Favor_S1: true, Backup: false });
    // The longest queue name CUPS accepts (127) is kept; one character more is dropped.
    expect(parsePrefs({ appliedCutModes: { ["x".repeat(127)]: true } }).appliedCutModes).toEqual({ ["x".repeat(127)]: true });
    expect(parsePrefs({ appliedCutModes: { ["x".repeat(128)]: true } }).appliedCutModes).toEqual({});
    expect(parsePrefs({ appliedCutModes: "Favor_S1" }).appliedCutModes).toEqual({});
  });

  it.each([["a fraction", 7.5], ["a string", "7"], ["not finite", Infinity], ["null", null]])("drops a campus id that is %s", (_title, campusId) => {
    expect(parsePrefs({ campusId }).campusId).toBeNull();
  });

  it("ignores fields it does not know, so a token can never be carried through", () => {
    const parsed = parsePrefs({ token: "secret", relayId: "r", channel: "stable" });
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(DEFAULT_PREFS).sort());
  });
});

describe("createPrefsStore", () => {
  it("starts from defaults when there is no file", async () => {
    const { fs } = memoryFs();
    const store = createPrefsStore({ file: "/p.json", fs });
    await expect(store.load()).resolves.toEqual(DEFAULT_PREFS);
  });

  it("starts from defaults when the file is damaged", async () => {
    const { fs } = memoryFs("{not json");
    await expect(createPrefsStore({ file: "/p.json", fs }).load()).resolves.toEqual(DEFAULT_PREFS);
  });

  it("starts from defaults when the file cannot be read", async () => {
    const store = createPrefsStore({
      file: "/p.json",
      fs: {
        read: async () => {
          throw new Error("EACCES");
        },
        write: async () => undefined,
      },
    });
    await expect(store.load()).resolves.toEqual(DEFAULT_PREFS);
  });

  it("saves updates and reads them back", async () => {
    const { fs, content } = memoryFs();
    const store = createPrefsStore({ file: "/p.json", fs });
    await store.load();
    await store.update({ openAtLogin: false, channel: "preview" });

    expect(store.get()).toMatchObject({ openAtLogin: false, channel: "preview" });
    const reloaded = createPrefsStore({ file: "/p.json", fs: { read: async () => content(), write: async () => undefined } });
    await expect(reloaded.load()).resolves.toMatchObject({ openAtLogin: false, channel: "preview" });
  });

  it("validates what it is given", async () => {
    const { fs } = memoryFs();
    const store = createPrefsStore({ file: "/p.json", fs });
    await store.load();
    await store.update({ channel: "nightly" as never });
    expect(store.get().channel).toBe("stable");
  });

  it("writes in the order updates were made", async () => {
    const { fs, writes } = memoryFs();
    const store = createPrefsStore({ file: "/p.json", fs });
    await store.load();
    await Promise.all([store.update({ label: "one" }), store.update({ label: "two" }), store.update({ label: "three" })]);
    expect(writes.map((text) => (JSON.parse(text) as { label: string }).label)).toEqual(["one", "two", "three"]);
  });

  it("never writes a credential field", async () => {
    const { fs, content } = memoryFs();
    const store = createPrefsStore({ file: "/p.json", fs });
    await store.load();
    await store.update({ label: "Front desk" });
    expect(content()).not.toMatch(/token|secret|password/i);
  });
});
