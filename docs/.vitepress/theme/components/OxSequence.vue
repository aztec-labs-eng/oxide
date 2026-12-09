<script setup lang="ts">
import { computed } from 'vue';

interface Actor {
  id: string;
  label: string;
  tag?: string;
  tone?: string;
}
interface Message {
  from: string;
  to: string;
  label: string;
  reply?: boolean;
}
interface Note {
  note: string;
}
type Step = Message | Note;

const props = defineProps<{ actors: Actor[]; steps: Step[]; caption?: string }>();

const index = computed(() => Object.fromEntries(props.actors.map((a, i) => [a.id, i])));
const n = computed(() => props.actors.length);

const isNote = (s: Step): s is Note => 'note' in s;
const labelOf = (id: string) => props.actors.find(a => a.id === id)?.label ?? id;

function span(s: Message) {
  const a = index.value[s.from];
  const b = index.value[s.to];
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const pct = (100 / n.value);
  return {
    left: `${(lo + 0.5) * pct}%`,
    width: `${(hi - lo) * pct}%`,
    reverse: b < a,
  };
}

let count = 0;
const numbered = computed(() => {
  count = 0;
  return props.steps.map(s => (isNote(s) ? { s, no: 0 } : { s, no: ++count }));
});
</script>

<template>
  <figure class="ox-seq" :style="{ '--ox-cols': n }">
    <div class="ox-seq-head">
      <div v-for="a in actors" :key="a.id" class="ox-seq-actor">
        <div class="ox-node" :class="a.tone ?? 'neutral'">
          <span v-if="a.tag" class="ox-tag">{{ a.tag }}</span>
          <span class="ox-node-label">{{ a.label }}</span>
        </div>
      </div>
    </div>
    <div class="ox-seq-body">
      <div class="ox-seq-lifelines">
        <span v-for="(a, i) in actors" :key="a.id" :style="{ left: `${((i + 0.5) * 100) / n}%` }" />
      </div>
      <div v-for="(row, i) in numbered" :key="i" class="ox-seq-row">
        <div v-if="isNote(row.s)" class="ox-seq-note">{{ row.s.note }}</div>
        <div
          v-else
          class="ox-seq-msg"
          :class="{ reverse: span(row.s).reverse, reply: row.s.reply }"
          :style="{ left: span(row.s).left, width: span(row.s).width }"
        >
          <span class="ox-seq-label"><b>{{ row.no }}</b>{{ row.s.label }}</span>
          <span class="ox-seq-arrow" />
        </div>
      </div>
    </div>
    <ol class="ox-seq-list">
      <template v-for="(row, i) in numbered" :key="i">
        <li v-if="isNote(row.s)" class="ox-seq-list-note">{{ row.s.note }}</li>
        <li v-else>
          <b>{{ row.no }}</b>
          <div>
            <span class="ox-seq-list-route">{{ labelOf(row.s.from) }} → {{ labelOf(row.s.to) }}</span>
            <code>{{ row.s.label }}</code>
          </div>
        </li>
      </template>
    </ol>
    <figcaption v-if="caption">{{ caption }}</figcaption>
  </figure>
</template>
