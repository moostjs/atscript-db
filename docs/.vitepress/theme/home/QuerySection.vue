<script setup lang="ts">
import DatabaseLogo from "./DatabaseLogo.vue";
import { DATABASES } from "./databases";
import MarkedCode from "./MarkedCode.vue";
import SectionHead from "./SectionHead.vue";
import { QUERY, SENT } from "./star";

const ROWS = [
  [101, 420, "Mira"],
  [104, 310, "Jonas"],
  [106, 275, "Lea"],
];
</script>

<template>
  <section class="slant">
    <div class="inner">
      <SectionHead
        title="One query, five databases."
        line="Write the query once in TypeScript. Atscript&nbsp;DB turns it into SQL or a MongoDB command. Pick a database to see what it receives."
        more="/api/queries"
        about="queries"
      />
      <div class="stage show">
        <div class="query sheet night">
          <p class="file">You write</p>
          <MarkedCode :code="QUERY" />
        </div>
        <fieldset>
          <legend class="visually-hidden">Database</legend>
          <label v-for="db in DATABASES" :key="db.id" :style="{ '--db': db.color }">
            <input
              class="visually-hidden"
              type="radio"
              name="database"
              autocomplete="off"
              :value="db.id"
              :checked="db.id === 'pg'"
            /><DatabaseLogo class="logo" :logo="db.logo" />{{ db.name }}
          </label>
        </fieldset>
        <div class="answers">
          <div
            v-for="db in DATABASES"
            :key="db.id"
            :class="['sent', db.id]"
            :style="{ '--db': db.color }"
          >
            <p>{{ db.name }} receives</p>
            <div class="night"><MarkedCode :code="SENT[db.id]" /></div>
          </div>
        </div>
        <table>
          <caption>
            You get the same rows from each of them
          </caption>
          <thead>
            <tr>
              <th>id</th>
              <th>total</th>
              <th>customer.name</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[id, total, name] in ROWS" :key="id">
              <td>{{ id }}</td>
              <td>{{ total }}</td>
              <td>{{ name }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </section>
</template>

<style scoped>
.stage {
  display: grid;
  gap: 20px;
}
.stage > * {
  min-width: 0;
}
.landing .stage :deep(pre code) {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
table {
  display: table;
  width: 100%;
  margin: 0;
  overflow: hidden;
  border-collapse: collapse;
  border-radius: 14px;
  background: var(--vp-c-bg);
  font-variant-numeric: tabular-nums;
}
caption {
  padding: 0 4px 8px;
  font-family: var(--font-display);
  font-size: 16px;
  font-weight: 720;
  text-align: left;
}
:is(th, td) {
  padding: 7px 18px;
  border: 0;
  background: none;
  font-size: 15px;
  text-align: left;
}
th {
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  font-weight: 500;
}
td {
  border-top: 1px solid var(--vp-c-divider);
}
td:last-child {
  font-weight: 650;
}

/* The databases */
fieldset {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin: 0;
  padding: 0;
  border: 0;
}
label {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border: 2px solid var(--db);
  border-radius: 12px;
  background: #fff;
  color: var(--db);
  font-family: var(--font-display);
  font-stretch: 106%;
  font-size: 15.5px;
  font-weight: 740;
  line-height: 1.3;
  cursor: pointer;
}
.logo {
  width: 30px;
  height: 30px;
  margin-block: -3px;
}
/* Five in two columns: the first one is wide. */
@media (max-width: 719px) {
  label:first-of-type {
    grid-column: 1 / -1;
    justify-content: center;
  }
}
label:hover {
  background: color-mix(in srgb, var(--db) 14%, #fff);
}
label:has(:checked) {
  background: var(--db);
  color: #fff;
}
label:has(:focus-visible) {
  outline: 2px solid var(--vp-c-text-1);
  outline-offset: 2px;
}

/* What it receives */
.sent {
  display: none;
  flex-direction: column;
  box-sizing: border-box;
  min-height: 100%;
  padding: 0 10px 10px;
  border-radius: 14px;
  background: var(--db);
}
.sent p {
  margin: 0;
  padding: 11px 10px;
  color: #fff;
  font-family: var(--font-display);
  font-size: 16px;
  font-weight: 720;
}
.sent > div {
  flex: 1;
  border-radius: 8px;
  background: var(--vp-c-bg);
}
@media (min-width: 640px) {
  .landing .sent :deep(pre code) {
    font-size: 14.5px;
    line-height: 1.75;
  }
}
/* The state of the radio buttons: it works without JavaScript. */
.stage:has([value="pg"]:checked) .pg,
.stage:has([value="mysql"]:checked) .mysql,
.stage:has([value="mssql"]:checked) .mssql,
.stage:has([value="sqlite"]:checked) .sqlite,
.stage:has([value="mongo"]:checked) .mongo {
  display: flex;
}

@media (min-width: 720px) {
  fieldset {
    grid-template-columns: repeat(5, 1fr);
  }
  .answers {
    min-height: 380px;
  }
}
@media (min-width: 720px) and (max-width: 999px) {
  label {
    flex-direction: column;
    text-align: center;
  }
}
@media (min-width: 1000px) {
  .stage {
    grid-template-columns: minmax(0, 1fr) 176px minmax(0, 1fr);
    grid-template-rows: auto auto;
    gap: 20px 34px;
  }
  .query,
  table {
    grid-column: 1;
  }
  table {
    align-self: start;
  }
  .answers {
    grid-area: 1 / 3 / 3;
  }
  fieldset {
    grid-area: 1 / 2 / 3;
    grid-template-columns: none;
    align-self: center;
    gap: 16px;
  }
  /* From the query through the database to what it receives. */
  label::before,
  label::after {
    content: "";
    position: absolute;
    top: calc(50% - 1.5px);
    width: 34px;
    border-top: 3px solid var(--db);
    opacity: 0;
  }
  label::before {
    right: 100%;
  }
  label::after {
    left: 100%;
  }
  label:has(:checked)::before,
  label:has(:checked)::after {
    opacity: 1;
  }
}
</style>
