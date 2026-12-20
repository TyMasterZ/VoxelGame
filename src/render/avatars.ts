import * as THREE from "three";
import type { RemotePlayer } from "../net/remotePlayers";
import { nearest } from "../world/topology";

interface Avatar {
  group: THREE.Group;
  head: THREE.Group;
  tag: THREE.Sprite;
}

const bodyGeo = new THREE.BoxGeometry(0.6, 1.3, 0.35).translate(0, 0.65, 0);
const headGeo = new THREE.BoxGeometry(0.5, 0.5, 0.5);
const noseGeo = new THREE.BoxGeometry(0.12, 0.12, 0.12).translate(0, -0.04, -0.3);

function nameTag(name: string): THREE.Sprite {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext("2d")!;
  ctx.font = "bold 34px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const w = Math.min(248, ctx.measureText(name).width + 24);
  ctx.fillStyle = "rgba(0,0,0,0.55)";
  ctx.fillRect(128 - w / 2, 8, w, 48);
  ctx.fillStyle = "#fff";
  ctx.fillText(name, 128, 33, 232);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthTest: false, transparent: true }));
  sprite.scale.set(2, 0.5, 1);
  sprite.position.y = 2.25;
  sprite.renderOrder = 10;
  return sprite;
}

/** Affiche les joueurs distants : un corps, une tête orientée (lacet + tangage) et une étiquette de nom. */
export class Avatars {
  private avatars = new Map<number, Avatar>();

  constructor(private scene: THREE.Scene) {}

  /** `ref` : position du joueur local ; sur un tore, chaque avatar est dessiné à la copie la plus proche de lui. */
  update(remotes: ReadonlyMap<number, RemotePlayer>, ref?: { x: number; z: number }, period = 0): void {
    for (const [id, av] of this.avatars) {
      if (!remotes.has(id)) this.remove(id, av);
    }
    for (const [id, r] of remotes) {
      let av = this.avatars.get(id);
      if (!av) this.avatars.set(id, (av = this.create(r)));
      const s = r.shown;
      const x = ref ? ref.x + nearest(s.x - ref.x, period) : s.x;
      const z = ref ? ref.z + nearest(s.z - ref.z, period) : s.z;
      av.group.position.set(x, s.y, z);
      av.group.rotation.y = s.yaw;
      av.head.rotation.x = s.pitch;
    }
  }

  private create(r: RemotePlayer): Avatar {
    const color = new THREE.Color().setHSL(((r.id * 0.37) % 1 + 1) % 1, 0.6, 0.5);
    const mat = new THREE.MeshLambertMaterial({ color });
    const group = new THREE.Group();
    group.add(new THREE.Mesh(bodyGeo, mat));
    const head = new THREE.Group();
    head.position.y = 1.55;
    head.add(new THREE.Mesh(headGeo, mat));
    head.add(new THREE.Mesh(noseGeo, new THREE.MeshLambertMaterial({ color: 0xffffff })));
    group.add(head);
    const tag = nameTag(r.name);
    group.add(tag);
    this.scene.add(group);
    return { group, head, tag };
  }

  private remove(id: number, av: Avatar): void {
    this.scene.remove(av.group);
    (av.group.children[0] as THREE.Mesh).material instanceof THREE.Material && ((av.group.children[0] as THREE.Mesh).material as THREE.Material).dispose();
    av.tag.material.map?.dispose();
    av.tag.material.dispose();
    this.avatars.delete(id);
  }
}
