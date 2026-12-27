// Answers reads from whole tables that lie on the device. A chunk of its own:
// `offline.ts` loads it when there is such a table.
import { nestDottedWith, RowsModel, searchTermGroups, searchTermPhrase } from "@atscript/db/rows";
import {
  deserializeAnnotatedType,
  type TAtscriptAnnotatedType,
  type TAtscriptTypeObject,
} from "@atscript/typescript/utils";
import { parseUrl } from "@uniqu/url";

import type { MetaResponse } from "./types";

type TRow = Record<string, unknown>;
type TControls = Record<string, unknown>;
type TWith = { name: string; controls?: TControls; filter?: object };

/** All rows of a table that the user may read, and its `/meta`. */
export interface TableCopy {
  meta: MetaResponse;
  rows: TRow[];
}

/** The copy of the table served at `path` (its `@db.http.path`), if there is one. */
export type CopyAt = (path: string) => Promise<TableCopy | undefined>;

/** The paths of the tables that a row of this one refers to, if they may be kept whole. */
export function relatedTables(meta: MetaResponse): string[] {
  const type = deserializeAnnotatedType(meta.type) as TAtscriptAnnotatedType<TAtscriptTypeObject>;
  return [...type.type.props.values()].flatMap((prop) => {
    if (!prop.metadata.has("db.rel.to")) return [];
    const { metadata } = targetOf(prop);
    const path = metadata.get("db.http.path") as string | undefined;
    return path && metadata.get("db.http.offline") === "all" ? [path] : [];
  });
}

/** The table that a relation leads to. */
function targetOf(prop: TAtscriptAnnotatedType): TAtscriptAnnotatedType {
  return prop.ref?.type() ?? prop;
}

/**
 * What the server would answer to `endpoint` (`pages?status=new&$page=2`), from
 * the rows of the table. `undefined` when the rows cannot tell: an endpoint or a
 * control that needs the server, or a row that is not among them.
 */
export async function answerFromCopy(
  copy: TableCopy,
  endpoint: string,
  copyAt: CopyAt,
): Promise<unknown> {
  const at = endpoint.indexOf("?");
  const [path, query] = at < 0 ? [endpoint, ""] : [endpoint.slice(0, at), endpoint.slice(at + 1)];
  const table = new OfflineTable(copy, copyAt);
  try {
    if (path === "query") return await table.query(query);
    if (path === "pages") return await table.pages(query);
    if (path === "one" || path.startsWith("one/")) return await table.one(path.slice(4), query);
  } catch {
    // refused by the model: only the server can answer
  }
  return undefined;
}

class OfflineTable {
  private readonly _type: TAtscriptAnnotatedType<TAtscriptTypeObject>;
  private readonly _model: RowsModel;

  constructor(
    private readonly _copy: TableCopy,
    private readonly _copyAt: CopyAt,
  ) {
    const { type, primaryKeys, emptyValues } = _copy.meta;
    this._type = deserializeAnnotatedType(type) as TAtscriptAnnotatedType<TAtscriptTypeObject>;
    this._model = new RowsModel(this._type, primaryKeys, emptyValues);
  }

  async query(text: string): Promise<unknown> {
    const { filter, controls } = parseUrl(text);
    const { $search, $actions: _, ...rest } = controls as TControls;
    const rows = this._searched($search);
    const { $select } = rest;
    if (rest.$groupBy || (Array.isArray($select) && $select.some((f) => typeof f !== "string"))) {
      return this._model.aggregate(rows, { filter, controls: rest });
    }
    if (rest.$count) return this._model.count(rows, filter);
    const { $limit = 1000 } = rest;
    return (await this._read(rows, filter, { ...rest, $limit })).data;
  }

  async pages(text: string): Promise<unknown> {
    const { filter, controls } = parseUrl(text);
    const { $search, $actions: _, $page, $size, ...rest } = controls as TControls;
    const page = Math.max(Number($page || 1), 1);
    const itemsPerPage = Math.max(Number($size || 10), 1);
    const byKey = Object.fromEntries(this._copy.meta.primaryKeys.map((key) => [key, 1]));
    const { data, count } = await this._read(this._searched($search), filter, {
      $sort: byKey,
      ...rest,
      $skip: (page - 1) * itemsPerPage,
      $limit: itemsPerPage,
    });
    return { data, page, itemsPerPage, pages: Math.ceil(count / itemsPerPage), count };
  }

  /** One row by its primary key (`one/5`) or by the fields of a key (`one?a=1&b=2`). */
  async one(id: string, text: string): Promise<unknown> {
    // The client writes the key before the controls, and a "$" in it as %24
    const at = text.search(/(^|&)\$/);
    const { $actions: _, ...controls } = parseUrl(at < 0 ? "" : text.slice(at))
      .controls as TControls;
    const keys = [...new URLSearchParams(at < 0 ? text : text.slice(0, at))];
    if (id) {
      const { primaryKeys } = this._copy.meta;
      if (primaryKeys.length !== 1) return undefined;
      keys.push([primaryKeys[0]!, decodeURIComponent(id)]);
    }
    const found = this._copy.rows.filter((row) => keys.every(([key, v]) => String(row[key]) === v));
    if (keys.length === 0 || found.length !== 1) return undefined;
    return (await this._read(found, undefined, controls)).data[0];
  }

