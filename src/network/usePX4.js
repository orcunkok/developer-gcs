import { useTelemetryStore } from '../stores/useTelemetry.js'
import { useCommandsStore } from '../stores/useCommands.js'

// PX4 over MAVLink v1/v2: everything PX4 and MAVLink lives here; the stores only see app fields and commands in app units
// only PX4 autopilots become vehicles; other systems on the same link are ignored
// app local frame is NEU (x north, y east, z up); MAVLink's is NED, so z and vz flip sign here, both ways

const GCS_SYSTEM = 255
const GCS_COMPONENT = 190 // MAV_COMP_ID_MISSIONPLANNER
const AUTOPILOT_COMPONENT = 1 // MAV_COMP_ID_AUTOPILOT1; other components (gimbal, companion) are ignored for now
const MAV_AUTOPILOT_PX4 = 12
const ARMED = 128 // MAV_MODE_FLAG_SAFETY_ARMED
const CUSTOM_MODE = 1 // MAV_MODE_FLAG_CUSTOM_MODE_ENABLED: custom_mode holds PX4's main and sub mode
const MAV_FRAME_GLOBAL = 0 // lat, lon, altitude AMSL
const EARTH_RADIUS = 6371000 // m, PX4's CONSTANTS_RADIUS_OF_EARTH
const GPS_GLOBAL_ORIGIN = 49
const UINT16_MAX = 0xffff
const HEARTBEAT_MS = 1000 // our GCS heartbeat, and how often lost vehicles are checked
const LOST_MS = 3000 // a vehicle with no heartbeat for this long is disconnected (it stays in telemetry)
const TYPES = {
    1: 'plane',
    2: 'quadrotor',
    4: 'helicopter',
    13: 'hexarotor',
    14: 'octorotor',
    15: 'tricopter',
    19: 'vtol',
    20: 'vtol',
    21: 'vtol',
    22: 'vtol',
} // MAV_TYPE
// PX4 custom_mode: main mode in byte 2, sub mode in byte 3 (px4_custom_mode.h); names as QGroundControl shows them
const MAIN_MODES = { 1: 'Manual', 2: 'Altitude', 3: 'Position', 5: 'Acro', 6: 'Offboard', 7: 'Stabilized', 8: 'Rattitude' }
const AUTO = 4
const AUTO_MODES = {
    1: 'Ready',
    2: 'Takeoff',
    3: 'Hold',
    4: 'Mission',
    5: 'Return',
    6: 'Land',
    8: 'Follow Me',
    9: 'Precision Land',
    10: 'VTOL Takeoff',
}
const UNKNOWN_MODE = { name: 'Unknown', auto: null }
// { name, auto }: auto for PX4's auto modes (the vehicle flies itself), false for its main modes
function px4Mode(d) {
    if (!(d.getUint8(6) & CUSTOM_MODE)) return UNKNOWN_MODE
    const main = d.getUint8(2)
    const auto = main === AUTO
    const name = auto ? AUTO_MODES[d.getUint8(3)] : MAIN_MODES[main]
    return name ? { name, auto } : UNKNOWN_MODE
}
const EMPTY = new Uint8Array(0)

// v * scale, or null when v is the protocol's "unknown" value
const known = (v, unknown, scale) => (v === unknown ? null : v * scale)

