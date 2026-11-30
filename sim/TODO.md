# sim TODO

Build order from `sim.md`. Each step is approved before it starts.

## Steps

- [x] **1. Fly in the sim.** Physics, sensors, PX4 lockstep, `npm run dev:sim` starting the tiny-sitl container;
      arm, take off, hover, land.
- [ ] **2. Turtle calibration runner.** `run turtle` in the terminal: steps announced with predicted space and peaks,
      Enter / `s` / `a`, the fence, PX4 limits set for the run and restored, logs per vehicle. Flown in the sim first,
      then on the real vehicle.
  - [ ] offboard link: stream setpoints (position, velocity, attitude/rate), mode switch, heartbeat
  - [ ] the 12 turtle steps from `sim.md`
  - [ ] prediction: setpoints through the sim's model + tracking margin; actual space and peaks after each step
  - [ ] fence: 50 Hz check of position + stopping distance against area minus margin; abort = hold, then land
  - [ ] set and restore `MPC_XY_VEL_MAX`, `MPC_Z_VEL_MAX_UP`, `MPC_Z_VEL_MAX_DN`, `MPC_TILTMAX_AIR`, `SDLOG_PROFILE`
  - [ ] per-run overrides: `run turtle area=4x4x3 vxy=0.5 vz=1`
  - [ ] logs: `sim/logs/<vehicle>/<date>_<time>_<mode>/` with `steps.json`, the ulog (MAVLink log download), `truth.csv`
  - [ ] real vehicle target: `run turtle udp:HOST:PORT`
  - [ ] replace the debug `takeoff` / `land` commands
- [ ] **3. Fit, replay, report.** Fit order sensors → hover → thrust curve → motors → authorities → drag → battery →
      ground effect → GPS; replay re-anchored every 0.5 s; held-out validation; report with uncertainties and the
      calibrated envelope per value.
- [ ] **Later**
  - [ ] normal (outdoor) flight, then fast (FPV) flight
  - [ ] read rotor geometry from PX4's `CA_ROTOR*` parameters instead of the vehicle file
  - [x] merge `sim/mavlink.js` into `src/network/mavlink.js`, shared with `usePX4.js` (2026-11-30)
  - [ ] show sim vehicles in the GCS UI
  - [ ] ArduPilot

## Step 1: fly in the sim (done, 2026-11-20)

### What we did
- `sim/index.js`: Vite plugin for `npm run dev:sim` (`vite --mode sim`). Per vehicle N: a TCP server on `4560 + N`, a
  PX4 container `gcs-sim-px4-N` from `px4-x500/px4`, the API link and the terminal commands. Containers are removed
  when the dev server exits. Env: `SIM_VEHICLES`, `SIM_VEHICLE`, `SIM_PX4` (`docker` | `none`), `SIM_SPEED`.
- `sim/px4.js`: HIL lockstep: `HIL_SENSOR` every 4 ms (mag 125 Hz, baro 50 Hz), `HIL_GPS` 10 Hz,
  `HIL_STATE_QUATERNION` 50 Hz as ground truth, waits for `HIL_ACTUATOR_CONTROLS` (100 ms timeout), steps 4 ms.
  Real-time pacing, status line every 5 s. Ported from dronstein `sim/src/px4.py`.
- `sim/physics.js`: the `sim.md` model: ESC/motor with voltage and lag, thrust from the hover point, ground effect
  with the floor, mixer authorities, yaw with rotor spin-up kick, drag, battery, feet. RK4 at 1 ms. Rigid body,
  ground and battery ported from dronstein `physics.py`.
- `sim/sensors.js`: IMU noise, bias walk and vibration; ISA baro; fixed-field mag; GPS Gauss–Markov drift with delay.
  Ported from dronstein `sensors.py`.
- `sim/mavlink.js`: MAVLink 2 framing, parser and CRC of its own (not shared with the GCS, so the sim stands alone).
  Since merged into `src/network/mavlink.js`, which both use.
