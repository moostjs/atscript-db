import { parseArith as parse, type ArithExpr } from "@uniqu/core";

/**
 * Arithmetic text (`"price * qty"`) as the node tree of an `$expr`. It checks the syntax only
 * (a `SyntaxError` with the offset): the query it stands in types the names (`N`) and refuses an
 * unknown one when it runs.
 */
export const parseArith = parse as <N extends string = string>(text: string) => ArithExpr<N>;
