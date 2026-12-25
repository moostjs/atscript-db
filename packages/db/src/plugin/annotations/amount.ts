import {
  AnnotationSpec,
  annotationExample,
  isConst,
  isGroup,
  isPrimitive,
  isRef,
} from "@atscript/core";
import type {
  AtscriptDoc,
  SemanticNode,
  TAnnotationArgument,
  TAnnotationsTree,
  TMessages,
  Token,
} from "@atscript/core";
import {
  annotationTarget,
  getParentStruct,
  getTypeFields,
  isIntegerField,
  validateExclusiveWith,
  validateFieldBaseType,
  validateIncompatible,
  validateSiblingStringField,
} from "../../shared/annotation-utils";
import { currencyDigits } from "../../shared/amount";
import { fieldScopes, siblingFieldValues } from "../lsp-scopes";

const CURRENCY_CODE_PATTERN = /^[A-Z0-9]{2,10}$/;
const MAX_DIGITS = 18;

function validateCurrencyCode(token: Token, code: string | undefined, tag: string): TMessages {
  if (!code || CURRENCY_CODE_PATTERN.test(code)) return [];
  const message = `${tag} '${code}': invalid currency code (expected 2–10 uppercase letters or digits)`;
  return [{ message, severity: 1, range: token.range }];
}

/** The `digits` argument both forms of `@db.amount.minor` take. */
const digitsArgument: TAnnotationArgument = {
  name: "digits",
  type: "number",
  optional: true,
  description:
    "Digits after the decimal point of the main unit, 0 to 18. Default: those of the currency " +
    "in ISO 4217 (EUR 2, JPY 0, KWD 3). Required for a code that ISO does not list ('BTC', 8).",
};

/**
 * What both forms of `@db.amount.minor` ask for: an integer that is no point in
 * time, no `@db.column.precision` beside it, and digits that are known —
 * written, or in ISO 4217 for each of `codes` (those the model names).
 */
function validateMinor(
  token: Token,
  doc: AtscriptDoc,
  tag: string,
  digits: Token | undefined,
  codes: string[],
): TMessages {
  const errors: TMessages = validateFieldBaseType(token, doc, tag, ["number", "long"]);
  const fail = (message: string) => errors.push({ message, severity: 1, range: token.range });
  const field = annotationTarget(token, doc);
  if (field && errors.length === 0) {
    if (isTimestamp(field, doc)) fail(`${tag}: a number.timestamp is a point in time, no amount`);
    else if (!isIntegerField(field, doc)) {
      fail(`${tag} requires an integer field — use number.int (or @expect.int) or long`);
    }
  }
  errors.push(
    ...validateIncompatible(
      token,
      tag,
      [["db.column.precision", "the digits come from the currency or the argument"]],
      doc,
    ),
  );
  if (digits) {
    const value = Number(digits.text);
    if (!Number.isInteger(value) || value < 0 || value > MAX_DIGITS) {
      fail(`${tag}: digits must be a whole number from 0 to ${MAX_DIGITS}`);
    }
    return errors;
  }
  const unknown = codes.find(
    (code) => CURRENCY_CODE_PATTERN.test(code) && currencyDigits(code) === undefined,
  );
  if (unknown) {
    fail(
      `${tag}: ISO 4217 has no digits for '${unknown}' — write them as the second argument, for example 8`,
    );
  }
  return errors;
}

function isTimestamp(field: SemanticNode, doc: AtscriptDoc): boolean {
  const def = field.getDefinition();
  const leaf = isRef(def) ? doc.unwindRef(def)?.def : undefined;
  return isPrimitive(leaf) && !!leaf.tags?.has("timestamp");
}

/** The texts a type allows when it is a text literal or a union of them, else none. */
function textLiterals(def: SemanticNode | undefined, doc: AtscriptDoc, depth = 0): string[] {
  if (!def || depth > 8) return [];
  if (isRef(def)) {
    const unwound = doc.unwindRef(def);
    return textLiterals(unwound?.def, unwound?.doc ?? doc, depth + 1);
  }
  if (isGroup(def)) return def.unwrap().flatMap((member) => textLiterals(member, doc, depth + 1));
  const token = isConst(def) ? def.token("identifier") : undefined;
  return token?.type === "text" ? [token.text] : [];
}

