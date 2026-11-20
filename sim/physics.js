// Multirotor physics as sim/sim.md "Model": world NED, body FRD, RK4. Rigid body, ground and battery ported from
// dronstein sim/src/physics.py. State y = [p(3) v(3) q(4) w(3) n(N) soc]: position, velocity (NED), attitude
// quaternion body -> NED (w, x, y, z), body rates (FRD), rotor speed relative to full output at hover_volts, charge.

export const P = 0
export const V = 3
export const Q = 6
export const W = 10
export const N = 13

/**
 * @typedef {object} Model what the step needs, derived once from a vehicle file (sim/vehicles/*.json)
 * @property {number} count rotors
 * @property {number[]} mixRoll per rotor, full differential = 1
 * @property {number[]} mixPitch
 * @property {number[]} spin +1 ccw (CA_ROTOR*_KM > 0)
 * @property {number[][]} rotor hub from the CoM, FRD (m)
 * @property {number} tMax N per rotor at n = 1
 * @property {number} tHover N, all rotors
 * @property {number} nHover rotor speed at hover on a pack at hover_volts
 * @property {number[]} J kg m^2, diagonal
 * @property {number} g m/s^2
 */

// Somigliana normal gravity, as PX4's SIH uses
export function gravity(latDeg) {
    const s2 = Math.sin((latDeg * Math.PI) / 180) ** 2
    return (9.7803253359 * (1 + 0.00193185265241 * s2)) / Math.sqrt(1 - 0.00669437999013 * s2)
}

/** @returns {Model} */
export function model(vehicle, latDeg) {
    const { px, py, pz, km } = vehicle.rotors
    const p = vehicle.params
    const count = px.length
    const g = gravity(latDeg)
    // roll moment of rotor i is -py_i T_i, pitch +px_i T_i; normalized so that the side pushing at full thrust gives 1
    const sideRoll = py.reduce((s, y) => s + Math.max(-y, 0), 0)
    const sidePitch = px.reduce((s, x) => s + Math.max(x, 0), 0)
    const e = p.thrust_expo
    const nHover2 = (1 - e) * p.hover_u + e * p.hover_u ** 2 // n² at hover on a pack at hover_volts
    const tHover = vehicle.mass * g
    const tMax = tHover / (count * nHover2)
    const jxx = (tMax * sideRoll) / p.roll_auth
    const jyy = (tMax * sidePitch) / p.pitch_auth
    return {
        count,
        mixRoll: py.map((y) => -y / sideRoll),
        mixPitch: px.map((x) => x / sidePitch),
        spin: km.map(Math.sign),
        rotor: px.map((x, i) => [x, py[i], pz[i]]),
        tMax,
        tHover,
        nHover: Math.sqrt(nHover2),
        J: [jxx, jyy, jxx + jyy], // flat frame: Jzz ≈ Jxx + Jyy
        g,
        vehicle,
    }
}

// body -> NED rotation of a quaternion (w, x, y, z), row major
export function dcm(y) {
    const w = y[Q],
        x = y[Q + 1],
        yy = y[Q + 2],
        z = y[Q + 3]
    return [
        1 - 2 * (yy * yy + z * z),
        2 * (x * yy - w * z),
        2 * (x * z + w * yy),
        2 * (x * yy + w * z),
        1 - 2 * (x * x + z * z),
        2 * (yy * z - w * x),
        2 * (x * z - w * yy),
        2 * (yy * z + w * x),
        1 - 2 * (x * x + yy * yy),
    ]
}

const rot = (R, a, b, c) => [R[0] * a + R[1] * b + R[2] * c, R[3] * a + R[4] * b + R[5] * c, R[6] * a + R[7] * b + R[8] * c]
const rotT = (R, a, b, c) => [R[0] * a + R[3] * b + R[6] * c, R[1] * a + R[4] * b + R[7] * c, R[2] * a + R[5] * b + R[8] * c]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

