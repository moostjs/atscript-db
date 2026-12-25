import { readFileSync } from "node:fs";

import { describe, it, expect } from "vite-plus/test";
import { checkTimeZone } from "@uniqu/core";

import { WINDOWS_ZONES_TEXT } from "../calendar/windows-zones.gen";
import { parseWindowsZones, windowsZoneOf } from "../calendar/windows-zones";

// The IANA → Windows zone list (calendar/windows-zones.*): the Java adapter's
// file, byte for byte, shipped as a generated string.

describe("the Windows zone list", () => {
  it("the generated module is windows-zones.txt (run scripts/windows-zones.mjs after a change)", () => {
    const text = readFileSync(new URL("../calendar/windows-zones.txt", import.meta.url), "utf8");
    expect(WINDOWS_ZONES_TEXT).toBe(text);
  });

  it("maps every zone the core accepts but Antarctica/Troll", () => {
    const accepted = new Set<string>();
    const names = [
      ...Intl.supportedValuesOf("timeZone"),
      ...Array.from({ length: 14 }, (_, i) => [`Etc/GMT+${i + 1}`, `Etc/GMT-${i + 1}`]).flat(),
    ];
    for (const name of names) {
      const check = checkTimeZone(name);
      if (check.ok) accepted.add(check.tz);
    }
    expect(accepted.size).toBeGreaterThan(400);
    expect([...accepted].filter((tz) => windowsZoneOf(tz) === undefined)).toEqual([
      "Antarctica/Troll",
    ]);
  });

  it("resolves offsets, half hours and the date line", () => {
    expect(windowsZoneOf("Asia/Kolkata")).toBe("India Standard Time");
    expect(windowsZoneOf("Etc/GMT-14")).toBe("Line Islands Standard Time");
    expect(windowsZoneOf("Pacific/Pago_Pago")).toBe("UTC-11");
    expect(windowsZoneOf("Europe/Berlin")).toBe("W. Europe Standard Time");
    expect(windowsZoneOf("UTC")).toBe("UTC");
    expect(windowsZoneOf("Nowhere/City")).toBeUndefined();
  });

  it("parses the way the Java adapter does: a later line wins, blank lines skipped", () => {
    const zones = parseWindowsZones("A Time=X/One X/Two\n\nB Time=X/Two\n");
    expect([...zones]).toEqual([
      ["X/One", "A Time"],
      ["X/Two", "B Time"],
    ]);
  });
});
