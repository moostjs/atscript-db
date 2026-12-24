<template>
  <div class="start-links">
    <a href="/guide/quick-start">Quick start</a>
    <a href="https://github.com/moostjs/atscript-db">GitHub</a>
  </div>
</template>

<style scoped>
.start-links {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
}
a {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  padding: 13px 26px;
  border-radius: 999px;
  background: #fff;
  box-shadow:
    0 0 0 2px #471aec,
    0 12px 24px -14px rgba(71, 26, 236, 0.6);
  color: #1c1638;
  font-family: var(--font-display);
  font-stretch: 110%;
  font-size: 17px;
  font-weight: 740;
}
a:hover {
  background: #e9e3ff;
}
</style>
