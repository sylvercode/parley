# Déployer Parley sur Azure Container Apps + Microsoft Foundry (au plus bas coût)

Architecture :

- **Image Docker** construite par GitHub Actions et publiée sur **GHCR** (`ghcr.io/sylvercode/parley`).
- **Azure Container Apps** (plan Consumption) exécute le conteneur du bot, sans VM à gérer.
- **Azure Files** stocke `/data` (base SQLite + audio des réunions).
- **Azure OpenAI (Foundry)** assure la transcription et le résumé, facturé à l'usage.

> Les prix sont des ordres de grandeur, à vérifier sur la [calculatrice Azure](https://azure.microsoft.com/pricing/calculator/).

## Estimation des coûts

| Poste | Choix économique | Coût approximatif |
|---|---|---|
| Container Apps | 0,25 vCPU / 0,5 Go, 1 réplica permanent | ~3–8 $/mois (une partie couverte par le quota gratuit mensuel) |
| Container Apps, à la demande | même taille, ~20 h/mois | ~0 $ (couvert par le quota gratuit) |
| Azure Files | Standard LRS, 1–5 Go | < 1 $/mois |
| Transcription | `gpt-4o-mini-transcribe` | ~0,003 $/min d'audio |
| Résumé | `gpt-4o-mini` | quelques centimes par réunion |

Pour un bot allumé en permanence, `min-replicas 1` est obligatoire. Pour un usage ponctuel (~20 h/mois), tu peux le passer à 0 entre les réunions : le bot apparaît alors hors ligne dans Discord et le coût de calcul tombe presque à zéro (voir section 9). Dans tous les cas `max-replicas` reste à 1, car deux instances corrompraient la base. La transcription est facturée **par piste** : une heure à 4 personnes coûte environ 0,50–0,75 $.

## 1. Prérequis

- Un abonnement Azure et [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli) (`az login`, puis `az extension add -n containerapp`).
- Une application Discord (token et client ID). Invite le bot avec la procédure du README de Parley.

## 2. Publier l'image sur GHCR

Le fork contient le workflow `.github/workflows/publish-image.yml`. Il construit l'image à chaque push sur `master` ou `azure-foundry-support`, avec le `GITHUB_TOKEN` intégré (aucun secret à configurer).

1. Lance-le (push, ou **Actions → Publish image → Run workflow**).
2. Le package apparaît dans `https://github.com/users/sylvercode/packages/container/package/parley`.
3. **Choisis la visibilité** :
   - *Public* : aucun identifiant à fournir à Azure (le plus simple ; l'image ne contient aucun secret).
   - *Privé* : crée un jeton (PAT classic) avec uniquement `read:packages` et fournis-le à Azure (étape 5).

## 3. Créer la ressource Azure OpenAI et les déploiements

```bash
RG=parley-rg
LOC=eastus2          # vérifie la disponibilité des modèles dans ta région
AOAI=parley-aoai-$RANDOM

az group create -n $RG -l $LOC

az cognitiveservices account create \
  -n $AOAI -g $RG -l $LOC \
  --kind OpenAI --sku S0 --custom-domain $AOAI

# Modèles et versions disponibles dans la région
az cognitiveservices model list -l $LOC \
  --query "[?model.name=='gpt-4o-mini-transcribe' || model.name=='gpt-4o-mini' || model.name=='whisper'].{n:model.name,v:model.version}" -o table
```

Donne aux déploiements **le même nom que le modèle** : le menu `stt_model` de Parley est une liste fixe, et l'endpoint v1 utilise le nom du déploiement comme nom de modèle.

```bash
az cognitiveservices account deployment create -n $AOAI -g $RG \
  --deployment-name gpt-4o-mini-transcribe \
  --model-name gpt-4o-mini-transcribe --model-version "<version>" --model-format OpenAI \
  --sku-name GlobalStandard --sku-capacity 1

az cognitiveservices account deployment create -n $AOAI -g $RG \
  --deployment-name gpt-4o-mini \
  --model-name gpt-4o-mini --model-version "<version>" --model-format OpenAI \
  --sku-name GlobalStandard --sku-capacity 10

AOAI_ENDPOINT=$(az cognitiveservices account show -n $AOAI -g $RG --query properties.endpoint -o tsv)
AOAI_KEY=$(az cognitiveservices account keys list -n $AOAI -g $RG --query key1 -o tsv)
```

- `GlobalStandard` = paiement à l'usage. Une capacité faible plafonne le débit, donc la dépense.
- Seul `whisper-1` renvoie des **timestamps par mot** ; les modèles `gpt-4o-*-transcribe` renvoient uniquement du texte (Parley utilise alors la durée audio). Whisper n'existe que dans certaines régions.
- **Budget** : dans le portail, *Cost Management → Budgets*, crée une alerte mensuelle (par exemple 10 $).

## 4. Créer le stockage Azure Files et l'environnement Container Apps

```bash
SA=parleysa$RANDOM
ENV=parley-env

az storage account create -n $SA -g $RG -l $LOC --sku Standard_LRS --kind StorageV2
SA_KEY=$(az storage account keys list -n $SA -g $RG --query '[0].value' -o tsv)
az storage share-rm create --storage-account $SA -n parley-data --quota 5

az containerapp env create -n $ENV -g $RG -l $LOC

az containerapp env storage set -n $ENV -g $RG \
  --storage-name parleydata --storage-type AzureFile \
  --azure-file-account-name $SA --azure-file-account-key $SA_KEY \
  --azure-file-share-name parley-data --access-mode ReadWrite
```

### Pourquoi `SQLITE_JOURNAL_MODE=DELETE`

SQLite est en mode WAL par défaut, ce qui ne fonctionne pas de façon fiable sur un partage SMB comme Azure Files. Le fork ajoute la variable `SQLITE_JOURNAL_MODE` : on la règle sur `DELETE` ici, et on monte le partage avec l'option `nobrl` (désactive les verrous d'octets SMB, nécessaire pour SQLite).

## 5. Déployer le conteneur

Crée `app.yaml` (remplace les valeurs entre chevrons) :

```yaml
properties:
  environmentId: /subscriptions/<SUB_ID>/resourceGroups/parley-rg/providers/Microsoft.App/managedEnvironments/parley-env
  configuration:
    activeRevisionsMode: Single
    secrets:
      - name: discord-token
        value: "<DISCORD_TOKEN>"
      - name: openai-key
        value: "<AOAI_KEY>"
      # Image GHCR privée uniquement :
      - name: ghcr-pat
        value: "<PAT read:packages>"
    # Image GHCR privée uniquement (supprime ce bloc si le package est public) :
    registries:
      - server: ghcr.io
        username: sylvercode
        passwordSecretRef: ghcr-pat
    ingress:
      external: true
      targetPort: 3000
      transport: auto
      ipSecurityRestrictions:
        - name: moi
          action: Allow
          ipAddressRange: "<TON_IP>/32"
  template:
    containers:
      - name: parley
        image: ghcr.io/sylvercode/parley:azure-foundry-support
        resources:
          cpu: 0.25
          memory: 0.5Gi
        env:
          - name: DISCORD_TOKEN
            secretRef: discord-token
          - name: DISCORD_CLIENT_ID
            value: "<DISCORD_CLIENT_ID>"
          - name: OPENAI_BASE_URL
            value: "<AOAI_ENDPOINT>openai/v1"
          - name: OPENAI_API_KEY
            secretRef: openai-key
          - name: SQLITE_JOURNAL_MODE
            value: DELETE
          - name: WEB_UI_HOST
            value: 0.0.0.0
        volumeMounts:
          - volumeName: data
            mountPath: /data
    scale:
      minReplicas: 0   # 1 = toujours en ligne ; voir la section 9 pour le démarrage à la demande
      maxReplicas: 1
    volumes:
      - name: data
        storageType: AzureFile
        storageName: parleydata
        mountOptions: dir_mode=0777,file_mode=0777,uid=1000,gid=1000,nobrl
```

`<AOAI_ENDPOINT>` se termine déjà par `/` : l'URL finale ressemble à `https://<ressource>.openai.azure.com/openai/v1`.

```bash
az containerapp create -n parley -g $RG --yaml app.yaml
az containerapp logs show -n parley -g $RG --follow
```

Le fichier `app.yaml` contient des secrets : **ne le commite pas** (supprime-le après le déploiement ou garde-le hors du dépôt).

### Variante : endpoint Azure « classique »

```yaml
- name: OPENAI_BASE_URL
  value: "<AOAI_ENDPOINT>openai/deployments/<déploiement>"
- name: OPENAI_AUTH_HEADER
  value: api-key
- name: OPENAI_API_VERSION
  value: "2024-10-21"
```

L'URL ne contient qu'un déploiement (transcription et résumé ne peuvent plus utiliser des modèles différents). Préfère l'endpoint v1.

## 6. Configurer Parley

Dans Discord, sur ton serveur :

```text
/setup stt_provider:openai stt_model:gpt-4o-mini-transcribe
/setup provider:openai model:gpt-4o-mini
/setup language:French summary_language:French
/setup notes_channel:#ton-canal
```

Utilisation : `/join` dans un salon vocal, puis `/leave` pour arrêter, transcrire et publier les notes. `/summary` et `/post` réaffichent les notes.

Le prompt de résumé personnalisé (contexte, jargon, consignes) se règle dans le tableau de bord ; conserve le format JSON du prompt par défaut.

## 7. Tableau de bord web

L'URL se trouve avec :

```bash
az containerapp show -n parley -g $RG --query properties.configuration.ingress.fqdn -o tsv
```

- Le premier visiteur crée le compte administrateur : l'accès est donc restreint à ton IP par `ipSecurityRestrictions` (si ton IP change : `az containerapp ingress access-restriction set -n parley -g $RG --rule-name moi --ip-address <IP>/32 --action Allow`).
- Si tu n'en as pas besoin, désactive l'ingress : `az containerapp ingress disable -n parley -g $RG`.

## 8. Maintenance

- **Mise à jour** : un nouveau push construit une nouvelle image. Pour la déployer : `az containerapp update -n parley -g $RG --image ghcr.io/sylvercode/parley:azure-foundry-support` (utilise un tag `sha-…` pour forcer une nouvelle révision).
- **Sauvegarde** : snapshot du partage Azure Files (`az storage share snapshot` ou *Backup* du portail).
- **Tout supprimer** : `az group delete -n parley-rg`.

## 9. Démarrage à la demande (bot hors ligne entre les réunions)

Comme avec un backend local : bot arrêté = hors ligne dans Discord, bot démarré = en ligne. Avec `minReplicas: 0`, l'app ne tourne pas tant que tu ne la démarres pas. Pour ~20 h/mois, le calcul reste dans le quota gratuit ; il ne reste que le stockage et l'usage Azure OpenAI.

```bash
# start-parley.sh
az containerapp update -n parley -g parley-rg --min-replicas 1 --max-replicas 1

# stop-parley.sh
az containerapp update -n parley -g parley-rg --min-replicas 0 --max-replicas 1
```

- Le bot apparaît en ligne une à deux minutes après le démarrage.
- **Arrête-le seulement après la fin de la transcription et la publication des notes** (après `/leave`). Un arrêt en cours de traitement perd la réunion en cours.
- Après `--min-replicas 0`, Container Apps retire le réplica au bout de quelques minutes d'inactivité, pas instantanément. Pour un arrêt immédiat, désactive la révision :
  `az containerapp revision deactivate -n parley -g parley-rg --revision <nom>` (réactive-la avec `revision activate`). Le nom s'obtient avec `az containerapp revision list -n parley -g parley-rg -o table`.
- Hors ligne, les commandes `/setup`, `/summary` et le tableau de bord sont indisponibles. Une visite du tableau de bord réveille l'app, mais elle se rendort vite et le bot ne se reconnecte pas à Discord de façon durable : utilise le script de démarrage.
- Les données (SQLite et audio) restent sur Azure Files entre les arrêts.

## Limites à connaître

- Azure Files (SMB) est plus lent qu'un disque local : suffisant pour ce bot (écritures peu fréquentes), mais garde une seule instance.
- **App Service for Containers** convient aussi, mais le plan B1 (~13 $/mois) coûte plus cher que Container Apps et n'a pas de quota gratuit.

## Confidentialité

Informe les participants de l'enregistrement. L'audio est envoyé à ta ressource Azure OpenAI : choisis la région selon tes contraintes de résidence des données (par exemple une région UE avec un déploiement `DataZoneStandard`).
