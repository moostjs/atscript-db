<script setup lang="ts">
import StartLinks from "./StartLinks.vue";
</script>

<template>
  <section class="hero">
    <div class="paper" aria-hidden="true"></div>
    <div class="inner">
      <div class="text">
        <p class="name">Atscript DB</p>
        <h1>Your model is your database.</h1>
        <p class="line">
          Describe your data in an <code>.as</code> file. Atscript&nbsp;DB makes the tables in
          PostgreSQL, MySQL, MariaDB, SQL&nbsp;Server, SQLite or MongoDB, with typed queries and a
          REST API.
        </p>
        <StartLinks />
      </div>
      <div class="logo" aria-hidden="true">
        <svg class="lines" viewBox="0 0 235 185">
          <path d="M60 36 Q92 40 100 62" />
          <path d="M176 42 Q146 44 136 62" />
          <path d="M62 150 Q92 146 100 124" />
          <path d="M174 154 Q146 148 136 124" />
        </svg>
        <img src="/logo.svg" alt="" />
        <div v-for="name in ['customers', 'orders', 'products', 'items']" :key="name" class="table">
          <b>{{ name }}</b><i v-for="row in 3" :key="row"></i>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.landing .hero {
  margin-top: calc((var(--vp-nav-height) + var(--vp-layout-top-height, 0px)) * -1);
  padding-top: calc(var(--vp-nav-height) + var(--vp-layout-top-height, 0px) + 28px);
  padding-bottom: 52px;
}
.paper {
  position: absolute;
  inset: 0;
  background-image:
    linear-gradient(var(--vp-c-brand-soft) 1px, transparent 1px),
    linear-gradient(90deg, var(--vp-c-brand-soft) 1px, transparent 1px);
  background-size: 64px 64px;
  opacity: 0.45;
  mask-image: linear-gradient(#000, transparent 85%);
  pointer-events: none;
}
.inner {
  position: relative;
  display: grid;
  justify-items: center;
  gap: 24px;
  text-align: center;
}
.name {
  margin: 0 0 14px;
  color: var(--vp-c-brand-1);
  font-family: var(--font-display);
  font-stretch: 112%;
  font-size: 22px;
  font-weight: 760;
  letter-spacing: -0.01em;
}
h1 {
  font-size: clamp(34px, 9.6vw, 52px);
  font-weight: 820;
  line-height: 1.05;
  letter-spacing: -0.03em;
}
.line {
  max-width: 32em;
  margin: 16px 0 0;
  color: var(--vp-c-text-2);
  font-size: 20px;
  line-height: 1.5;
  text-wrap: balance;
}
.line code {
  color: var(--vp-c-brand-1);
  font-family: var(--vp-font-family-mono);
  font-size: 0.92em;
  font-weight: 600;
}
.start-links {
  justify-content: center;
  margin-top: 28px;
}
/* The way in. */
.start-links :deep(a:first-child) {
  background: #471aec;
  color: #fff;
}
.start-links :deep(a:first-child:hover) {
  background: #6240dd;
}
.logo {
  --size: 116px;

  position: relative;
  display: grid;
  place-items: center;
  order: -1;
  width: calc(var(--size) * 2.35);
  height: calc(var(--size) * 1.85);
}
.logo img {
  width: var(--size);
  filter: drop-shadow(0 0 40px color-mix(in srgb, var(--vp-c-brand-1) 40%, transparent))
    drop-shadow(0 0 100px color-mix(in srgb, var(--vp-c-brand-1) 30%, transparent));
}
/* Four tables around the database, on lines that carry rows to it. */
.lines {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  fill: none;
  stroke: color-mix(in srgb, var(--vp-c-brand-1) 55%, transparent);
  stroke-width: 3;
  stroke-linecap: round;
  stroke-dasharray: 0.1 11;
  animation: rows 1.6s linear infinite;
}
@keyframes rows {
  to {
    stroke-dashoffset: -11.1;
  }
}
.logo img {
  position: relative;
}
.table {
  position: absolute;
  display: grid;
  gap: calc(var(--size) * 0.035);
  width: calc(var(--size) * 0.46);
  padding: 0 0 calc(var(--size) * 0.05);
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--tone) 60%, var(--vp-c-bg));
  border-radius: calc(var(--size) * 0.05);
  background: var(--vp-c-bg);
  box-shadow: 0 16px 30px -18px rgba(35, 20, 90, 0.6);
}
.table b {
  padding: 0.25em 0.6em;
  background: var(--tone);
  color: #fff;
  font-family: var(--vp-font-family-mono);
  font-size: calc(var(--size) * 0.062);
  line-height: 1.5;
  text-align: left;
}
.table i {
  height: calc(var(--size) * 0.03);
  margin-inline: calc(var(--size) * 0.04);
  border-radius: 9px;
  background: color-mix(in srgb, var(--tone) 30%, var(--vp-c-bg));
}
.table i:last-child {
  width: 55%;
}
.table:nth-of-type(1) {
  --tone: #2b6cb8;

  top: 2%;
  left: 0;
}
.table:nth-of-type(2) {
  --tone: #0b7a52;

  top: 6%;
  right: 0;
}
.table:nth-of-type(3) {
  --tone: #c0306a;

  bottom: 5%;
  left: 2%;
}
.table:nth-of-type(4) {
  --tone: #a94f08;

  bottom: 0;
  right: 2%;
}
@media (prefers-reduced-motion: reduce) {
  .lines {
    animation: none;
  }
}
@media (min-width: 860px) {
  .landing .hero {
    padding-top: calc(var(--vp-nav-height) + var(--vp-layout-top-height, 0px) + 56px);
    padding-bottom: 84px;
  }
  .inner {
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    justify-items: start;
    gap: 40px;
    text-align: left;
  }
  .start-links {
    justify-content: flex-start;
  }
  .logo {
    --size: clamp(180px, 17vw, 226px);

    order: 0;
  }
}
</style>