- `sim/vehicles/x500.json`: hand-set Holybro X500 V2 defaults.
- `package.json` (`dev:sim`), `vite.config.js` (sim plugin in sim mode).
- Terminal: `status`, `takeoff [vehicle] [alt]`, `land [vehicle]`.

Verified: PX4 `Ready for takeoff!`; arm, take off to 3 m, hover, land, auto-disarm; 1.00x real time with no late
steps; hover output 0.50 on a 16.3 V pack, ~254 W in hover; two vehicles fly independently; Ctrl-C removes the
containers. Offline: hover balances at `hover_u`, roll / pitch / yaw signs correct, 10 s of flight in ~37 ms.

### What we fixed
- `node_modules` was missing in this checkout: ran `bun install`.
- PX4 never answered the sim's API link through Docker:
  - PX4 talks only to localhost by default: set `PX4_PARAM_MAV_0_BROADCAST=1`, `PX4_PARAM_MAV_1_BROADCAST=1`.
  - PX4 seemed to latch onto a client that talked before its MAVLink was up (a dead Docker port-forward flow) and
    then ignored every host client. Fixed with tiny-sitl push mode: `API_HOST=host.docker.internal`, PX4 sends to
    `14540 + N`, the sim listens there and replies to the sender. `GCS_HOST` pushes the GCS link to 14550 for QGC.
- `sim.md`: thrust curve is fitted before the authorities; yaw row made dimensionally consistent; turtle limits
  1 m/s horizontal, 1.5 m/s vertical, area 5 × 5 × 5 m; ground effect floor; relative rotor speed with clamp.

### Decisions to be aware of
- **GPS delay is 0** in `x500.json` because the container sets `EKF2_GPS_DELAY 0`. Change both together.
- **The mag field is fixed** for PX4's default home (47.397742, 8.545594, 488 m), from dronstein's pygeomag. A
  different home needs it recomputed.
- **Rotor geometry is symmetric** (±0.177 m), matching the airframe's `CA_ROTOR*`; it comes from the vehicle file,
  not from PX4.
- **Defaults are estimates, not calibrated:** `roll_auth`/`pitch_auth` 200 rad/s² (from SIH inertia and the thrust
  this hover point implies), `yaw_auth` 5, `yaw_lead` 0.075 s, drag, `p_hover` 250 W.
- **`thrust_expo` 0.6 vs PX4's `THR_MDL_FAC` 0:** our thrust curve is the same form as PX4's thrust model; PX4 isn't
  told about it, as on a real vehicle with default params.
- **Altitude in the status line is the CoM height** (0.22 m standing on the feet).
- **`takeoff` / `land` are for debugging only**; the step 2 runner replaces them.

## Concerns and things to improve

- **PX4's battery is its own.** `simulator_mavlink` takes no battery message, so PX4's battery voltage and current
  come from its internal battery simulation, not from our sim's battery. Logs flown in the sim will show PX4's
  battery, not ours. This matters before battery fits are checked against sim logs (step 3).
- **Other host clients on 14580** (MAVSDK, scripts) may be ignored for the same latch reason; use push mode or
  connect through the GCS link.
- **Vibration aliasing:** a ~100 Hz rotor vibration sampled at 250 Hz sits near Nyquist and aliases when rotors spin
  faster. Defaults are small; revisit when vibration is fitted.
- **Actuator delay resolution is 4 ms** (one lockstep step). Enough for now; finer if the fit needs it.
- **The sim shares the Vite dev server's event loop.** Fine for a few vehicles; move to a worker thread if many
  vehicles slow HMR or the lockstep.
- **No automated tests yet.** The offline checks (hover balance, torque signs, speed) should become a small test file.
- **Docker Desktop must be running.** The sim checks `docker info` and prints how to start it or use `SIM_PX4=none`.
- **Only the X quad is tested.** The code takes N rotors, but other frames are unverified.
