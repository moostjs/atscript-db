```ts:no-line-numbers
await orders.insertOne({
  customer: { name: "Mira" },
  items: [
    { qty: 1, product: { name: "Tent" } },
    { qty: 2, product: { name: "Lamp" } },
  ],
});
```
