<script setup lang="ts">
/** The logo of a database, in the colour of the text around it or in its own. */
defineProps<{ logo: string; color?: string }>();
</script>

<template>
  <i
    class="database-logo"
    aria-hidden="true"
    :style="{ background: color, mask: `url(${JSON.stringify(logo)}) center / contain no-repeat` }"
  ></i>
</template>

<style scoped>
.database-logo {
  display: inline-block;
  flex: none;
  width: 1.6em;
  height: 1.6em;
  background: currentColor;
}
</style>