  private async _read(
    rows: TRow[],
    filter: object | undefined,
    { $select, $with, ...controls }: TControls,
  ): Promise<{ data: TRow[]; count: number }> {
    const { data, count } = this._model.find(rows, { filter, controls });
    return { data: await this._shaped(data, this._widened($select), $with), count };
  }

  /** `rows` with the fields of `$select` and the related rows of `$with`. */
  private async _shaped(rows: TRow[], select: unknown, withRels: unknown): Promise<TRow[]> {
    const out = rows.map(this._model.projector(select));
    for (const rel of nestDottedWith((withRels ?? []) as never) as unknown as TWith[]) {
      const related = await this._related(rows, rel);
      out.forEach((row, i) => (row[rel.name] = related[i]));
    }
    return out;
  }

  /** The related row of each row, for a relation to one row of a table that is on the device too. */
  private async _related(rows: TRow[], rel: TWith): Promise<(TRow | null)[]> {
    const { $select, $with, ...others } = rel.controls ?? {};
    const nav = this._type.type.props.get(rel.name);
    const alias = nav?.metadata.get("db.rel.to");
    if (
      !alias ||
      nav!.metadata.has("db.rel.filter") ||
      Object.keys(others).length > 0 ||
      Object.keys(rel.filter ?? {}).length > 0
    ) {
      throw new Error("only the server can load it");
    }
    const target = targetOf(nav!);
    // The foreign key: the fields that refer to that table, under the alias of the relation if it has one
    const key = [...this._type.type.props].filter(([, { metadata, ref }]) => {
      const fk = metadata.get("db.rel.FK");
      return fk && ref && (alias === true ? ref.type().id === target.id : fk === alias);
    });
    const path = target.metadata.get("db.http.path") as string | undefined;
    const copy = path && key.length > 0 ? await this._copyAt(path) : undefined;
    if (!copy) throw new Error("not on the device");
    const table = new OfflineTable(copy, this._copyAt);
    const names = key.map(([, { ref }]) => ref!.field);
    const idOf = (row: TRow, fields: readonly string[]) =>
      fields.some((field) => row[field] == null) ? "" : JSON.stringify(fields.map((f) => row[f]));
    const byId = new Map(copy.rows.map((row) => [idOf(row, names), row]));
    const local = key.map(([name]) => name);
    const found = rows.map((row) => byId.get(idOf(row, local) || "none"));
    const shaped = await table._shaped(
      found.filter(Boolean) as TRow[],
      added($select, names),
      $with,
    );
    return found.map((row) => (row ? shaped.shift()! : null));
  }

  /** The rows with the term in one of the fields that a search reads; with a text index, each word of it. */
  private _searched(term: unknown): TRow[] {
    const { meta, rows } = this._copy;
    if (!term) return rows;
    const fields = Object.keys(meta.fields).filter((path) => meta.fields[path]!.searchable);
    if (fields.length === 0) throw new Error("no field to search in");
    const typed = String(term as string | number);
    // Without a text index the server looks for the text as it was typed
    const groups = meta.searchIndexes.some(({ type = "text" }) => type === "text")
      ? searchTermGroups(typed).map((group) => group.map(wordOf))
      : [[typed.toLowerCase()]];
    return rows.filter((row) => {
      const text = fields.map((path) => textOf(row, path));
      return groups.every((words) => words.some((word) => text.some((t) => t.includes(word))));
    });
  }

  /** `$select` with the fields that the server adds: the id, the version, the currency or unit of a number. */
  private _widened(select: unknown): unknown {
    const { preferredId, versionColumn } = this._copy.meta;
    if (isExclusion(select)) {
      const kept = Object.entries(select).filter(([field]) => !preferredId.includes(field));
      return Object.fromEntries(kept);
    }
    const names = namesOf(select);
    const refs = names.flatMap((name) => {
      const metadata = this._type.type.props.get(name)?.metadata as
        | ReadonlyMap<string, unknown>
        | undefined;
      return QUANTITY_REFS.flatMap((key) => (metadata?.get(key) as string | undefined) ?? []);
    });
    return added(select, [...refs, ...(versionColumn ? [versionColumn] : []), ...preferredId]);
  }
}

const QUANTITY_REFS = ["db.amount.currency.ref", "db.amount.minor.ref", "db.unit.ref"];

function isExclusion(select: unknown): select is Record<string, unknown> {
  return !!select && !Array.isArray(select) && !Object.values(select)[0];
}

/** The fields that a `$select` names to read them. */
function namesOf(select: unknown): string[] {
  return (Array.isArray(select) ? select : Object.keys(select ?? {})) as string[];
}

/** `select` and `fields`, when it names the fields to read; one that names none reads all. */
function added(select: unknown, fields: readonly string[]): unknown {
  const names = namesOf(select);
  return names.length === 0 || isExclusion(select) ? select : [...new Set([...names, ...fields])];
}

/** The text to look for of one word or `"phrase"` of a search. */
function wordOf(token: string): string {
  return (searchTermPhrase(token) ?? token.replace(/\*$/, "")).toLowerCase();
}

/** What a search reads of a field, in lower case. */
function textOf(row: TRow, path: string): string {
  const value = path.split(".").reduce<unknown>((at, key) => (at as TRow | null)?.[key], row);
  return [(value ?? "") as string | number | string[]].flat().join("\n").toLowerCase();
}
