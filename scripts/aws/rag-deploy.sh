#!/usr/bin/env bash
# RAG on AWS: deploys infra/rag.yaml (S3 corpus + S3 Vectors index + Bedrock Knowledge Base + data source + site-role
# policy), then points the live site at it (Vercel env) and kicks off the first sync. Safe to re-run.
#   scripts/aws/rag-deploy.sh            deploy + env
#   SYNC=1 scripts/aws/rag-deploy.sh     ...and run the Supabase -> S3 -> Bedrock sync through prod (needs CRON_SECRET)
set -euo pipefail
cd "$(dirname "$0")/../.."

REGION=${REGION:-us-east-1}
STACK=hunter3x-rag
VERCEL_SCOPE=bolot1
SITE=${SITE:-https://3xhunter.com}

aws cloudformation deploy --region "$REGION" --stack-name "$STACK" --template-file infra/rag.yaml \
  --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset

out() { aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
KB=$(out KnowledgeBaseId); DS=$(out DataSourceId); BUCKET=$(out CorpusBucket)
echo "knowledge base $KB, data source $DS, bucket $BUCKET"

setenv() { # name value -> Vercel production env (replaced if present)
  vercel env rm "$1" production --scope "$VERCEL_SCOPE" --yes >/dev/null 2>&1 || true
  printf '%s' "$2" | vercel env add "$1" production --scope "$VERCEL_SCOPE" >/dev/null
  echo "vercel env $1 set"
}
setenv RAG_AWS_KB_ID "$KB"
setenv RAG_AWS_DS_ID "$DS"
setenv RAG_AWS_BUCKET "$BUCKET"
setenv RAG_AWS_REGION "$REGION"

if [ "${SYNC:-}" = 1 ]; then
  : "${CRON_SECRET:?set CRON_SECRET to run the first sync}"
  for i in 1 2 3 4 5 6; do
    r=$(curl -fsS -H "Authorization: Bearer $CRON_SECRET" "$SITE/api/cron?job=rag-aws")
    echo "$r"
    echo "$r" | grep -q '"remainingDocs":0' && break
  done
fi
echo "done. Status: POST /api/rag {action:'aws_status'}"
