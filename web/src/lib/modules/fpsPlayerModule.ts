/**
 * First-person player: Rapier kinematic character controller on a capsule.
 * Rapier gives us slope handling, stair-stepping and ground snapping that
 * hand-rolled raycast controllers always get subtly wrong.
 */

import RAPIER from "@dimforge/rapier3d-compat";
import * as THREE from "three";

const WALK_SPEED = 4.0; // m/s — brisk walk
const RUN_SPEED = 8.0;
const JUMP_SPEED = 5.0; // ~1.3 m jump apex
const GRAVITY = 9.81;
const FLY_SPEED = 14.0; // m/s — free noclip flight
const FLY_FAST = 45.0; // Shift: cross the whole tile quickly
const EYE_HEIGHT = 0.65; // above capsule center (capsule total ~1.8 m)
const CAPSULE_HALF = 0.55;
const CAPSULE_RADIUS = 0.35;

export class Player {
  readonly position = new THREE.Vector3();
  /** Public so debug URL params can set an initial view direction. */
  yaw = 0;
  pitch = 0;
  /** Free-fly (noclip) toggle — F. Public so the HUD can show the mode. */
  flying = false;
  /** When false (control panel open), movement keys are ignored + cleared. */
  private inputEnabled = true;
  private vy = 0;
  private readonly keys = new Set<string>();
  private readonly body: RAPIER.RigidBody;
  private readonly collider: RAPIER.Collider;
  private readonly controller: RAPIER.KinematicCharacterController;

  constructor(
    private readonly physics: RAPIER.World,
    spawn: THREE.Vector3,
    private readonly camera: THREE.PerspectiveCamera,
    canvas: HTMLCanvasElement,
  ) {
    this.position.copy(spawn);

    this.body = physics.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(spawn.x, spawn.y, spawn.z),
    );
    this.collider = physics.createCollider(RAPIER.ColliderDesc.capsule(CAPSULE_HALF, CAPSULE_RADIUS), this.body);

    this.controller = physics.createCharacterController(0.08);
    this.controller.enableAutostep(0.45, 0.25, true); // curbs and door steps
    this.controller.enableSnapToGround(0.45); // stick to slopes downhill
    this.controller.setMaxSlopeClimbAngle((55 * Math.PI) / 180);
    this.controller.setMinSlopeSlideAngle((70 * Math.PI) / 180);
    this.controller.setApplyImpulsesToDynamicBodies(false);

    window.addEventListener("keydown", (e) => {
      // Ignore movement keys while the control panel owns the keyboard.
      if (!this.inputEnabled) return;
      if (e.code === "Space") e.preventDefault();
      // Edge-triggered toggle (ignore auto-repeat while held).
      if (e.code === "KeyF" && !e.repeat) this.flying = !this.flying;
      this.keys.add(e.code);
    });
    window.addEventListener("keyup", (e) => this.keys.delete(e.code));

