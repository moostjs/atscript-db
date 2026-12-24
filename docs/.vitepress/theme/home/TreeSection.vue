<script setup lang="ts">
import SectionHead from "./SectionHead.vue";
import TreeInsert from "./snippets/insert.md";

/** What PostgreSQL was sent, in this order. */
const STEPS = ["BEGIN", "customers", "orders", "products", "items", "COMMIT"];
</script>

<template>
  <section class="slant night">
    <div class="inner">
      <SectionHead
        title="Save related records in one call."
        line="Insert an order together with its customer and its items. Atscript&nbsp;DB fills in the keys that connect them, all in one transaction."
        more="/relations/deep-operations"
        about="nested writes"
      />
      <div class="split show">
        <div class="sheet"><TreeInsert /></div>
        <div
          class="tree"
          role="img"
          aria-label="An order with its customer and two items, each with a product"
        >
          <p class="row customers"><b>customers</b>1 · Mira</p>
          <p class="row orders"><b>orders</b>1<em>customerId 1</em></p>
          <div class="pair">
            <p class="row items"><b>items</b>1 · qty 1<em>orderId 1, productId 1</em></p>
            <p class="row items"><b>items</b>2 · qty 2<em>orderId 1, productId 2</em></p>
            <p class="row products"><b>products</b>1 · Tent</p>
            <p class="row products"><b>products</b>2 · Lamp</p>
          </div>
        </div>
      </div>
      <p class="caption">What the database does, step by step:</p>
      <ol>
        <li v-for="step in STEPS" :key="step" :class="step">{{ step }}</li>
      </ol>
      <p class="caption note">MongoDB needs a replica set for transactions.</p>
    </div>
  </section>
</template>

<style scoped>
.landing .night {
  padding-block: 92px 88px;
}
.landing .night::before {
  background: #23184d;
}
@media (min-width: 640px) {
  .landing .sheet :deep(pre code) {
    font-size: 14.5px;
  }
}
.customers {
  --tone: #7db8f7;
}
.orders {
  --tone: #45e0ab;
}
.items {
  --tone: #ffc24d;
}
.products {
  --tone: #ff9dbb;
}
.tree {
  display: grid;
  justify-items: center;
  gap: 30px;
}
.pair {
  position: relative;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 30px 20px;
  width: 100%;
}
.row {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  max-width: 260px;
  margin: 0;
  padding: 0 14px 9px;
  border-radius: 10px;
  background: #fff;
  color: #1c1638;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.5;
}
.pair .row {
  max-width: none;
}
.row b {
  display: block;
  margin: 0 -14px 7px;
  padding: 4px 14px;
  border-radius: 10px 10px 0 0;
  background: var(--tone);
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  font-weight: 700;
}
.row em {
  display: block;
  color: #574f74;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-style: normal;
  font-weight: 500;
}
/* From row to row, where a key points. */
.tree > .orders::before,
.tree > .orders::after,
.pair .products::before {
  content: "";
  position: absolute;
  bottom: 100%;
  left: 50%;
  height: 30px;
  border-left: 3px solid var(--vp-c-text-2);
}
.tree > .orders::after {
  top: 100%;
  bottom: auto;
  height: 16px;
}
.pair .items::before {
  content: "";
  position: absolute;
  bottom: 100%;
  width: calc(50% + 11.5px);
  height: 15px;
  border-top: 3px solid var(--vp-c-text-2);
}
.pair .items:nth-child(1)::before {
  left: 50%;
  border-left: 3px solid var(--vp-c-text-2);
  border-radius: 8px 0 0;
}
.pair .items:nth-child(2)::before {
  right: 50%;
  border-right: 3px solid var(--vp-c-text-2);
  border-radius: 0 8px 0 0;
}
/* The transaction */
.caption {
  margin: 36px 0 0;
  color: var(--vp-c-text-2);
  font-size: 15px;
}
.caption.note {
  margin-top: 14px;
}
ol {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 30px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}
li {
  position: relative;
  margin: 0;
  padding: 6px 14px;
  border-radius: 8px;
  background: var(--tone, #471aec);
  color: #1c1638;
  font-family: var(--vp-font-family-mono);
  font-size: 13.5px;
  font-weight: 700;
}
li:is(:first-child, :last-child) {
  color: #fff;
}
li:not(:last-child)::after {
  content: "→";
  content: "→" / "";
  position: absolute;
  left: calc(100% + 8px);
  color: var(--vp-c-text-2);
}
</style>