export const dbAmountAnnotations: TAnnotationsTree = {
  amount: {
    currency: {
      $self: new AnnotationSpec({
        description: annotationExample(
          "Hard-coded **currency code** for this amount field. Use when a table stores " +
            "amounts in a single, fixed currency.\n\n" +
            "For per-row currency, use `@db.amount.currency.ref 'fieldName'` instead.\n\n" +
            "Only valid on `decimal` fields — money in floating-point is wrong.",
          "@db.amount.currency 'EUR'",
          "amount: decimal",
        ),
        nodeType: ["prop"],
        multiple: false,
        argument: {
          name: "code",
          type: "string",
          description:
            "Currency code — uppercase 2–10 alphanumerics (ISO 4217 or custom: 'EUR', 'USD', 'BTC').",
        },
        validate(token, args, doc) {
          const errors: TMessages = [];
          errors.push(...validateFieldBaseType(token, doc, "@db.amount.currency", "decimal"));
          errors.push(
            ...validateExclusiveWith(
              token,
              "@db.amount.currency",
              [{ key: "db.amount.currency.ref", displayName: "@db.amount.currency.ref" }],
              doc,
            ),
          );
          errors.push(...validateCurrencyCode(token, args[0]?.text, "@db.amount.currency"));
          return errors;
        },
      }),
      ref: new AnnotationSpec({
        description: annotationExample(
          "Binds this amount to a **sibling field** that holds its currency code. " +
            "Use when each row may have a different currency.\n\n" +
            "The referenced field should be of type `db.currencyCode` (or at least a `string`).\n\n" +
            "Only valid on `decimal` fields.",
          "currency: db.currencyCode",
          "@db.amount.currency.ref 'currency'",
          "amount: decimal",
        ),
        nodeType: ["prop"],
        // Binds to a sibling by name in the DECLARING interface — a referring
        // field's host may not have that sibling, so the binding must not
        // travel (the literal @db.amount.currency form does travel).
        passedWhenReferred: false,
        multiple: false,
        argument: {
          name: "fieldName",
          type: "string",
          description: "Name of the sibling property holding the currency code.",
          valueScope: siblingFieldValues,
          fieldScope: fieldScopes.siblingField,
        },
        validate(token, args, doc) {
          const errors: TMessages = [];
          errors.push(...validateFieldBaseType(token, doc, "@db.amount.currency.ref", "decimal"));
          // Cross-concept refs (currency-ref + unit-ref) on the same field would
          // collide in TableMetadata.quantityRefByField — reject up front.
          errors.push(
            ...validateExclusiveWith(
              token,
              "@db.amount.currency.ref",
              [
                { key: "db.amount.currency", displayName: "@db.amount.currency" },
                { key: "db.unit.ref", displayName: "@db.unit.ref" },
              ],
              doc,
            ),
          );
          errors.push(...validateSiblingStringField(token, args, doc, "@db.amount.currency.ref"));
          return errors;
        },
      }),
    },
    minor: {
      $self: new AnnotationSpec({
        description: annotationExample(
          "An amount stored as a whole number of the currency's **smallest unit**: `1999` is " +
            "19.99 euros. Every row is in this currency.\n\n" +
            "The database, filters, totals and the REST API use the stored number; a user " +
            "interface shows and takes the main unit.\n\n" +
            "Only valid on integers: `number.int` and its sizes, `@expect.int`, `long`. For " +
            "per-row currency, use `@db.amount.minor.ref 'fieldName'` instead.",
          "@db.amount.minor 'EUR'",
          "total: number.int",
          "",
          "@db.amount.minor 'BTC', 8",
          "balance: long",
        ),
        nodeType: ["prop"],
        multiple: false,
        argument: [
          {
            name: "currency",
            type: "string",
            description:
              "Currency code — uppercase 2–10 alphanumerics (ISO 4217 or custom: 'EUR', 'BTC', 'MILES').",
          },
          digitsArgument,
        ],
        validate(token, args, doc) {
          const tag = "@db.amount.minor";
          const code = args[0]?.text;
          return [
            ...validateMinor(token, doc, tag, args[1], code ? [code] : []),
            ...validateExclusiveWith(token, tag, [{ key: "db.amount.minor.ref" }], doc),
            ...validateCurrencyCode(token, code, tag),
          ];
        },
      }),
      ref: new AnnotationSpec({
        description: annotationExample(
          "An amount stored as a whole number of the **smallest unit** of the currency that a " +
            "**sibling field** holds: `1999` is 19.99 in a row with `EUR`, and 1999 in one with " +
            "`JPY`.\n\n" +
            "The referenced field should be of type `db.currencyCode` (or at least a `string`).\n\n" +
            "Only valid on integers: `number.int` and its sizes, `@expect.int`, `long`.",
          "currency: db.currencyCode",
          "@db.amount.minor.ref 'currency'",
          "total: number.int",
        ),
        nodeType: ["prop"],
        // Binds to a sibling by name, like `@db.amount.currency.ref`.
        passedWhenReferred: false,
        multiple: false,
        argument: [
          {
            name: "fieldName",
            type: "string",
            description: "Name of the sibling property holding the currency code.",
            valueScope: siblingFieldValues,
            fieldScope: fieldScopes.siblingField,
          },
          digitsArgument,
        ],
        validate(token, args, doc) {
          const tag = "@db.amount.minor.ref";
          const sibling = getTypeFields(getParentStruct(token, doc), doc)?.get(args[0]?.text ?? "");
          return [
            ...validateMinor(token, doc, tag, args[1], textLiterals(sibling?.getDefinition(), doc)),
            // One quantity ref per field, as with `@db.amount.currency.ref`.
            ...validateExclusiveWith(
              token,
              tag,
              [{ key: "db.amount.minor" }, { key: "db.unit.ref" }],
              doc,
            ),
            ...validateSiblingStringField(token, args, doc, tag),
          ];
        },
      }),
    },
  },
};
