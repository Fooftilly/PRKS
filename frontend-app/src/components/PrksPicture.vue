<script setup lang="ts">
/**
 * The shared set of moving pictures for a page that is empty or failed. A
 * picture repeats without a visible restart and at rest shows its finished
 * state. It is decoration: the heading and the sentence beside it say it all.
 */
defineProps<{
  name: 'plug' | 'shelf-gap' | 'first-book' | 'tray' | 'shelf-search' | 'connections' | 'page-place' | 'locked-page' | 'torn-page'
  /** The plug is connected again, or the torn page is mended. */
  joined?: boolean
}>()
</script>

<template>
  <svg
    class="prks-picture"
    :class="{ 'is-joined': joined }"
    :data-prks-picture="name"
    viewBox="0 0 200 140"
    width="200"
    height="140"
    aria-hidden="true"
    focusable="false"
  >
    <template v-if="name === 'plug'">
      <g class="plug-pl">
      <path d="M8 96c22 0 20-34 44-34h10"/>
      <path d="M62 46h22v32H62z" fill="var(--picture-paper)"/>
      <path d="M84 55h13M84 69h13" stroke-width="3"/>
      </g>
      <g class="plug-pr">
      <path d="M192 96c-22 0-20-34-44-34h-6"/>
      <path d="M142 44h-20v36h20z" fill="var(--picture-paper)"/>
      <path d="M122 55h7M122 69h7" stroke-width="3"/>
      </g>
      <g class="plug-sp" stroke="var(--picture-accent)">
      <path d="M109 28v-12M99 32l-7-9M119 32l7-9M109 96v12M99 92l-7 9M119 92l7 9"/>
      </g>
      <path class="plug-ok" d="M96 22l9 9 17-19" stroke="var(--success)" stroke-width="4"/>
    </template>
    <template v-else-if="name === 'shelf-gap'">
      <path d="M16 118h168"/>
      <path d="M16 126h168" stroke="var(--picture-faint)"/>
      <path d="M26 46h16v72H26zM42 34h20v84H42z" fill="var(--picture-paper)"/>
      <path d="M30 58h8M46 48h12M46 54h12" stroke="var(--picture-faint)"/>
      <g class="shelf-gap-gap" stroke="var(--picture-accent)">
      <path d="M68 40h22v78H68z" stroke-dasharray="5 5"/>
      <path d="M79 70v14M79 92v1" stroke-width="3"/>
      </g>
      <g class="shelf-gap-fall">
      <path d="M98 118l14-74 17 3-14 74z" fill="var(--picture-paper)"/>
      <path d="M116 60l8 1.500" stroke="var(--picture-faint)"/>
      </g>
      <path d="M138 52h18v66h-18zM156 40h14v78h-14z" fill="var(--picture-paper)"/>
      <path d="M142 64h10M160 52h6" stroke="var(--picture-faint)"/>
    </template>
    <template v-else-if="name === 'first-book'">
      <path d="M16 118h168"/>
      <path d="M16 126h168" stroke="var(--picture-faint)"/>
      <path d="M108 46h18v72h-18zM132 58h16v60h-16z" stroke="var(--picture-faint)" stroke-dasharray="5 5"/>
      <g class="first-book-drop">
      <path d="M78 38h22v80H78z" fill="var(--picture-paper)" stroke="var(--picture-accent)"/>
      <path d="M83 52h12M83 59h12" stroke="var(--picture-accent)"/>
      </g>
      <path class="first-book-pop" d="M54 72v18M45 81h18" stroke="var(--picture-accent)" stroke-width="3"/>
    </template>
    <template v-else-if="name === 'tray'">
      <g class="tray-out1">
      <path d="M76 34h48v44H76z" fill="var(--picture-paper)" stroke="var(--picture-faint)"/>
      <path d="M84 46h32M84 54h22" stroke="var(--picture-faint)"/>
      </g>
      <path d="M34 118V84l16-26h100l16 26v34z" fill="var(--picture-paper)"/>
      <path d="M34 84h40l6 12h40l6-12h40"/>
      <path class="tray-chk" d="M84 34l12 12 22-26" stroke="var(--picture-accent)" stroke-width="4"/>
    </template>
    <template v-else-if="name === 'shelf-search'">
      <path d="M16 118h168"/>
      <path d="M16 126h168" stroke="var(--picture-faint)"/>
      <path d="M30 50h16v68H30zM46 40h18v78H46zM64 54h14v64H64zM78 44h20v74H78zM98 50h16v68H98zM114 38h18v80h-18zM132 52h14v66h-14zM146 46h18v72h-18z" fill="var(--picture-paper)" stroke="var(--picture-faint)"/>
      <g class="shelf-search-lens" stroke="var(--picture-accent)" stroke-width="3">
      <circle cx="126" cy="66" r="24" fill="var(--picture-paper)" fill-opacity=".85"/>
      <path d="M144 84l20 20" stroke-width="5"/>
      <path d="M118 62c0-10 16-10 16 0 0 6-8 6-8 12M126 80v.500"/>
      </g>
    </template>
    <template v-else-if="name === 'connections'">
      <path class="connections-ln connections-l1" d="M58 44l40 30"/>
      <path class="connections-ln connections-l2" d="M104 74l42-34"/>
      <path class="connections-ln connections-l3" d="M102 82l8 28"/>
      <g fill="var(--picture-paper)">
      <circle class="connections-nd connections-n1" cx="50" cy="38" r="13"/>
      <circle class="connections-nd connections-n2" cx="102" cy="74" r="17" stroke="var(--picture-accent)"/>
      <circle class="connections-nd connections-n3" cx="154" cy="34" r="13"/>
      <circle class="connections-nd connections-n4" cx="112" cy="120" r="11"/>
      </g>
      <path class="connections-nd connections-n2" d="M102 67v14M95 74h14" stroke="var(--picture-accent)" stroke-width="3"/>
    </template>
    <template v-else-if="name === 'page-place'">
      <path d="M66 16h48l24 24v84H66z" stroke="var(--picture-faint)" stroke-dasharray="5 5" stroke-width="2.5"/>
      <path d="M114 16v24h24" stroke="var(--picture-faint)" stroke-dasharray="5 5"/>
      <g class="page-place-down" stroke="var(--picture-accent)" stroke-width="3">
      <path d="M102 48v34M90 71l12 12 12-12"/>
      </g>
      <path d="M84 100h36" stroke="var(--picture-accent)" stroke-width="3"/>
    </template>
    <template v-else-if="name === 'locked-page'">
      <path d="M62 10h52l24 24v96H62z" fill="var(--picture-paper)" stroke="var(--picture-faint)"/>
      <path d="M114 10v24h24" stroke="var(--picture-faint)"/>
      <g class="locked-page-lock">
      <path class="locked-page-shackle" d="M89 60V48a11 11 0 0 1 22 0v12" stroke-width="3"/>
      <path d="M80 60h40v30H80z" fill="var(--picture-paper)"/>
      <circle cx="100" cy="72" r="3" fill="var(--picture-line)"/>
      <path d="M100 75v6" stroke-width="3"/>
      </g>
      <path d="M74 102h52v16H74z" fill="var(--picture-paper)" stroke="var(--picture-accent)"/>
      <g fill="var(--picture-accent)" stroke="none">
      <circle class="locked-page-d0" cx="84" cy="110" r="2.6"/>
      <circle class="locked-page-d1" cx="94.7" cy="110" r="2.6"/>
      <circle class="locked-page-d2" cx="105.4" cy="110" r="2.6"/>
      <circle class="locked-page-d3" cx="116.1" cy="110" r="2.6"/>
      </g>
    </template>
    <template v-else-if="name === 'torn-page'">
      <g class="torn-page-bottom">
      <path d="M66 67L75 75L84 67L93 75L102 67L111 75L120 67L129 75L138 67V122H66z" fill="var(--picture-paper)"/>
      <path d="M80 92h44M80 104h30" stroke="var(--picture-faint)"/>
      </g>
      <g class="torn-page-top">
      <path d="M66 14h48l24 24v29L129 75L120 67L111 75L102 67L93 75L84 67L75 75L66 67z" fill="var(--picture-paper)"/>
      <path d="M114 14v24h24"/>
      <path d="M80 40h22M80 52h44" stroke="var(--picture-faint)"/>
      </g>
      <g class="torn-page-stitch" stroke="var(--picture-accent)" stroke-width="3" stroke-dasharray="18">
      <path d="M79 62v18M102 60v18M125 62v18"/>
      </g>
    </template>
  </svg>
