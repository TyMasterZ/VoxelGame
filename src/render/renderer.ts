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
  const sky = new THREE.Color();
  let lastPhase = -1;
  const setTimeOfDay = (phase: number) => {
    if (Math.abs(phase - lastPhase) < 0.0005) return; // invisible : évite de retoucher la scène à chaque image
    lastPhase = phase;
    const s = skyAt(phase);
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

  return { scene, camera, renderer, render: () => renderer.render(scene, camera), setTimeOfDay };
}
