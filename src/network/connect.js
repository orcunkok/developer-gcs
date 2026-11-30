import { usePX4 } from './usePX4.js'
import { useUDP } from './useUDP.js'

// PX4 GCS link: PX4 (SITL containers, or a vehicle on the network) pushes MAVLink to UDP 14550 on this machine.
// One listener for every vehicle; each is answered at the address it sends from (usePX4 keeps that per system id).
// Don't run QGroundControl at the same time: it binds 14550 too.
const GCS_PORT = 14550

const px4 = usePX4((bytes, peer) => udp.send(bytes, peer.host, peer.port))
const udp = useUDP(
    { port: GCS_PORT },
    (bytes, host, port) => px4.receive(bytes, { host, port }),
    (reason) => {
        console.warn(`PX4 link on udp ${GCS_PORT} closed${reason ? `: ${reason}` : ''}`)
        px4.close()
    },
)

// npm run dev:sim: the sim sends each vehicle's true pose over Vite's dev WebSocket (sim/index.js); it replaces PX4's
// estimate in telemetry, so the scene draws the physics, as Gazebo does
import.meta.hot?.on('sim:pose', ({ sys, ...pose }) => px4.pose(sys, pose))
// vehicles the sim deleted (delete all, restart) are gone, not lost: drop them instead of showing them disconnected
import.meta.hot?.on('sim:removed', ({ systems }) => systems.forEach(px4.remove))
