/**
 * Live column facts in the spelling the adapter's DDL writes, so schema sync
 * compares like with like: the column type (`liveTypeText`), a default
 * constraint's definition (`modelDefault`), and a `@db.mssql.type` override
 * (`canonicalTypeText`, the server's default sizes filled in). Pure.
 */
import { NOW_MS_SQL, UUID_SQL } from "../quote";

/** The `sys.columns` / `sys.types` facts of one column that make its type. */
export interface TLiveTypeRow {
  /** `sys.types.name` (an alias type's own name). */
  type: string;
  /** `TYPE_NAME(system_type_id)`: the built-in type under an alias type. */
  baseType: string;
  /** `sys.types.is_user_defined`. */
  udt: boolean | number;
  /** `sys.types.is_assembly_type` (a CLR type: `geography`, `hierarchyid`, …). */
  clr: boolean | number;
  /** Bytes; -1 for MAX. */
  maxLength: number;
  precision: number;
  scale: number;
}

/**
 * The type text of a live column, as `mssqlTypeFromField` spells it:
 * `NVARCHAR(255)` / `NVARCHAR(MAX)`, `NCHAR(36)`, `VARCHAR(n)`, `DECIMAL(p,s)`,
 * `DATETIME2(s)`, `FLOAT` (`REAL` for a 4-byte float), `VECTOR(n)` (8 bytes
 * of header and 4 per dimension; SQL Server 2025), and the upper-cased name
 * otherwise (`BIGINT`, `BIT`, `GEOGRAPHY`). An alias type reports its
 * built-in type.
 */
export function liveTypeText(row: TLiveTypeRow): string {
  const alias = Boolean(row.udt) && !row.clr;
  const name = (alias ? row.baseType : row.type).toUpperCase();
  const size = (n: number) => (row.maxLength === -1 ? "MAX" : String(n));
  switch (name) {
    case "NVARCHAR":
    case "NCHAR": {
      return `${name}(${size(row.maxLength / 2)})`;
    }
    case "VARCHAR":
    case "CHAR":
    case "VARBINARY":
    case "BINARY": {
      return `${name}(${size(row.maxLength)})`;
    }
    case "DECIMAL":
    case "NUMERIC": {
      return `${name}(${row.precision},${row.scale})`;
    }
    case "DATETIME2":
    case "DATETIMEOFFSET":
    case "TIME": {
      return `${name}(${row.scale})`;
    }
    case "VECTOR": {
      return `VECTOR(${(row.maxLength - 8) / 4})`;
    }
    default: {
      return name;
    }
  }
}

/** `FLOAT(n)`: `REAL` up to 24 bits of mantissa, else `FLOAT` (53). */
function floatType(bits: number): string {
  return bits <= 24 ? "REAL" : "FLOAT";
}

/** The size the server gives a type written without one (`DATETIME2` is `DATETIME2(7)`). */
const DEFAULT_SIZES: Record<string, string> = {
  DECIMAL: "(18,0)",
  NUMERIC: "(18,0)",
  DATETIME2: "(7)",
  DATETIMEOFFSET: "(7)",
  TIME: "(7)",
  CHAR: "(1)",
  NCHAR: "(1)",
  VARCHAR: "(1)",
  NVARCHAR: "(1)",
  BINARY: "(1)",
  VARBINARY: "(1)",
};

/**
 * A `@db.mssql.type` override in {@link liveTypeText}'s spelling: upper case,
 * no whitespace, `FLOAT(53)` → `FLOAT`, `FLOAT(1…24)` → `REAL`, `INTEGER` →
 * `INT`, `DEC` → `DECIMAL`, `DOUBLE PRECISION` → `FLOAT`, and the size the
 * server gives a type written without one: `DECIMAL` / `NUMERIC` →
 * `(18,0)`, `DECIMAL(5)` → `(5,0)`, `DATETIME2` / `DATETIMEOFFSET` / `TIME`
 * → `(7)`, the character and binary types → `(1)`.
 */
export function canonicalTypeText(text: string): string {
  const upper = text
    .toUpperCase()
    .replace(/^\s*DOUBLE\s+PRECISION\s*$/, "FLOAT")
    .replace(/\s+/g, "")
    .replace(/^DEC(?=\(|$)/, "DECIMAL");
  if (upper === "INTEGER") return "INT";
  const float = /^FLOAT\((\d+)\)$/.exec(upper);
  if (float) return floatType(Number(float[1]));
  const precisionOnly = /^(DECIMAL|NUMERIC)\((\d+)\)$/.exec(upper);
  if (precisionOnly) return `${precisionOnly[1]}(${precisionOnly[2]},0)`;
  return upper + (DEFAULT_SIZES[upper] ?? "");
}

/** A function default's text without spaces, brackets and case: the server stores its own spelling. */
const fnText = (sql: string): string => sql.replace(/[\s[\]]/g, "").toLowerCase();

/** The default text of `@db.default.now` (the DDL's {@link NOW_MS_SQL}) as {@link fnText} compares it. */
const NOW_DEFINITION = fnText(NOW_MS_SQL);

/** The default text of `@db.default.uuid` (the DDL's {@link UUID_SQL}) as {@link fnText} compares it. */
const UUID_DEFINITION = fnText(UUID_SQL);

/** A numeric literal as the server prints one (`-5`, `12.50`, `1.0e+021`, `9007199254740993.`). */
const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** The index of the `)` that closes the `(` at `open`, skipping string literals; -1 when none. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'") {
      // skip the literal ('' is a quote inside it)
      i++;
      while (i < text.length && !(text[i] === "'" && text[i + 1] !== "'")) {
        i += text[i] === "'" ? 2 : 1;
      }
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/** `text` without the parentheses that enclose all of it (`((1))` → `1`). */
function stripOuterParens(text: string): string {
  let t = text.trim();
  while (t.startsWith("(") && closingParen(t, 0) === t.length - 1) {
    t = t.slice(1, -1).trim();
  }
  return t;
}

/** The text of one string literal (`N'it''s'` → `it's`), or `undefined` when `text` is not exactly one. */
function unquote(text: string): string | undefined {
  const m = /^N?'((?:[^']|'')*)'$/s.exec(text);
  return m ? m[1]!.replace(/''/g, "'") : undefined;
}

/**
 * A live default as schema sync compares it with the model's
 * (`serializeDefaultValue`): `fn:increment` for an IDENTITY column,
 * `undefined` without a default constraint, `fn:now` / `fn:uuid` for the
 * adapter's function defaults, a string literal unquoted, a numeric literal
 * without a leading `+` or trailing `.` (`((12.50))` → `12.50`); any other
 * text as it is, so it shows as a default change.
 *
 * @param definition - `sys.default_constraints.definition`, `null` for none
 * @param identity - the column is an IDENTITY
 */
export function modelDefault(definition: string | null, identity: boolean): string | undefined {
  if (identity) return "fn:increment";
  if (definition === null) return undefined;
  const text = stripOuterParens(definition);
  const fn = fnText(text);
  if (fn === NOW_DEFINITION) return "fn:now";
  if (fn === UUID_DEFINITION) return "fn:uuid";
  const literal = unquote(text);
  if (literal !== undefined) return literal;
  if (NUMERIC_RE.test(text)) return text.replace(/^\+/, "").replace(/\.$/, "");
  return text;
}
