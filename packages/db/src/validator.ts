export { createDbValidatorPlugin } from "./db-validator-plugin";
export { DB_VALIDATOR_MESSAGES } from "./db-validator-messages";
export type { TDbValidatorErrorCode } from "./db-validator-messages";
export { DB_ERROR_MESSAGES } from "./db-error-messages";
export type { TDbErrorMessageCode } from "./db-error-messages";
export { buildValidationContext } from "./db-validator-plugin";
export type { DbValidationContext, ValidationContext } from "./db-validator-plugin";
export { isDbFieldOp } from "./ops";
export type { TDbFieldOp, TDbCas, TDbVersion } from "./ops";
export { getKeyProps } from "./patch/patch-types";
export type { TArrayPatch, TDbPatch } from "./patch/patch-types";

// Re-export field & array op helpers (browser-safe convenience)
export { $inc, $dec, $mul, $cas, $replace, $insert, $upsert, $update, $remove } from "./ops";
// `$cas` extraction/validation — shared by the server write paths and the
// db-client `$cas` lift so both produce the same INVALID_QUERY messages.
export { separateCas, reconcileCas } from "./ops";
export { DbError } from "./db-error";
export { isPlainObject, isEmptyObject } from "./shared/object";
// `@normalize.*` on write payloads — shared by the write paths and db-client
export { normalizeWritePayload } from "./shared/normalize-write";
// Fields the server stamps on every update (`@db.onUpdate.now` / `.inc`),
// the columns it fills on insert (`@db.default*`), and the
// write lifecycle (`@db.writable.create` / `.update`)
export {
  SERVER_STAMPED_ON_UPDATE_KEYS,
  isServerStampedOnUpdate,
  DEFAULTED_ON_INSERT_KEYS,
  isDefaultedOnInsert,
  WRITABLE_KEYS,
  writableIn,
} from "./shared/server-stamped";
// Where a patch may send a partial object (`@db.patch.strategy "merge"`)
export { mergeStrategyPaths } from "./shared/merge-paths";
// The fields a patch may leave out of a replaced object without clearing them
export { writeOnlyPaths } from "./shared/write-only-paths";
export { isNavRelation } from "./shared/nav-relation";

import {
  type TAtscriptAnnotatedType,
  type TAtscriptTypeObject,
  type TValidatorOptions,
  type TValidatorPlugin,
  type Validator,
} from "@atscript/typescript/utils";

import { createDbValidatorPlugin } from "./db-validator-plugin";
import { mergeStrategyPaths } from "./shared/merge-paths";
import { isNavRelation } from "./shared/nav-relation";

/** Write operation mode for validator configuration. */
export type ValidatorMode = "insert" | "patch" | "replace";

/** Singleton db validator plugin — stateless, safe to share across all validators. */
export const dbPlugin = createDbValidatorPlugin();

/**
 * Builds a validator for a given write mode.
 *
 * Shared between server-side (`AtscriptDbTable`) and client-side (`ClientValidator`).
 * Both use the same plugin, same `replace`, same `partial` logic.
 *
 * @param type - The annotated type to validate against.
 * @param mode - The write operation mode.
 * @param extraPlugins - Additional adapter-specific plugins (prepended before the db plugin).
 * @param opts - `unknownProps` overrides the validator's unknown-property policy
 *   (used by db-client's `lenientWrites`, where the served type may be a
 *   projection of the full server-side type).
 */
export function buildDbValidator(
  type: TAtscriptAnnotatedType,
  mode: ValidatorMode,
  extraPlugins?: TValidatorPlugin[],
  opts?: { unknownProps?: "strip" | "ignore" | "error" },
): Validator<any> {
  return type.validator(dbValidatorOptions(type, mode, extraPlugins, opts));
}

/**
 * The validator options {@link buildDbValidator} builds a write mode's
 * validator with — what {@link normalizeWritePayload} judges union branches
 * with, so normalization and validation agree.
 */
export function dbValidatorOptions(
  type: TAtscriptAnnotatedType,
  mode: ValidatorMode,
  extraPlugins?: TValidatorPlugin[],
  opts?: { unknownProps?: "strip" | "ignore" | "error" },
): Partial<TValidatorOptions> {
  const plugins = extraPlugins ? [...extraPlugins, dbPlugin] : [dbPlugin];
  return {
    plugins,
    partial:
      mode === "patch" ? buildPatchPartial(collectNavRoots(type), mergeStrategyPaths(type)) : false,
    replace: forceNavNonOptional,
    ...(opts?.unknownProps ? { unknownProps: opts.unknownProps } : {}),
  };
}

/**
 * Path-aware `partial` callback for patch/update validation — the single
 * implementation shared by the server's `bulkUpdate` validator and the
 * client's patch preflight:
 *
 * - the root object is partial (a patch names only the fields it touches)
 * - nav-relation subtrees are partial (nested data is validated by its own table)
 * - the objects in `mergePaths` ({@link mergeStrategyPaths}) are partial: a
 *   `@db.patch.strategy "merge"` object a patch reaches by its own path is
 *   merged per leaf, so absent keys survive server-side by design
 *
 * Every other nested object stays strict: it is written as a whole (replace
 * semantics, or part of an array element, a union member, a JSON or an
 * encrypted value), so its required fields really are required.
 */
export function buildPatchPartial(
  navPaths: ReadonlySet<string>,
  mergePaths: ReadonlySet<string>,
): (def: TAtscriptAnnotatedType<TAtscriptTypeObject>, path: string) => boolean {
  return (_def, path) => {
    if (path === "") return true;
    const root = path.split(".")[0];
    return navPaths.has(root) || mergePaths.has(path);
  };
}

/** Collects top-level nav-relation (TO/FROM/VIA/STORE) prop names from an object type. */
function collectNavRoots(type: TAtscriptAnnotatedType): ReadonlySet<string> {
  const roots = new Set<string>();
  if (type.type.kind === "object") {
    for (const [key, prop] of (type as TAtscriptAnnotatedType<TAtscriptTypeObject>).type.props) {
      if (isNavRelation(prop)) roots.add(key);
    }
  }
  return roots;
}

// ── Shared validator option helpers ─────────────────────────────────────────

/**
 * Forces nav fields non-optional so the plugin handles null/undefined checks.
 * The Validator caches replace results internally, so this allocates at most once per type node.
 */
export function forceNavNonOptional(type: TAtscriptAnnotatedType): TAtscriptAnnotatedType {
  if (!type.optional) return type;
  if (isNavRelation(type)) return { ...type, optional: false };
  return type;
}