function interp(x, xs, ys) {
    if (x <= xs[0]) return ys[0]
    for (let i = 1; i < xs.length; i++) {
        if (x <= xs[i]) return ys[i - 1] + ((ys[i] - ys[i - 1]) * (x - xs[i - 1])) / (xs[i] - xs[i - 1])
    }
    return ys[ys.length - 1]
}

// loaded pack voltage (V) and current (A) at a power draw (W): OCV(soc) behind r_int, I = P / V
function battery(soc, power, m) {
    const b = m.vehicle.battery
    const E = b.cells * interp(soc, b.soc, b.ocv)
    const r = m.vehicle.params.r_int
    const volts = 0.5 * (E + Math.sqrt(Math.max(E * E - 4 * power * r, 0)))
    return [volts, power / volts]
}

// spring-damper feet on z = 0 with smoothed Coulomb friction: force NED, moment FRD
function ground(y, R, m) {
    const f = m.vehicle.feet
    const F = [0, 0, 0]
    const M = [0, 0, 0]
    const w = [y[W], y[W + 1], y[W + 2]]
    for (let i = 0; i < f.x.length; i++) {
        const r = [f.x[i], f.y[i], f.z[i]]
        const pz = y[P + 2] + rot(R, ...r)[2]
        if (pz <= 0) continue
        const vf = rot(R, ...cross(w, r))
        const vx = y[V] + vf[0],
            vy = y[V + 1] + vf[1],
            vz = y[V + 2] + vf[2]
        const Fn = Math.max(f.k * pz + f.c * vz, 0)
        const k = (-f.mu * Fn) / Math.sqrt(vx * vx + vy * vy + f.v_slip ** 2)
        const Ff = [k * vx, k * vy, -Fn]
        for (let j = 0; j < 3; j++) F[j] += Ff[j]
        const Mf = cross(r, rotT(R, ...Ff))
        for (let j = 0; j < 3; j++) M[j] += Mf[j]
    }
    return [F, M]
}

