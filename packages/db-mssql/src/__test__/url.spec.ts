import { describe, it, expect } from "vite-plus/test";

import { isMssqlUrl, parseMssqlUrl } from "../driver/url";

describe("parseMssqlUrl", () => {
  it("reads host, port, user, password and database, percent-decoded", () => {
    expect(parseMssqlUrl("mssql://app%40corp:p%40ss%3Aw%2Frd@db.local:14331/shop%20db")).toEqual({
      server: "db.local",
      port: 14331,
      user: "app@corp",
      password: "p@ss:w/rd",
      database: "shop db",
      options: { encrypt: true, trustServerCertificate: false },
    });
  });

  it("defaults: encrypt on, the server certificate checked, no port, no database", () => {
    expect(parseMssqlUrl("mssql://sa:x@localhost")).toEqual({
      server: "localhost",
      user: "sa",
      password: "x",
      options: { encrypt: true, trustServerCertificate: false },
    });
  });

  it("takes sqlserver:// as an alias and an IPv6 host without brackets", () => {
    expect(parseMssqlUrl("sqlserver://sa:x@[::1]:1433/db")).toMatchObject({
      server: "::1",
      port: 1433,
      database: "db",
    });
  });

  it("maps the query keys", () => {
    expect(
      parseMssqlUrl(
        "mssql://sa:x@h/db?encrypt=false&trustServerCertificate=true&instanceName=SQLEXPRESS&appName=shop&connectTimeout=5000&requestTimeout=0",
      ),
    ).toEqual({
      server: "h",
      user: "sa",
      password: "x",
      database: "db",
      connectionTimeout: 5000,
      requestTimeout: 0,
      options: {
        encrypt: false,
        trustServerCertificate: true,
        instanceName: "SQLEXPRESS",
        appName: "shop",
      },
    });
    expect(parseMssqlUrl("mssql://h?encrypt=0&trustServerCertificate=1").options).toEqual({
      encrypt: false,
      trustServerCertificate: true,
    });
  });

  it("refuses an unknown key (a typo is no silent default), also an inherited name", () => {
    expect(() => parseMssqlUrl("mssql://h?encrpyt=true")).toThrow(
      'Unknown SQL Server connection URL option "encrpyt"',
    );
    expect(() => parseMssqlUrl("mssql://h?constructor=1")).toThrow(
      'Unknown SQL Server connection URL option "constructor"',
    );
  });

  it("refuses bad values", () => {
    expect(() => parseMssqlUrl("mssql://h?encrypt=yes")).toThrow("takes true or false");
    expect(() => parseMssqlUrl("mssql://h?connectTimeout=5s")).toThrow("takes milliseconds");
  });

  it("never puts the URL, the user or the password in an error", () => {
    const urls = [
      "mssql://secret-user:secret-pass@[bad/db",
      "mssql://secret-user:secret-pass@h/db?nope=secret-pass",
      "mssql://secret-user:secret-pass@h/db?encrypt=secret-pass",
      "mssql://secret-user:secret-pass@h/db?connectTimeout=secret-pass",
      "mssql://secret-user:%E0%A4%A@h/db",
    ];
    for (const url of urls) {
      let message = "";
      try {
        parseMssqlUrl(url);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("secret");
      expect(message).not.toContain("%E0");
    }
  });
});

describe("isMssqlUrl", () => {
  it("tells a URL from an ADO connection string", () => {
    expect(isMssqlUrl("mssql://h")).toBe(true);
    expect(isMssqlUrl("SQLServer://h")).toBe(true);
    expect(isMssqlUrl("Server=h;Database=db;User Id=sa;Password=x")).toBe(false);
  });
});
