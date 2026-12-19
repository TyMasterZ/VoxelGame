#!/bin/sh
# Routeur entre les sous-réseaux ; ip_forward est activé par le compose (sysctls).
# Latence/perte par interface de sortie : chaque trajet traverse le routeur une fois.
for dev in $(ls /sys/class/net | grep '^eth'); do
  if tc qdisc add dev "$dev" root netem delay "${DELAY_MS:-0}ms" loss "${LOSS_PCT:-0}%" 2>/dev/null; then
    echo "netem sur $dev : ${DELAY_MS}ms, perte ${LOSS_PCT}%"
  else
    echo "AVERTISSEMENT : netem indisponible sur $dev (pas de latence simulée)"
  fi
done
echo "routeur prêt"
exec tail -f /dev/null
