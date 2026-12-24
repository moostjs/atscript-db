import type { MarkdownOptions } from "vitepress";

type Transformer = NonNullable<MarkdownOptions["codeTransformers"]>[number];

/** Gives the annotations in Atscript code the class `anno`, for the home page. */
export const annotationClass: Transformer = {
  name: "atscript-db:annotation-class",
  span(node) {
    const [child] = node.children;
    if (this.options.lang !== "atscript" || child?.type !== "text") return;
    if (/^\s*@/u.test(child.value)) this.addClassToHast(node, "anno");
  },
};
