<script setup>
import { ref } from 'vue'
import { useSimStore } from '../stores/useSim.js'

const sim = useSimStore()
const count = ref(1) // vehicles to create
</script>

<template>
    <div v-if="!sim.available" class="note">The sim isn't running: start the GCS with npm run dev:sim.</div>
    <div v-else class="simulation">
        <div class="row">
            <label class="field">
                Drones
                <input v-model.number="count" type="number" min="1" max="20" class="count" @keydown.enter="sim.create(count)" />
            </label>
            <button class="create" :disabled="sim.busy || !(count >= 1)" @click="sim.create(count)">Create</button>
            <button class="delete" :disabled="sim.busy || !sim.count" @click="sim.clear()">Delete all</button>
        </div>
        <div class="note">{{ sim.busy ? 'Working…' : `${sim.count} drone${sim.count === 1 ? '' : 's'} in the sim` }}</div>
    </div>
</template>

<style scoped>
.simulation {
    display: flex;
    flex-direction: column;
    gap: var(--pane-padding);
}

.row {
    display: flex;
    align-items: center;
    gap: var(--pane-padding);
}

.field {
    display: flex;
    align-items: center;
    gap: var(--pane-padding);
}

.count {
    width: 72px;
    height: var(--icon-btn-size);
    padding: 0 var(--pane-padding);
    font: inherit;
}

button {
    height: var(--icon-btn-size);
    padding: 0 var(--pane-padding);
    border: none;
    border-radius: var(--icon-btn-radius);
    color: var(--text);
    font: inherit;
    cursor: pointer;
}

button:disabled {
    opacity: 0.4;
    cursor: default;
}

.create {
    background: var(--color-create-bg);
}

.delete {
    background: var(--color-delete-bg);
}

.note {
    color: var(--glass-text-dim);
}
</style>
