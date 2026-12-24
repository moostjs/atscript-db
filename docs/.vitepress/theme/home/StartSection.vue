<script setup lang="ts">
import StartLinks from "./StartLinks.vue";
</script>

<template>
  <section class="slant night">
    <div class="inner">
      <h2>Start with one table.</h2>
      <StartLinks />
    </div>
  </section>
</template>

<style scoped>
.landing .night {
  padding-block: 112px 96px;
}
/* Down to the footer. */
.landing .night::before {
  background: #471aec;
  clip-path: polygon(0 40px, 100% 0, 100% 100%, 0 100%);
}
.inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 28px 48px;
}
</style>
