import { annotationExample } from "@atscript/core";
import type { TAtscriptConfig } from "@atscript/core";
export const primitives: TAtscriptConfig["primitives"] = {
  mongo: {
    extensions: {
      objectId: {
        type: "string",
        documentation: annotationExample(
          "Represents a **MongoDB ObjectId**.\n\n" +
            "- Stored as a **string** but can be converted to an ObjectId at runtime.\n" +
            "- Useful for handling `_id` fields and queries that require ObjectId conversion.\n" +
            "- Automatically converts string `_id` values into **MongoDB ObjectId** when needed.",
          "userId: mongo.objectId",
        ),
        annotations: {
          "expect.pattern": { pattern: "^[a-fA-F0-9]{24}$" },
        },
      },
      timeseries: {
        documentation: "Types of a `@db.mongo.timeseries` table.",
        extensions: {
          time: {
            type: "number",
            // (a `number.timestamp`: buckets and UIs read these tags)
            tags: ["timestamp", "number"],
            documentation: annotationExample(
              "The **time field** of a `@db.mongo.timeseries` table: a `number.timestamp` that brings `@db.mongo.timeseries.time`.\n\n" +
                "- Epoch milliseconds in the code, in filters and over HTTP; a date in MongoDB.",
              "at: mongo.timeseries.time",
            ),
            annotations: {
              "expect.int": true,
              "db.mongo.timeseries.time": true,
            },
          },
        },
      },
    },
  },
};
