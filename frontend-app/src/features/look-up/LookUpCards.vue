<script setup lang="ts">
import LookUpCard from './LookUpCard.vue'
import { lookUps } from './cards'
</script>

<template>
  <template v-for="each in lookUps" :key="each.id">
    <Teleport :to="each.element">
      <LookUpCard :word="each.word" :tab-id="each.tabId" :work-id="each.workId" @close="each.close" />
    </Teleport>
  </template>
</template>
