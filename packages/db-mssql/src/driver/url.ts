import type { TMssqlConfig } from "../types";

/** `mssql://` and its alias `sqlserver://`. */
const URL_SCHEME = /^(?:mssql|sqlserver):\/\//i;

/** Whether `uri` is a connection URL ({@link parseMssqlUrl}) rather than an ADO connection string. */
export function isMssqlUrl(uri: string): boolean {
  return URL_SCHEME.test(uri);
}

/** The query keys a URL may carry, each with how it lands in the node-mssql config. */
const QUERY_KEYS: Record<string, (config: TUrlConfig, value: string, key: string) => void> = {
  encrypt: (c, v, k) => {
    c.options.encrypt = flag(k, v);
  },
  trustServerCertificate: (c, v, k) => {
    c.options.trustServerCertificate = flag(k, v);
  },
  instanceName: (c, v) => {
    c.options.instanceName = v;
  },
  appName: (c, v) => {
    c.options.appName = v;
  },
  connectTimeout: (c, v, k) => {
    c.connectionTimeout = millis(k, v);
  },
  requestTimeout: (c, v, k) => {
    c.requestTimeout = millis(k, v);
  },
};

type TUrlConfig = {
  server: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  connectionTimeout?: number;
  requestTimeout?: number;
  options: Record<string, unknown>;
};

/**
 * The node-mssql config of a connection URL:
 * `mssql://user:password@host[:port][/database][?key=value&…]`
 * (`sqlserver://` alike). The user, password and database are
 * percent-decoded. Query keys: `encrypt` (default `true`),
 * `trustServerCertificate` (default `false`), `instanceName`, `appName`,
 * `connectTimeout` and `requestTimeout` (milliseconds).
 *
 * An error names what is wrong, never the URL, so a password cannot leak
 * through it.
 *
 * @throws for a malformed URL, an unknown query key or a bad value
 */
export function parseMssqlUrl(uri: string): TMssqlConfig {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    // Node's own error carries the input
    throw new Error("The SQL Server connection URL is malformed");
  }
  if (!URL_SCHEME.test(uri)) {
    throw new Error("A SQL Server connection URL starts with mssql:// or sqlserver://");
  }
  if (!url.hostname) {
    throw new Error("The SQL Server connection URL names no host");
  }
  const config: TUrlConfig = {
    // `[::1]` → `::1`
    server: url.hostname.replace(/^\[(.*)\]$/, "$1"),
    options: { encrypt: true, trustServerCertificate: false },
  };
  if (url.port) config.port = Number(url.port);
  if (url.username) config.user = decode(url.username, "user name");
  if (url.password) config.password = decode(url.password, "password");
  const database = url.pathname.replace(/^\//, "");
  if (database) config.database = decode(database, "database name");
  for (const [key, value] of url.searchParams) {
    const apply = Object.hasOwn(QUERY_KEYS, key) ? QUERY_KEYS[key] : undefined;
    if (!apply) {
      throw new Error(
        `Unknown SQL Server connection URL option "${key}" (known: ${Object.keys(QUERY_KEYS).join(", ")})`,
      );
    }
    apply(config, value, key);
  }
  return config;
}

function decode(value: string, what: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`The ${what} in the SQL Server connection URL is not valid percent-encoding`);
  }
}

function flag(key: string, value: string): boolean {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`SQL Server connection URL option "${key}" takes true or false`);
}

function millis(key: string, value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(
      `SQL Server connection URL option "${key}" takes milliseconds (a whole number)`,
    );
  }
  return Number(value);
}