</template>

<style scoped>
.prks-picture {
  --picture-line: var(--text-secondary);
  --picture-accent: var(--accent);
  --picture-paper: var(--surface);
  --picture-faint: var(--border-strong);
  display: block;
  max-width: 100%;
  fill: none;
  stroke: var(--picture-line);
  stroke-width: 2;
  stroke-linejoin: round;
  stroke-linecap: round;
}
.plug-pl {
  animation: plug-pl 4s ease-in-out infinite;
}
.plug-pr {
  animation: plug-pr 4s ease-in-out infinite;
}
.plug-sp {
  animation: plug-sp 4s linear infinite;
}
.plug-ok {
  opacity: 0;
}
@keyframes plug-pl {
  0%, 100% { transform: none; }
  38%, 46% { transform: translateX(12px); }
  62% { transform: translateX(-4px); }
}
@keyframes plug-pr {
  0%, 100% { transform: none; }
  38%, 46% { transform: translateX(-12px); }
  62% { transform: translateX(4px); }
}
@keyframes plug-sp {
  0% { opacity: 1; }
  14%, 40% { opacity: 0; }
  46%, 62% { opacity: 1; }
  72% { opacity: .35; }
  82%, 100% { opacity: 1; }
}
.shelf-gap-fall {
  transform-origin: 98px 118px;
  animation: shelf-gap-fl 6s infinite;
}
.shelf-gap-gap {
  animation: shelf-gap-fd 6s linear infinite;
}
@keyframes shelf-gap-fl {
  0%, 10% { transform: rotate(-10.7deg); animation-timing-function: ease-in; }
  32% { transform: rotate(1.5deg); }
  40% { transform: rotate(-2deg); }
  48%, 82% { transform: none; animation-timing-function: ease-in-out; }
  100% { transform: rotate(-10.7deg); }
}
@keyframes shelf-gap-fd {
  0%, 30% { opacity: 0; }
  42%, 80% { opacity: 1; }
  92%, 100% { opacity: 0; }
}
.first-book-drop {
  animation: first-book-dr 5s cubic-bezier(.3,0,.5,1) infinite;
}
.first-book-pop {
  transform-origin: 54px 81px;
  animation: first-book-pp 5s infinite;
}
@keyframes first-book-dr {
  0% { transform: translateY(-60px); opacity: 0; }
  40% { transform: none; opacity: 1; }
  48% { transform: translateY(-6px); }
  55% { transform: none; opacity: 1; }
  90% { transform: none; opacity: 1; }
  100% { transform: none; opacity: 0; }
}
@keyframes first-book-pp {
  0%, 55% { transform: scale(0); }
  66% { transform: scale(1.2); }
  72%, 90% { transform: none; }
  99%, 100% { transform: scale(0); }
}
.tray-out1 {
  opacity: 0;
  animation: tray-ou 5s ease-in infinite;
}
.tray-chk {
  stroke-dasharray: 54;
  animation: tray-ck 5s infinite;
}
@keyframes tray-ou {
  0% { opacity: 0; transform: translateY(22px); }
  10% { opacity: 1; transform: translateY(18px); }
  45% { opacity: 1; transform: translateY(-6px); }
  60%, 100% { opacity: 0; transform: translateY(-22px); }
}
@keyframes tray-ck {
  0%, 58% { stroke-dashoffset: 54; opacity: 1; }
  76%, 92% { stroke-dashoffset: 0; opacity: 1; }
  100% { stroke-dashoffset: 0; opacity: 0; }
}
.shelf-search-lens {
  animation: shelf-search-le 6s ease-in-out infinite;
}
@keyframes shelf-search-le {
  0%, 12% { transform: none; }
  38%, 44% { transform: translateX(-84px); }
  58%, 66% { transform: translateX(-44px); }
  88% { transform: translateX(10px); }
  100% { transform: none; }
}
.connections-nd {
  transform-box: fill-box;
  transform-origin: center;
  animation: connections-a4 5s infinite;
}
.connections-n1 {
  animation-name: connections-a1;
}
.connections-n3 {
  animation-name: connections-a2;
}
.connections-n4 {
  animation-name: connections-a3;
}
.connections-ln {
  stroke-dasharray: 60;
  animation: connections-b1 5s linear infinite;
}
.connections-l2 {
  animation-name: connections-b2;
}
.connections-l3 {
  animation-name: connections-b3;
}
@keyframes connections-a1 {
  0%, 2% { transform: scale(0); }
  9% { transform: scale(1.12); }
  12%, 96% { transform: none; }
  100% { transform: scale(0); }
}
@keyframes connections-a2 {
  0%, 6% { transform: scale(0); }
  13% { transform: scale(1.12); }
  16%, 96% { transform: none; }
  100% { transform: scale(0); }
}
@keyframes connections-a3 {
  0%, 10% { transform: scale(0); }
  17% { transform: scale(1.12); }
  20%, 96% { transform: none; }
  100% { transform: scale(0); }
}
@keyframes connections-a4 {
  0%, 14% { transform: scale(0); }
  21% { transform: scale(1.12); }
  24%, 96% { transform: none; }
  100% { transform: scale(0); }
}
@keyframes connections-b1 {
  0%, 25% { stroke-dashoffset: 60; opacity: 1; }
  35%, 92% { stroke-dashoffset: 0; opacity: 1; }
  96%, 100% { stroke-dashoffset: 0; opacity: 0; }
}
@keyframes connections-b2 {
  0%, 31% { stroke-dashoffset: 60; opacity: 1; }
  41%, 92% { stroke-dashoffset: 0; opacity: 1; }
  96%, 100% { stroke-dashoffset: 0; opacity: 0; }
}
@keyframes connections-b3 {
  0%, 37% { stroke-dashoffset: 60; opacity: 1; }
  47%, 92% { stroke-dashoffset: 0; opacity: 1; }
  96%, 100% { stroke-dashoffset: 0; opacity: 0; }
}
.is-joined .plug-pl { animation: none; transform: translateX(12px); }
.is-joined .plug-pr { animation: none; transform: translateX(-12px); }
.is-joined .plug-sp { display: none; }
.is-joined .plug-ok { opacity: 1; }
.is-joined .torn-page-bottom,
.is-joined .torn-page-top { animation: none; transform: none; }
.is-joined .torn-page-stitch { animation: none; opacity: 1; }
.page-place-down {
  animation: page-place-dn 2.2s ease-in-out infinite;
}
@keyframes page-place-dn {
  0%, 100% { transform: none; }
  45% { transform: translateY(-14px); }
  75% { transform: translateY(3px); }
}
.locked-page-lock {
  animation: locked-page-lk 5s ease-in-out infinite;
}
.locked-page-shackle {
  animation: locked-page-sh 5s ease-in-out infinite;
}
.locked-page-d0 { animation: locked-page-d0 5s linear infinite; }
.locked-page-d1 { animation: locked-page-d1 5s linear infinite; }
.locked-page-d2 { animation: locked-page-d2 5s linear infinite; }
.locked-page-d3 { animation: locked-page-d3 5s linear infinite; }
@keyframes locked-page-d0 { 0%, 8% { opacity: 0; } 10%, 86% { opacity: 1; } 94%, 100% { opacity: 0; } }
@keyframes locked-page-d1 { 0%, 15% { opacity: 0; } 17%, 86% { opacity: 1; } 94%, 100% { opacity: 0; } }
@keyframes locked-page-d2 { 0%, 22% { opacity: 0; } 24%, 86% { opacity: 1; } 94%, 100% { opacity: 0; } }
@keyframes locked-page-d3 { 0%, 29% { opacity: 0; } 31%, 86% { opacity: 1; } 94%, 100% { opacity: 0; } }
@keyframes locked-page-sh {
  0%, 44% { transform: none; }
  50%, 76% { transform: translateY(-9px); }
  84%, 100% { transform: none; }
}
@keyframes locked-page-lk {
  0%, 36% { transform: none; }
  38.5% { transform: translateX(-2.5px); }
  41% { transform: translateX(2.5px); }
  43.5%, 100% { transform: none; }
}
.torn-page-bottom,
.torn-page-top {
  transform-box: view-box;
}
.torn-page-bottom {
  transform: translateY(9px) rotate(5deg);
  transform-origin: 138px 122px;
  animation: torn-page-b 4.8s ease-in-out infinite;
}
.torn-page-top {
  transform: translateY(-2px) rotate(-1.5deg);
  transform-origin: 102px 14px;
  animation: torn-page-t 4.8s ease-in-out infinite;
}
.torn-page-stitch {
  opacity: 0;
  animation: torn-page-s 4.8s linear infinite;
}
@keyframes torn-page-b {
  0%, 14% { transform: translateY(9px) rotate(5deg); }
  36%, 68% { transform: none; }
  86%, 100% { transform: translateY(9px) rotate(5deg); }
}
@keyframes torn-page-t {
  0%, 14% { transform: translateY(-2px) rotate(-1.5deg); }
  36%, 68% { transform: none; }
  86%, 100% { transform: translateY(-2px) rotate(-1.5deg); }
}
@keyframes torn-page-s {
  0%, 38% { opacity: 0; stroke-dashoffset: 18; }
  40% { opacity: 1; stroke-dashoffset: 18; }
  52%, 64% { opacity: 1; stroke-dashoffset: 0; }
  70%, 100% { opacity: 0; stroke-dashoffset: 0; }
}
</style>
