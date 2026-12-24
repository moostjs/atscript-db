import { describe, it, expect } from "vite-plus/test";

import { DB_ERROR_MESSAGES } from "../validator";

describe("DB_ERROR_MESSAGES", () => {
  it("holds a non-empty English template per code", () => {
    for (const [code, template] of Object.entries(DB_ERROR_MESSAGES)) {
      expect(code).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(template).not.toBe("");
    }
    expect(Object.isFrozen(DB_ERROR_MESSAGES)).toBe(true);
  });

  it("only the template of an entry code names params", () => {
    const named = Object.entries(DB_ERROR_MESSAGES).filter(([, text]) => /\{\w+\}/.test(text));
    expect(named.map(([code]) => code)).toEqual(["FK_RESTRICT"]);
  });
});
