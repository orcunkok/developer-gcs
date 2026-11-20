# sim

A standalone multirotor flight simulator built to be **calibrated from real flight logs**. It is the single source of
truth for the vehicle's dynamics: anything that needs the vehicle to fly (SITL, a renderer, a GCS view, tests) uses the
sim; nothing else carries its own physics.

## The idea: fidelity comes from calibration

To predict a car's fuel consumption you don't simulate pistons and injectors. You fit a few numbers that you can
measure, such as consumption at cruise and the extra cost of accelerating. This sim works the same way.

A detailed physical model full of constants nobody measured (prop thrust coefficients, motor Kv, drag areas) isn't
high fidelity; it's precisely wrong. A simpler model whose every number is fitted to the real vehicle matches the real
vehicle better. So the sim is designed around three rules:

1. **Model what the autopilot sees.** The autopilot commands motor outputs and senses accelerations, rates, voltage,
   position. The sim only maps motor outputs to those, at the level of detail the logs can resolve.
2. **Every exposed parameter is measurable.** Each one is pinned down by one kind of flight segment in a standard log,
   and no other parameter can trade off against it.
3. **Keep the physics that gives the right shape, drop the rest.** Thrust ∝ rotor speed², a lag on rotor speed,
   rotor drag growing with throttle, battery sag feeding motor speed: these are structure a gain can't fake, so they
   stay. Anything that only adds constants without changing the shape goes.

## What the sim is

- **Rigid body, 6 DOF:** world NED, body FRD, attitude quaternion, RK4 at 1 ms substeps.
- **Lockstep at 250 Hz:** an autopilot (PX4 or ArduPilot SITL) sends motor outputs, the sim steps 4 ms and returns
  sensors. With no autopilot connected it can also run open loop on logged motor outputs (replay).
- **Any multirotor:** N rotors, geometry and spin directions read from the autopilot's own mixer parameters.
- **Many vehicles:** each vehicle is an independent instance with its own parameter file; nothing assumes one.
- **No world:** flat ground at z = 0, no wind. Environments are someone else's job; they talk to the sim, not the
  other way round.

### State
Position and velocity (NED), attitude quaternion, body rates (FRD), one rotor speed per motor `nᵢ`,
battery state of charge. `nᵢ` is relative: 1 is the speed at full output (`uᵢ = 1`) on a pack at `hover_volts`. A
fuller pack spins faster, so `nᵢ` can go above 1; it is clamped to `[0, V / hover_volts]`, the most the pack can give
right now.

### Model
| Part | Equation | Why this shape |
|---|---|---|
| ESC / motor | `n_ssᵢ = sqrt((1−e)·uᵢ + e·uᵢ²) · V / hover_volts`, `uᵢ` clamped to [0, 1], applied after `actuator_delay`; `ṅᵢ = (n_ssᵢ − nᵢ) / τ` (τ = `tau_up` or `tau_down`) | Motor speed follows voltage; the lag is on speed, not thrust |
| Thrust | `Tᵢ = T_max · nᵢ²`, with `T_max` set so that hover (`hover_u` at `hover_volts`) holds `mass · g` | Thrust ∝ speed², max thrust comes out of the hover point |
| Roll / pitch | angular accel = `auth_axis · Σ(mixᵢ · Tᵢ / T_max) + bias_axis` | Mixer geometry from the autopilot; inertia and arm length fold into one authority |
| Yaw | `yaw_auth · (Σ spinᵢ · nᵢ² + yaw_lead · Σ spinᵢ · ṅᵢ) + bias_yaw` | Steady drag torque plus the kick from spinning props up (rotor inertia) |
| Rate coupling | `−ω × (Jω)`, J derived from authorities and mass | Gyroscopic coupling for fast multi-axis manoeuvres |
| Horizontal drag | `a = −drag_rotor · n̄ · v_xy − drag_quad_xy · |v_xy| · v_xy` (body frame) | Rotor drag grows with throttle; body drag dominates at speed |
| Vertical drag | `a = −drag_z · v_z` | Inflow and body drag in climb and descent, one number |
| Ground effect | `T_eff = T / (1 − (ge_radius / 4h)²)`, h = height of the rotors above ground, floored at `ge_radius / 2` (at most +33 % thrust); fades smoothly with height, under 0.5 % above `4 · ge_radius` | Cheeseman–Bennett; one number, matters for takeoff, landing and low hover. The raw formula diverges at `h = ge_radius / 4`; measured rotors level off at about +30 % close to the ground, which the floor reproduces |
| Battery | `P = p_hover · (T_total / T_hover)^1.5 + p_avionics`; `V = OCV(soc) − r_int · I`; `ṡoc = −I / capacity` | Power from momentum theory; sag feeds back into motor speed |
| Ground contact | four spring-damper feet with friction, fixed stiff values | Only needed to sit, take off and land; not calibrated |

