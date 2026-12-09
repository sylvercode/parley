# Déployer Parley sur Azure + Microsoft Foundry (au plus bas coût)

Architecture minimale :

- **Une petite VM Linux** qui fait tourner uniquement le conteneur du bot (sans le sidecar Whisper local).
- **Une ressource Azure OpenAI (Foundry)** pour la transcription (STT) et le résumé, facturée à l'usage.

> Les prix ci-dessous sont des ordres de grandeur, à vérifier sur la [calculatrice Azure](https://azure.microsoft.com/pricing/calculator/). Ils varient selon la région et évoluent.

## Estimation des coûts

| Poste | Choix économique | Coût approximatif |
|---|---|---|
| VM (bot toujours connecté) | `Standard_B2ats_v2` (2 vCPU, 1 Go) | ~7–9 $/mois |
| Disque | Standard SSD 30 Go | ~2–3 $/mois |
| IP publique | Standard statique (ou aucune, voir plus bas) | ~3–4 $/mois |
| Transcription | `gpt-4o-mini-transcribe` | ~0,003 $/min audio |
| Résumé | `gpt-4o-mini` | quelques centimes par réunion |

Le bot reste connecté à Discord en permanence : une VM (ou un conteneur toujours actif) est nécessaire. Le « scale to zero » ne convient pas.

La transcription est facturée **par piste** : une réunion d'1 h à 4 personnes représente environ 4 h d'audio, mais le silence est généralement court. Compte plutôt ~0,50–0,75 $ par heure de réunion à 4.

## 1. Prérequis

- Un abonnement Azure et [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) (`az login`).
- Une application Discord (portail développeur) avec son **token** et son **client ID**. Le bot a besoin des permissions Voir les salons, Se connecter, Parler et Envoyer des messages. Pour inviter le bot, utilise la procédure du README de Parley.

## 2. Créer la ressource Azure OpenAI et les déploiements

```bash
RG=parley-rg
LOC=eastus2          # vérifie la disponibilité des modèles dans ta région
AOAI=parley-aoai-$RANDOM

az group create -n $RG -l $LOC

az cognitiveservices account create \
  -n $AOAI -g $RG -l $LOC \
  --kind OpenAI --sku S0 --custom-domain $AOAI

# Liste des modèles disponibles dans la région, avec leurs versions
az cognitiveservices model list -l $LOC --query "[?model.name=='gpt-4o-mini-transcribe' || model.name=='gpt-4o-mini' || model.name=='whisper'].{n:model.name,v:model.version}" -o table
```

Crée les déploiements en **donnant aux déploiements le même nom que le modèle**. Parley propose ces noms dans son menu, et l'endpoint v1 utilise le nom du déploiement comme nom de modèle.

```bash
az cognitiveservices account deployment create -n $AOAI -g $RG \
  --deployment-name gpt-4o-mini-transcribe \
  --model-name gpt-4o-mini-transcribe --model-version "<version>" --model-format OpenAI \
  --sku-name GlobalStandard --sku-capacity 1

az cognitiveservices account deployment create -n $AOAI -g $RG \
  --deployment-name gpt-4o-mini \
  --model-name gpt-4o-mini --model-version "<version>" --model-format OpenAI \
  --sku-name GlobalStandard --sku-capacity 10
```

- `GlobalStandard` = paiement à l'usage, sans engagement. Garde une capacité faible : cela plafonne le débit, donc aussi la dépense.
- `whisper-1` est la seule option qui renvoie des **timestamps par mot** (meilleur ordre des interventions). Les modèles `gpt-4o-*-transcribe` renvoient uniquement du texte, et Parley se rabat sur la durée audio. Whisper n'est disponible que dans certaines régions.

Récupère l'endpoint et la clé :

```bash
az cognitiveservices account show -n $AOAI -g $RG --query properties.endpoint -o tsv
az cognitiveservices account keys list -n $AOAI -g $RG --query key1 -o tsv
```

### Limiter les dépenses

- Dans le portail Azure : **Cost Management → Budgets**, crée un budget mensuel avec alerte (par exemple 10 $).
- Garde les capacités de déploiement basses (étape précédente).

## 3. Créer la VM

```bash
az vm create -g $RG -n parley-vm \
  --image Ubuntu2404 --size Standard_B2ats_v2 \
  --admin-username azureuser --generate-ssh-keys \
  --public-ip-sku Standard --os-disk-size-gb 30 --storage-sku StandardSSD_LRS

# Le bot n'a besoin d'aucun port entrant (il se connecte à Discord en sortie).
# Par défaut, seul SSH (22) est ouvert : restreins-le à ton IP.
az network nsg rule update -g $RG --nsg-name parley-vmNSG -n default-allow-ssh \
  --source-address-prefixes "$(curl -s ifconfig.me)/32"

```

Si tu n'utilises pas le bot pendant un moment, `az vm deallocate -g $RG -n parley-vm` arrête la facturation de la VM (le disque reste facturé).

## 4. Installer Docker et Parley sur la VM

```bash
ssh azureuser@<IP_PUBLIQUE>

# 1 Go de RAM est juste pour construire l'image : ajoute du swap.
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker azureuser && newgrp docker

git clone -b azure-foundry-support https://github.com/sylvercode/parley.git
cd parley
docker build -t parley .
```

Crée `~/parley.env` (permissions `600`) :

```ini
DISCORD_TOKEN=...
DISCORD_CLIENT_ID=...

# Azure OpenAI / Foundry via l'endpoint v1 (aucune autre variable nécessaire)
OPENAI_BASE_URL=https://<ressource>.openai.azure.com/openai/v1
OPENAI_API_KEY=<clé>
```

```bash
chmod 600 ~/parley.env
docker volume create parley-data
docker run -d --name parley --restart unless-stopped \
  --env-file ~/parley.env \
  -v parley-data:/data \
  -p 127.0.0.1:3000:3000 \
  -e WEB_UI_HOST=0.0.0.0 \
  parley
docker logs -f parley
```

On lance `docker run` seul, sans `docker compose` : le sidecar Whisper local (CPU/mémoire élevés) est inutile avec la transcription cloud.

### Variante : endpoint Azure « classique »

Si tu préfères l'endpoint par déploiement :

```ini
OPENAI_BASE_URL=https://<ressource>.openai.azure.com/openai/deployments/<déploiement>
OPENAI_AUTH_HEADER=api-key
OPENAI_API_VERSION=2024-10-21
```

L'URL ne contient qu'un déploiement : transcription et résumé ne peuvent alors pas utiliser des modèles différents. Préfère l'endpoint v1.

## 5. Configurer Parley

Dans Discord, sur ton serveur :

```text
/setup stt_provider:openai stt_model:gpt-4o-mini-transcribe
/setup provider:openai model:gpt-4o-mini
/setup language:French summary_language:French
/setup notes_channel:#ton-canal
```

Le menu `stt_model` est une liste fixe : c'est pourquoi les déploiements portent le nom du modèle. Pour le prompt de résumé personnalisé (contexte, jargon, consignes), utilise les paramètres du tableau de bord (section 6) ; conserve le format JSON du prompt par défaut.

Utilisation : `/join` dans un salon vocal, puis `/leave` pour arrêter, transcrire et publier les notes. `/summary` et `/post` réaffichent les notes.

## 6. Accéder au tableau de bord web

Le tableau de bord n'est pas exposé sur Internet. Passe par un tunnel SSH :

```bash
ssh -L 3000:127.0.0.1:3000 azureuser@<IP_PUBLIQUE>
# puis ouvre http://localhost:3000
```

Au premier lancement, crée le compte administrateur.

## 7. Maintenance

- **Mise à jour** : `cd ~/parley && git pull && docker build -t parley . && docker rm -f parley` puis relance la commande `docker run`.
- **Sauvegarde** : le volume `parley-data` contient la base SQLite et l'audio des réunions. Un snapshot du disque suffit.
- **Mises à jour système** : `sudo apt update && sudo apt upgrade` régulièrement.
- **Tout supprimer** : `az group delete -n parley-rg`.

## Alternatives

- **Azure Container Apps** : plus simple à exploiter, mais le bot doit rester actif en permanence (réplica minimum = 1) et SQLite s'accommode mal d'Azure Files (verrouillage SMB). Le coût n'est pas plus bas que la VM.
- **Tout en local** : avec le sidecar faster-whisper, la transcription est gratuite, mais il faut une machine plus puissante (idéalement avec GPU).
- **Crédit gratuit** : un nouveau compte Azure inclut un crédit d'essai et quelques services gratuits pendant 12 mois (dont une VM B1s). Vérifie les conditions actuelles.

## Confidentialité

Informe les participants de l'enregistrement. L'audio est envoyé à ta ressource Azure OpenAI : choisis la région en fonction de tes contraintes de résidence des données (par exemple une région Data Zone UE avec un déploiement `DataZoneStandard`).
