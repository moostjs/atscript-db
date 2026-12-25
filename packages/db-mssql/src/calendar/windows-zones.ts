import { WINDOWS_ZONES_TEXT } from "./windows-zones.gen";

/**
 * The IANA → Windows zone list, one line per Windows name:
 * `<Windows name>=<IANA name> <IANA name> …` — parsed the way the Java
 * adapter parses the same file (`MssqlDialect.zones()`): a later line wins
 * for an IANA name listed twice.
 */
export function parseWindowsZones(text: string): Map<string, string> {
  const zones = new Map<string, string>();
  for (const line of text.split("\n")) {
    const is = line.indexOf("=");
    if (is < 0) continue;
    const windows = line.slice(0, is);
    for (const zone of line.slice(is + 1).split(" ")) zones.set(zone, windows);
  }
  return zones;
}

let zones: Map<string, string> | undefined;

/**
 * The Windows (SQL Server) name of IANA zone `tz` — what `AT TIME ZONE`
 * takes — or `undefined` when the list has none (`Antarctica/Troll`). The
 * list is the Java adapter's `windows-zones.txt`, parsed once.
 */
export function windowsZoneOf(tz: string): string | undefined {
  zones ??= parseWindowsZones(WINDOWS_ZONES_TEXT);
  return zones.get(tz);
}
