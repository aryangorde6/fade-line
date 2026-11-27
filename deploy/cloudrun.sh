#!/usr/bin/env bash
# Deploys the backend (MODE=web) to Cloud Run. Needs gcloud signed in with a
# project set, and INGEST_TOKEN in the environment or in .env (first run only:
# it is stored in Secret Manager, never in the service's plain env vars).
# Usage: deploy/cloudrun.sh [service-name]
set -euo pipefail
cd "$(dirname "$0")/.."

GCLOUD="${GCLOUD:-gcloud}"
SERVICE="${1:-fade-line}"
REGION="${REGION:-asia-south1}"
PROJECT="$($GCLOUD config get-value project 2>/dev/null)"
SA="${SERVICE}-web@${PROJECT}.iam.gserviceaccount.com"
SECRET="${SERVICE}-ingest-token"

$GCLOUD services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com --project "$PROJECT"

# A runtime identity with no project roles: the backend calls no Google APIs.
if ! $GCLOUD iam service-accounts describe "$SA" --project "$PROJECT" >/dev/null 2>&1; then
  $GCLOUD iam service-accounts create "${SERVICE}-web" --display-name "${SERVICE} backend" --project "$PROJECT"
fi

if ! $GCLOUD secrets describe "$SECRET" --project "$PROJECT" >/dev/null 2>&1; then
  if [ -z "${INGEST_TOKEN:-}" ] && [ -f .env ]; then
    INGEST_TOKEN="$(grep -E '^INGEST_TOKEN=' .env | cut -d= -f2-)"
  fi
  [ "${#INGEST_TOKEN}" -ge 32 ] || { echo "INGEST_TOKEN (32+ chars) is needed for the first deploy" >&2; exit 1; }
  printf %s "$INGEST_TOKEN" | $GCLOUD secrets create "$SECRET" --data-file=- --project "$PROJECT"
fi
$GCLOUD secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" \
  --member "serviceAccount:${SA}" --role roles/secretmanager.secretAccessor --condition None --quiet >/dev/null

# One instance (state is in memory); long requests for the SSE streams.
$GCLOUD run deploy "$SERVICE" --source . --region "$REGION" --project "$PROJECT" \
  --service-account "$SA" --allow-unauthenticated \
  --min-instances 0 --max-instances 1 --concurrency 250 --timeout 3600 --memory 256Mi \
  --set-env-vars MODE=web --set-secrets "INGEST_TOKEN=${SECRET}:latest" --quiet

$GCLOUD run services describe "$SERVICE" --region "$REGION" --project "$PROJECT" --format 'value(status.url)'
