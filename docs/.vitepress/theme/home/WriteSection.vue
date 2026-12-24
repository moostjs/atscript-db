<script setup lang="ts">
import SectionHead from "./SectionHead.vue";
</script>

<template>
  <section class="slant night">
    <div class="inner">
      <SectionHead
        title="Writes you can trust."
        line="Mark a field to encrypt it, or to refuse changes that are based on old data. In a transaction, everything is saved or nothing is."
        more="/api/versioning"
        about="versions"
      />
      <div class="kinds show">
        <article>
          <h3>No overwritten changes</h3>
          <div class="picture two">
            <p class="ok"><b>Mira</b>edits version 0<em>✓ now version 1</em></p>
            <p class="no"><b>Jonas</b>also edits version 0<em>✗ refused: outdated</em></p>
          </div>
          <code>@db.column.version, $cas</code>
        </article>
        <article>
          <h3>Secrets stay secret</h3>
          <div class="picture">
            <p class="ok"><b>Your code reads</b><samp>22 41 08 90</samp></p>
            <p class="lock">
              <b>The database stores</b><samp>aes1$k1$9-xI_RbB0jgUi0YV$iv8P…</samp>
            </p>
          </div>
          <code>@db.encrypted</code>
        </article>
        <article>
          <h3>All or nothing</h3>
          <div class="picture steps">
            <p class="gone">insert row 2</p>
            <p class="gone">insert row 3</p>
            <p class="no">insert row 3 again<em>✗ CONFLICT</em></p>
            <p class="ok">all undone, nothing written</p>
          </div>
          <code>withTransaction()</code>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.landing .night {
  padding-block: 92px 88px;
}
.landing .night::before {
  background: #23184d;
}
.kinds {
  display: grid;
  gap: 20px;
}
article {
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-width: 0;
  padding: 22px;
  border-radius: 16px;
  background: var(--vp-c-bg);
}
h3 {
  font-size: 21px;
  font-weight: 760;
}
article > code {
  color: #6fdcf0;
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  font-weight: 600;
}
.picture {
  display: grid;
  flex: 1;
  align-content: center;
  gap: 10px;
}
.picture p {
  min-width: 0;
  margin: 0;
  padding: 10px 14px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--tone, #cdc6e6) 16%, transparent);
  box-shadow: inset 4px 0 var(--tone, #cdc6e6);
  font-size: 15px;
  line-height: 1.5;
}
.ok {
  --tone: #45e0ab;
}
.no {
  --tone: #ff8aa6;
}
.lock {
  --tone: #ffc24d;
}
.picture b {
  display: block;
  font-family: var(--font-display);
  font-size: 16px;
}
.picture em {
  display: block;
  color: var(--tone);
  font-style: normal;
  font-weight: 700;
}
samp {
  color: var(--tone);
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.two {
  grid-template-columns: 1fr 1fr;
}
.steps {
  gap: 6px;
}
.steps p {
  display: flex;
  justify-content: space-between;
  padding-block: 6px;
}
.gone {
  text-decoration: line-through;
}
@media (min-width: 960px) {
  .kinds {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
</style>
