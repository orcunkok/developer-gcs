// MAVLink HIL lockstep server, ported from dronstein sim/src/px4.py. PX4 SITL (simulator_mavlink) connects as a TCP
// client. Every 4 ms of sim time: HIL_SENSOR out (its time_usec is PX4's clock), HIL_ACTUATOR_CONTROLS back, physics
// steps 4 ms. Each PX4 connection gets a fresh vehicle on the ground.
import net from 'node:net'
import { sender, parser } from './mavlink.js'
import * as physics from './physics.js'
import { sensors, nedToLla, HOME } from './sensors.js'

const DT = 0.004
const WAIT_MS = 100 // longest wait for PX4's controls before stepping without them
const ACCEL = 0b111 // HIL_SENSOR fields_updated, as PX4 reads them
const GYRO = 0b111000
const MAG = 0b111000000
const BARO = 0b1101000000000
const ARMED = 128 // MAV_MODE_FLAG_SAFETY_ARMED
// steps between samples: IMU every step (250 Hz), mag 125 Hz, baro and truth 50 Hz, GPS 10 Hz, heartbeat 1 Hz
const MAG_EVERY = 2
const BARO_EVERY = 5
const TRUTH_EVERY = 5
const GPS_EVERY = 25
const HEARTBEAT_EVERY = 250
const STATUS_MS = 5000

const i16 = (x) => Math.max(-32767, Math.min(32767, Math.round(x)))

// listen for PX4 on port; label names the vehicle in the terminal; speed 1 = real time, 0 = as fast as lockstep allows;
// onPose({ local, attitude }) gets the true pose every 20 ms of sim time, for the GCS scene (as Gazebo's scene broadcaster)
export function serve(port, vehicle, label, speed, onPose) {
    let current = null
    const server = net.createServer((socket) => {
        socket.setNoDelay(true)
        console.log(`${label}: PX4 connected from ${socket.remoteAddress}:${socket.remotePort}`)
        current?.close()
        current = session(socket, vehicle, label, speed, onPose)
    })
    server.on('error', (err) => console.log(`${label}: tcp ${port}: ${err.message}`))
    server.listen(port, '0.0.0.0', () => console.log(`${label}: waiting for PX4 on tcp 0.0.0.0:${port}`))
    return {
        status: () => current?.status() ?? `${label}: no PX4 connected`,
        close() {
            current?.close()
            server.close()
        },
    }
}

