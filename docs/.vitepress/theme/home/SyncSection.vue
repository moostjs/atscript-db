<script setup lang="ts">
import SectionHead from "./SectionHead.vue";
import CustomerModel from "./snippets/customer.md";

/** The table after `asc db sync --safe` on PostgreSQL. */
const ROWS = [
  [1, "Mira", "Oslo", "22 41 08"],
  [2, "Jonas", "Bergen", ""],
  [3, "Lea", "Oslo", "22 90 17"],
];
</script>

<template>
  <section>
    <div class="inner">
      <SectionHead
        title="No migration files to write."
        line="One command compares your model with the database and changes the tables. Mark a renamed column and it keeps its data. Safe mode never drops a column."
        more="/sync/"
        about="schema sync"
      />
      <div class="steps show">
        <div class="sheet night">
          <p class="file">customer.as</p>
          <CustomerModel />
        </div>
        <div class="sheet night">
          <p class="file">$ asc db sync --safe</p>
          <pre><code>Tables:
  <b class="alter">~ customers — alter</b>
      <b class="add">+ email (string) — add</b>
      <b class="alter">~ town → city — rename</b>
      <b class="keep">! fax — drop — skipped (safe mode)</b></code></pre>
          <table>
            <caption class="file">
              customers
            </caption>
            <thead>
              <tr>
                <th>id</th>
                <th>name</th>
                <th class="alter">city</th>
                <th class="keep">fax</th>
                <th class="add">email</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="[id, name, city, fax] in ROWS" :key="id">
                <td>{{ id }}</td>
                <td>{{ name }}</td>
                <td class="alter">{{ city }}</td>
                <td class="keep">{{ fax }}</td>
                <td class="add"></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.steps {
  display: grid;
  gap: 20px;
}
.add {
  --tone: #45e0ab;
}
.alter {
  --tone: #6fdcf0;
}
.keep {
  --tone: #ffc24d;
}
b {
  color: var(--tone);
  font-weight: 600;
}
/* The lines that go and the lines that come. */
.landing .steps :deep(.line.diff) {
  display: inline-block;
  width: calc(100% + 36px);
  margin: 0 -18px;
  padding: 0 18px;
}
.landing .steps :deep(.line.diff.add) {
  background: rgba(69, 224, 171, 0.2);
}
.landing .steps :deep(.line.diff.remove) {
  background: rgba(255, 106, 141, 0.2);
  opacity: 1;
}
.landing .steps :deep(.line.diff) {
  position: relative;
}
.landing .steps :deep(.line.diff::before) {
  content: "+";
  position: absolute;
  left: 6px;
  color: #45e0ab;
}
.landing .steps :deep(.line.diff.remove::before) {
  content: "−";
  color: #ff9dbb;
}
table {
  display: table;
  width: calc(100% - 36px);
  margin: 4px 18px 18px;
  border-collapse: collapse;
}
.landing caption.file {
  margin: 0;
  padding: 0 0 8px;
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  text-align: left;
}
:is(th, td) {
  height: 34px;
  padding: 0 12px;
  border: 0;
  background: none;
  font-size: 14.5px;
  text-align: left;
}
th {
  color: var(--tone, var(--vp-c-text-2));
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  font-weight: 600;
}
td {
  border-top: 1px solid var(--vp-c-divider);
}
:is(th, td)[class] {
  background: color-mix(in srgb, var(--tone) 15%, transparent);
}
@media (max-width: 479px) {
  :is(th, td) {
    padding: 0 6px;
    font-size: 12.5px;
  }
}
@media (min-width: 960px) {
  .steps {
    grid-template-columns: minmax(0, 5fr) minmax(0, 6fr);
  }
}
</style>
