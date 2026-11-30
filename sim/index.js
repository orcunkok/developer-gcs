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

// PX4 containers in the background, so a slow Docker never holds up the dev server; removed when it exits
async function startContainers(count, name) {
    if (!(await docker(['info'])).ok) return console.log('sim: Docker is not running: start Docker Desktop, or run with SIM_PX4=none')
    if (!(await docker(['image', 'inspect', IMAGE])).ok) return console.log(`sim: image ${IMAGE} missing, build it with:\n  ${BUILD}`)
    const names = Array.from({ length: count }, (_, n) => container(n))
    // containers go when the dev server does; Ctrl-C alone would skip 'exit'
    process.once('exit', () => {
        try {
            execFileSync('docker', ['rm', '-f', ...names], { stdio: 'ignore' })
        } catch {}
    })
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => process.exit(130))
    await Promise.all(names.map((_, n) => startPx4(n, `${name} ${n + 1}`)))
}

export default function sim() {
    return {
        name: 'sim',
        apply: 'serve',
        // returns at once: the page is served while the containers start and the sim runs on its own thread
        configureServer(server) {
            const count = Math.max(1, +(process.env.SIM_VEHICLES ?? 1))
            const name = process.env.SIM_VEHICLE ?? 'x500'
            const docked = (process.env.SIM_PX4 ?? 'docker') === 'docker'
            const speed = +(process.env.SIM_SPEED ?? 1)
            const vehicle = JSON.parse(readFileSync(new URL(`./vehicles/${name}.json`, import.meta.url), 'utf8'))

            const sim = new Worker(new URL('./worker.js', import.meta.url), { workerData: { count, vehicle, speed } })
            const table = liveTable()
            sim.on('message', ({ pose, rows }) => (pose ? server.ws.send('sim:pose', pose) : rows && table.draw(rows)))
            sim.on('error', (err) => console.log(`sim: stopped: ${err.stack}`))

            if (docked) startContainers(count, vehicle.name)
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