### Sensors
| Sensor | Model |
|---|---|
| IMU (gyro, accel) | true rates / specific force + white noise + bias random walk + vibration: a sine at the rotor frequency (`vib_hz_hover` scaled with n̄), amplitude ∝ thrust |
| Barometer | ISA pressure from altitude + white noise |
| Magnetometer | WMM field at the home location, rotated into the body + white noise |
| GPS | true position + first-order Gauss–Markov drift (`gps_sigma`, `gps_tau`), velocity noise, delayed by `gps_delay` |

### Left out on purpose
Blade flapping and rolling moments, per-rotor inflow, motor electrical dynamics, frame flex, aerodynamic interference
between rotors, air density changes, wind and turbulence. None of these can be identified from a normal flight log, so
modelling them would only add constants nobody can fit. If the residual after calibration shows one of them matters,
it is added then, with one parameter.

## Parameters

### Fixed inputs (measured once, not fitted)
| Input | Source |
|---|---|
| `mass` | a scale |
| Rotor count, positions, spin directions | the autopilot's mixer parameters (`CA_ROTOR*` on PX4; `FRAME_CLASS` / `FRAME_TYPE` on ArduPilot) |
| Battery cells, capacity, chemistry (OCV curve) | the pack's label |
| Home latitude, longitude, altitude | the flying site |

### Exposed parameters (calibrated by the AI)
| # | Parameter | Unit | What it is | Fitted from |
|---|---|---|---|---|
| 1 | `hover_u` | 0..1 | motor output that holds hover | hover: motor outputs |
| 2 | `hover_volts` | V | pack voltage during that hover | hover: battery voltage |
| 3 | `thrust_expo` | 0..1 | thrust curve shape, linear (0) to quadratic (1) | vertical steps: motor output vs. vertical accel |
| 4 | `tau_up`, `tau_down` | s | motor spin-up / spin-down lag | rate doublets: motor output → gyro |
| 5 | `actuator_delay` | s | ESC and protocol latency | rate doublets: time to first response |
| 6 | `roll_auth`, `pitch_auth` | rad/s² | angular accel at full differential thrust | rate doublets: mixed motor output vs. gyro derivative |
| 7 | `yaw_auth` | rad/s² | steady yaw authority | yaw doublets: steady part |
| 8 | `yaw_lead` | s | yaw kick from props spinning up | yaw doublets: initial spike |
| 9 | `bias_roll`, `bias_pitch`, `bias_yaw` | rad/s² | CoM offset, motor or prop mismatch | hover: rate-controller integrators |
| 10 | `drag_rotor` | 1/s | rotor drag, ∝ throttle · speed | coasting from low speed |
| 11 | `drag_quad_xy` | 1/m | body drag, ∝ speed² | coasting from high speed |
| 12 | `drag_z` | 1/s | climb / descent damping | vertical steps |
| 13 | `ge_radius` | m | strength of ground effect | slow takeoff and landing: motor output vs. height |
| 14 | `p_hover` | W | electrical power in hover | hover: current × voltage |
| 15 | `p_avionics` | W | power with the motors stopped | disarmed on the ground: current × voltage |
| 16 | `r_int` | Ω | pack internal resistance | vertical steps: voltage drop vs. current step |
| 17 | `gyro_noise`, `accel_noise` | /√Hz | white sensor noise | disarmed on the ground |
| 18 | `vib_gyro`, `vib_accel` | rad/s, m/s² at hover | vibration amplitude | hover: IMU spectrum |
| 19 | `vib_hz_hover` | Hz | vibration frequency at hover | hover: IMU spectrum peak |
| 20 | `gps_sigma`, `gps_tau` | m, s | GPS position drift | whole flight: GPS vs. the EKF's IMU-propagated position |
| 21 | `gps_delay` | s | GPS latency | speed runs: GPS velocity lag vs. IMU-integrated velocity |
| 22 | `baro_sigma`, `mag_noise` | m, gauss | baro and magnetometer noise | disarmed on the ground |

