<script setup>
import { useLayoutStore } from '../stores/layout.js'
import SimulationPanel from './SimulationPanel.vue'

const layout = useLayoutStore()
</script>

<template>
    <!-- shared popup for every navbar item; clicking outside closes it -->
    <div class="backdrop" @click="layout.navPanel = null">
        <section class="panel" @click.stop>
            <header class="header">
                <span class="title">{{ layout.navPanel }}</span>
                <button class="close" @click="layout.navPanel = null">✕</button>
            </header>
            <div class="body">
                <!-- per-item content -->
                <SimulationPanel v-if="layout.navPanel === 'simulation'" />
            </div>
        </section>
    </div>
</template>

<style scoped>
.backdrop {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--color-backdrop);
}

.panel {
    width: 75vw;
    height: 75vh;
    display: flex;
    flex-direction: column;
    background: var(--color-nav-panel-bg);
    box-shadow: 0 8px 32px var(--glass-shadow);
}

.header {
    height: var(--topbar-height);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 var(--pane-padding);
}

.title {
    text-transform: capitalize;
}

.close {
    width: var(--icon-btn-size);
    height: var(--icon-btn-size);
    border: none;
    border-radius: var(--icon-btn-radius);
    background: none;
    color: var(--text);
    font: inherit;
    cursor: pointer;
}

.close:hover {
    background: var(--color-select-hover);
}

.body {
    flex: 1;
    overflow: auto;
    padding: var(--pane-padding);
}
</style>