function session(socket, vehicle, label, speed, onPose) {
    const m = physics.model(vehicle, HOME.lat)
    const sens = sensors(vehicle.params, m, DT)
    const frame = sender(1, 25) // MAV_COMP_ID_USER1, as dronstein
    let y = physics.initial(m)
    const rest = y[physics.P + 2] // resting height (NED z) on the feet: the pose's z = 0
    let last = physics.deriv(y, [], false, m)
    let gps = sens.gps([y[0], y[1], y[2]], [0, 0, 0])
    let u = new Array(m.count).fill(0)
    let armed = false
    let controls = 0 // HIL_ACTUATOR_CONTROLS received
    let waiter = null
    let closed = false
    let k = 0
    // the true pose in telemetry's shape: local NEU (m, m/s) from the resting spot, attitude roll, pitch, yaw (rad)
    function pose() {
        const [w, x, yy, z] = y.subarray(physics.Q, physics.Q + 4)
        return {
            local: {
                x: y[physics.P],
                y: y[physics.P + 1],
                z: rest - y[physics.P + 2],
                vx: y[physics.V],
                vy: y[physics.V + 1],
                vz: -y[physics.V + 2],
            },
            attitude: {
                roll: Math.atan2(2 * (w * x + yy * z), 1 - 2 * (x * x + yy * yy)),
                pitch: Math.asin(Math.max(-1, Math.min(1, 2 * (w * yy - z * x)))),
                yaw: Math.atan2(2 * (w * z + x * yy), 1 - 2 * (yy * yy + z * z)),
            },
        }
    }
    const delay = Array.from({ length: Math.round(vehicle.params.actuator_delay / DT) }, () => new Array(m.count).fill(0))
    let shown = { wall: Date.now(), k: 0, steps: 0, controls: 0 }

    const receive = parser((name, view) => {
        if (name !== 'HIL_ACTUATOR_CONTROLS') return
        for (let i = 0; i < m.count; i++) u[i] = view.getFloat32(16 + 4 * i, true) // PX4 motor i = CA_ROTOR i = our rotor i
        const now = (view.getUint8(80) & ARMED) !== 0
        if (now !== armed) console.log(`${label}: ${now ? 'armed' : 'disarmed'} at t=${(k * DT).toFixed(2)} s`)
        armed = now
        controls++
        waiter?.()
    })
    socket.on('data', (data) => receive(new Uint8Array(data.buffer, data.byteOffset, data.length)))
    socket.on('close', () => {
        if (!closed) console.log(`${label}: PX4 disconnected`)
        closed = true
        waiter?.()
    })
    socket.on('error', () => {}) // close follows

    const write = (buf) => closed || socket.write(buf)

    function send(tUs) {
        const R = physics.dcm(y)
        const f = last.f
        const fBody = [0, 1, 2].map((i) => R[i] * f[0] + R[3 + i] * f[1] + R[6 + i] * f[2])
        const w = [y[physics.W], y[physics.W + 1], y[physics.W + 2]]
        const [accel, gyro] = sens.imu(fBody, w, last.nMean, last.tTotal)
        let fields = ACCEL | GYRO
        let mag = [0, 0, 0],
            baro = [0, 0, 0]
        if (k % MAG_EVERY === 0) {
            fields |= MAG
            mag = sens.mag(R)
        }
        if (k % BARO_EVERY === 0) {
            fields |= BARO
            baro = sens.baro(HOME.alt - y[physics.P + 2])
        }
        write(
            frame('HIL_SENSOR', (v) => {
                v.setBigUint64(0, BigInt(tUs), true)
                ;[...accel, ...gyro, ...mag, baro[0], 0, baro[1], baro[2]].forEach((x, i) => v.setFloat32(8 + 4 * i, x, true))
                v.setUint32(60, fields, true)
            }),
        )
        if (k % GPS_EVERY === 0) {
            const [lat, lon, alt] = gps.lla
            const [vn, ve, vd] = gps.vel
            const speed = Math.hypot(vn, ve)
            const cog = speed > 0.2 ? Math.round((((Math.atan2(ve, vn) * 180) / Math.PI + 360) % 360) * 100) % 36000 : 65535
            const eph = Math.round(Math.max(vehicle.params.gps_sigma * 4, 0.8) * 100)
            write(
                frame('HIL_GPS', (v) => {
                    v.setBigUint64(0, BigInt(tUs), true)
                    v.setInt32(8, Math.round(lat * 1e7), true)
                    v.setInt32(12, Math.round(lon * 1e7), true)
                    v.setInt32(16, Math.round(alt * 1000), true)
                    v.setUint16(20, eph, true)
                    v.setUint16(22, Math.round(eph * 1.5), true)
                    v.setUint16(24, Math.round(speed * 100), true)
                    v.setInt16(26, i16(vn * 100), true)
                    v.setInt16(28, i16(ve * 100), true)
                    v.setInt16(30, i16(vd * 100), true)
                    v.setUint16(32, cog, true)
                    v.setUint8(34, 3) // 3D fix
                    v.setUint8(35, 16)
                }),
            )
        }
        if (k % TRUTH_EVERY === 0) {
            onPose?.(pose())
            const [lat, lon, alt] = nedToLla(y[0], y[1], y[2])
            const vel = [y[physics.V], y[physics.V + 1], y[physics.V + 2]]
            write(
                frame('HIL_STATE_QUATERNION', (v) => {
                    v.setBigUint64(0, BigInt(tUs), true)
                    ;[y[6], y[7], y[8], y[9], ...w].forEach((x, i) => v.setFloat32(8 + 4 * i, x, true))
                    v.setInt32(36, Math.round(lat * 1e7), true)
                    v.setInt32(40, Math.round(lon * 1e7), true)
                    v.setInt32(44, Math.round(alt * 1000), true)
                    vel.forEach((x, i) => v.setInt16(48 + 2 * i, i16(x * 100), true))
                    const s = Math.round(Math.hypot(...vel) * 100)
                    v.setUint16(54, Math.min(s, 65535), true)
                    v.setUint16(56, Math.min(s, 65535), true)
                    fBody.forEach((x, i) => v.setInt16(58 + 2 * i, i16((x / m.g) * 1000), true))
                }),
            )
        }
        if (k % HEARTBEAT_EVERY === 0) {
            write(
                frame('HEARTBEAT', (v) => {
                    v.setUint8(4, 2) // MAV_TYPE_QUADROTOR
                    v.setUint8(5, 8) // MAV_AUTOPILOT_INVALID
                    v.setUint8(8, 3)
                }),
            )
        }
    }

    // resolves when a new HIL_ACTUATOR_CONTROLS comes in, the link closes, or after ms
    function nextControls(before, ms) {
        if (controls > before || closed) return Promise.resolve()
        return new Promise((resolve) => {
            const timer = setTimeout(done, ms)
            function done() {
                clearTimeout(timer)
                waiter = null
                resolve()
            }
            waiter = () => (controls > before || closed) && done()
        })
    }

    const sleep = (ms) => new Promise((resolve) => (ms >= 1 ? setTimeout(resolve, ms) : setImmediate(resolve)))

    async function run() {
        let nextWall = Date.now()
        while (!closed) {
            k++
            const before = controls
            send(Math.round(k * DT * 1e6))
            // PX4 only answers once its controllers run; until its first controls, stream sensors without waiting
            if (controls) await nextControls(before, WAIT_MS)
            delay.push([...u])
            const applied = delay.shift()
            const r = physics.step(y, applied, armed, m, DT, 4)
            y = r.y
            last = r
            gps = sens.gps([y[0], y[1], y[2]], [y[physics.V], y[physics.V + 1], y[physics.V + 2]])
            const pace = controls ? speed : 1
            if (pace > 0) {
                nextWall = Math.max(nextWall + (DT * 1000) / pace, Date.now() - 100)
                await sleep(nextWall - Date.now())
            } else if (k % 50 === 0) await sleep(0) // let the dev server breathe
            if (Date.now() - shown.wall >= STATUS_MS) printStatus()
        }
    }

    function line(rate, late) {
        const n = [...y.subarray(physics.N, physics.N + m.count)]
        return (
            `${label}: t=${(k * DT).toFixed(1).padStart(7)} s  ${rate === null ? '' : `${rate.toFixed(2)}x  `}alt=${(-y[2]).toFixed(2).padStart(6)} m  ` +
            `u=[${u.map((x) => x.toFixed(2)).join(' ')}]  n=[${n.map((x) => x.toFixed(2)).join(' ')}]  ` +
            `${armed ? 'armed' : 'disarmed'}  ${last.volts.toFixed(2)} V ${last.amps.toFixed(1)} A` +
            (late > 0 ? `  late ${late}` : '')
        )
    }

    function printStatus() {
        const now = Date.now()
        const rate = ((k - shown.k) * DT * 1000) / (now - shown.wall)
        const late = controls ? k - shown.k - (controls - shown.controls) : 0 // steps PX4's controls didn't arrive in time for
        console.log(line(rate, late))
        shown = { wall: now, k, controls }
    }

    run().catch((err) => console.log(`${label}: sim stopped: ${err.stack}`))

    return {
        status: () => line(null, 0),
        close() {
            closed = true
            socket.destroy()
            waiter?.()
        },
    }
}