About 30 values in 22 groups. The groups are fitted one at a time, each from its own flight phase, with 1–3 free
parameters each. A fit never has to untangle everything at once, which is what keeps calibration reliable.

## How it bridges the sim-to-real gap

1. **Calibrate:** the AI cuts the log into phases (from the run's `steps.json`; in any other log it finds them), fits each parameter group from its phase, in order (sensors →
   hover → thrust curve → motors → authorities → drag → battery → ground effect → GPS), so each fit uses the ones
   before it. The thrust curve comes before the authorities because the authority fits go through it: around hover,
   `roll_auth` and `thrust_expo` only show up as their product, so fitting the authorities first would let them absorb
   a wrong curve. Where the curve is weak (turtle), it is fitted together with the authorities and the report shows
   how much they trade off.
2. **Replay:** the logged motor outputs are fed through the calibrated sim, which is re-anchored to the logged state
   every 0.5 s. What builds up between anchors is the sim-to-real gap, per signal, per phase.
3. **Validate:** one phase of the flight is held out of the fit and only replayed. If the held-out residual is as small
   as the fitted ones, the calibration generalizes; if not, the AI says which signal disagrees and which effect is
   missing.
4. **Report:** the AI writes the fitted parameters with their uncertainty, the residual per phase, and what it would
   change.

The target, closed loop with the same autopilot and parameters: hover throttle, step responses, tracking error and
battery time within a few percent of the real vehicle. Running free side by side, any sim drifts from the real vehicle
within seconds (wind, turbulence and noise are random), so side by side the sim runs as a twin: on the real motor
outputs, re-anchored to the real state, showing the gap live.

## Calibration modes

Calibration is flown in one of three modes. A mode sets the space and the speeds the flight may use. What a mode can
excite is fitted; everything else keeps its current value (the default, or a fit from another mode). Modes build on
each other: a later mode refines what an earlier one fitted, it never starts over. A vehicle calibrated only in turtle
mode flies realistically indoors and nothing more is needed for that.

The vehicle's parameter file records, per value, which mode fitted it and the envelope that mode flew (area, peak speed,
peak rate). Flying the sim outside that envelope prints one warning per flight, e.g.
`x500 1: 4.2 m/s, calibrated up to 1 m/s (turtle)`.

| | Turtle (indoor) | Normal (autonomous) | Fast (FPV) |
|---|---|---|---|
| Area, X × Y × Z | **5 × 5 × 5 m** | 60 × 20 × 15 m | 200 × 50 × 40 m |
| Margin inside the fence | 1 m | 5 m | 15 m |
| Max speed, horizontal / vertical | 1 / 1.5 m/s | 9 / 2 m/s | 25 / 8 m/s |
| Max body rate | 120 °/s | 120 °/s | 600 °/s |
| Max tilt | 20° | 35° | 70° |
| Default | **yes** | | |

The limits are overridable per run: `run turtle area=4x4x3 vxy=0.5 vz=1`.

What each mode fits (numbers from the parameter table):

| | Turtle | Normal | Fast |
|---|---|---|---|
| Fitted | 1, 2, 4–10, 13–15, 17–20, 22 | all | all |
| Weak (fitted, wide uncertainty) | 3, 12, 16, 21 | — | — |
| Not fitted, kept as is | 11 (body drag needs speed) | — | — |
| Adds over the mode before | — | full thrust curve, climb drag, body drag to 9 m/s, GPS latency | full-throttle thrust curve, sag at 3–5× hover current, drag to 25 m/s, motor saturation |

### One step at a time

Every step is announced before it flies and waits for the operator:

```
step 3/12  roll doublets  20 s
  space   0.4 x 1.2 x 0.3 m from the start point   fits in 3 x 3 x 3 m: yes
  peak    0.6 m/s  120 °/s  18°
  fits    tau_up, tau_down, actuator_delay, roll_auth
  [enter] fly   s skip   a abort
```

