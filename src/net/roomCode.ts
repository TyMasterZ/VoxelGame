/** Codes de salle courts et lisibles (sans 0/O/1/I), convertis en identifiants PeerJS. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 6;
export const ROOM_PREFIX = "agaf-";

/** Octets aléatoires cryptographiques (le code de salle est la seule barrière d'accès à une partie). */
const secureRandom = (): number => {
  const b = new Uint32Array(1);
  crypto.getRandomValues(b);
  return b[0]! / 2 ** 32;
};

export function generateCode(random: () => number = secureRandom): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[Math.floor(random() * ALPHABET.length)];
  return code;
}

/** Normalise une saisie utilisateur ; null si ce n'est pas un code valide. */
export function normalizeCode(input: string): string | null {
  const code = input.replace(/[\s-]/g, "").toUpperCase();
  return new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`).test(code) ? code : null;
}

/** Identifiant PeerJS de la salle (minuscules : ids de pair sensibles à la casse côté serveur). */
export function peerIdFor(code: string): string {
  return ROOM_PREFIX + code.toLowerCase();
}
