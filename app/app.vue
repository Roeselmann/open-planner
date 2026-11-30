<script setup lang="ts">
const appName = useAppName()

useHead({
  title: appName,
  htmlAttrs: { lang: 'en' },
  script: [{
    // Settings stored under the name from before the rename to Open Planner move over once,
    // then the colour scheme is applied before the first paint.
    innerHTML: `try{for(var i=localStorage.length-1;i>=0;i--){var k=localStorage.key(i);if(k&&k.indexOf('open-bugster-')===0){var n='open-planner-'+k.slice(13);if(localStorage.getItem(n)===null)localStorage.setItem(n,localStorage.getItem(k));localStorage.removeItem(k)}}if(localStorage.getItem('open-planner-scheme')==='warm')document.documentElement.dataset.scheme='warm'}catch(e){}`,
    tagPosition: 'head'
  }]
})
</script>

<template>
  <NuxtPage />
</template>
