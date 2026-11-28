import { watch, effectScope } from 'vue'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import fpvUrl from '/assets/fpv.glb?url'
import { useLayoutStore } from '../../stores/layout.js'
import { useTelemetryStore } from '../../stores/useTelemetry.js'

// model URL by vehicle type (telemetry type); types without their own model use the default
const DEFAULT_MODEL = fpvUrl
const MODEL_BY_TYPE = { quadrotor: fpvUrl }
const MODEL_SIZE = 0.6 // m, longest side after scaling
const SCALE_DISTANCE = 8 // m, true size inside this camera distance, growing linearly beyond it
const MAX_SCALE = 6 // x, growth cap
// glTF models face +Z with +Y up (+X left); map that to the FLU body frame: forward -> +X, left -> +Y, up -> +Z
const GLTF_TO_FLU = new THREE.Quaternion().setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0)),
)
// telemetry poses arrive in steps (about 30-100 Hz, unevenly, some dropped) but are drawn at the screen's rate: the
// drawn pose follows the newest one as a critically damped spring, exact per frame at any frame rate. Motion stays
// continuous with no overshoot and no extrapolation, about 2 * POSE_TAU_MS behind
const POSE_TAU_MS = 30
const MAX_FRAME_MS = 100 // a longer frame (hidden tab, stall) counts as this long
const SETTLED = 1e-4 // m, or quaternion units: closer than this, the pose is drawn exactly and frames stop
const SNAP_DISTANCE = 10 // m; a larger jump (position reset, new origin) is drawn at once
const FOLLOW_GLIDE_MS = 400 // ease time to the followed centroid
const FOLLOW_DISTANCE = 6 // m, closest comfortable view of one vehicle
const FOLLOW_SPREAD_FIT = 3 // x group radius kept between camera and centre

const loader = new GLTFLoader()
const models = new Map() // url -> promise of the gltf; each file loads once per page, clones share its geometry
const euler = new THREE.Euler()
const quaternion = new THREE.Quaternion()
const position = new THREE.Vector3()
const centroid = new THREE.Vector3()
const glideFrom = new THREE.Vector3()
const delta = new THREE.Vector3()
const offset = new THREE.Vector3()

// one smoothly drawn value: a group's position (Vector3) or quaternion, its spring velocity, and the newest pose
function track(value) {
    const keys = value.isQuaternion ? ['x', 'y', 'z', 'w'] : ['x', 'y', 'z']
    return { value, keys, to: value.clone(), velocity: Object.fromEntries(keys.map((k) => [k, 0])), time: 0, moving: false }
}

// the newest pose, at now (ms); snap: draw it at once; false when unchanged
function aim(t, target, now, snap) {
    if (t.to.equals(target)) return false
    t.to.copy(target)
    if (t.value.isQuaternion && t.value.dot(t.to) < 0) t.to.set(-t.to.x, -t.to.y, -t.to.z, -t.to.w) // same rotation, near side
    if (snap) {
        t.value.copy(t.to)
        for (const k of t.keys) t.velocity[k] = 0
        t.moving = false
    } else if (!t.moving) {
        t.moving = true
        t.time = now
    }
    return true
}

// draws the track at now (exact critically damped step); true while it is still moving
function advance(t, now) {
    if (!t.moving) return false
    const dt = Math.min(now - t.time, MAX_FRAME_MS)
    t.time = now
    const w = 1 / POSE_TAU_MS
    const decay = Math.exp(-w * dt)
    let far = 0
    for (const k of t.keys) {
        const e = t.value[k] - t.to[k]
        const step = (t.velocity[k] + w * e) * dt
        t.value[k] = t.to[k] + (e + step) * decay
        t.velocity[k] = (t.velocity[k] - w * step) * decay
        far = Math.max(far, Math.abs(t.value[k] - t.to[k]), Math.abs(t.velocity[k]) * POSE_TAU_MS)
    }
    if (t.value.isQuaternion) t.value.normalize() // also tells three.js the rotation changed
    if (far < SETTLED) {
        t.value.copy(t.to)
        for (const k of t.keys) t.velocity[k] = 0
        t.moving = false
    }
    return true
}

