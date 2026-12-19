import * as THREE from "three";
import { startLoop } from "./core/loop";
import { createRenderer } from "./render/renderer";

const game = createRenderer(document.body);

// Cube de test (jalon 1) : sera remplacé par les chunks au jalon 2.
const cube = new THREE.Mesh(
  new THREE.BoxGeometry(1, 1, 1),
  new THREE.MeshLambertMaterial({ color: 0x4caf50 }),
);
game.scene.add(cube);
game.camera.position.set(2, 2, 3);
game.camera.lookAt(0, 0, 0);

startLoop((dt) => {
  cube.rotation.y += dt;
  game.render();
});
