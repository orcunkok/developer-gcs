<script setup>
import { computed, onUnmounted, reactive, watch } from 'vue'
import { ArrowUp, ArrowUpFromLine, Battery, Satellite } from 'lucide-vue-next'
import { useTelemetryStore } from '../stores/useTelemetry.js'
import { useCommandsStore } from '../stores/useCommands.js'

const telemetry = useTelemetryStore()
const commands = useCommandsStore() // a tap on a box toggles its vehicle in or out of the selection
const vehicles = computed(() => Object.values(telemetry.id))

const DEGREES = 180 / Math.PI
const NO_DATA = '--'
const ARMED_SHOW_MS = 3000 // ARMED shows this long after the vehicle arms

// vehicle id -> true for ARMED_SHOW_MS after it goes from disarmed to armed
const justArmed = reactive({})
const timers = {}
watch(
    () => vehicles.value.map((v) => [v.id, v.is_armed]),
    (now, before) => {
        const was = Object.fromEntries(before)
        for (const [id, armed] of now) {
            if (armed === was[id]) continue
            clearTimeout(timers[id])
            delete justArmed[id]
            if (armed && was[id] === false) {
                justArmed[id] = true
                timers[id] = setTimeout(() => delete justArmed[id], ARMED_SHOW_MS)
            }
        }
    },
)
onUnmounted(() => Object.values(timers).forEach(clearTimeout))

// flight mode text and its colour class: auto (the vehicle flies itself), manual, or unknown (also before it is sent)
function mode(v) {
    const m = v.mode
    if (!m || m.auto === null) return { name: 'Unknown', kind: 'unknown' }
    return { name: m.name, kind: m.auto ? 'auto' : 'manual' }
}

// the numbers shown on each box, two per row: heading and GPS satellites, battery and altitude; as icon, name (tooltip),
// text and the icon's rotation (degrees clockwise); NO_DATA until the vehicle sends it
function readouts(v) {
    const remaining = v.battery?.remaining
    const satellites = v.gps?.satellites
    const heading = (((v.attitude.yaw * DEGREES) % 360) + 360) % 360 // 0-360, clockwise from north
    return [
        [ArrowUp, 'Heading', `${Math.round(heading) % 360}°`, heading],
        [Satellite, 'GPS satellites', satellites == null ? NO_DATA : `${satellites}`],
        [Battery, 'Battery', remaining == null ? NO_DATA : `${Math.round(remaining)}%`],
        [ArrowUpFromLine, 'Altitude above home (m)', v.local.z.toFixed(1)],
    ]
}
</script>

<template>
    <!-- the list ignores the pointer, so the map stays draggable between boxes; scrolling works over the boxes -->
    <div v-if="vehicles.length" class="drone-list" @contextmenu.prevent>
        <button
            v-for="vehicle in vehicles"
            :key="vehicle.id"
            class="drone"
            :class="{ selected: commands.selection.has(vehicle.id) }"
            :aria-pressed="commands.selection.has(vehicle.id)"
            @click="commands.select(vehicle.id)"
        >
            <!-- inner box 1, the header: drone id on the left, flight mode (Stabilized, Hold, …) on the right -->
            <span class="drone-header">
                <!-- the id, and SIM to its right for a simulated vehicle -->
                <span class="drone-name">
                    <span class="id" :title="vehicle.name">{{ vehicle.id }}</span>
                    <span v-if="vehicle.sim" class="sim-tag" title="Simulated vehicle">Sim</span>
                </span>
                <span class="mode" :class="mode(vehicle).kind" title="Flight mode">{{ mode(vehicle).name }}</span>
            </span>
            <!-- inner box 2, between header and telemetry: DISARMED while disarmed, ARMED for 3 s after arming, else nothing -->
            <span v-if="vehicle.is_armed === false" class="drone-status disarmed">Disarmed</span>
            <span v-else-if="justArmed[vehicle.id]" class="drone-status armed">Armed</span>
            <!-- inner box 3, the telemetry: readouts two per row -->
            <span class="drone-telemetry">
                <span v-for="[icon, label, text, rotation] in readouts(vehicle)" :key="label" class="readout" :title="label">
                    <component :is="icon" :style="rotation == null ? null : { transform: `rotate(${rotation}deg)` }" />{{ text }}
                </span>
            </span>
        </button>
    </div>
</template>

