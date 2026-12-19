// Mod exemple : montre l'API de script (voir src/modding/api.ts).
export default function init(api) {
  // Un bloc déclaré par script (en plus de ceux de blocks.json).
  api.registerBlock({ name: "or", texture: "or", top: "#e6c619", side: "#c9a60f" });

  // Événement : compte les rubis cassés et l'affiche dans le HUD.
  let rubis = 0;
  api.on("blockBroken", (e) => {
    if (e.block === "exemple:rubis") {
      rubis++;
      api.ui.setHud("rubis", `Rubis cassés : ${rubis}`);
    }
  });

  // Commande : /tour [hauteur] — modifie le monde, donc réservée à l'hôte (autoritaire).
  api.addCommand(
    "tour",
    async ({ player, args }) => {
      if (!api.isHost) return;
      const hauteur = Math.min(Math.max(parseInt(args[0] ?? "5", 10) || 5, 1), 20);
      const moi = (await api.players()).find((p) => p.id === player.id);
      if (!moi) return;
      const x = Math.floor(moi.x) + 2;
      const z = Math.floor(moi.z);
      const y0 = Math.floor(moi.y);
      for (let i = 0; i < hauteur; i++) await api.setBlock(x, y0 + i, z, "exemple:or");
      api.say(`${player.name} a bâti une tour de ${hauteur} blocs d'or !`);
    },
    "/tour [hauteur] : bâtit une tour d'or à côté de vous",
  );
}
