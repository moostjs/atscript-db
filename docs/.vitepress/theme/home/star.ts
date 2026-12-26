/** One `findMany`, and what each adapter sent for it (from their logs, with line breaks added). */
export const QUERY = `
orders.findMany({
  filter: { ‹filter|status: "paid", total: { $gte: 100 }› },
  controls: {
    ‹columns|$select: ["id", "total"]›,
    ‹relation|$with: [{ name: "customer" }]›,
    ‹sort|$sort: { total: -1 }›,
    ‹limit|$limit: 3›,
  },
});`;

export const SENT: Record<string, string> = {
  pg: `
SELECT ‹columns|"id", "total", "customerId"›
FROM "orders"
WHERE ‹filter|"status" = $1 AND "total" >= $2›
ORDER BY ‹sort|"total" DESC, "id" DESC›
LIMIT ‹limit|$3›
→ ["paid", 100, 3]

‹relation|SELECT * FROM "customers"
WHERE "id" IN (CAST($1 AS BIGINT), CAST($2 AS BIGINT), CAST($3 AS BIGINT))›
→ [1, 2, 3]`,
  mysql: `
SELECT ‹columns|\`id\`, \`total\`, \`customerId\`›
FROM \`orders\`
WHERE ‹filter|\`status\` = ? AND \`total\` >= ?›
ORDER BY ‹sort|\`total\` DESC, \`id\` DESC›
LIMIT ‹limit|?›
→ ["paid", 100, 3]

‹relation|SELECT * FROM \`customers\`
WHERE \`id\` IN (?, ?, ?)›
→ [1, 2, 3]`,
  mssql: `
SELECT ‹columns|"id", "total", "customerId"›
FROM "orders"
WHERE ‹filter|"status" = @p1 AND "total" >= @p2›
ORDER BY ‹sort|"total" DESC, "id" DESC›
OFFSET @p3 ROWS ‹limit|FETCH NEXT @p4 ROWS ONLY›
→ ["paid", 100, 0, 3]

‹relation|SELECT * FROM "customers"
WHERE "id" IN (@p1, @p2, @p3)›
→ [1, 2, 3]`,
  sqlite: `
SELECT ‹columns|"id", "total", "customerId"›
FROM "orders"
WHERE ‹filter|"status" = ? AND "total" >= ?›
ORDER BY ‹sort|"total" DESC, "id" DESC›
LIMIT ‹limit|?›
→ ["paid", 100, 3]

‹relation|SELECT * FROM "customers"
WHERE "id" IN (?, ?, ?)›
→ [1, 2, 3]`,
  mongo: `
find: "orders"
filter: ‹filter|{ $and: [{ status: "paid" }, { total: { $gte: 100 } }] }›
sort: ‹sort|{ total: -1, id: -1 }›
projection: ‹columns|{ id: 1, total: 1, customerId: 1 }›
limit: ‹limit|3›

aggregate: "orders"
{ $match: { id: { $in: [101, 104, 106] } } }
‹relation|{ $lookup: { from: "customers", …, as: "customer" } }›
{ $unwind: { path: "$customer", … } }
{ $project: { id: 1, customer: 1 } }`,
};
