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
Position and velocity (NED), attitude quaternion, body rates (FRD), one normalized rotor speed per motor `nᵢ ∈ [0, 1]`,
battery state of charge.

### Model
| Part | Equation | Why this shape |
|---|---|---|
| ESC / motor | `n_ssᵢ = sqrt((1−e)·uᵢ + e·uᵢ²) · V / V_hover`, applied after `actuator_delay`; `ṅᵢ = (n_ssᵢ − nᵢ) / τ` (τ = `tau_up` or `tau_down`) | Motor speed follows voltage; the lag is on speed, not thrust |
| Thrust | `Tᵢ = T_max · nᵢ²`, with `T_max` set so that hover (`hover_u` at `hover_volts`) holds `mass · g` | Thrust ∝ speed², max thrust comes out of the hover point |
| Roll / pitch | angular accel = `auth_axis · Σ(mixᵢ · Tᵢ / T_max) + bias_axis` | Mixer geometry from the autopilot; inertia and arm length fold into one authority |
| Yaw | `yaw_auth · Σ(spinᵢ · Tᵢ / T_max) + yaw_lead · Σ(spinᵢ · ṅᵢ) + bias_yaw` | Steady drag torque plus the kick from spinning props up (rotor inertia) |
| Rate coupling | `−ω × (Jω)`, J derived from authorities and mass | Gyroscopic coupling for fast multi-axis manoeuvres |
| Horizontal drag | `a = −drag_rotor · n̄ · v_xy − drag_quad_xy · |v_xy| · v_xy` (body frame) | Rotor drag grows with throttle; body drag dominates at speed |
| Vertical drag | `a = −drag_z · v_z` | Inflow and body drag in climb and descent, one number |
| Ground effect | `T_eff = T / (1 − (ge_radius / 4h)²)`, h = height of the rotors above ground | Cheeseman–Bennett; one number, matters for takeoff, landing and low hover |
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

1. **Calibrate:** the AI cuts the log into phases, fits each parameter group from its phase, in order (sensors →
   hover → motors → authorities → drag → battery → ground effect → GPS), so each fit uses the ones before it.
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

## The calibration flight

One flight, about 8 minutes, flown automatically by the GCS (PX4: offboard rate / attitude / velocity setpoints;
ArduPilot: guided mode plus `SYSID` for the doublets). Every phase exists to pin down specific parameters, so a single
flight covers all of them. A normal log can be fed too; the AI then fits only what that log excites and says what's
missing.

Needs an open outdoor area of about 60 × 20 m, GPS, light wind (< 3 m/s), a full battery, and a geofence. Any abort
(operator, geofence, battery) switches to hold, then land.

| # | Phase | Duration | What the vehicle does | Fits |
|---|---|---|---|---|
| 0 | Still, disarmed | 30 s | sits on the ground, motors off | sensor noise (17, 22), `p_avionics` (15) |
| 1 | Slow takeoff | 15 s | climbs to 3 m at 0.2 m/s | `ge_radius` (13) |
| 2 | Hover | 30 s | holds position at 3 m, nose into the wind | `hover_u`, `hover_volts`, `p_hover`, biases, vibration (1, 2, 9, 14, 18, 19) |
| 3 | Roll doublets | 20 s | ±90°/s rate doublets, 0.3 s each way, ×5 | `tau_up`, `tau_down`, `actuator_delay`, `roll_auth` (4, 5, 6) |
| 4 | Pitch doublets | 20 s | the same in pitch | `pitch_auth` (6), cross-checks 4 and 5 |
| 5 | Yaw doublets | 20 s | ±120°/s, 0.5 s each way, ×5 | `yaw_auth`, `yaw_lead` (7, 8) |
| 6 | Vertical steps | 40 s | ±1.5 m/s climb / descent steps between 3 m and 15 m, ×3 | `thrust_expo`, `drag_z`, `r_int` (3, 12, 16) |
| 7 | Speed runs | 120 s | accelerate to 3, 6, 9 m/s along the long side, then level attitude at hover thrust and coast; back and forth so wind cancels | `drag_rotor`, `drag_quad_xy`, `gps_delay` (10, 11, 21) |
| 8 | Repeat hover | 30 s | same as phase 2, battery now lower | hover point vs. charge: validates the battery model (held out) |
| 9 | Repeat roll doublets | 20 s | same as phase 3 | held out: validates the motor and authority fits |
| 10 | Slow landing | 20 s | descends from 3 m at 0.2 m/s, lands, disarms | `ge_radius` (13), second pass |
| 11 | Still, disarmed | 10 s | on the ground | sensor noise, second pass |

GPS drift (20) is fitted over the whole flight.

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
