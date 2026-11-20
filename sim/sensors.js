// IMU, barometer, magnetometer and GPS from the true state, as sim/sim.md "Sensors". Projection, ISA and IMU noise
// ported from dronstein sim/src/sensors.py.

const EARTH_RADIUS = 6371000 // m, PX4 MapProjection

// PX4's default SITL home; MAG_NED is the WMM field there (gauss, NED), computed once with dronstein's pygeomag
export const HOME = { lat: 47.397742, lon: 8.545594, alt: 488 }
const MAG_NED = [0.21526, 0.013758, 0.43332]

// standard normal (Box–Muller)
function gauss() {
    return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random())
}

// PX4 MapProjection::reproject (azimuthal equidistant) around home -> lat, lon (deg), alt (m AMSL)
export function nedToLla(n, e, d, home = HOME) {
    const lat0 = (home.lat * Math.PI) / 180
    const lon0 = (home.lon * Math.PI) / 180
    const x = n / EARTH_RADIUS
    const y = e / EARTH_RADIUS
    const c = Math.hypot(x, y)
    let lat = lat0,
        lon = lon0
    if (c > 0) {
        const sc = Math.sin(c),
            cc = Math.cos(c)
        lat = Math.asin(cc * Math.sin(lat0) + (x * sc * Math.cos(lat0)) / c)
        lon = lon0 + Math.atan2(y * sc, c * Math.cos(lat0) * cc - x * Math.sin(lat0) * sc)
    }
    return [(lat * 180) / Math.PI, (lon * 180) / Math.PI, home.alt - d]
}

// ISA static pressure (hPa) and temperature (°C) at an altitude AMSL (m)
function isa(alt) {
    return [1013.25 * (1 - 2.25577e-5 * alt) ** 5.25588, 15 - 0.0065 * alt]
}

export function sensors(params, model, dt) {
    const p = params
    const accelBias = [0, 0, 0]
    const gyroBias = [0, 0, 0]
    const drift = [0, 0, 0] // GPS Gauss–Markov, NED
    const delayed = [] // GPS: true position and velocity, oldest first
    const delaySteps = Math.round(p.gps_delay / dt)
    let phase = 0 // vibration

    // accelerometer (specific force) and gyro, body FRD; vibration is a sine at the rotor frequency, amplitude ∝ thrust
    function imu(fBody, wBody, nMean, tTotal) {
        const load = tTotal / model.tHover
        phase = (phase + 2 * Math.PI * p.vib_hz_hover * (nMean / model.nHover) * dt) % (2 * Math.PI)
        const s = Math.sin(phase)
        const accel = new Array(3)
        const gyro = new Array(3)
        for (let i = 0; i < 3; i++) {
            accelBias[i] += p.accel_bias_walk * Math.sqrt(dt) * gauss()
            gyroBias[i] += p.gyro_bias_walk * Math.sqrt(dt) * gauss()
            accel[i] = fBody[i] + accelBias[i] + (p.accel_noise / Math.sqrt(dt)) * gauss()
            gyro[i] = wBody[i] + gyroBias[i] + (p.gyro_noise / Math.sqrt(dt)) * gauss()
        }
        accel[2] += p.vib_accel * load * s // mostly along the thrust axis
        gyro[0] += p.vib_gyro * load * s
        gyro[1] += p.vib_gyro * load * Math.cos(phase)
        return [accel, gyro]
    }

    // pressure (hPa), pressure altitude (m), temperature (°C)
    function baro(altAmsl) {
        const alt = altAmsl + p.baro_sigma * gauss()
        const [pressure, temp] = isa(alt)
        return [pressure, alt, temp]
    }

    // earth field in the body (gauss); R is body -> NED, row major
    function mag(R) {
        const [n, e, d] = MAG_NED
        return [0, 1, 2].map((i) => R[i] * n + R[3 + i] * e + R[6 + i] * d + p.mag_noise * gauss())
    }

    // called every step so the drift and the delay line advance at dt; returns lat, lon, alt AMSL, velocity NED
    function gps(pos, vel) {
        const a = Math.exp(-dt / p.gps_tau)
        const b = p.gps_sigma * Math.sqrt(1 - a * a)
        for (let i = 0; i < 3; i++) drift[i] = a * drift[i] + b * (i === 2 ? 1.5 : 1) * gauss()
        delayed.push([[...pos], [...vel]])
        while (delayed.length > delaySteps + 1) delayed.shift()
        const [dp, dv] = delayed[0]
        return {
            lla: nedToLla(dp[0] + drift[0], dp[1] + drift[1], dp[2] + drift[2]),
            vel: dv.map((v) => v + p.gps_vel_noise * gauss()),
        }
    }

    return { imu, baro, mag, gps }
}
