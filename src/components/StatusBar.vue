<script setup>
import { ref, watch } from 'vue'
import { Menu, RotateCcw, PanelsLeftBottom, Square, Columns2, Grid2x2, ChevronDown } from 'lucide-vue-next'
import { useLayoutStore } from '../stores/layout.js'
import { useCommandsStore } from '../stores/useCommands.js'
import { useSimStore } from '../stores/useSim.js'

const layout = useLayoutStore()
const commands = useCommandsStore()
const sim = useSimStore()

// mode switch: a dropdown of flight modes, each a command to the selected vehicles; a click outside closes it
const MODES = [
    ['Stabilized', 'stabilized'],
    ['Altitude', 'altitude'],
    ['Position', 'position'],
    ['Hold', 'hold'],
    ['Takeoff', 'takeoff', 5], // 5 m, hard-coded for now
    ['Land', 'land'],
    ['Return', 'rtl'],
    ['Goto', 'goto', 20, 20, 5], // 20 m north, 20 m east, 5 m up (takeoff's height), hard-coded for now
]
const modeMenu = ref(null)
const modesOpen = ref(false)
const outside = (e) => modeMenu.value?.contains(e.target) || (modesOpen.value = false)
watch(modesOpen, (open) => document[open ? 'addEventListener' : 'removeEventListener']('pointerdown', outside))

function pickMode(command, ...args) {
    commands.selected[command](...args)
    modesOpen.value = false
}

const grids = [
    { id: '1x1', icon: Square },
    { id: '1x2', icon: Columns2 },
    { id: '2x2', icon: Grid2x2 },
]
</script>

<template>
    <header class="status-bar">
        <button class="menu" :class="{ active: layout.navbarOpen }" @click="layout.navbarOpen = !layout.navbarOpen">
            <Menu :size="16" />
        </button>
        <!-- restarts every sim vehicle; disabled outside npm run dev:sim, with none, or while one is running -->
        <button
            class="restart"
            title="Restart simulation"
            :disabled="!sim.available || !sim.count || sim.busy"
            @click="sim.restart()"
        >
            <RotateCcw :size="16" />
        </button>
        <!-- label for debugging only -->
        <span class="label">status bar</span>
        <!-- to the selected vehicles only; disabled while none is selected -->
        <button class="arm" :disabled="!commands.selection.size" @click="commands.selected.arm()">ARM</button>
        <button class="disarm" :disabled="!commands.selection.size" @click="commands.selected.disarm()">DISARM</button>
        <div ref="modeMenu" class="mode-switch">
            <button
                class="mode"
                :class="{ active: modesOpen }"
                :disabled="!commands.selection.size"
                aria-haspopup="listbox"
                :aria-expanded="modesOpen"
                @click="modesOpen = !modesOpen"
            >
                MODE <ChevronDown :size="14" />
            </button>
            <ul v-if="modesOpen" class="modes" role="listbox">
                <li v-for="[name, command, ...args] in MODES" :key="command">
                    <button role="option" @click="pickMode(command, ...args)">{{ name }}</button>
                </li>
            </ul>
        </div>
        <button class="edit" :class="{ active: layout.editing }" @click="layout.editing = !layout.editing">
            <PanelsLeftBottom :size="16" />
        </button>
        <div v-if="layout.editing" class="grids">
            <button v-for="g in grids" :key="g.id" class="grid" :class="{ active: g.id === layout.grid }" @click="layout.selectGrid(g.id)">
                <component :is="g.icon" :size="16" />
            </button>
        </div>
    </header>
</template>

<style scoped>
.status-bar {
    grid-area: topbar;
    height: var(--topbar-height);
    background: var(--color-status-bar-bg);
    display: flex;
    position: relative;
}

button {
    border: none;
    color: var(--text);
    font: inherit;
    cursor: pointer;
}

button:disabled {
    opacity: 0.4;
    cursor: default;
}

.menu,
.restart,
.edit,
.grid {
    width: var(--topbar-height);
    height: var(--topbar-height);
    display: flex;
    align-items: center;
    justify-content: center;
}

/* equal-width ends keep the middle group centred */
.menu {
    margin-right: auto;
    background: var(--color-menu-bg);
}

.restart {
    background: var(--color-restart-bg);
}

.edit {
    margin-left: auto;
    background: var(--color-edit-bg);
}

.label {
    align-self: center;
    padding: 0 var(--pane-padding);
}

.arm,
.disarm,
.mode {
    padding: 0 var(--pane-padding);
}

.arm {
    background: var(--color-arm-bg);
}

.disarm {
    background: var(--color-disarm-bg);
}

.mode-switch {
    position: relative;
    display: flex;
}

.mode {
    display: flex;
    align-items: center;
    gap: 4px;
    background: var(--color-mode-switch-bg);
}

/* the dropdown, under the switch, above everything below the bar */
.modes {
    position: absolute;
    top: var(--topbar-height);
    left: 0;
    z-index: 10;
    min-width: 100%;
    margin: 0;
    padding: 0;
    list-style: none;
    background: var(--color-mode-switch-bg);
    box-shadow: 0 2px 8px var(--glass-shadow);
}

.modes button {
    width: 100%;
    padding: 6px var(--pane-padding);
    background: none;
    text-align: left;
    white-space: nowrap;
}

.modes button:hover {
    background: var(--color-select-active);
}

.grids {
    position: absolute;
    top: var(--topbar-height);
    right: 0;
    display: flex;
}

.grid {
    background: var(--color-grid-picker-bg);
}

.active {
    background: var(--color-select-active);
}
</style>
