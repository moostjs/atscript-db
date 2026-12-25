/**
 * The digits after the decimal point of each currency, as ISO 4217 lists its
 * minor units (list one of 2026-09-17, and codes withdrawn since 2010).
 *
 * An entry never changes and none is removed: the digits say what a stored
 * number means, so another value here would rescale the rows that exist.
 * `Intl` is no source for them: engines differ (HUF has 0 digits in one
 * browser and 2 in another).
 */
const CODES_BY_DIGITS: Record<number, string> = {
  0: "BIF BYR CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF",
  2:
    "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BOV BRL BSD BTN BWP BYN " +
    "BZD CAD CDF CHE CHF CHW CNY COP COU CRC CUC CUP CVE CZK DKK DOP DZD EEK EGP ERN ETB EUR FJD " +
    "FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD " +
    "KZT LAK LBP LKR LRD LSL LTL LVL MAD MDL MGA MKD MMK MNT MOP MRO MRU MUR MVR MWK MXN MXV MYR " +
    "MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD " +
    "SHP SLE SLL SOS SRD SSP STD STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UYU " +
    "UZS VED VEF VES WST XAD XCD XCG YER ZAR ZMK ZMW ZWG ZWL",
  3: "BHD IQD JOD KWD LYD OMR TND",
  4: "CLF UYW",
};

const DIGITS: ReadonlyMap<string, number> = new Map(
  Object.entries(CODES_BY_DIGITS).flatMap(([digits, codes]) =>
    codes.split(" ").map((code) => [code, Number(digits)] as const),
  ),
);

/**
 * How many digits an amount in this currency has after the decimal point, by
 * ISO 4217: `EUR` 2, `JPY` 0, `KWD` 3. `undefined` for a code that ISO does
 * not list with minor units (`BTC`, `XAU`).
 */
export function currencyDigits(code: string): number | undefined {
  return DIGITS.get(code);
}

/** What a field's `@db.amount.*` annotation says ({@link amountOf}). */
export interface TAmount {
  /** The currency of every row (`@db.amount.currency 'EUR'`, `@db.amount.minor 'EUR'`). */
  currency?: string;
  /** The field of the same object that holds the currency (the `.ref` forms). */
  ref?: string;
  /** The number counts the smallest unit of the currency: `1999` is 19.99 (`@db.amount.minor`). */
  minor: boolean;
  /**
   * Digits after the decimal point, when the model settles them: written in
   * the annotation, or those of a fixed currency. With `ref` alone, look the
   * currency of the row up with {@link currencyDigits}.
   */
  digits?: number;
}

/**
 * The amount a field holds, from its metadata — the four annotations
 * `@db.amount.currency`, `.currency.ref`, `@db.amount.minor` and `.minor.ref`
 * as one answer; `undefined` when the field is no amount. The same on the
 * server and on a type that came from `/meta`.
 */
export function amountOf(metadata: { get(key: string): unknown } | undefined): TAmount | undefined {
  const fixed = metadata?.get("db.amount.currency") as string | undefined;
  if (fixed) return { currency: fixed, minor: false, digits: currencyDigits(fixed) };
  const ref = metadata?.get("db.amount.currency.ref") as string | undefined;
  if (ref) return { ref, minor: false };
  const minor = metadata?.get("db.amount.minor") as
    | { currency: string; digits?: number }
    | undefined;
  if (minor) {
    const { currency, digits = currencyDigits(currency) } = minor;
    return { currency, minor: true, digits };
  }
  const minorRef = metadata?.get("db.amount.minor.ref") as
    | { fieldName: string; digits?: number }
    | undefined;
  return minorRef && { ref: minorRef.fieldName, minor: true, digits: minorRef.digits };
}