- **Predicted space and peaks.** The step's setpoints are flown through the sim's model with the current parameters
  (PX4 assumed to track them), plus a tracking margin (0.3 m in turtle). Before the first calibration that means default
  parameters, so the margin matters most then. After the step, the actual space and peaks print under the prediction.
- **A step that doesn't fit** the area minus the margin can't be started; it can only be skipped.
- **Skip** leaves that step's parameters as they are. **Abort** (`a`, any time) holds position, then lands.
- **Fence:** while flying, the runner checks the local position at 50 Hz; if position plus stopping distance
  (`v · 0.3 s + v² / 2a`) would leave the area minus the margin, it aborts. Indoors the position comes from GPS and can
  jump; a jump across the fence aborts too, which is the safe side.
- **Autopilot limits as a backstop:** for the run the runner sets `MPC_XY_VEL_MAX`, `MPC_Z_VEL_MAX_UP`,
  `MPC_Z_VEL_MAX_DN` and `MPC_TILTMAX_AIR` to the mode's limits, and the system-identification and high-rate
  logging profiles in `SDLOG_PROFILE`, and restores all of them after landing. Rate doublets bypass the velocity limits,
  so the runner's fence is the primary one.

### Turtle flight (indoor, default)

About 9 minutes, 3 of them on the ground. Hover height 2.5 m; everything stays between 1 and 4 m.

| # | Step | Duration | What the vehicle does | Fits |
|---|---|---|---|---|
| 0 | Still, disarmed | 3 min (`s` ends it after 30 s) | sits on the ground, motors off. Standing still, any GPS movement is GPS error, so GPS drift needs no reference here | sensor noise (17, 22), `p_avionics` (15), GPS drift (20) |
| 1 | Slow takeoff | 13 s | climbs to 2.5 m at 0.2 m/s | `ge_radius` (13) |
| 2 | Hover | 30 s | holds position at 2.5 m | `hover_u`, `hover_volts`, `p_hover`, biases, vibration (1, 2, 9, 14, 18, 19) |
| 3 | Roll doublets | 20 s | ±120 °/s, 0.15 s per segment in a + − − + pattern: tilts to 18° and back with no net velocity left. ×5, holding position 3 s between | `tau_up`, `tau_down`, `actuator_delay`, `roll_auth` (4, 5, 6) |
| 4 | Pitch doublets | 20 s | the same in pitch | `pitch_auth` (6), cross-checks 4 and 5 |
| 5 | Yaw doublets | 20 s | ±90 °/s, 0.5 s each way, ×5 | `yaw_auth`, `yaw_lead` (7, 8) |
| 6 | Vertical punches | 40 s | velocity steps to ±1.5 m/s in 0.3 s and back to zero, between 1.5 and 4 m, ×5 each way. The speed stays small; the acceleration, and with it the throttle range, does not | `thrust_expo`, `drag_z`, `r_int` (3, 12, 16), weak |
| 7 | Drag sweep | 60 s | a sine along each diagonal, ±1.5 m at 0.67 rad/s (1 m/s peak), 3 periods per diagonal. Drag is the part of the tilt in phase with velocity; no wind indoors | `drag_rotor` (10); `gps_delay` (21), weak |
| 8 | Repeat hover | 30 s | same as step 2, battery now lower | held out: validates the battery model |
| 9 | Repeat roll doublets | 20 s | same as step 3 | held out: validates the motor and authority fits |
| 10 | Slow landing | 13 s | descends from 2.5 m at 0.2 m/s, lands, disarms | `ge_radius` (13), second pass |
| 11 | Still, disarmed | 10 s | on the ground | sensor noise, second pass |

### Normal flight (outdoor)

About 8 minutes in an open area of 60 × 20 m with GPS and light wind (< 3 m/s). Same step-by-step flow.

