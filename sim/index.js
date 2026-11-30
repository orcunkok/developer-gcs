// npm run dev:sim: the sim inside the Vite dev server (Node). Per vehicle N: a TCP server on 4560 + N for PX4's
// simulator_mavlink and, by default, a tiny-sitl PX4 container that connects to it. Lines typed into the terminal are
// sim commands. Env: SIM_VEHICLES (1), SIM_VEHICLE (x500 -> sim/vehicles/x500.json), SIM_PX4 (docker | none),
// SIM_SPEED (1 = real time, 0 = as fast as lockstep allows).
import { execFile, execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'
import { liveTable } from './table.js'

const IMAGE = 'px4-x500/px4' // tiny-sitl, px4 branch: external physics
const BUILD = `git -C ~/dev/tiny-sitl archive px4 | DOCKER_BUILDKIT=0 docker build -t ${IMAGE} -`
const SIM_PORT = 4560
const GCS_PORT = 18570
const API_PORT = 14580
const MAX_VEHICLES = 20 // per create, so a typo can't start hundreds of containers
const HELP = 'sim commands: takeoff [vehicle] [alt m] | land [vehicle]'

const container = (n) => `gcs-sim-px4-${n}`

function docker(args) {
    return new Promise((resolve) => execFile('docker', args, (err, out, errOut) => resolve({ ok: !err, out: (err ? errOut : out).trim() })))
}

// PX4 container for vehicle n; PX4 connects to host.docker.internal:4560+n by itself. Both MAVLink links push to the
// host (tiny-sitl push mode): GCS to host:14550, so QGroundControl connects without setup, and API to host:14540+n for
// the sim. Push, not reply: a client that talks before PX4's MAVLink is up leaves PX4 latched onto a dead Docker
// port-forward flow, after which it answers no host client. MAV_n_BROADCAST lets the links talk beyond localhost
async function startPx4(n, label) {
    await docker(['rm', '-f', container(n)])
    const ports = [GCS_PORT + n, API_PORT + n].flatMap((p) => ['-p', `${p}:${p}/udp`])
    const r = await docker([
        'run',
        '--rm',
        '-d',
        '--name',
        container(n),
        '--add-host',
        'host.docker.internal:host-gateway',
        '-e',
        `INSTANCE=${n}`,
        '-e',
        'GCS_HOST=host.docker.internal',
        '-e',
        'API_HOST=host.docker.internal',
        '-e',
        'PX4_PARAM_MAV_0_BROADCAST=1',
        '-e',
        'PX4_PARAM_MAV_1_BROADCAST=1',
        // PX4's simulated battery stays full (never drains below 100 %) and is read from voltage only, so it shows
        // exactly 100 %: counting its "unknown" -1 A current would creep past 100 %
        '-e',
        'PX4_PARAM_SIM_BAT_MIN_PCT=100',
        '-e',
        'PX4_PARAM_BAT1_CAPACITY=-1',
        ...ports,
        IMAGE,
    ])
    console.log(
        r.ok ? `${label}: PX4 container ${container(n)} started (docker logs -f ${container(n)})` : `${label}: docker run failed: ${r.out}`,
    )
}

// containers that are running or starting, removed when the dev server exits; Ctrl-C alone would skip 'exit'
const live = new Set()
process.once('exit', () => {
    if (!live.size) return
    try {
        execFileSync('docker', ['rm', '-f', ...live], { stdio: 'ignore' })
    } catch {}
})
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => process.exit(130))

// Docker running and the image built; checked once per dev server, true or false
let ready = null
function dockerReady() {
    ready ??= (async () => {
        if (!(await docker(['info'])).ok) return console.log('sim: Docker is not running: start Docker Desktop, or run with SIM_PX4=none'), false
        if (!(await docker(['image', 'inspect', IMAGE])).ok) return console.log(`sim: image ${IMAGE} missing, build it with:\n  ${BUILD}`), false
        return true
    })()
    return ready
}

