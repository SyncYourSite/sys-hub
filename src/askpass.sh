#!/bin/sh
# Mot de passe (ou phrase de passe d'une clé) donné dans la page pour installer une machine: ssh le demande ici
# (SSH_ASKPASS). Il vient de l'environnement du seul processus ssh lancé par le hub, jamais d'un fichier.
printf '%s\n' "${SYSHUB_ASKPASS:-}"
