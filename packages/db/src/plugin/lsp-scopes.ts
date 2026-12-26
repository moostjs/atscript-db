import type {
  AtscriptDoc,
  SemanticNode,
  SemanticPropNode,
  TAnnotationArgument,
  TAnnotationTokens,
  Token,
  TQueryScope,
  TValueCandidate,
} from "@atscript/core";

import {
  annotationTarget,
  getAnnotationAlias,
  getDbTableOwner,
  getNavTargetTypeName,
  getTypeFields,
  isOwnerValued,
  siblingStringFields,
} from "../shared/annotation-utils";
import {
  earlierJoinTargets,
  fieldChainRef,
  isAliasDecl,
  isDbSourceDecl,
  viewJoins,
  viewScopeTypes,
} from "../shared/validation-utils";

/**
 * Editor scopes of the `@db.*` query / field-path arguments and the type
 * filters of the ref arguments — one function per rule. The validators in
 * `annotations/*` derive their in-scope types from these SAME functions, so a
 * diagnostic and what the editor completes, hovers and jumps to never diverge.
 * One exception: the sibling-field argument of `@db.amount.currency.ref` /
 * `@db.unit.ref` offers the string-valued fields, while its validator also
 * lets through a field whose type it cannot classify.
 */

/** The `@db.view.for` entry name of a view node. */
function viewEntry(view: SemanticNode): string | undefined {
  return getAnnotationAlias(view, "db.view.for");
}

/**
 * `@db.view.filter` — and a conditional `@db.agg.*` of the same view: the
 * entry table and every `@db.view.joins` target (`@db.alias` names included),
 * in declaration order; an unqualified field belongs to the entry.
 */
export function viewFilterScope(view: SemanticNode): TQueryScope | undefined {
  const entry = viewEntry(view);
  return entry ? { allowedTypes: viewScopeTypes(view), unqualifiedTarget: entry } : undefined;
}

/**
 * `@db.view.joins` condition: the join target, the entry table and the joins
 * declared before this one (chained joins — `earlier`, computed from the
 * view's {@link viewJoins} when the caller has not); an unqualified field
 * belongs to the entry.
 */
export function viewJoinScope(
  view: SemanticNode,
  join: TAnnotationTokens,
  earlier: string[] = earlierJoinTargets(viewJoins(view), join),
): TQueryScope | undefined {
  const entry = viewEntry(view);
  const target = join.args[0]?.text;
  if (!entry || !target) {
    return undefined;
  }
  return { allowedTypes: [target, entry, ...earlier], unqualifiedTarget: entry };
}

/** `@db.view.having`: the view's own fields, unqualified — no source type is in scope. */
export function viewHavingScope(view: SemanticNode): TQueryScope | undefined {
  return view.id ? { allowedTypes: [], unqualifiedTarget: view.id } : undefined;
}

/**
 * The ordering (4th argument) of a first-row `@db.view.joins`: the join
 * target only — an unqualified key is a field of the target.
 */
export function joinOrderScope(join: TAnnotationTokens): TQueryScope | undefined {
  const target = join.args[0]?.text;
  return target ? { allowedTypes: [target], unqualifiedTarget: target } : undefined;
}

/**
 * The expression of a `@db.compute` on a view field: the view's own fields,
 * unqualified — the `@db.view.having` scope.
 */
export function computeScope(propToken: Token, doc: AtscriptDoc): TQueryScope | undefined {
  const view = getDbTableOwner(propToken, doc);
  return view ? viewHavingScope(view) : undefined;
}

/** The condition of a `@db.agg.*` on a view field: the scope of the view's `@db.view.filter`. */
export function aggConditionScope(propToken: Token, doc: AtscriptDoc): TQueryScope | undefined {
  const view = getDbTableOwner(propToken, doc);
  return view ? viewFilterScope(view) : undefined;
}

/**
 * The field of a `@db.agg.*` (`'amount'`, `'settings.level'`): a field path
 * of the prop's chain-ref type, else of the view's `@db.view.for` entry —
 * where the runtime reads the aggregate's source column from.
 */
export function aggFieldScope(propToken: Token, doc: AtscriptDoc): TQueryScope | undefined {
  const refType = fieldChainRef(annotationTarget(propToken, doc)?.getDefinition(), doc)?.id;
  const view = refType ? undefined : getDbTableOwner(propToken, doc);
  const target = refType ?? (view ? viewEntry(view) : undefined);
  return target ? { allowedTypes: [], unqualifiedTarget: target } : undefined;
}

/**
 * The `valueScope` of the `@db.amount.currency.ref` / `@db.unit.ref`
 * argument: the string-valued fields of the type the annotated field belongs
 * to, declared or inherited through `extends` ({@link siblingStringFields}:
 * a string, an alias of one, `db.currencyCode`, optional or `| null`, a union
 * of string literals — never the field itself, an object, a number or a
 * dotted path). The validator also lets through a field whose type it cannot
 * classify. Go-to-definition jumps to the field in the file that declares it.
 */
