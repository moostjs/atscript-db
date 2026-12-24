<script setup lang="ts">
import SectionHead from "./SectionHead.vue";

/** The strongest of each kind, and the page that leads to the rest. */
type Link = [text: string, href: string];
const GROUPS: Array<[title: string, all: string, links: Link[]]> = [
  [
    "Model",
    "/adapters/annotations",
    [
      ["Indexes and unique fields", "/api/indexes"],
      ["Defaults and generated keys", "/api/defaults"],
      ["Nested objects and JSON", "/api/storage"],
      ["Many-to-many relations", "/relations/navigation"],
      ["Cascades", "/relations/referential-actions"],
      ["Computed columns", "/views/computed-columns"],
    ],
  ],
  [
    "Queries",
    "/api/queries",
    [
      ["Filters over relations", "/api/queries"],
      ["Totals per group", "/api/aggregation"],
      ["Days, weeks, months", "/api/calendar-buckets"],
      ["Patches inside arrays", "/api/update-patch"],
      ["Writable views", "/views/writable-views"],
      ["Search snippets", "/search/snippets"],
    ],
  ],
  [
    "Databases",
    "/adapters/",
    [
      ["What each one can do", "/adapters/"],
      ["Sync at start-up", "/sync/programmatic"],
      ["Sync in CI", "/sync/ci-cd"],
      ["MongoDB time series", "/adapters/mongodb-time-series"],
      ["In memory, for tests", "/adapters/memory"],
      ["An adapter of your own", "/adapters/creating-adapters"],
    ],
  ],
  [
    "HTTP",
    "/http/",
    [
      ["Queries in the URL", "/http/query-syntax"],
      ["Permissions", "/http/permissions"],
      ["Actions on rows", "/http/actions"],
      ["Hooks of your own", "/http/customization"],
      ["Typed client", "/http/client"],
      ["Texts in other languages", "/http/i18n"],
    ],
  ],
];
</script>

<template>
  <section>
    <div class="inner">
      <SectionHead title="What else you get." />
      <div class="groups show">
        <div v-for="[title, all, links] in GROUPS" :key="title">
          <h3>{{ title }}</h3>
          <ul>
            <li v-for="[text, href] in links" :key="text">
              <a :href="href">{{ text }}</a>
            </li>
          </ul>
          <p class="links">
            <a :href="all">See all<span class="visually-hidden"> of {{ title }}</span></a>
          </p>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.groups {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 32px 40px;
}
h3 {
  padding-bottom: 10px;
  border-bottom: 3px solid var(--vp-c-brand-1);
  font-size: 20px;
  font-weight: 760;
}
ul {
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}
li {
  margin: 0;
}
li a {
  display: block;
  padding: 4px 0;
  font-size: 15.5px;
  line-height: 1.45;
}
li a:hover {
  color: var(--vp-c-brand-1);
  text-decoration: underline;
  text-underline-offset: 4px;
}
.links {
  margin: 10px 0 0;
  font-size: 15px;
}
@media (min-width: 960px) {
  .groups {
    grid-template-columns: repeat(4, 1fr);
  }
}
@media (max-width: 639px) {
  .groups {
    column-gap: 20px;
  }
  li a {
    font-size: 14px;
  }
}
</style>