| # | Step | Duration | What the vehicle does | Fits |
|---|---|---|---|---|
| 0 | Still, disarmed | 30 s | sits on the ground, motors off | sensor noise (17, 22), `p_avionics` (15) |
| 1 | Slow takeoff | 15 s | climbs to 3 m at 0.2 m/s | `ge_radius` (13) |
| 2 | Hover | 30 s | holds position at 3 m, nose into the wind | `hover_u`, `hover_volts`, `p_hover`, biases, vibration (1, 2, 9, 14, 18, 19) |
| 3 | Roll doublets | 20 s | ±90°/s rate doublets, 0.3 s each way, ×5 | `tau_up`, `tau_down`, `actuator_delay`, `roll_auth` (4, 5, 6) |
| 4 | Pitch doublets | 20 s | the same in pitch | `pitch_auth` (6), cross-checks 4 and 5 |
| 5 | Yaw doublets | 20 s | ±120°/s, 0.5 s each way, ×5 | `yaw_auth`, `yaw_lead` (7, 8) |
| 6 | Vertical steps | 40 s | ±1.5 m/s climb / descent steps between 3 m and 15 m, ×3 | `thrust_expo`, `drag_z`, `r_int` (3, 12, 16) |
| 7 | Speed runs | 120 s | accelerate to 3, 6, 9 m/s along the long side, then level attitude at hover thrust and coast; back and forth so wind cancels | `drag_rotor`, `drag_quad_xy`, `gps_delay` (10, 11, 21) |
| 8 | Repeat hover | 30 s | same as step 2, battery now lower | hover point vs. charge: validates the battery model (held out) |
| 9 | Repeat roll doublets | 20 s | same as step 3 | held out: validates the motor and authority fits |
| 10 | Slow landing | 20 s | descends from 3 m at 0.2 m/s, lands, disarms | `ge_radius` (13), second pass |
| 11 | Still, disarmed | 10 s | on the ground | sensor noise, second pass |

GPS drift (20) is fitted over the whole flight.

### Fast flight (FPV)

Designed when it's needed. What it adds over normal: full-throttle punch-outs (the whole thrust curve, and pack sag at
3–5× hover current), rate doublets up to ±600 °/s (motor saturation, `yaw_lead` at high rates), speed runs to 25 m/s
(body drag). It needs an outdoor field of about 200 × 50 m, the high-rate IMU logging profile and a well-tuned rate
loop.

A normal log can be fed too, outside any mode; the AI then fits only what that log excites and says what's missing.

### Logs to feed
Everything the AI needs comes from the one flight log plus the vehicle's parameter file:

| Signal | PX4 (ulog) | ArduPilot (.bin) | Betaflight (blackbox) |
|---|---|---|---|
| Motor outputs | `actuator_motors` | `RCOU` | `motor[]` |
| Gyro, accel (filtered) | `vehicle_angular_velocity`, `sensor_combined` | `IMU` | `gyroADC`, `accSmooth` |
| Raw IMU for vibration | `sensor_gyro_fifo`, `sensor_accel_fifo` (high-rate logging profile) | `ISBH` / `ISBD` (`INS_LOG_BAT_MASK`) | `gyroADC` at full rate |
| Rate-controller integrators | `rate_ctrl_status` | `PIDR`, `PIDP`, `PIDY` | `axisI[]` |
| Attitude, velocity, position | `vehicle_attitude`, `vehicle_local_position` | `ATT`, `XKF1` | — |
| Battery voltage, current | `battery_status` | `BAT` | `vbatLatest`, `amperageLatest` |
| GPS | `sensor_gps` | `GPS` | — |
| Baro, mag | `sensor_baro`, `sensor_mag` | `BARO`, `MAG` | — |
| Height above ground (if any) | `distance_sensor` | `RFND` | — |
| Mixer geometry | parameters `CA_ROTOR*` | parameters `FRAME_CLASS`, `FRAME_TYPE` | `mixer` setting |

A Betaflight log has no position, so it calibrates everything except drag (10–12) and GPS (20, 21).

## Running it

PX4 only for now; the ArduPilot and Betaflight entries in this doc are for later. Nothing in the GCS UI changes.

```sh
npm run dev:sim          # or: bun run dev:sim
```

This is Vite in sim mode (`vite --mode sim`). The sim runs inside the dev server's Node process, as a Vite plugin next to
the network bridge, so the GCS page can still be opened and connected to the simulated vehicles.

