<script setup lang="ts">
import SectionHead from "./SectionHead.vue";

/** Shops around the main station of Oslo: x and y in km, and the distance that the search answered. */
const SHOPS = [
  [-0.75, -0.09, "0.8"],
  [0.38, 0.97, "1.0"],
  [-2.03, 1.71, "2.7"],
  [3.68, -0.55, "3.7"],
] as const;
const NEAREST = [
  ["Down blanket", 0.71],
  ["Steel bottle", 0.62],
  ["Rain jacket", 0.6],
] as const;
/** Where each kind of search runs, and with what. */
const WORD = ["PostgreSQL", "MySQL", "MariaDB", "SQL Server", "SQLite", "MongoDB"];
const MEANING = [
  "PostgreSQL + pgvector",
  "SQL Server 2025",
  "SQLite + sqlite-vec",
  "MongoDB Atlas",
];
const PLACE = ["PostgreSQL + PostGIS", "MySQL", "MariaDB", "SQL Server", "SQLite", "MongoDB"];
</script>

<template>
  <section>
    <div class="inner">
      <SectionHead
        title="Search by word, meaning or distance."
        line="Mark a field in the model and search it by word, by meaning or by distance. Each card names the databases that can do it."
        more="/search/"
        about="search"
      />
      <div class="kinds show">
        <article class="word">
          <div>
            <h3>Text search</h3>
            <p>Finds the words you type.</p>
          </div>
          <p class="asked">wind</p>
          <div class="picture">
            <p><b>Ridge tent</b>Two people, stands in strong <mark>wind</mark></p>
          </div>
          <ul>
            <li v-for="name in WORD" :key="name">{{ name }}</li>
          </ul>
        </article>
        <article class="meaning">
          <div>
            <h3>Vector search</h3>
            <p>Finds similar meaning, from your embeddings.</p>
          </div>
          <p class="asked">keep warm while sleeping</p>
          <div class="picture">
            <p v-for="[name, score] in NEAREST" :key="name">
              <b>{{ name }}</b><i :style="{ width: `${score * 100}%` }"></i>{{ score.toFixed(2) }}
            </p>
          </div>
          <ul>
            <li v-for="name in MEANING" :key="name">{{ name }}</li>
          </ul>
        </article>
        <article class="place">
          <div>
            <h3>Geo search</h3>
            <p>Finds what is nearby, by distance in km.</p>
          </div>
          <p class="asked">shops within 5 km</p>
          <div class="picture">
            <svg
              viewBox="-6.6 -5.1 13.2 10.2"
              role="img"
              aria-label="Four shops at 0.8, 1.0, 2.7 and 3.7 km"
            >
              <circle v-for="r in [5, 3, 1.5]" :key="r" class="ring" :r="r" />
              <circle class="me" r="0.2" />
              <g v-for="[x, y, km] in SHOPS" :key="km">
                <circle class="shop" :cx="x" :cy="-y" r="0.27" />
                <text
                  :x="x < 0 ? x - 0.45 : x + 0.45"
                  :y="0.24 - y"
                  :text-anchor="x < 0 ? 'end' : 'start'"
                >
                  {{ km }}
                </text>
              </g>
            </svg>
          </div>
          <ul>
            <li v-for="name in PLACE" :key="name">{{ name }}</li>
          </ul>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.kinds {
  display: grid;
  gap: 20px;
}
article {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  padding: 24px;
  border-radius: 18px;
  background: var(--tone);
  color: #fff;
}
.word {
  --tone: #1f5fae;
}
.meaning {
  --tone: #471aec;
}
.place {
  --tone: #0b6e4b;
}
h3 {
  font-size: 24px;
  font-weight: 780;
}
article p {
  margin: 0;
}
h3 + p {
  margin-top: 6px;
  font-size: 15.5px;
  line-height: 1.45;
}
/* The search box */
.asked {
  padding: 9px 16px;
  border-radius: 999px;
  background: #fff;
  color: #1c1638;
  font-size: 15.5px;
  font-weight: 600;
}
.asked::before {
  content: "";
  display: inline-block;
  width: 9px;
  height: 9px;
  margin-right: 11px;
  border: 2.5px solid var(--tone);
  border-radius: 50%;
}
.picture {
  display: grid;
  flex: 1;
  align-content: center;
  gap: 12px;
}
.word .picture p {
  padding: 18px 20px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.14);
  font-size: 17px;
  line-height: 1.5;
}
.word .picture b {
  display: block;
  font-family: var(--font-display);
  font-size: 21px;
}
mark {
  padding: 1px 6px;
  border-radius: 5px;
  background: #ffc24d;
  color: #1c1638;
  font-weight: 700;
}
.meaning .picture p {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  font-size: 15px;
  font-weight: 700;
}
.meaning .picture b {
  width: 100%;
  font-size: 16px;
}
.meaning .picture i {
  height: 14px;
  border-radius: 99px;
  background: rgba(255, 255, 255, 0.4);
}
.meaning .picture p:first-child i {
  background: #ffc24d;
}
svg {
  display: block;
  width: 100%;
  max-width: 420px;
  margin: auto;
}
.ring {
  fill: rgba(255, 255, 255, 0.08);
  stroke: rgba(255, 255, 255, 0.5);
  stroke-width: 0.05;
}
.me {
  fill: #fff;
}
.shop {
  fill: #ffc24d;
}
text {
  fill: #fff;
  font-family: var(--font-display);
  font-size: 0.72px;
  font-weight: 750;
}
ul {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
li {
  margin: 0;
  padding: 3px 10px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.26);
  font-size: 13.5px;
  font-weight: 650;
}
@media (min-width: 960px) {
  .picture {
    min-height: 216px;
  }
  .kinds {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
</style>
