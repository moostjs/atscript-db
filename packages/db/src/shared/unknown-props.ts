import type { TAtscriptAnnotatedType } from "@atscript/typescript/utils";

import { storedObjectType } from "./union-shape";

// `@expect.unknownProps 'ignore'` in a table. An unknown key of a write is taken as the name of a
// column, on every adapter: with 'ignore' a client could write a field by its database name, past
// all rules that know it by the name in the model.

/** Why `@expect.unknownProps 'ignore'` is refused on a table (`path` empty) or an object of its columns. */
export function unknownPropsProblem(path: string): string {
  return (
    `@expect.unknownProps 'ignore' on ${path ? `"${path}"` : "a table"}: a table has only the columns of its model — ` +
    "use 'strip', or store the object as one value with @db.json"
  );
}

/** The annotations of a field that is stored as one value, or is no column of this table. */
export const NOT_COLUMNS = /^db\.(json|encrypted|ignore|compute\.host|rel\.(to|from|via))$/;

/** The first object stored as columns that has it: its path, `""` for the table, `undefined` for none. */
export function openObjectPath(
  type: TAtscriptAnnotatedType,
  path = "",
  above: ReadonlySet<unknown> = new Set(),
): string | undefined {
  const object = storedObjectType(type);
  // (a type that contains itself is refused elsewhere)
  if (!object || above.has(object.type)) return undefined;
  if (object.metadata.get("expect.unknownProps") === "ignore") return path;
  for (const [name, prop] of object.type.props) {
    if ([...prop.metadata.keys()].some((key) => NOT_COLUMNS.test(key))) continue;
    const found = openObjectPath(
      prop,
      path ? `${path}.${name}` : name,
      new Set(above).add(object.type),
    );
    if (found !== undefined) return found;
  }
  return undefined;
}
