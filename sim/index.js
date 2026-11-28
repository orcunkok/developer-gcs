// npm run dev:sim: the sim inside the Vite dev server (Node). Per vehicle N: a TCP server on 4560 + N for PX4's
// simulator_mavlink and, by default, a tiny-sitl PX4 container that connects to it. Lines typed into the terminal are
// sim commands. Env: SIM_VEHICLES (1), SIM_VEHICLE (x500 -> sim/vehicles/x500.json), SIM_PX4 (docker | none),
// SIM_SPEED (1 = real time, 0 = as fast as lockstep allows).
import { execFile, execFileSync } from 'node:child_process'
import dgram from 'node:dgram'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { sender, parser } from './mavlink.js'
import { serve } from './px4.js'
import { HOME } from './sensors.js'

const IMAGE = 'px4-x500/px4' // tiny-sitl, px4 branch: external physics
const BUILD = `git -C ~/dev/tiny-sitl archive px4 | DOCKER_BUILDKIT=0 docker build -t ${IMAGE} -`
const SIM_PORT = 4560
const GCS_PORT = 18570
const API_PORT = 14580
const API_PUSH_PORT = 14540 // PX4 pushes its API link to host:14540 + n (tiny-sitl API_HOST)
const RESULTS = ['accepted', 'temporarily rejected', 'denied', 'unsupported', 'failed', 'in progress', 'cancelled']
const POSE_MIN_MS = 10 // poses come every 20 ms of sim time; this caps a faster-than-real-time sim at 100 Hz without
// dropping real-time ones, which arrive a little early or late
const HELP = 'sim commands: status | takeoff [vehicle] [alt m] | land [vehicle]'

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
        ...ports,
        IMAGE,
    ])
    console.log(
        r.ok ? `${label}: PX4 container ${container(n)} started (docker logs -f ${container(n)})` : `${label}: docker run failed: ${r.out}`,
    )
}

// PX4's API link (it pushes to UDP 14540 + n; replies go back to its address), for the debug commands below until the calibration runner exists. for debugging only
function apiLink(n, label) {
    const socket = dgram.createSocket('udp4')
    const frame = sender(255, 190) // a GCS
    const acks = new Map() // command -> resolve
    let sys = 0
    let px4 = null // where PX4's API link sends from
    const send = (buf) => px4 && socket.send(buf, px4.port, px4.address)
    const receive = parser((name, view, s, comp) => {
        if (comp !== 1) return
        sys = s
        if (name === 'COMMAND_ACK') acks.get(view.getUint16(0, true))?.(view.getUint8(2))
        if (name === 'STATUSTEXT') {
            const bytes = new Uint8Array(view.buffer, 1, 50)
            const end = bytes.indexOf(0)
            console.log(`${label} px4: ${new TextDecoder().decode(bytes.subarray(0, end < 0 ? 50 : end))}`)
        }
    })
    socket.on('message', (d, from) => {
        px4 = from
        receive(new Uint8Array(d.buffer, d.byteOffset, d.length))
    })
    socket.on('error', (err) => console.log(`${label}: api link: ${err.message}`))
    socket.bind(API_PUSH_PORT + n)
    // a GCS heartbeat, once PX4 has pushed to us
    const heartbeat = setInterval(
        () =>
            send(
                frame('HEARTBEAT', (v) => {
                    v.setUint8(4, 6) // MAV_TYPE_GCS
                    v.setUint8(5, 8) // MAV_AUTOPILOT_INVALID
                    v.setUint8(8, 3)
                }),
            ),
        1000,
    )

    // COMMAND_LONG -> result index, or -1 without an answer in 3 s
    function command(cmd, ...params) {
        const p = [...params, ...new Array(7 - params.length).fill(0)]
        send(
            frame('COMMAND_LONG', (v) => {
                p.forEach((x, i) => v.setFloat32(4 * i, x, true))
                v.setUint16(28, cmd, true)
                v.setUint8(30, sys)
                v.setUint8(31, 1)
            }),
        )
        return new Promise((resolve) => {
            const timer = setTimeout(() => done(-1), 3000)
            function done(result) {
                clearTimeout(timer)
                acks.delete(cmd)
                resolve(result)
            }
            acks.set(cmd, done)
        })
    }

    async function takeoff(alt) {
        if (!sys) return console.log(`${label}: no heartbeat from PX4 yet`)
        const deadline = Date.now() + 60000
        let result
        while ((result = await command(400, 1)) !== 0) {
            // MAV_CMD_COMPONENT_ARM_DISARM; refused until the EKF and GPS checks pass, so retry
            if (Date.now() > deadline) return console.log(`${label}: arming ${RESULTS[result] ?? 'timed out'}, giving up`)
            console.log(`${label}: arming ${RESULTS[result] ?? 'timed out'}, retrying`)
            await new Promise((r) => setTimeout(r, 2000))
        }
        // MAV_CMD_NAV_TAKEOFF; PX4 reads param7 as altitude AMSL
        result = await command(22, -1, 0, 0, NaN, NaN, NaN, HOME.alt + alt)
        console.log(`${label}: armed, takeoff to ${alt} m ${RESULTS[result] ?? 'timed out'}`)
    }

    async function land() {
        const result = await command(21, 0, 0, 0, NaN, NaN, NaN, NaN) // MAV_CMD_NAV_LAND
        console.log(`${label}: land ${RESULTS[result] ?? 'timed out'}`)
    }

    return {
        takeoff,
        land,
        close() {
            clearInterval(heartbeat)
            socket.close()
        },
    }
}

