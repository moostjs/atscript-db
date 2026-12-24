import type { TAtscriptPlugin } from "@atscript/core";

import { annotations } from "./annotations";

export const MssqlPlugin: () => TAtscriptPlugin = () => ({
  name: "mssql",

  config() {
    return {
      annotations: {
        db: {
          mssql: annotations,
        },
      },
    };
  },
});

export { MssqlPlugin as default };
