#!/usr/bin/env bash
# One-time AWS setup for 3x Hunter. Safe to re-run. Uses whatever AWS login the CLI has (aws configure sso).
#   BUDGET_EMAIL=you@3xhunter.com BUDGET_USD=50 scripts/aws/setup.sh
# Creates: a monthly budget alarm, the private S3 backup bucket, a GitHub OIDC role that can only upload backups,
# and a Vercel OIDC role that can only call Claude on Bedrock. No long-lived AWS keys anywhere.
set -euo pipefail

REGION=us-east-1
REPO=yashgaddam05-lang/stockanalyzer
VERCEL_TEAM=bolot1
VERCEL_PROJECT=stockanalyzer
: "${BUDGET_EMAIL:?set BUDGET_EMAIL}"
BUDGET_USD=${BUDGET_USD:-50}

ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET="3xhunter-db-backups-$ACCOUNT"
echo "AWS account $ACCOUNT, region $REGION"

# 1. Budget alarm: email at 80% of the cap (forecast) and 100% (actual).
if ! aws budgets describe-budget --account-id "$ACCOUNT" --budget-name 3xhunter-monthly >/dev/null 2>&1; then
  aws budgets create-budget --account-id "$ACCOUNT" \
    --budget "{\"BudgetName\":\"3xhunter-monthly\",\"BudgetLimit\":{\"Amount\":\"$BUDGET_USD\",\"Unit\":\"USD\"},\"TimeUnit\":\"MONTHLY\",\"BudgetType\":\"COST\"}" \
    --notifications-with-subscribers \
    "[{\"Notification\":{\"NotificationType\":\"FORECASTED\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":80,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$BUDGET_EMAIL\"}]},
      {\"Notification\":{\"NotificationType\":\"ACTUAL\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":100,\"ThresholdType\":\"PERCENTAGE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$BUDGET_EMAIL\"}]}]"
  echo "budget: \$$BUDGET_USD/month alarm created"
else
  echo "budget: already exists"
fi

# 2. Private, encrypted, versioned backup bucket with automatic cleanup.
if ! aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" >/dev/null
fi
aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"},"BucketKeyEnabled":true}]}'
aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration '{
  "Rules":[
    {"ID":"daily-35d","Status":"Enabled","Filter":{"Prefix":"daily/"},"Expiration":{"Days":35},"NoncurrentVersionExpiration":{"NoncurrentDays":7}},
    {"ID":"monthly-13mo","Status":"Enabled","Filter":{"Prefix":"monthly/"},
     "Transitions":[{"Days":30,"StorageClass":"GLACIER_IR"}],"Expiration":{"Days":400},"NoncurrentVersionExpiration":{"NoncurrentDays":7}}
  ]}'
echo "bucket: s3://$BUCKET ready (private, encrypted, versioned; daily kept 35 days, monthly 13 months)"

ensure_oidc_provider() { # url audience
  local host=${1#https://}
  local arn="arn:aws:iam::$ACCOUNT:oidc-provider/$host"
  if ! aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$arn" >/dev/null 2>&1; then
    aws iam create-open-id-connect-provider --url "$1" --client-id-list "$2" >/dev/null
  fi
  echo "$arn"
}

ensure_role() { # name trust-json policy-json
  if ! aws iam get-role --role-name "$1" >/dev/null 2>&1; then
    aws iam create-role --role-name "$1" --assume-role-policy-document "$2" --max-session-duration 3600 >/dev/null
  else
    aws iam update-assume-role-policy --role-name "$1" --policy-document "$2"
  fi
  aws iam put-role-policy --role-name "$1" --policy-name "$1-access" --policy-document "$3"
  aws iam get-role --role-name "$1" --query Role.Arn --output text
}

# 3. GitHub Actions -> AWS, only for this repo's main branch, only allowed to upload backups.
GH_PROVIDER=$(ensure_oidc_provider https://token.actions.githubusercontent.com sts.amazonaws.com)
BACKUP_ROLE=$(ensure_role 3xhunter-db-backup "{
  \"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Federated\":\"$GH_PROVIDER\"},
  \"Action\":\"sts:AssumeRoleWithWebIdentity\",\"Condition\":{
    \"StringEquals\":{\"token.actions.githubusercontent.com:aud\":\"sts.amazonaws.com\",
                      \"token.actions.githubusercontent.com:sub\":\"repo:$REPO:ref:refs/heads/main\"}}}]}" "{
  \"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"s3:PutObject\"],\"Resource\":\"arn:aws:s3:::$BUCKET/*\"}]}")
echo "backup role: $BACKUP_ROLE"

# 4. Vercel production functions -> AWS, only allowed to call Claude on Bedrock (bedrock-mantle).
V_PROVIDER=$(ensure_oidc_provider "https://oidc.vercel.com/$VERCEL_TEAM" "https://vercel.com/$VERCEL_TEAM")
BEDROCK_ROLE=$(ensure_role 3xhunter-bedrock "{
  \"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Federated\":\"$V_PROVIDER\"},
  \"Action\":\"sts:AssumeRoleWithWebIdentity\",\"Condition\":{
    \"StringEquals\":{\"oidc.vercel.com/$VERCEL_TEAM:aud\":\"https://vercel.com/$VERCEL_TEAM\",
                      \"oidc.vercel.com/$VERCEL_TEAM:sub\":\"owner:$VERCEL_TEAM:project:$VERCEL_PROJECT:environment:production\"}}}]}" "{
  \"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"bedrock-mantle:CreateInference\"],\"Resource\":\"*\"}]}")
echo "bedrock role: $BEDROCK_ROLE"

echo
echo "AWS_BACKUP_BUCKET=$BUCKET"
echo "AWS_BACKUP_ROLE_ARN=$BACKUP_ROLE"
echo "BEDROCK_ROLE_ARN=$BEDROCK_ROLE"
