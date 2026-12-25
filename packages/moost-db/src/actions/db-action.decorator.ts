import { Intercept, Pipe } from "moost";

import { getAtscriptDbMate } from "../mate";
import { isAsValueHelpControllerSubclass, valueHelpActionError } from "./controller-registry";
import { ownMethodMeta } from "./current-action";
import { actionInterceptor } from "./gate-interceptor";
import { markHandlerStartPipe } from "./handler-start";
import { WARN_PREFIX, mergeActionMeta } from "./keys";
import type { DbActionOpts, FlatKey } from "./types";

/**
 * Mark a controller method as a database action surfaced via `/meta`. Writes
 * `atscript_db_action` metadata and registers {@link actionInterceptor}, which
 * at each request awaits the controller's
 * `prepareRequest({ endpoint: "action", action })` when it defines one —
 * before any id is validated or row loaded — and then, for a `'row'` /
 * `'rows'` action, runs the gate: `disabled` when it is set, batch by batch
 * for a `@DbActionTarget()` handler, else only the check of the ids against
 * the controller's row overlay.
 *
 * On an override of a base's action (under `@Inherit()`) the options merge
 * with those of the base, and the base's parameter decorators count where the
 * override has none — see `actionMetaOf`.
 * Stacking two `@DbAction` on the same method
 * is undefined and emits a warning. Throws on a value-help controller
 * (value-help controllers do not support actions).
 *
 * Generic over `TRow`, the annotated type (annotate at the call site:
 * `@DbAction<typeof Order>(...)`)
 * and `R` (the literal `requiredFields` tuple, inferred via `const R`).
 * The `disabled` predicate's `rows` argument is type-narrowed to
 * `Pick<FlatOf<TRow>, R[number]>[]`.
 */
export function DbAction<TRow = unknown, const R extends readonly FlatKey<TRow>[] = []>(
  name: string,
  opts: DbActionOpts<TRow, R> = {} as DbActionOpts<TRow, R>,
): MethodDecorator {
  const mate = getAtscriptDbMate();
  return ((target: object, propertyKey: string, descriptor: PropertyDescriptor) => {
    const ctor = typeof target === "function" ? target : target.constructor;
    const prior = ownMethodMeta(ctor, propertyKey);
    const stacked = prior?.interceptors?.some((i) => i.handler === actionInterceptor);
    if (stacked) {
      // eslint-disable-next-line no-console
      console.warn(
        `${WARN_PREFIX} stacking @DbAction on the same method is undefined; declare one per method. ` +
          `Detected: "${prior?.atscript_db_action?.name}" and "${name}".`,
      );
    }

    const inherited = mate.read(Object.getPrototypeOf(target), propertyKey)?.params ?? [];
    mate.decorate((current) => {
      const { params } = current;
      // `...args` has ONE design type, and moost merges the base's parameters by index:
      // without the others here an `@InputForm()` behind the first would get lost.
      if (params?.every((p) => Object.keys(p).every((key) => key === "type"))) {
        for (const { type } of inherited.slice(params.length)) params.push({ type });
      }
      return {
        ...current,
        atscript_db_action: mergeActionMeta(current, { name, opts: opts as DbActionOpts }),
      };
    })(target, propertyKey, descriptor);

    // Value-help controllers don't surface actions — and the `@Post` route
    // would run ungated — so an action there is a hard error.
    if (isAsValueHelpControllerSubclass(ctor)) {
      throw valueHelpActionError(ctor.name, [name]);
    }

    if (!stacked) {
      Intercept(actionInterceptor)(target, propertyKey, descriptor);
      // Marks the moment the handler starts (every argument resolved): a
      // query target counts a batch as run only from there.
      Pipe(markHandlerStartPipe)(target, propertyKey, descriptor);
    }

    return descriptor;
  }) as MethodDecorator;
}
