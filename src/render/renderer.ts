import * as THREE from "three";
import { skyAt } from "../world/daycycle";

export interface GameRenderer {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  render(): void;
  /** Ciel, brouillard et lumières pour une phase du jour (0 = minuit, 0,5 = midi). */
  setTimeOfDay(phase: number): void;
}

export function createRenderer(parent: HTMLElement): GameRenderer {
  // Réglages de diagnostic par l'URL : ?aa=0 (sans anticrénelage), ?pr=1 (résolution de rendu, 0,5 à 2).
  const q = new URLSearchParams(location.search);
  const pr = Number(q.get("pr"));
  const renderer = new THREE.WebGLRenderer({ antialias: q.get("aa") !== "0" });
  renderer.setPixelRatio(pr >= 0.5 && pr <= 2 ? pr : Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  parent.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x87ceeb);
  scene.fog = new THREE.Fog(0x87ceeb, 40, 120);

  const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 300);

  const hemi = new THREE.HemisphereLight(0xffffff, 0x556655, 1.6);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xffffff, 1.2);
  sun.position.set(50, 100, 30);
  scene.add(sun);
  // Soleil et lune : deux carrés qui suivent la caméra (ils paraissent à l'infini), sans brouillard.
  const SKY_DISTANCE = 200;
  const discMaterial = (color: number) =>
    new THREE.MeshBasicMaterial({ color, fog: false, depthWrite: false, toneMapped: false });
  const sunDisc = new THREE.Mesh(new THREE.PlaneGeometry(44, 44), discMaterial(0xfff2b0));
  const moonDisc = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), discMaterial(0xdfe8ff));
  sunDisc.renderOrder = moonDisc.renderOrder = -1;
  scene.add(sunDisc, moonDisc);
  const sunDir = new THREE.Vector3(1, 0, 0);
  // Comme dans Minecraft, le carré est fixé dans le ciel : sa face regarde le joueur et ses côtés suivent
  // l'axe de la trajectoire, indépendamment de l'orientation de la caméra.
  const sunTangent = new THREE.Vector3(0, 1, 0);
  const basisX = new THREE.Vector3();
  const basisY = new THREE.Vector3();
  const basisZ = new THREE.Vector3();
  const basis = new THREE.Matrix4();
  const placeDisc = (disc: THREE.Mesh, dir: THREE.Vector3) => {
    disc.position.copy(camera.position).addScaledVector(dir, SKY_DISTANCE);
    basisZ.copy(dir).negate(); // la face avant (+Z) regarde le joueur
    basisY.copy(sunTangent).addScaledVector(basisZ, -sunTangent.dot(basisZ)).normalize();
    basisX.crossVectors(basisY, basisZ);
    disc.quaternion.setFromRotationMatrix(basis.makeBasis(basisX, basisY, basisZ));
  };
  const moonDir = new THREE.Vector3();
  const placeDiscs = () => {
    placeDisc(sunDisc, sunDir);
    placeDisc(moonDisc, moonDir.copy(sunDir).negate());
  };
  const sky = new THREE.Color();
  let lastPhase = -1;
  const setTimeOfDay = (phase: number) => {
    const s = skyAt(phase);
    // Les astres suivent la phase à chaque image (mouvement continu) ; seules les couleurs et lumières sont espacées.
    sunDir.set(Math.cos(s.angle), Math.sin(s.angle), 0).normalize();
    sunTangent.set(-Math.sin(s.angle), Math.cos(s.angle), 0);
    sunDisc.visible = sunDir.y > -0.02;
    moonDisc.visible = sunDir.y < 0.02;
    if (Math.abs(phase - lastPhase) < 0.0005) return; // invisible : évite de retoucher la scène à chaque image
    lastPhase = phase;
    sky.setHex(s.color);
    (scene.background as THREE.Color).copy(sky);
    scene.fog!.color.copy(sky);
    hemi.intensity = s.ambient;
    sun.intensity = s.sun;
    // Le soleil décrit un arc est-ouest ; sous l'horizon, la lumière reste au-dessus (clair de lune).
    sun.position.set(Math.cos(s.angle) * 100, Math.max(20, Math.abs(s.height) * 100), 30);
  };

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  return { scene, camera, renderer, render: () => {
      placeDiscs();
      renderer.render(scene, camera);
    },
    setTimeOfDay };
}