/**
 * Vehicles in the 3D scene: models posed from telemetry, zoom scaling, and the camera follow (layout store `follow`).
 * Poses are drawn smoothly between telemetry updates (see POSE_TAU_MS); nothing renders while vehicles are still.
 * @param {THREE.WebGLRenderer} renderer
 * @param {THREE.Scene} scene
 * @param {THREE.PerspectiveCamera} camera
 * @param {import("three/examples/jsm/controls/OrbitControls.js").OrbitControls} controls
 * @param {() => void} requestRender schedules a frame
 */
export function createVehicles(renderer, scene, camera, controls, requestRender) {
    const layout = useLayoutStore()
    const telemetry = useTelemetryStore()
    const groups = new Map() // vehicle id -> THREE.Group holding position and attitude
    const sources = new Map() // vehicle id -> { vehicle: its telemetry, scope: its watchers }
    const motions = new Map() // vehicle id -> { position, attitude } tracks drawing the group's pose
    let following = false // a glide to the current follow target has started
    let gliding = false
    let glideStart = 0
    let glideDistanceFrom = 0 // m
    let glideDistanceTo = 0 // m

    // vehicles moved: shadows are stale
    function changed() {
        renderer.shadowMap.needsUpdate = true
        requestRender()
    }

    // loads the model once the type is known; the model sits on the group origin, lowest point at z = 0
    function loadModel(group, type) {
        if (!type || group.children.length) return // no model until the vehicle says what it is
        const url = MODEL_BY_TYPE[type] ?? DEFAULT_MODEL
        if (!models.has(url)) models.set(url, loader.loadAsync(url))
        models.get(url).then(({ scene: loaded }) => {
            if (!group.parent || group.children.length) return // removed or unmounted while loading
            const model = loaded.clone()
            model.quaternion.copy(GLTF_TO_FLU)
            const box = new THREE.Box3().setFromObject(model)
            const size = box.getSize(new THREE.Vector3())
            model.scale.setScalar(MODEL_SIZE / Math.max(size.x, size.y, size.z))
            box.setFromObject(model)
            const center = box.getCenter(new THREE.Vector3())
            model.position.set(-center.x, -center.y, -box.min.z)
            model.traverse((obj) => (obj.castShadow = obj.isMesh))
            group.add(model)
            changed()
        })
    }

    function add(id, vehicle) {
        const group = new THREE.Group()
        groups.set(id, group)
        scene.add(group)
        const scope = effectScope()
        sources.set(id, { vehicle, scope })
        const motion = { position: track(group.position), attitude: track(group.quaternion), seen: {} } // seen: first pose drawn
        motions.set(id, motion)
        scope.run(() => {
            watch(
                () => vehicle.type,
                (type) => loadModel(group, type),
                { immediate: true },
            )
            watch(
                () => vehicle.local,
                (p) => {
                    if (!p) return
                    position.set(p.y, p.x, p.z) // NEU -> ENU
                    const snap = !motion.seen.position || position.distanceTo(group.position) > SNAP_DISTANCE
                    motion.seen.position = true
                    if (aim(motion.position, position, performance.now(), snap)) changed()
                },
                { immediate: true },
            )
            watch(
                () => vehicle.attitude,
                (a) => {
                    if (!a) return
                    // NED/FRD -> ENU/FLU: yaw is measured from east, counter-clockwise; pitch flips with the body y axis
                    quaternion.setFromEuler(euler.set(a.roll, -a.pitch, Math.PI / 2 - a.yaw, 'ZYX'))
                    const snap = !motion.seen.attitude
                    motion.seen.attitude = true
                    if (aim(motion.attitude, quaternion, performance.now(), snap)) changed()
                },
                { immediate: true },
            )
        })
    }

    function remove(id) {
        sources.get(id).scope.stop()
        sources.delete(id)
        motions.delete(id)
        scene.remove(groups.get(id))
        groups.delete(id)
        changed()
    }

    // sets the centroid of the followed vehicles that exist and returns how many there are
    function followCentroid() {
        let count = 0
        centroid.set(0, 0, 0)
        for (const id of layout.follow) {
            const group = groups.get(id)
            if (!group) continue
            centroid.add(group.position)
            count++
        }
        if (count) centroid.divideScalar(count)
        return count
    }

    // glides onto the followed centroid, then keeps it fixed on screen by moving target and camera together;
    // while following, the camera orbits all the way around the target, including below it
    function follow() {
        const count = followCentroid()
        controls.enablePan = !count
        controls.maxPolarAngle = count ? Math.PI : Math.PI / 2
        if (!count) {
            if (following) controls.update() // clamps the camera back above the horizon
            following = gliding = false
            return
        }
        if (!following) {
            following = gliding = true
            glideStart = performance.now()
            glideFrom.copy(controls.target)
            let radius = 0
            for (const id of layout.follow) {
                const group = groups.get(id)
                if (group) radius = Math.max(radius, group.position.distanceTo(centroid))
            }
            const fit = Math.max(FOLLOW_DISTANCE, radius * FOLLOW_SPREAD_FIT)
            glideDistanceFrom = controls.getDistance()
            glideDistanceTo = count === 1 ? Math.min(glideDistanceFrom, fit) : fit
        }
        if (gliding) {
            const t = Math.min((performance.now() - glideStart) / FOLLOW_GLIDE_MS, 1)
            const eased = t * t * (3 - 2 * t)
            gliding = t < 1
            offset.copy(camera.position).sub(controls.target) // keeps the user's orbit angles
            offset.setLength(THREE.MathUtils.lerp(glideDistanceFrom, glideDistanceTo, eased))
            controls.target.lerpVectors(glideFrom, centroid, eased)
            camera.position.copy(controls.target).add(offset)
        } else {
            delta.copy(centroid).sub(controls.target)
            controls.target.add(delta)
            camera.position.add(delta)
        }
        controls.update()
    }

    // keeps vehicles a roughly constant size on screen when zoomed out
    function scale() {
        for (const group of groups.values()) {
            const s = THREE.MathUtils.clamp(group.position.distanceTo(camera.position) / SCALE_DISTANCE, 1, MAX_SCALE)
            if (group.scale.x === s) continue
            group.scale.setScalar(s)
            renderer.shadowMap.needsUpdate = true
        }
    }

    // vehicles added, removed, or replaced (a new vehicle under a reused id)
    const stopVehicles = watch(
        () => telemetry.id,
        (vehicles) => {
            for (const [id, { vehicle }] of sources) if (vehicles[id] !== vehicle) remove(id)
            for (const id in vehicles) if (!sources.has(+id)) add(+id, vehicles[id]) // object keys are strings, ids are numbers
        },
        { immediate: true },
    )
    // the store replaces the array on every change, so a shallow watch is enough
    const stopWatch = watch(
        () => layout.follow,
        () => {
            following = false // the next frame glides to the new target
            requestRender()
        },
        { immediate: true },
    )

    return {
        /** per frame, before rendering: vehicle poses, camera follow, then zoom scaling; true while it needs another frame */
        update() {
            const now = performance.now()
            let moving = false
            for (const m of motions.values()) moving = advance(m.position, now) | advance(m.attitude, now) || moving
            if (moving) renderer.shadowMap.needsUpdate = true
            follow()
            scale()
            return gliding || moving
        },
        dispose() {
            stopVehicles()
            stopWatch()
            for (const { scope } of sources.values()) scope.stop()
            for (const group of groups.values()) scene.remove(group) // also makes in-flight model loads skip their vehicle
            sources.clear()
            motions.clear()
            groups.clear()
        },
    }
}