// message id -> CRC extra, payload length and the app fields it fills; decode(view) reads fields in wire order (largest type first)
const MESSAGES = {
    0: {
        crc: 50,
        len: 9,
        fields: {
            // HEARTBEAT
            type: (d) => TYPES[d.getUint8(4)] ?? 'unknown',
            is_armed: (d) => (d.getUint8(6) & ARMED) !== 0,
            mode: px4Mode,
            connected: () => true, // a heartbeat: the vehicle is here; the heartbeat timer clears it
        },
    },
    1: {
        crc: 124,
        len: 31,
        fields: {
            // SYS_STATUS
            battery: (d) => ({
                voltage: known(d.getUint16(14, true), UINT16_MAX, 1e-3),
                current: known(d.getInt16(16, true), -1, 1e-2),
                remaining: known(d.getInt8(30), -1, 1),
            }),
            status: (d) => ({ load: d.getUint16(12, true) / 10, dropRate: d.getUint16(18, true) / 100 }),
        },
    },
    24: {
        crc: 24,
        len: 30,
        fields: {
            // GPS_RAW_INT
            gps: (d) => ({
                fixType: d.getUint8(28),
                satellites: d.getUint8(29),
                hdop: known(d.getUint16(20, true), UINT16_MAX, 1e-2),
                vdop: known(d.getUint16(22, true), UINT16_MAX, 1e-2),
            }),
        },
    },
    30: {
        crc: 39,
        len: 28,
        fields: {
            // ATTITUDE
            attitude: (d) => ({ roll: d.getFloat32(4, true), pitch: d.getFloat32(8, true), yaw: d.getFloat32(12, true) }),
        },
    },
    32: {
        crc: 185,
        len: 28,
        fields: {
            // LOCAL_POSITION_NED, to NEU
            local: (d) => ({
                x: d.getFloat32(4, true),
                y: d.getFloat32(8, true),
                z: -d.getFloat32(12, true),
                vx: d.getFloat32(16, true),
                vy: d.getFloat32(20, true),
                vz: -d.getFloat32(24, true),
            }),
        },
    },
    33: {
        crc: 104,
        len: 28,
        fields: {
            // GLOBAL_POSITION_INT
            global: (d) => ({ lat: d.getInt32(4, true) / 1e7, lon: d.getInt32(8, true) / 1e7, alt: d.getInt32(12, true) / 1e3 }), // alt MSL
        },
    },
    74: {
        crc: 20,
        len: 20,
        fields: {
            // VFR_HUD
            velocity: (d) => ({ airspeed: d.getFloat32(0, true), groundspeed: d.getFloat32(4, true), climb: d.getFloat32(12, true) }),
        },
    },
    [GPS_GLOBAL_ORIGIN]: { crc: 39, len: 12, fields: {} }, // the local frame's origin: kept by the link (v.origin), not telemetry
    109: {
        crc: 185,
        len: 9,
        fields: {
            // RADIO_STATUS
            link: (d) => ({
                rxErrors: d.getUint16(0, true),
                rssi: d.getUint8(4),
                remRssi: d.getUint8(5),
                noise: d.getUint8(7),
                remNoise: d.getUint8(8),
            }),
        },
    },
}
for (const m of Object.values(MESSAGES)) m.fields = Object.entries(m.fields) // plain loop per frame

// COMMAND_LONG to the autopilot of system sys; params fill param1..param7 in order
function commandLong(sys, command, ...params) {
    const p = new DataView(new ArrayBuffer(33))
    for (let i = 0; i < params.length; i++) p.setFloat32(i * 4, params[i], true)
    p.setUint16(28, command, true)
    p.setUint8(30, sys)
    p.setUint8(31, AUTOPILOT_COMPONENT)
    return [76, 152, p]
}

// COMMAND_INT to the autopilot of system sys: params fill param1..param4, then x, y (whole numbers) and z in frame
function commandInt(sys, command, frame, params, x, y, z) {
    const p = new DataView(new ArrayBuffer(35))
    for (let i = 0; i < params.length; i++) p.setFloat32(i * 4, params[i], true)
    p.setInt32(16, x, true)
    p.setInt32(20, y, true)
    p.setFloat32(24, z, true)
    p.setUint16(28, command, true)
    p.setUint8(30, sys)
    p.setUint8(31, AUTOPILOT_COMPONENT)
    p.setUint8(32, frame)
    return [75, 158, p]
}

// local NEU metres -> { lat, lon } (deg) around origin, by PX4's own projection (azimuthal equidistant, MapProjection),
// so a local point lands exactly where PX4's local frame puts it
function localToGlobal(origin, x, y) {
    const lat0 = (origin.lat * Math.PI) / 180
    const lon0 = (origin.lon * Math.PI) / 180
    const xr = x / EARTH_RADIUS
    const yr = y / EARTH_RADIUS
    const c = Math.hypot(xr, yr)
    if (c === 0) return { lat: origin.lat, lon: origin.lon }
    const [sinC, cosC] = [Math.sin(c), Math.cos(c)]
    const lat = Math.asin(cosC * Math.sin(lat0) + (xr * sinC * Math.cos(lat0)) / c)
    const lon = lon0 + Math.atan2(yr * sinC, c * Math.cos(lat0) * cosC - xr * Math.sin(lat0) * sinC)
    return { lat: (lat * 180) / Math.PI, lon: (lon * 180) / Math.PI }
}

// HEARTBEAT from us, a GCS
function heartbeat() {
    const p = new DataView(new ArrayBuffer(9))
    p.setUint8(4, 6) // MAV_TYPE_GCS
    p.setUint8(5, 8) // MAV_AUTOPILOT_INVALID
    p.setUint8(7, 4) // MAV_STATE_ACTIVE
    p.setUint8(8, 3) // MAVLink version
    return [0, 50, p]
}

