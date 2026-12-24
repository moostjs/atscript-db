<script setup lang="ts">
import CoverageSection from "./CoverageSection.vue";
import FamilySection from "./FamilySection.vue";
import HeroSection from "./HeroSection.vue";
import QuerySection from "./QuerySection.vue";
import RestSection from "./RestSection.vue";
import SearchSection from "./SearchSection.vue";
import SkillSection from "./SkillSection.vue";
import StartSection from "./StartSection.vue";
import SyncSection from "./SyncSection.vue";
import TreeSection from "./TreeSection.vue";
import ViewSection from "./ViewSection.vue";
import WriteSection from "./WriteSection.vue";
import "./home.css";
</script>

<template>
  <div class="landing">
    <HeroSection />
    <QuerySection />
    <SyncSection />
    <TreeSection />
    <RestSection />
    <ViewSection />
    <SearchSection />
    <WriteSection />
    <CoverageSection />
    <SkillSection />
    <FamilySection />
    <StartSection />
  </div>
</template>
