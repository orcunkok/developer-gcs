// MAVLink 2 for the sim only: framing, CRC and the few messages the sim and its debug commands use.
// Standalone on purpose (quick testing); it merges into src/network/ later. Layouts are MAVLink's wire order.

// msgid -> [crc extra, payload length]; payload length is the untrimmed size, so trimmed frames can be zero-filled
export const MSG = {
    HEARTBEAT: [0, 50, 9],
    COMMAND_LONG: [76, 152, 33],
    COMMAND_ACK: [77, 143, 10],
    HIL_ACTUATOR_CONTROLS: [93, 47, 81],
    HIL_SENSOR: [107, 108, 65],
    HIL_GPS: [113, 124, 39],
    HIL_STATE_QUATERNION: [115, 4, 64],
    STATUSTEXT: [253, 83, 54],
}
const BY_ID = new Map(Object.entries(MSG).map(([name, [id, extra, len]]) => [id, { name, extra, len }]))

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

// one sender: sys/comp ids and its own sequence counter
export function sender(sys, comp) {
    let seq = 0
    // name: a MSG key; fill(view) writes the payload in wire order
    return function frame(name, fill) {
        const [id, extra, len] = MSG[name]
        const buf = new Uint8Array(12 + len)
        buf.set([0xfd, len, 0, 0, seq++ & 0xff, sys, comp, id & 0xff, (id >> 8) & 0xff, id >> 16])
        fill(new DataView(buf.buffer, 10, len))
        const c = crc(buf, 1, 10 + len, extra)
        buf[10 + len] = c & 0xff
        buf[11 + len] = c >> 8
        return buf
    }
}

// byte stream -> onMessage(name, view, sys, comp) for the messages in MSG; others and corrupt frames are skipped
export function parser(onMessage) {
    let pending = new Uint8Array(0)
    const payload = new Uint8Array(255)
    const view = new DataView(payload.buffer)
    return function receive(bytes) {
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
            }
            const header = v2 ? 10 : 6
            if (buf.length - i < header) break
            const len = buf[i + 1]
            const size = header + len + 2 + (v2 && buf[i + 2] & 1 ? 13 : 0) // signed frames carry a 13 byte signature
            if (buf.length - i < size) break
            const msg = BY_ID.get(v2 ? buf[i + 7] | (buf[i + 8] << 8) | (buf[i + 9] << 16) : buf[i + 5])
            const end = i + header + len
            if (!msg) {
                i += size
                continue
            }
            if (crc(buf, i + 1, end, msg.extra) !== (buf[end] | (buf[end + 1] << 8))) {
                i++
                continue
            } // corrupt or a false start: resync
            payload.set(buf.subarray(i + header, end))
            payload.fill(0, len, msg.len) // MAVLink 2 trims trailing zeros
            onMessage(msg.name, view, buf[i + (v2 ? 5 : 3)], buf[i + (v2 ? 6 : 4)])
            i += size
        }
        pending = i < buf.length ? buf.slice(i) : new Uint8Array(0)
    }
}
