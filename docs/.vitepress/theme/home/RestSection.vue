<script setup lang="ts">
import SectionHead from "./SectionHead.vue";
import RestClient from "./snippets/client.md";
import OrderController from "./snippets/controller.md";

const ENDPOINTS = [
  ["GET", "/pages", "page by page"],
  ["GET", "/one/:id", "one row"],
  ["GET", "/meta", "fields and labels"],
  ["POST", "", "insert rows"],
  ["PUT", "", "replace rows"],
  ["PATCH", "", "change some fields"],
  ["DELETE", "/:id", "delete one row"],
];
</script>

<template>
  <section>
    <div class="inner">
      <SectionHead
        title="A REST API for every table."
        line="One short class gives you endpoints to read, filter, insert, change and delete rows. The client for the browser knows your types."
        more="/http/"
        about="the HTTP API"
      />
      <div class="sides show">
        <div class="yours">
          <div class="sheet night">
            <p class="file">order.controller.ts</p>
            <OrderController />
          </div>
          <div class="sheet night">
            <p class="file">In the browser, with your types</p>
            <RestClient />
          </div>
          <ul>
            <li
              v-for="extra in ['Permissions', 'Your own actions', 'Hooks for your own logic']"
              :key="extra"
            >
              {{ extra }}
            </li>
          </ul>
        </div>
        <div class="routes">
          <div class="open GET">
            <p><b>GET</b><code>/orders/query</code><span>many rows</span></p>
            <div class="night">
              <pre><code>/orders/query?<b class="part filter">status=paid&amp;total&gt;=100</b>&amp;<wbr /><b class="part relation">$with=customer</b>&amp;<wbr /><b class="part sort">$sort=-total</b>&amp;<wbr /><b class="part limit">$limit=2</b>&amp;<wbr /><b class="part columns">$select=id,total</b>

[{ "id": 101, "total": 420,
   "customer": { "id": 1, "name": "Mira", "city": "Oslo" } },
 { "id": 104, "total": 310,
   "customer": { "id": 2, "name": "Jonas", "city": "Bergen" } }]</code></pre>
            </div>
          </div>
          <p v-for="[method, path, text] in ENDPOINTS" :key="method + path" :class="method">
            <b>{{ method }}</b><code>/orders{{ path }}</code><span>{{ text }}</span>
          </p>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.sides {
  display: grid;
  gap: 24px;
}
.yours {
  display: grid;
  align-content: start;
  gap: 20px;
  min-width: 0;
}
.landing .yours :deep(pre code) {
  white-space: pre-wrap;
}
@media (min-width: 640px) {
  .landing .yours :deep(pre code) {
    font-size: 14.5px;
  }
}
ul {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}
li {
  margin: 0;
  padding: 8px 18px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-family: var(--font-display);
  font-size: 15.5px;
  font-weight: 700;
}

.routes {
  display: grid;
  align-content: start;
  gap: 6px;
  min-width: 0;
}
.GET {
  --tone: #0b7a52;
}
.POST {
  --tone: #2b6cb8;
}
.PUT {
  --tone: #6d3be8;
}
.PATCH {
  --tone: #a94f08;
}
.DELETE {
  --tone: #c5204e;
}
.routes p {
  display: flex;
  align-items: center;
  gap: 14px;
  margin: 0;
  padding: 5px 16px 5px 5px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--tone) 13%, var(--vp-c-bg));
}
.routes p b {
  width: 74px;
  padding: 3px 0;
  border-radius: 6px;
  background: var(--tone);
  color: #fff;
  font-size: 12.5px;
  font-weight: 750;
  line-height: 22px;
  text-align: center;
}
.routes p code {
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  font-weight: 600;
}
.routes span {
  margin-left: auto;
  color: var(--vp-c-text-2);
  font-size: 14.5px;
  text-align: right;
}
.open {
  padding: 0 6px 6px;
  border-radius: 12px;
  background: var(--tone);
}
.landing .open p {
  padding: 6px 10px 6px 0;
  background: none;
  color: #fff;
}
.open p span {
  color: #fff;
}
.open > div {
  border-radius: 8px;
  background: var(--vp-c-bg);
}
.landing .open pre code {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.open .part {
  white-space: nowrap;
}
@media (min-width: 960px) {
  .sides {
    grid-template-columns: minmax(0, 5fr) minmax(0, 7fr);
    gap: 36px;
  }
}
</style>
