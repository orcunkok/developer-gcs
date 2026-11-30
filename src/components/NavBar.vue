<script setup>
import { useLayoutStore } from '../stores/layout.js'

const layout = useLayoutStore()

// each item opens its popup panel
const items = ['settings', 'frames', 'simulation', 'calibration', 'analyze', 'logs']

function open(item) {
    layout.navPanel = item
    layout.navbarOpen = false
}
</script>

<template>
    <div v-if="layout.navbarOpen" class="backdrop" @click="layout.navbarOpen = false">
        <nav class="navbar" @click.stop>
            <button v-for="item in items" :key="item" class="item" @click="open(item)">{{ item }}</button>
        </nav>
    </div>
</template>

<style scoped>
.backdrop {
    position: fixed;
    inset: 0;
    top: var(--topbar-height);
    z-index: 99;
}

.navbar {
    width: var(--left-pane-width);
    display: flex;
    flex-direction: column;
    background: var(--color-navbar-bg);
}

.item {
    height: var(--list-row-height);
    padding: 0 var(--pane-padding);
    border: none;
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
}

.item:hover {
    background: var(--color-select-hover);
}
</style>
