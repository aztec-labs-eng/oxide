<script setup lang="ts">
type Tone = 'neutral' | 'escrow' | 'contract' | 'enclave' | 'aztec' | 'actor';
interface FlowNode {
  label: string;
  detail?: string;
  tag?: string;
  tone?: Tone;
  via?: string;
}
interface FlowGroup {
  group: string;
  note?: string;
  dashed?: boolean;
  via?: string;
  items: FlowNode[];
}
type FlowItem = FlowNode | FlowGroup;
interface Lane {
  title?: string;
  items: FlowItem[];
}

defineProps<{ lanes: Lane[]; caption?: string }>();

const isGroup = (i: FlowItem): i is FlowGroup => 'group' in i;
</script>

<template>
  <figure class="ox-flow">
    <div class="ox-flow-lanes" :class="{ single: lanes.length === 1 }" :style="{ '--ox-lanes': lanes.length }">
      <div v-for="(lane, li) in lanes" :key="li" class="ox-lane">
        <div v-if="lane.title" class="ox-lane-title">{{ lane.title }}</div>
        <template v-for="(item, ii) in lane.items" :key="ii">
          <div v-if="ii > 0" class="ox-edge">
            <span class="ox-edge-line" />
            <span v-if="item.via" class="ox-edge-label">{{ item.via }}</span>
          </div>
          <div v-if="isGroup(item)" class="ox-group" :class="{ dashed: item.dashed }">
            <div class="ox-group-title">
              {{ item.group }}<span v-if="item.note" class="ox-group-note">{{ item.note }}</span>
            </div>
            <template v-for="(node, ni) in item.items" :key="ni">
              <div v-if="ni > 0" class="ox-edge">
                <span class="ox-edge-line" />
                <span v-if="node.via" class="ox-edge-label">{{ node.via }}</span>
              </div>
              <div class="ox-node" :class="node.tone ?? 'neutral'">
                <span v-if="node.tag" class="ox-tag">{{ node.tag }}</span>
                <span class="ox-node-label">{{ node.label }}</span>
                <span v-if="node.detail" class="ox-node-detail">{{ node.detail }}</span>
              </div>
            </template>
          </div>
          <div v-else class="ox-node" :class="item.tone ?? 'neutral'">
            <span v-if="item.tag" class="ox-tag">{{ item.tag }}</span>
            <span class="ox-node-label">{{ item.label }}</span>
            <span v-if="item.detail" class="ox-node-detail">{{ item.detail }}</span>
          </div>
        </template>
      </div>
    </div>
    <figcaption v-if="caption">{{ caption }}</figcaption>
  </figure>
</template>
