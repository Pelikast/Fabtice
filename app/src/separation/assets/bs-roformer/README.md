# Graphes de BS-RoFormer SW, par étapes

Six graphes ONNX **sans aucun poids**, pour calculer BS-RoFormer SW morceau par morceau sur le
processeur : découpe en bandes (`split`), bloc le long du temps (`time`, 12 fois), bloc le long des
bandes (`band`, 12 fois), normalisation (`norm`), masque d'un instrument (`mask`, 6 fois),
assemblage (`join`). Ils lisent des **tranches** du fichier téléchargé par l'utilisateur depuis sa
page publique (`separation/models.json`), jamais redistribué par l'app.

- Fabriqués par `web/spikes/separation/par-etapes/build_graphs.py`, à partir du fichier
  `bs_roformer_sw_6stem_fp16.onnx` (SHA-256 dans `bsr-manifest.json`).
- `bsr-manifest.json` : pour chaque graphe, sa taille, son SHA-256 (vérifié avant usage) et, pour
  chaque passage, les tranches du fichier qui sont ses poids `w0`, `w1`…
- Pourquoi : d'un seul bloc, ONNX Runtime réserve 4,0 Go pour ce modèle ; par étapes, 0,45 à
  0,8 Go, pour la même durée. Écart avec le calcul d'un bloc : −109 dB (inaudible).
- À revérifier (dans `app/`) : `FABTICE_BSR=<fichier du modèle> npx vitest run src/separation/engine/staged.real.test.ts`
  compare les deux calculs et mesure la mémoire.