// PX4 containers from, from + 1, … from + count - 1, in the background, so a slow Docker never holds up the dev server
async function startContainers(from, count, name) {
    if (!(await dockerReady())) return
    const ns = Array.from({ length: count }, (_, i) => from + i)
    for (const n of ns) live.add(container(n))
    await Promise.all(ns.map((n) => startPx4(n, `${name} ${n + 1}`)))
}

async function removeContainers() {
    if (!live.size) return
    const names = [...live]
    live.clear()
    await docker(['rm', '-f', ...names])
}

export default function sim() {
    return {
        name: 'sim',
        apply: 'serve',
        // returns at once: the page is served while the containers start and the sim runs on its own thread
        configureServer(server) {
            const count = Math.max(0, Math.floor(+(process.env.SIM_VEHICLES ?? 1)) || 0)
            const name = process.env.SIM_VEHICLE ?? 'x500'
            const docked = (process.env.SIM_PX4 ?? 'docker') === 'docker'
            const speed = +(process.env.SIM_SPEED ?? 1)
            const vehicle = JSON.parse(readFileSync(new URL(`./vehicles/${name}.json`, import.meta.url), 'utf8'))

            const sim = new Worker(new URL('./worker.js', import.meta.url), { workerData: { count, vehicle, speed } })
            const table = liveTable()
            sim.on('message', ({ pose, rows }) => (pose ? server.ws.send('sim:pose', pose) : rows && table.draw(rows)))
            sim.on('error', (err) => console.log(`sim: stopped: ${err.stack}`))

            // the page's simulation panel and restart button (src/stores/useSim.js): create, delete all, restart.
            // One at a time, so a restart's container removal never races the containers it starts again
            const state = { count, busy: false }
            const publish = () => server.ws.send('sim:state', state)
            let queue = Promise.resolve()
            function run(op) {
                state.busy = true
                publish()
                queue = queue.then(op).finally(() => {
                    state.busy = false
                    publish()
                })
            }
            function create(k) {
                const from = state.count
                state.count += k
                sim.postMessage({ cmd: 'create', from, count: k })
                console.log(`sim: created ${k} ${vehicle.name}, ${state.count} in all`)
                return docked && startContainers(from, k, vehicle.name)
            }
            // the page drops their drone boxes once PX4 is gone, so no late heartbeat brings one back as lost
            async function clear() {
                const systems = Array.from({ length: state.count }, (_, n) => n + 1) // PX4 system id: instance + 1
                sim.postMessage({ cmd: 'clear' })
                state.count = 0
                await removeContainers()
                server.ws.send('sim:removed', { systems })
            }
            server.ws.on('sim:hello', (_, client) => client.send('sim:state', state))
            server.ws.on('sim:create', ({ count: k }) => {
                k = Math.min(MAX_VEHICLES, Math.floor(+k))
                if (k > 0) run(() => create(k))
            })
            server.ws.on('sim:clear', () =>
                run(async () => {
                    await clear()
                    console.log('sim: deleted all vehicles')
                }),
            )
            server.ws.on('sim:restart', () =>
                run(async () => {
                    const k = state.count
                    await clear()
                    console.log(`sim: restarting ${k} ${vehicle.name}`)
                    if (k) await create(k)
                }),
            )

            if (docked) startContainers(0, count, vehicle.name)
            else console.log(`sim: SIM_PX4=none, point PX4's simulator_mavlink at this machine, tcp ${SIM_PORT}+N`)
            console.log(HELP)

            const terminal = createInterface({ input: process.stdin })
            terminal.on('line', (line) => {
                table.typed()
                const [cmd = '', ...args] = line.trim().split(/\s+/)
                if (cmd.length < 2) return // empty, or one of Vite's own single-letter shortcuts
                if (['takeoff', 'land'].includes(cmd)) sim.postMessage({ cmd, vehicle: +args[0] || 1, alt: +args[1] || 2.5 })
                else console.log(HELP)
            })

            // Vite restarts (config change) close the server: free the ports so the next start can bind them
            server.httpServer?.on('close', () => {
                terminal.close()
                table.close()
                sim.postMessage({ cmd: 'close' })
            })
        },
    }
}
