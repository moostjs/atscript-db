<script setup lang="ts">
import SectionHead from "./SectionHead.vue";
import CitySales from "./snippets/view.md";

const ROWS = [
  ["Oslo", 4, 965],
  ["Bergen", 2, 430],
  ["Trondheim", 2, 300],
  ["Tromsø", 1, 240],
] as const;
</script>

<template>
  <section class="slant">
    <div class="inner">
      <SectionHead
        title="Views without SQL."
        line="A view is a stored query that you read like a table. Describe its joins, filters and totals in the model, and sync creates it."
        more="/views/"
        about="views"
      />
      <div class="sides show">
        <div class="sheet night">
          <p class="file">city-sales.as</p>
          <CitySales />
        </div>
        <table>
          <thead>
            <tr>
              <th>city</th>
              <th>orders</th>
              <th>revenue</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[city, orders, revenue] in ROWS" :key="city">
              <td>{{ city }}</td>
              <td>{{ orders }}</td>
              <td><i :style="{ width: `${(revenue / 965) * 78}%` }"></i><b>{{ revenue }}</b></td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>

<style scoped>
.sides {
  display: grid;
  align-items: center;
  gap: 28px;
}
table {
  display: table;
  width: 100%;
  margin: 0;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
}
:is(th, td) {
  padding: 0 18px 0 0;
  border: 0;
  background: none;
  text-align: left;
}
th {
  padding-bottom: 8px;
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 13.5px;
  font-weight: 500;
}
td {
  height: 60px;
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 700;
}
:is(th, td):last-child {
  width: 66%;
  padding: 0;
}
td:last-child {
  white-space: nowrap;
}
i {
  display: inline-block;
  height: 38px;
  border-radius: 0 8px 8px 0;
  background: #6d3be8;
  vertical-align: middle;
}
tr:nth-child(1) i {
  background: #471aec;
}
tr:nth-child(3) i {
  background: #8f63f2;
}
tr:nth-child(4) i {
  background: #ab8bf7;
}
td b {
  margin-left: 10px;
  font-weight: 700;
}
@media (max-width: 479px) {
  td {
    font-size: 15px;
  }
  :is(th, td) {
    padding-right: 10px;
  }
  :is(th, td):last-child {
    width: 60%;
  }
  td b {
    margin-left: 6px;
  }
}
@media (max-width: 359px) {
  td {
    font-size: 13.5px;
  }
}
@media (min-width: 960px) {
  .sides {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 56px;
  }
}
</style>