1. **The sim listens** on TCP `4560 + N` for PX4's `simulator_mavlink`, one port per vehicle N (0, 1, …).
2. **It starts PX4:** one tiny-sitl container per vehicle,
   `docker run --rm -d --name gcs-sim-px4-N -e INSTANCE=N -e GCS_HOST=host.docker.internal -e API_HOST=host.docker.internal -e PX4_PARAM_MAV_0_BROADCAST=1 -e PX4_PARAM_MAV_1_BROADCAST=1 … px4-x500/px4`.
   PX4 connects to `host.docker.internal:4560+N` by itself. Both MAVLink links push to the host: GCS to 14550
   (QGroundControl connects without setup), API to `14540 + N` where the sim listens. Push, not reply: a client that
   talks before PX4's MAVLink is up leaves PX4 latched onto a dead Docker port-forward flow, and it then answers no
   host client. The image is built from tiny-sitl's **`px4` branch**
   (external physics); the `px4-x500` branch's image flies its own SIH physics and never connects. If the image is
   missing, the sim prints the build command and keeps listening. The containers stop when the dev server exits.
3. **Any other PX4 SITL** works too: `SIM_PX4=none npm run dev:sim` skips Docker, and that PX4's `simulator_mavlink`
   is pointed at this machine, port `4560 + N` (`PX4_SIM_HOST_ADDR`).
4. **Several vehicles:** `SIM_VEHICLES=3 npm run dev:sim`. Each reads its parameter file, `sim/vehicles/x500.json` by
   default (`SIM_VEHICLE=name` picks `sim/vehicles/name.json`).

**Lockstep:** every 4 ms of sim time the sim sends `HIL_SENSOR` (IMU 250 Hz, mag 100 Hz, baro 50 Hz) and `HIL_GPS`
(10 Hz), whose `time_usec` is PX4's clock, waits for `HIL_ACTUATOR_CONTROLS`, then steps 4 ms (RK4, 1 ms substeps).
Paced to real time. Every 5 s each vehicle prints one status line (sim time, real-time factor, altitude, motor outputs,
armed, voltage, late steps).

**Terminal commands**, typed into the same terminal:

| Command | What it does |
|---|---|
| `run <mode> [vehicle] [overrides]` | starts a calibration flight: `run turtle`, `run normal 2`, `run turtle area=4x4x3 vxy=0.5`. `vehicle` is a sim vehicle number (default 1) or a real vehicle, `udp:HOST:PORT` |
| Enter / `s` / `a` | fly the announced step / skip it / abort (hold, then land) |
| `status` | each vehicle's state and the running calibration step |
| `takeoff [vehicle] [alt]` / `land [vehicle]` | arm and take off (default 2.5 m) / land; for debugging only, until the runner exists |

The runner flies PX4 in offboard mode over its API link (pushed to UDP `14540 + N` for a sim vehicle), so the GCS page or QGC can
stay on the GCS link (18570 + N) at the same time.

**Logs accumulate** per vehicle. Each run writes `sim/logs/<vehicle>/<date>_<time>_<mode>/`:
- `steps.json`: each step's start and end in PX4 time, predicted and actual space and peaks, and whether it was flown,
  skipped or aborted. The fit cuts the log into phases from this file.
- the PX4 ulog, downloaded over MAVLink after landing (the same way for a sim and a real vehicle)
- `truth.csv` for a sim vehicle: the true state every 4 ms, to check the fit against the truth

The fit later uses every run of that vehicle, not just the last one. `sim/logs/` is not committed.

### Code
| File | What it holds |
|---|---|
| `sim/index.js` | the Vite plugin: vehicles, PX4 containers, terminal commands |
| `sim/physics.js` | state, model, RK4 |
| `sim/sensors.js` | IMU, baro, mag, GPS |
| `sim/px4.js` | the HIL lockstep server |
| `sim/mavlink.js` | encode / decode of the HIL and offboard messages; its own CRC, kept separate from the GCS's codec so the sim stands alone for testing and debugging; merged into `src/network/` later |
| `sim/calibrate.js` | modes, steps, prediction, fence, runner, logs |
| `sim/vehicles/x500.json` | Holybro X500 V2 defaults |

The lockstep loop, message rates, `HIL_GPS` fields, NED → lat/lon projection and sensor models are ported from
dronstein's `sim/src` (`px4.py`, `sensors.py`). The model itself follows this doc. The physics costs microseconds per
step; if many vehicles ever slow the dev server, the sim moves to a worker thread.

### Build order
1. Physics, sensors, PX4 lockstep, `dev:sim` with the container: arm, take off, hover and land from QGC or the GCS.
2. The calibration runner in turtle mode: steps, prediction, fence, logs. Flown in the sim first, then on the real
   vehicle.
3. Fit, replay and report. Then the normal and fast flights.