// app command (a commands store action) -> (sys, vehicle, ...args) => [message id, CRC extra, payload DataView]
// vehicle is this adapter's private record of the system (home altitude, ...)
const COMMANDS = {
    arm: (sys) => commandLong(sys, 400, 1), // MAV_CMD_COMPONENT_ARM_DISARM
    disarm: (sys) => commandLong(sys, 400, 0),
    // MAV_CMD_NAV_TAKEOFF: PX4 reads param7 as altitude AMSL, the app gives metres above home; NaN lets PX4 pick (MIS_TAKEOFF_ALT)
    takeoff: (sys, v, alt) => commandLong(sys, 22, -1, 0, 0, NaN, NaN, NaN, v.home === null ? NaN : v.home + alt),
    land: (sys) => commandLong(sys, 21, 0, 0, 0, NaN, NaN, NaN, NaN), // MAV_CMD_NAV_LAND
    rtl: (sys) => commandLong(sys, 20), // MAV_CMD_NAV_RETURN_TO_LAUNCH
    // flight modes: MAV_CMD_DO_SET_MODE, base mode says custom_mode is set, then PX4's main and sub mode
    stabilized: (sys) => commandLong(sys, 176, CUSTOM_MODE, 7),
    altitude: (sys) => commandLong(sys, 176, CUSTOM_MODE, 2),
    position: (sys) => commandLong(sys, 176, CUSTOM_MODE, 3),
    hold: (sys) => commandLong(sys, 176, CUSTOM_MODE, AUTO, 3),
    // MAV_CMD_DO_REPOSITION: PX4 flies there and holds (its Hold mode, the flag switches to it), no Offboard stream; the
    // local point goes to lat/lon around PX4's local origin, as COMMAND_INT so lat/lon keep 1e-7 degrees; null (not sent)
    // until PX4 has told us the origin
    goto: (sys, v, x, y, z) => {
        if (!v.origin) return null
        const { lat, lon } = localToGlobal(v.origin, x, y)
        const CHANGE_MODE = 1 // MAV_DO_REPOSITION_FLAGS_CHANGE_MODE
        return commandInt(
            sys,
            192,
            MAV_FRAME_GLOBAL,
            [-1, CHANGE_MODE, 0, NaN],
            Math.round(lat * 1e7),
            Math.round(lon * 1e7),
            v.origin.alt + z,
        )
    },
}

// CRC-16/MCRF4XX (X.25) over buf[start, end), then the message's CRC extra
function crc(buf, start, end, extra) {
    let c = 0xffff
    for (let i = start; i <= end; i++) {
        let t = (i < end ? buf[i] : extra) ^ (c & 0xff)
        t = (t ^ (t << 4)) & 0xff
        c = ((c >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4)) & 0xffff
    }
    return c
}