    canvas.addEventListener("click", () => canvas.requestPointerLock());
    window.addEventListener("mousemove", (e) => {
      if (document.pointerLockElement !== canvas) return;
      this.yaw -= e.movementX * 0.0022;
      this.pitch = THREE.MathUtils.clamp(this.pitch - e.movementY * 0.0022, -1.52, 1.52);
    });
  }

  /** Enable/disable movement input (the control panel grabs it while open). */
  setInputEnabled(enabled: boolean): void {
    this.inputEnabled = enabled;
    if (!enabled) this.keys.clear();
  }

  /** Jump to a world position (map click). Keeps yaw/pitch, resets fall. */
  teleport(target: THREE.Vector3): void {
    this.position.copy(target);
    this.vy = 0;
    const p = { x: target.x, y: target.y, z: target.z };
    // Move the body NOW: setTranslation sets the current translation, so the
    // next step() reads the teleported position as its base. Queuing only the
    // *next* kinematic target (as before) was clobbered every frame, because
    // step() bases its move on body.translation(), which is still the old spot
    // until a physics step runs — so the teleport never took effect.
    this.body.setTranslation(p, true);
    this.body.setNextKinematicTranslation(p);
  }

  /** Fixed-timestep physics update; call from the accumulator loop. */
  step(dt: number): void {
    if (this.flying) {
      this.flyStep(dt);
      return;
    }
    // Move intent in camera-yaw space.
    let mx = 0;
    let mz = 0;
    if (this.keys.has("KeyW") || this.keys.has("ArrowUp")) mz -= 1;
    if (this.keys.has("KeyS") || this.keys.has("ArrowDown")) mz += 1;
    if (this.keys.has("KeyA") || this.keys.has("ArrowLeft")) mx -= 1;
    if (this.keys.has("KeyD") || this.keys.has("ArrowRight")) mx += 1;
    const len = Math.hypot(mx, mz);
    const speed = this.keys.has("ShiftLeft") || this.keys.has("ShiftRight") ? RUN_SPEED : WALK_SPEED;
    let dx = 0;
    let dz = 0;
    if (len > 0) {
      const sin = Math.sin(this.yaw);
      const cos = Math.cos(this.yaw);
      // Rotate input into world space with R_y(yaw) — the same rotation the
      // camera uses, so forward (-z input) always matches the view direction:
      // x' = x*cos + z*sin, z' = -x*sin + z*cos.
      dx = ((mx * cos + mz * sin) / len) * speed * dt;
      dz = ((-mx * sin + mz * cos) / len) * speed * dt;
    }

    const grounded = this.controller.computedGrounded();
    if (grounded) {
      this.vy = this.keys.has("Space") ? JUMP_SPEED : Math.max(this.vy, -0.5);
    }
    this.vy -= GRAVITY * dt;
    this.vy = Math.max(this.vy, -30); // terminal velocity clamp

    this.controller.computeColliderMovement(this.collider, { x: dx, y: this.vy * dt, z: dz });
    const corrected = this.controller.computedMovement();
    // True ceiling hit only: upward motion got clipped. (Testing any |delta|
    // would eat the jump on every wall/eave slide contact.)
    if (this.vy > 0 && corrected.y < this.vy * dt - 1e-6) {
      this.vy = 0;
    }

    const t = this.body.translation();
    this.body.setNextKinematicTranslation({ x: t.x + corrected.x, y: t.y + corrected.y, z: t.z + corrected.z });
    this.physics.step();

    const nt = this.body.translation();
    this.position.set(nt.x, nt.y, nt.z);
  }

  /**
   * Free-fly: move along the full look direction (W/S), strafe (A/D), and
   * vertical (Space up / Ctrl down), Shift to go fast. No gravity or
   * collision — fly through anything. The kinematic body is dragged along so
   * dropping back to walk mode resumes from wherever you stopped.
   */
  private flyStep(dt: number): void {
    let fwd = 0;
    let strafe = 0;
    let vert = 0;
    if (this.keys.has("KeyW") || this.keys.has("ArrowUp")) fwd += 1;
    if (this.keys.has("KeyS") || this.keys.has("ArrowDown")) fwd -= 1;
    if (this.keys.has("KeyD") || this.keys.has("ArrowRight")) strafe += 1;
    if (this.keys.has("KeyA") || this.keys.has("ArrowLeft")) strafe -= 1;
    if (this.keys.has("Space")) vert += 1;
    if (this.keys.has("ControlLeft") || this.keys.has("ControlRight")) vert -= 1;

    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const sy = Math.sin(this.yaw);
    const cy = Math.cos(this.yaw);
    // Camera forward (-Z at yaw=pitch=0) and horizontal right vectors.
    let vx = -sy * cp * fwd + cy * strafe;
    let vy = sp * fwd + vert;
    let vz = -cy * cp * fwd - sy * strafe;
    const len = Math.hypot(vx, vy, vz);
    if (len > 0) {
      const speed = (this.keys.has("ShiftLeft") || this.keys.has("ShiftRight") ? FLY_FAST : FLY_SPEED) * dt;
      this.position.x += (vx / len) * speed;
      this.position.y += (vy / len) * speed;
      this.position.z += (vz / len) * speed;
    }
    this.vy = 0; // no momentum carried into walk mode

    this.body.setNextKinematicTranslation({ x: this.position.x, y: this.position.y, z: this.position.z });
    this.physics.step();
  }

  /** Per-frame camera sync (cheap; physics may run at a different rate). */
  syncCamera(): void {
    this.camera.position.set(this.position.x, this.position.y + EYE_HEIGHT, this.position.z);
    this.camera.rotation.set(this.pitch, this.yaw, 0, "YXZ");
  }
}

/** Build all static colliders: terrain + buildings (trimesh), trees (cylinders). */
export function buildStaticColliders(
  physics: RAPIER.World,
  terrain: { vertices: Float32Array; indices: Uint32Array },
  buildings: { vertices: Float32Array; indices: Uint32Array },
  treeColliders: number[],
): void {
  physics.createCollider(RAPIER.ColliderDesc.trimesh(terrain.vertices, terrain.indices));
  if (buildings.indices.length > 0) {
    physics.createCollider(RAPIER.ColliderDesc.trimesh(buildings.vertices, buildings.indices));
  }
  // [x, y, z, radius, height] stride of 5.
  for (let i = 0; i < treeColliders.length; i += 5) {
    physics.createCollider(
      RAPIER.ColliderDesc.cylinder(treeColliders[i + 4] / 2, treeColliders[i + 3]).setTranslation(
        treeColliders[i],
        treeColliders[i + 1] + treeColliders[i + 4] / 2,
        treeColliders[i + 2],
      ),
    );
  }
}
