# Sowel Recipe — Illumination saisonnière

Pour un sapin de Noël ou une guirlande, pendant la saison choisie (premier et dernier jour compris) :

- **Durée maximale** — allumée par n'importe quel moyen (bouton de la prise, Sowel, appli des
  voyageurs), la lumière s'éteint au bout de la durée choisie. Un nouvel ordre « allumer » ne
  prolonge pas le décompte, un redémarrage de Sowel non plus. Une extinction ratée est refaite
  chaque minute jusqu'à ce que la lumière soit éteinte.
- **Soir d'arrivée** — à l'heure choisie, si l'équipement « Séjours » (plugin guestFlow) annonce une
  arrivée le jour même, la lumière s'allume. Rattrapé pendant 30 minutes si Sowel était arrêté à
  l'heure dite ; jamais deux fois le même jour. Si elle est déjà allumée, rien ne change.
- **Chaque soir du séjour** (option) — même allumage à la même heure chaque soir où « Séjours » annonce
  le logement occupé. Rien le soir du départ.
- **Présence** (option) — éteinte quand le détecteur n'a vu personne pendant le délai choisi, rallumée
  au retour tant que la durée maximale, comptée du premier allumage, n'est pas écoulée. Éteinte à la
  main, elle n'est pas rallumée.
- **Fin de saison** — la lumière est éteinte une fois, puis la recette n'agit plus.

Le décompte est tenu par Sowel : si Sowel est arrêté, la prise reste dans son état jusqu'à son retour.
