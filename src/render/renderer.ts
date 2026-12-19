import * as THREE from "three";

export interface GameRenderer {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  render(): void;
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

  scene.add(new THREE.HemisphereLight(0xffffff, 0x556655, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.2);
  sun.position.set(50, 100, 30);
  scene.add(sun);

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  return { scene, camera, renderer, render: () => renderer.render(scene, camera) };
}