// dy/dt, the specific force NED (what the accelerometer feels, in the world frame) and the battery (V, A)
// u: delayed motor outputs, clamped here to [0, 1]
export function deriv(y, u, armed, m) {
    const p = m.vehicle.params
    const R = dcm(y)
    const soc = y[N + m.count]
    const dy = new Float64Array(y.length)

    // thrust, with ground effect per rotor (h floored at ge_radius / 2: at most +33 %)
    let tTotal = 0,
        roll = 0,
        pitch = 0,
        yawSteady = 0,
        nMean = 0
    const T = new Array(m.count)
    for (let i = 0; i < m.count; i++) {
        const n = y[N + i]
        const h = Math.max(-(y[P + 2] + rot(R, ...m.rotor[i])[2]), p.ge_radius / 2)
        T[i] = (m.tMax * n * n) / (1 - (p.ge_radius / (4 * h)) ** 2)
        tTotal += T[i]
        roll += (m.mixRoll[i] * T[i]) / m.tMax
        pitch += (m.mixPitch[i] * T[i]) / m.tMax
        yawSteady += m.spin[i] * n * n
        nMean += n / m.count
    }

    // battery: momentum-theory power; the loaded voltage drives the ESCs
    const power = (armed ? p.p_hover * Math.pow(tTotal / m.tHover, 1.5) : 0) + p.p_avionics
    const [volts, amps] = battery(soc, power, m)

    // ESC / motor: steady speed from the output and the pack voltage, first-order lag
    let yawLead = 0
    const e = p.thrust_expo
    for (let i = 0; i < m.count; i++) {
        const ui = Math.min(Math.max(u[i] ?? 0, 0), 1)
        const nss = armed ? (Math.sqrt((1 - e) * ui + e * ui * ui) * volts) / p.hover_volts : 0
        const n = y[N + i]
        dy[N + i] = (nss - n) / (nss > n ? p.tau_up : p.tau_down)
        yawLead += m.spin[i] * dy[N + i]
    }
    dy[N + m.count] = -amps / (3600 * m.vehicle.battery.capacity_ah)

    // forces: thrust, drag (body frame), ground
    const vb = rotT(R, y[V], y[V + 1], y[V + 2])
    const kxy = p.drag_rotor * nMean + p.drag_quad_xy * Math.hypot(vb[0], vb[1])
    const ab = [-kxy * vb[0], -kxy * vb[1], -tTotal / m.vehicle.mass - p.drag_z * vb[2]]
    const a = rot(R, ...ab)
    const [Fg, Mg] = ground(y, R, m)
    const f = [a[0] + Fg[0] / m.vehicle.mass, a[1] + Fg[1] / m.vehicle.mass, a[2] + Fg[2] / m.vehicle.mass]
    dy[P] = y[V]
    dy[P + 1] = y[V + 1]
    dy[P + 2] = y[V + 2]
    dy[V] = f[0]
    dy[V + 1] = f[1]
    dy[V + 2] = f[2] + m.g

    // attitude
    const [qw, qx, qy, qz] = [y[Q], y[Q + 1], y[Q + 2], y[Q + 3]]
    const w = [y[W], y[W + 1], y[W + 2]]
    dy[Q] = 0.5 * (-qx * w[0] - qy * w[1] - qz * w[2])
    dy[Q + 1] = 0.5 * (qw * w[0] + qy * w[2] - qz * w[1])
    dy[Q + 2] = 0.5 * (qw * w[1] - qx * w[2] + qz * w[0])
    dy[Q + 3] = 0.5 * (qw * w[2] + qx * w[1] - qy * w[0])

    // rates: authorities, biases (a CoM offset or prop mismatch grows with thrust), gyroscopic coupling, ground
    const J = m.J
    const load = armed ? tTotal / m.tHover : 0
    const gyro = cross(w, [J[0] * w[0], J[1] * w[1], J[2] * w[2]])
    dy[W] = p.roll_auth * roll + p.bias_roll * load + (Mg[0] - gyro[0]) / J[0]
    dy[W + 1] = p.pitch_auth * pitch + p.bias_pitch * load + (Mg[1] - gyro[1]) / J[1]
    dy[W + 2] = p.yaw_auth * (yawSteady + p.yaw_lead * yawLead) + p.bias_yaw * load + (Mg[2] - gyro[2]) / J[2]

    return { dy, f, volts, amps, nMean, tTotal }
}

// advance dt with substeps RK4 steps, u held; returns the state and what deriv reports at the end
export function step(y, u, armed, m, dt = 0.004, substeps = 4) {
    const h = dt / substeps
    const add = (a, k, s) => a.map((x, i) => x + s * k[i])
    for (let s = 0; s < substeps; s++) {
        const k1 = deriv(y, u, armed, m).dy
        const k2 = deriv(add(y, k1, h / 2), u, armed, m).dy
        const k3 = deriv(add(y, k2, h / 2), u, armed, m).dy
        const k4 = deriv(add(y, k3, h), u, armed, m).dy
        y = y.map((x, i) => x + (h / 6) * (k1[i] + 2 * k2[i] + 2 * k3[i] + k4[i]))
        const qn = Math.hypot(y[Q], y[Q + 1], y[Q + 2], y[Q + 3])
        for (let i = Q; i < Q + 4; i++) y[i] /= qn
        for (let i = N; i < N + m.count; i++) y[i] = Math.max(y[i], 0) // the lag can't overshoot the top, only round off below
    }
    return { y, ...deriv(y, u, armed, m) }
}

// at rest on the feet, level, facing north, rotors stopped, battery at soc0
export function initial(m) {
    const f = m.vehicle.feet
    const y = new Float64Array(N + m.count + 1) // soc after the rotors
    y[P + 2] = -f.z[0] + (m.vehicle.mass * m.g) / (f.x.length * f.k)
    y[Q] = 1
    y[N + m.count] = m.vehicle.battery.soc0
    return y
}
