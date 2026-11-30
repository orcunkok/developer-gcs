// PX4's API link for the sim's debug commands (takeoff, land). PX4 pushes it to UDP 14540 + instance, but instances
// above 9 all push to 14549 (PX4's px4-rc.mavlink, so the ports never reach the GCS's 14550): one socket per port,
// datagrams handed to the link of their system id
import dgram from 'node:dgram'
import { sender, parser } from '../src/network/mavlink.js'
import { HOME } from './sensors.js'

const API_PUSH_PORT = 14540
const RESULTS = ['accepted', 'temporarily rejected', 'denied', 'unsupported', 'failed', 'in progress', 'cancelled']
const ports = new Map() // port -> { socket, links: Map(sys -> onMessage) }

// MAVLink system id of a datagram: v2 frames carry it at byte 5, v1 at byte 3
const sysOf = (d) => (d[0] === 0xfd ? d[5] : d[3])

function join(number, sys, onMessage) {
    let port = ports.get(number)
    if (!port) {
        const socket = dgram.createSocket('udp4')
        port = { socket, links: new Map() }
        socket.on('message', (d, from) => port.links.get(sysOf(d))?.(d, from))
        socket.on('error', (err) => console.log(`sim: api link udp ${number}: ${err.message}`))
        socket.bind(number)
        ports.set(number, port)
    }
    port.links.set(sys, onMessage)
    return {
        socket: port.socket,
        leave(s) {
            port.links.delete(s)
            if (port.links.size) return
            ports.delete(number)
            port.socket.close()
        },
    }
}

// PX4's API link (it pushes to UDP 14540 + n; replies go back to its address), for the debug commands below until the calibration runner exists. for debugging only
export function apiLink(n, label) {
    const sys = n + 1 // tiny-sitl's MAV_SYS_ID
    const frame = sender(255, 190) // a GCS
    const acks = new Map() // command -> resolve
    let px4 = null // where PX4's API link sends from; set once it has pushed to us
    const send = (buf) => px4 && port.socket.send(buf, px4.port, px4.address)
    const receive = parser((name, view, s, comp) => {
        if (comp !== 1) return
        if (name === 'COMMAND_ACK') acks.get(view.getUint16(0, true))?.(view.getUint8(2))
        if (name === 'STATUSTEXT') {
            const bytes = new Uint8Array(view.buffer, 1, 50)
            const end = bytes.indexOf(0)
            console.log(`${label} px4: ${new TextDecoder().decode(bytes.subarray(0, end < 0 ? 50 : end))}`)
        }
    })
    const port = join(API_PUSH_PORT + Math.min(n, 9), sys, (d, from) => {
        px4 = from
        receive(new Uint8Array(d.buffer, d.byteOffset, d.length))
    })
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
        if (!px4) return console.log(`${label}: no heartbeat from PX4 yet`)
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
            port.leave(sys)
        },
    }
}
