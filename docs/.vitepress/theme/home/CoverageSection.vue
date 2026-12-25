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
      ["Many-to-many relations", "/relations/many-to-many"],
      ["Delete related rows (cascade)", "/relations/referential-actions"],
      ["Computed columns", "/views/computed-columns"],
    ],
  ],
  [
    "Queries",
    "/api/queries",
    [
      ["Filter by related rows", "/api/related-filters"],
      ["Totals per group", "/api/aggregation"],
      ["Group by day, week or month", "/api/calendar-buckets"],
      ["Change one item of a list", "/api/array-patches"],
      ["Writable views", "/views/writable-views"],
      ["Show the text that matched", "/search/snippets"],
    ],
  ],
  [
    "Databases",
    "/adapters/",
    [
      ["What each one can do", "/adapters/"],
      ["Sync when your app starts", "/sync/at-startup"],
      ["Sync in your CI pipeline", "/sync/ci-cd"],
      ["MongoDB time series", "/adapters/mongodb-time-series"],
      ["In-memory database for tests", "/adapters/memory"],
      ["Write your own adapter", "/adapters/creating-adapters"],
    ],
  ],
  [
    "HTTP",
    "/http/",
    [
      ["Filter and sort in the URL", "/http/query-syntax"],
      ["Permissions", "/http/permissions"],
      ["Your own actions on rows", "/http/actions"],
      ["Hooks for your own logic", "/http/customization"],
      ["Typed client for the browser", "/http/client"],
      ["Answers in the user’s language", "/http/i18n"],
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