// one PX4 link: transmit(bytes, peer) writes bytes to a vehicle's address; receive(bytes, peer) takes any chunk of
// the incoming byte stream and where it came from. peer is the transport's address, opaque here, so commands go
// back to the address each vehicle sends from. Each PX4 system id is mapped to an app vehicle id; nothing outside
// this file sees system ids
export function usePX4(transmit) {
    const telemetry = useTelemetryStore()
    const commands = useCommandsStore()
    const vehicles = new Map() // MAVLink system id -> { id, peer, seen, home, origin: local frame's, posed: the simulator sets its pose }
    const systems = new Map() // app vehicle id -> MAVLink system id
    const payload = new Uint8Array(255) // reused; MAVLink 2 trims trailing zero bytes, so short payloads are zero-filled here
    const view = new DataView(payload.buffer)
    let pending = EMPTY // bytes of an incomplete frame from the last chunk
    let seq = 0

    function transmitFrame(peer, [msgid, extra, p]) {
        const len = p.byteLength
        const frame = new Uint8Array(12 + len)
        frame.set([0xfd, len, 0, 0, seq++ & 0xff, GCS_SYSTEM, GCS_COMPONENT, msgid & 0xff, (msgid >> 8) & 0xff, msgid >> 16])
        frame.set(new Uint8Array(p.buffer), 10)
        const c = crc(frame, 1, 10 + len, extra)
        frame[10 + len] = c & 0xff
        frame[11 + len] = c >> 8
        transmit(frame, peer)
    }

    // first PX4 heartbeat from a system: it appears in telemetry and its commands are sent from here on
    function connect(sys, peer) {
        const v = { id: telemetry.add(), peer, seen: Date.now(), home: null, origin: null, posed: false }
        vehicles.set(sys, v)
        systems.set(v.id, sys)
        return v
    }

    function disconnect(sys) {
        const v = vehicles.get(sys)
        if (!v) return
        telemetry.remove(v.id)
        systems.delete(v.id)
        vehicles.delete(sys)
    }

    // our heartbeat to every vehicle, so PX4 sees a GCS; a vehicle silent for LOST_MS is disconnected but stays, so the
    // GCS shows it lost; its next heartbeat connects it again under the same id
    const timer = setInterval(() => {
        const now = Date.now()
        for (const [sys, v] of vehicles) {
            if (now - v.seen > LOST_MS) telemetry.write(v.id, 'connected', false)
            else
                try {
                    transmitFrame(v.peer, heartbeat())
                    // MAV_CMD_REQUEST_MESSAGE for the local origin, until it comes (goto needs it)
                    if (!v.origin) transmitFrame(v.peer, commandLong(sys, 512, GPS_GLOBAL_ORIGIN))
                } catch (e) {
                    console.error('PX4: heartbeat not sent', e)
                }
        }
    }, HEARTBEAT_MS)

    // commands the store accepted for this link's vehicles; detached: lives until close(), not a component
    const unsubscribe = commands.$onAction(({ name, args, after }) => {
        after((accepted) => {
            const sys = systems.get(args[0])
            const encode = COMMANDS[name]
            if (!accepted || sys === undefined || !encode) return
            const v = vehicles.get(sys)
            try {
                const frame = encode(sys, v, ...args.slice(1))
                if (frame) transmitFrame(v.peer, frame)
                else console.warn(`PX4: ${name} to vehicle ${args[0]} not sent: no local origin from PX4 yet`)
            } catch (e) {
                console.error(`PX4: ${name} to vehicle ${args[0]} not sent`, e) // never reaches the caller
            }
        })
    }, true)

    function receive(bytes, peer) {
        let buf = bytes
        if (pending.length) {
            buf = new Uint8Array(pending.length + bytes.length)
            buf.set(pending)
            buf.set(bytes, pending.length)
        }
        let i = 0
        while (i < buf.length) {
            const v2 = buf[i] === 0xfd
            if (!v2 && buf[i] !== 0xfe) {
                i++
                continue
            } // not a frame start
            const header = v2 ? 10 : 6
            if (buf.length - i < header) break
            const len = buf[i + 1]
            const size = header + len + 2 + (v2 && buf[i + 2] & 1 ? 13 : 0) // signed frames carry a 13 byte signature
            if (buf.length - i < size) break
            const msgid = v2 ? buf[i + 7] | (buf[i + 8] << 8) | (buf[i + 9] << 16) : buf[i + 5]
            const message = MESSAGES[msgid]
            if (!message) {
                i += size
                continue
            } // not decoded here
            const end = i + header + len
            if (crc(buf, i + 1, end, message.crc) !== (buf[end] | (buf[end + 1] << 8))) {
                i++
                continue
            } // corrupt or a false start: resync
            if (buf[i + (v2 ? 6 : 4)] === AUTOPILOT_COMPONENT) {
                const sys = buf[i + (v2 ? 5 : 3)]
                payload.set(buf.subarray(i + header, end))
                payload.fill(0, len, message.len)
                let v = vehicles.get(sys)
                if (msgid === 0) {
                    // only a PX4 heartbeat makes or keeps a vehicle
                    if (view.getUint8(5) !== MAV_AUTOPILOT_PX4) v = undefined
                    else {
                        v ??= connect(sys, peer)
                        v.seen = Date.now()
                        v.peer = peer
                    }
                }
                if (v && !(v.posed && (msgid === 30 || msgid === 32))) {
                    // a posed vehicle's ATTITUDE and LOCAL_POSITION_NED come from the simulator instead
                    if (msgid === 33) v.home = (view.getInt32(12, true) - view.getInt32(16, true)) / 1e3 // alt - relative_alt: home AMSL
                    if (msgid === GPS_GLOBAL_ORIGIN)
                        v.origin = {
                            lat: view.getInt32(0, true) / 1e7,
                            lon: view.getInt32(4, true) / 1e7,
                            alt: view.getInt32(8, true) / 1e3,
                        }
                    const fields = message.fields
                    for (let j = 0; j < fields.length; j++) telemetry.write(v.id, fields[j][0], fields[j][1](view))
                }
            }
            i += size
        }
        pending = i < buf.length ? buf.slice(i) : EMPTY
    }

    // the link is gone: its vehicles leave telemetry, and no more commands or heartbeats are sent
    function close() {
        clearInterval(timer)
        unsubscribe()
        for (const sys of [...vehicles.keys()]) disconnect(sys)
    }

    // simulation only: the simulator's true pose for system sys ({ local, attitude } in telemetry's shape) replaces
    // PX4's estimate of it, as Gazebo draws its physics, not PX4; the rest of the vehicle's telemetry stays PX4's
    function pose(sys, { local, attitude }) {
        const v = vehicles.get(sys)
        if (!v) return // PX4 not heard yet
        v.posed = true
        telemetry.write(v.id, 'sim', true)
        telemetry.write(v.id, 'local', local)
        telemetry.write(v.id, 'attitude', attitude)
    }

    return { receive, pose, remove: disconnect, close }
}
