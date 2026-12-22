import { AnnotationSpec, annotationExample } from "@atscript/core";
import type { TAnnotationsTree, TMessages } from "@atscript/core";
import {
  validateExclusiveWith,
  validateFieldBaseType,
  validateSiblingStringField,
} from "../../shared/annotation-utils";
import { fieldScopes, siblingFieldValues } from "../lsp-scopes";

const CURRENCY_CODE_PATTERN = /^[A-Z0-9]{2,10}$/;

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
          const code = args[0]?.text;
          if (code && !CURRENCY_CODE_PATTERN.test(code)) {
            errors.push({
              message: `@db.amount.currency '${code}': invalid currency code (expected 2–10 uppercase letters or digits)`,
              severity: 1,
              range: token.range,
            });
          }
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
  },
};