export default function sim() {
    return {
        name: 'sim',
        apply: 'serve',
        async configureServer(server) {
            const count = Math.max(1, +(process.env.SIM_VEHICLES ?? 1))
            const name = process.env.SIM_VEHICLE ?? 'x500'
            const docked = (process.env.SIM_PX4 ?? 'docker') === 'docker'
            const speed = +(process.env.SIM_SPEED ?? 1)
            const vehicle = JSON.parse(readFileSync(new URL(`./vehicles/${name}.json`, import.meta.url), 'utf8'))

            const vehicles = Array.from({ length: count }, (_, n) => {
                const label = `${vehicle.name} ${n + 1}`
                let sent = 0
                // the true pose to the page over Vite's dev WebSocket, as Gazebo's scene broadcaster; sys: PX4's system id
                const onPose = (pose) => {
                    const now = Date.now()
                    if (now - sent < POSE_MIN_MS) return
                    sent = now
                    server.ws.send('sim:pose', { sys: n + 1, ...pose })
                }
                return { label, link: serve(SIM_PORT + n, vehicle, label, speed, onPose), api: apiLink(n, label) }
            })

            if (docked) {
                if (!(await docker(['info'])).ok) console.log('sim: Docker is not running: start Docker Desktop, or run with SIM_PX4=none')
                else if (!(await docker(['image', 'inspect', IMAGE])).ok)
                    console.log(`sim: image ${IMAGE} missing, build it with:\n  ${BUILD}`)
                else {
                    await Promise.all(vehicles.map((v, n) => startPx4(n, v.label)))
                    // containers go when the dev server does; Ctrl-C alone would skip 'exit'
                    process.once('exit', () => {
                        try {
                            execFileSync('docker', ['rm', '-f', ...vehicles.map((_, n) => container(n))], { stdio: 'ignore' })
                        } catch {}
                    })
                    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => process.exit(130))
                }
            } else console.log(`sim: SIM_PX4=none, point PX4's simulator_mavlink at this machine, tcp ${SIM_PORT}+N`)
            console.log(HELP)

            const terminal = createInterface({ input: process.stdin })
            terminal.on('line', (line) => {
                const [cmd = '', ...args] = line.trim().split(/\s+/)
                if (cmd.length < 2) return // empty, or one of Vite's own single-letter shortcuts
                const v = vehicles[(+args[0] || 1) - 1]
                if (cmd === 'status') vehicles.forEach((x) => console.log(x.link.status()))
                else if (!v) console.log(`sim: no vehicle ${args[0]}`)
                else if (cmd === 'takeoff') v.api.takeoff(+args[1] || 2.5)
                else if (cmd === 'land') v.api.land()
                else console.log(HELP)
            })

            // Vite restarts (config change) close the server: free the ports so the next start can bind them
            server.httpServer?.on('close', () => {
                terminal.close()
                for (const v of vehicles) {
                    v.link.close()
                    v.api.close()
                }
            })
        },
    }
}