<style scoped>
.drone-list {
    --drone-size: 132px; /* every drone box is this square */
    --drone-gap: 9.6px; /* between boxes, and around the list */
    --drone-header-x: 9.6px; /* header from the box sides */
    --drone-header-y: 9.6px; /* header from the box top */
    --drone-telemetry-x: 9.6px; /* telemetry from the box left side */
    --drone-telemetry-y: 19.2px; /* telemetry from the box bottom */
    --drone-status-font-size: 12px;
    --color-disarmed: #d72638;
    --color-armed: #4a7c59;
    --drone-sim-pad-y: 1.2px; /* SIM's box, above and below its text */
    --drone-sim-overshoot: 1px; /* SIM's box reaches this far past the id's digits, top and bottom: a filled box matched
       exactly looks smaller than the digits */
    /* SIM's box as tall as the id's digits (Roboto Bold's are 0.7124 of the font size) plus the overshoot: its text, line
       height 1, is that less the box's padding */
    --drone-sim-font-size: calc(var(--drone-id-font-size) * 0.7124 + 2 * var(--drone-sim-overshoot) - 2 * var(--drone-sim-pad-y));
    --drone-sim-gap: 4.8px; /* id to SIM */
    --color-sim-bg: #80ed99; /* SIM's box */
    --color-selected: #2e86ab; /* ring inside a selected box */
    --drone-selected-width: 2px;
    --color-id: #253237; /* the drone id */
    --color-sim: var(--color-id); /* SIM's text, as the id */
    --drone-column-gap: 14.4px; /* between the two readout columns */
    --drone-readout-gap: 4.8px; /* between readouts, and icon to value */
    --drone-id-font-size: 16.8px;
    --drone-mode-font-size: 14.4px;
    --drone-font-size: 14.4px; /* readouts */
    --drone-icon-size: 16.8px;
    --font-drone: 'Roboto', var(--font-sans); /* bundled with @fontsource (see main.js) */
    --color-mode-auto: #2e86ab; /* the vehicle flies itself (Hold, Mission, Return, …) */
    --color-mode-manual: #561f37; /* the pilot flies it (Stabilized, Position, …) */
    --color-mode-unknown: #2f2504;

    /* two boxes per row; the list ignores the pointer so the map stays draggable between boxes */
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    padding: var(--drone-gap);
    display: grid;
    grid-template-columns: repeat(2, var(--drone-size));
    grid-auto-rows: var(--drone-size);
    align-content: start;
    gap: var(--drone-gap);
    overflow-y: auto;
    scrollbar-width: none;
    pointer-events: none;
}

/* the drone box; its header and telemetry are placed against its edges */
/* three rows: header against the top, telemetry against the bottom, DISARMED centred in the space between them */
.drone {
    display: grid;
    grid-template-rows: auto 1fr auto;
    padding: var(--drone-header-y) 0 var(--drone-telemetry-y);
    border: none;
    border-radius: var(--icon-btn-radius);
    background: var(--glass-fill);
    box-shadow: 0 2px 8px var(--glass-shadow);
    touch-action: manipulation; /* a tap fires at once, no double-tap zoom wait */
    color: var(--glass-text);
    font-family: var(--font-drone);
    font-weight: bold;
    font-variant-numeric: tabular-nums;
    text-align: left;
    cursor: pointer;
    pointer-events: auto;
}

/* selected: a ring inside the box, so nothing moves */
.drone.selected {
    box-shadow:
        inset 0 0 0 var(--drone-selected-width) var(--color-selected),
        0 2px 8px var(--glass-shadow);
}

/* top row: id left, mode right; --drone-header-y from the box top, --drone-header-x from its sides */
.drone-header {
    grid-row: 1;
    margin: 0 var(--drone-header-x);
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: var(--drone-readout-gap);
}

.drone-name {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--drone-sim-gap);
}

/* SIM, white on its filled box */
.sim-tag {
    padding: var(--drone-sim-pad-y) 3.6px;
    /* the id's digits sit 0.0144 em above the middle of its line, where centring puts the box: raise it to match */
    position: relative;
    top: calc(var(--drone-id-font-size) * -0.0144);
    border-radius: 2.4px;
    background: var(--color-sim-bg);
    color: var(--color-sim);
    font-size: var(--drone-sim-font-size);
    line-height: 1;
    text-transform: uppercase;
    letter-spacing: 0.05em;
}

.id {
    color: var(--color-id);
    flex: none;
    font-size: var(--drone-id-font-size);
    line-height: 1;
}

.mode {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-size: var(--drone-mode-font-size);
}

.mode.auto {
    color: var(--color-mode-auto);
}

.mode.manual {
    color: var(--color-mode-manual);
}

.mode.unknown {
    color: var(--color-mode-unknown);
}

/* DISARMED or ARMED, centred both ways between header and telemetry */
.drone-status {
    grid-row: 2;
    place-self: center;
    white-space: nowrap;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-size: var(--drone-status-font-size);
}

.drone-status.disarmed {
    color: var(--color-disarmed);
}

.drone-status.armed {
    color: var(--color-armed);
}

/* bottom row, at the left: readouts two per row, --drone-telemetry-y from the box bottom, --drone-telemetry-x from its
   left; moving it never changes the spacing between readouts */
.drone-telemetry {
    grid-row: 3;
    justify-self: start;
    margin-left: var(--drone-telemetry-x);
    display: grid;
    grid-template-columns: repeat(2, max-content);
    gap: var(--drone-readout-gap) var(--drone-column-gap);
    color: var(--glass-text-dim);
    font-size: var(--drone-font-size);
    font-weight: normal;
}

.readout {
    display: flex;
    align-items: center;
    gap: var(--drone-readout-gap);
    white-space: nowrap;
}

.readout svg {
    flex: none;
    width: var(--drone-icon-size);
    height: var(--drone-icon-size);
}
</style>
