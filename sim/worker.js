// The sim's vehicles in a worker thread, so 250 Hz lockstep physics for many vehicles never stalls the Vite dev server
// that serves the page. In: { count, vehicle, speed }; commands as messages (create, clear, takeoff, land, close).
// Out: { pose } messages for the page, and { rows } every TABLE_MS for the terminal table
import { parentPort, workerData } from 'node:worker_threads'
import { serve } from './px4.js'
import { apiLink } from './api.js'

const SIM_PORT = 4560
const TABLE_MS = 1000 // the terminal table's refresh
const POSE_MIN_MS = 10 // poses come every 20 ms of sim time; this caps a faster-than-real-time sim at 100 Hz without
// dropping real-time ones, which arrive a little early or late

const { count, vehicle, speed } = workerData
const vehicles = [] // index n is PX4 instance n

// vehicles from, from + 1, … from + count - 1
function create(from, count) {
    for (let n = from; n < from + count; n++) {
        const label = `${vehicle.name} ${n + 1}`
        let sent = 0
        // the true pose, for the page (as Gazebo's scene broadcaster); sys: PX4's system id
        const onPose = (pose) => {
            const now = Date.now()
            if (now - sent < POSE_MIN_MS) return
            sent = now
            parentPort.postMessage({ pose: { sys: n + 1, ...pose } })
        }
        vehicles[n] = { label, link: serve(SIM_PORT + n, vehicle, label, speed, onPose), api: apiLink(n, label) }
    }
}

function clear() {
    for (const v of vehicles) {
        v.link.close()
        v.api.close()
    }
    vehicles.length = 0
}

create(0, count)

const table = setInterval(() => parentPort.postMessage({ rows: vehicles.map((v) => ({ label: v.label, ...v.link.row() })) }), TABLE_MS)

parentPort.on('message', ({ cmd, vehicle: index, alt, from, count }) => {
    if (cmd === 'close') {
        clearInterval(table)
        clear()
        return parentPort.close()
    }
    if (cmd === 'create') return create(from, count)
    if (cmd === 'clear') return clear()
    const v = vehicles[index - 1]
    if (!v) console.log(`sim: no vehicle ${index}`)
    else if (cmd === 'takeoff') v.api.takeoff(alt)
    else if (cmd === 'land') v.api.land()
})