export function siblingFieldValues(annotationToken: Token, doc: AtscriptDoc): TValueCandidate[] {
  return siblingStringFields(annotationToken, doc).map((prop) => fieldCandidate(prop, doc));
}

/** `prop` as an argument value, with the place it is declared at. */
function fieldCandidate(prop: SemanticPropNode, doc: AtscriptDoc): TValueCandidate {
  const token = prop.token("identifier");
  return {
    value: prop.id ?? "",
    definition: token && { doc: doc.declaringDoc(prop, doc), token },
  };
}

/**
 * The `fieldScope` of the same argument: a field of the interface the
 * annotated field belongs to — what find-references and rename follow. None
 * for a field of a nested object, whose type has no name.
 */
export function siblingFieldScope(arg: Token, doc: AtscriptDoc): TQueryScope | undefined {
  const owner = getDbTableOwner(arg, doc)?.id;
  return owner ? { allowedTypes: [], unqualifiedTarget: owner } : undefined;
}

/**
 * The `valueScope` of the `@db.table.ownedBy` argument: the fields of the
 * annotated interface, declared or inherited, that its validator accepts by
 * type.
 */
export function ownerFieldValues(annotationToken: Token, doc: AtscriptDoc): TValueCandidate[] {
  const fields = getTypeFields(annotationTarget(annotationToken, doc), doc)?.values() ?? [];
  return [...fields]
    .filter((prop) => !prop.token("optional") && isOwnerValued(prop, doc))
    .map((prop) => fieldCandidate(prop, doc));
}

/** The `fieldScope` of the same argument: a field of the annotated interface. */
function ownerFieldScope(owner: SemanticNode): TQueryScope | undefined {
  return owner.id ? { allowedTypes: [], unqualifiedTarget: owner.id } : undefined;
}

/**
 * `@db.rel.filter` on a navigational field: the related type (`Post` of
 * `posts: Post[]`) and, for `@db.rel.via`, the junction table; an
 * unqualified field belongs to the related type.
 */
export function relFilterScope(field: SemanticNode): TQueryScope | undefined {
  const target = getNavTargetTypeName(field);
  if (!target) {
    return undefined;
  }
  const junction = getAnnotationAlias(field, "db.rel.via");
  return { allowedTypes: junction ? [target, junction] : [target], unqualifiedTarget: target };
}

type TFieldScopeHook = NonNullable<TAnnotationArgument["fieldScope"]>;

/** The `@db.view.joins` annotation one of whose arguments is `arg`. */
function joinOfArg(joins: TAnnotationTokens[], arg: Token): TAnnotationTokens | undefined {
  return joins.find((a) => a.args.includes(arg));
}

/** The scope of the node an argument's annotation applies to ({@link annotationTarget}). */
function onTarget(
  scope: (node: SemanticNode) => TQueryScope | undefined,
): (arg: Token, doc: AtscriptDoc) => TQueryScope | undefined {
  return (arg, doc) => {
    const node = annotationTarget(arg, doc);
    return node ? scope(node) : undefined;
  };
}

/** The `fieldScope` hooks (argument token → scope) the annotation specs declare. */
export const fieldScopes = {
  viewFilter: onTarget(viewFilterScope),
  viewJoin: (arg, doc) => {
    const view = annotationTarget(arg, doc);
    const joins = view ? viewJoins(view) : [];
    const join = joinOfArg(joins, arg);
    return view && join ? viewJoinScope(view, join, earlierJoinTargets(joins, join)) : undefined;
  },
  joinOrder: (arg, doc) => {
    const view = annotationTarget(arg, doc);
    const join = view ? joinOfArg(viewJoins(view), arg) : undefined;
    return join ? joinOrderScope(join) : undefined;
  },
  viewHaving: onTarget(viewHavingScope),
  compute: computeScope,
  aggCondition: aggConditionScope,
  aggField: aggFieldScope,
  siblingField: siblingFieldScope,
  ownerField: onTarget(ownerFieldScope),
  relFilter: onTarget(relFilterScope),
} satisfies Record<string, TFieldScopeHook>;

// The `refFilter` predicates of the ref arguments — the validators pass the
// same predicate to `validateRefArgument` (`accept`). `@db.view.for` and
// `@db.alias` accept a view source (`isDbSourceDecl`: a `@db.table` or a
// `@db.view`, managed or external).

/** `refFilter` of the `@db.view.joins` target: a view source or a `@db.alias` of one. */
export function isJoinTarget(decl: SemanticNode): boolean {
  return isDbSourceDecl(decl) || isAliasDecl(decl);
}

/** `refFilter` of `@db.rel.via`: a `@db.table`. */
export function isDbTable(decl: SemanticNode): boolean {
  return decl.countAnnotations("db.table") > 0;
}
