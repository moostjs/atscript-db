import { isAnnotatedType, type TAtscriptAnnotatedType } from "@atscript/typescript/utils";

/** Resolves a compiled type reference (a class, a lazy `() => T`, or `{ type: () => T }`). */
function resolveTypeRef(value: unknown): TAtscriptAnnotatedType | undefined {
  if (isAnnotatedType(value)) return value;
  if (typeof value === "function") {
    const resolved = (value as () => unknown)();
    return isAnnotatedType(resolved) ? resolved : undefined;
  }
  if (
    value &&
    typeof value === "object" &&
    typeof (value as { type?: unknown }).type === "function"
  ) {
    return resolveTypeRef((value as { type: () => unknown }).type);
  }
  return undefined;
}

/**
 * The table / view a `@db.alias` type stands for, or `undefined` when `type`
 * is not an alias.
 * @since 0.1.141
 */
export function aliasTargetOf(
  type: TAtscriptAnnotatedType | undefined,
): TAtscriptAnnotatedType | undefined {
  const target = type?.metadata?.get("db.alias" as never);
  if (target === undefined) return undefined;
  const resolved = resolveTypeRef(target);
  if (!resolved) {
    throw new Error(`@db.alias of "${type?.id ?? ""}" does not resolve to an annotated type`);
  }
  return resolved;
}
