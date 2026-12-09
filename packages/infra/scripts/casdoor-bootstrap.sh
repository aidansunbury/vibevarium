#!/usr/bin/env bash
# Casdoor bootstrap — idempotent config of a fresh Casdoor for vibevarium.
#
# Configure the organization, GUI client, and app provisioner using a Casdoor
# admin session. The control plane uses DCR for user sign-in clients and the
# organization provisioner for client-credentials applications.
#
# Usage:
#   VIBEVARIUM_DOMAIN=internal.example.com \
#   CASDOOR_ADMIN_PASSWORD=… \        # from AWS SM /vibevarium/prod/CASDOOR_ADMIN_PASSWORD
#   bash scripts/casdoor-bootstrap.sh
#
# Or set CASDOOR_URL, GUI_REDIRECT_BASE, and CONTROL_PLANE_BASE_URL explicitly.
# Idempotent: safe to run repeatedly; each step is a no-op when already done.
set -euo pipefail

DOMAIN="${VIBEVARIUM_DOMAIN:-${TERRARIUM_DOMAIN:-}}"
CASDOOR_URL="${CASDOOR_URL:-${DOMAIN:+https://auth.${DOMAIN}}}"
ORG="${CASDOOR_ORG:-vibevarium}"
GUI_REDIRECT_BASE="${GUI_REDIRECT_BASE:-${DOMAIN:+https://platform.${DOMAIN}}}"
CONTROL_PLANE_BASE_URL="${CONTROL_PLANE_BASE_URL:-${DOMAIN:+https://api.${DOMAIN}}}"
: "${CASDOOR_URL:?Set VIBEVARIUM_DOMAIN or CASDOOR_URL}"
: "${GUI_REDIRECT_BASE:?Set VIBEVARIUM_DOMAIN or GUI_REDIRECT_BASE}"
: "${CONTROL_PLANE_BASE_URL:?Set VIBEVARIUM_DOMAIN or CONTROL_PLANE_BASE_URL}"
: "${CASDOOR_ADMIN_PASSWORD:?Set CASDOOR_ADMIN_PASSWORD (from AWS SM)}"

JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT

echo "=== Casdoor bootstrap: $CASDOOR_URL (org $ORG) ==="

# 1. Admin session
curl -sf -c "$JAR" -X POST "$CASDOOR_URL/api/login" \
  -H "content-type: application/json" \
  -d "{\"application\":\"app-built-in\",\"organization\":\"built-in\",\"username\":\"admin\",\"password\":\"$CASDOOR_ADMIN_PASSWORD\",\"type\":\"login\"}" \
  | python3 -c "import sys,json;d=json.load(sys.stdin);assert d.get('status')=='ok',d;print('  signed in as built-in/admin')"

api() { # api <method> <path> [json-body]
  local method="$1" path="$2" body="${3:-}"
  if [ -n "$body" ]; then
    curl -sf -b "$JAR" -X "$method" "$CASDOOR_URL$path" -H "content-type: application/json" -d "$body"
  else
    curl -sf -b "$JAR" -X "$method" "$CASDOOR_URL$path"
  fi
}

# 2. Org exists?
if api GET "/api/get-organization?id=admin/$ORG" | python3 -c "import sys,json;exit(0 if (json.load(sys.stdin).get('data') or {}).get('name') else 1)" 2>/dev/null; then
  echo "  org '$ORG' exists"
else
  api POST "/api/add-organization" "{\"owner\":\"admin\",\"name\":\"$ORG\",\"displayName\":\"$ORG\",\"websiteUrl\":\"https://$ORG.com\",\"passwordType\":\"plain\",\"countryCodes\":[\"US\"],\"tags\":[],\"initScore\":2000,\"enableSoftDeletion\":false,\"isProfilePublic\":true,\"useEmailAsUsername\":false,\"enableTour\":true,\"mfaRememberInHours\":12,\"mfaProps\":{\"mfaType\":\"\",\"secret\":\"\",\"recoveryCodesEnabled\":false},\"accountItems\":[],\"dcrPolicy\":\"\"}" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);assert d.get('status')=='ok',d;print('  created org $ORG')"
fi

# 3. Enable DCR for global clients and org users.
for dcr_org in built-in "$ORG"; do
  CUR=$(api GET "/api/get-organization?id=admin/$dcr_org" | python3 -c "import sys,json;print((json.load(sys.stdin).get('data') or {}).get('dcrPolicy',''))")
  if [ "$CUR" = "open" ]; then
    echo "  dcrPolicy already open for $dcr_org"
  else
    api GET "/api/get-organization?id=admin/$dcr_org" | python3 -c "import sys,json;o=json.load(sys.stdin)['data'];o['dcrPolicy']='open';json.dump(o,open('$JAR.org.json','w'))"
    api POST "/api/update-organization?id=admin/$dcr_org" "$(cat "$JAR.org.json")" \
      | python3 -c "import sys,json;d=json.load(sys.stdin);assert d.get('status')=='ok',d;print('  enabled dcrPolicy=open for $dcr_org')"
  fi
done

# 4. Create or reconcile the GUI application and its API callback.
if api GET "/api/get-organization-applications?organization=$ORG" | python3 -c "import sys,json;exit(0 if any(o.get('name')=='$ORG' for o in (json.load(sys.stdin).get('data') or [])) else 1)" 2>/dev/null; then
  api GET "/api/get-organization-applications?organization=$ORG" | python3 -c "
import sys,json
apps=json.load(sys.stdin).get('data') or []
app=[o for o in apps if o.get('name')=='$ORG'][0]
app['homepageUrl']='$GUI_REDIRECT_BASE'
app['redirectUris']=['$CONTROL_PLANE_BASE_URL/auth/callback']
app['postLogoutRedirectUris']=['$GUI_REDIRECT_BASE/']
app['enablePassword']=True
methods=list(app.get('signinMethods') or [])
if not any(m.get('name')=='Password' for m in methods):
    methods.insert(0, {'name':'Password','displayName':'Password','rule':'All'})
app['signinMethods']=methods
json.dump(app,open('$JAR.app.json','w'))
"
  api POST "/api/update-application?id=admin/$ORG" "$(cat "$JAR.app.json")" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);assert d.get('status')=='ok',d;print('  reconciled GUI application $ORG')"
else
  api POST "/api/add-application" "{\"owner\":\"$ORG\",\"name\":\"$ORG\",\"displayName\":\"$ORG control plane\",\"organization\":\"$ORG\",\"homepageUrl\":\"$GUI_REDIRECT_BASE\",\"redirectUris\":[\"$CONTROL_PLANE_BASE_URL/auth/callback\"],\"postLogoutRedirectUris\":[\"$GUI_REDIRECT_BASE/\"],\"grantTypes\":[\"authorization_code\",\"refresh_token\",\"client_credentials\"],\"responseTypes\":[\"code\"],\"tokenFormat\":\"JWT\",\"expireInHours\":168,\"refreshExpireInHours\":720,\"enablePassword\":true,\"enableSignUp\":false,\"enableSigninSession\":true,\"enableLinkWithEmail\":true,\"formOffset\":1}" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);assert d.get('status')=='ok',d;print('  created GUI application $ORG')"
fi

# Ensure org issuer and defaultApplication are set (DCR clients inherit signinMethods from defaultApplication).
api GET "/api/get-organization?id=admin/$ORG" | python3 -c "import sys,json;o=json.load(sys.stdin)['data'];o['useOrganizationIssuer']=True;o['defaultApplication']='$ORG';json.dump(o,open('$JAR.org.json','w'))"
api POST "/api/update-organization?id=admin/$ORG" "$(cat "$JAR.org.json")" \
  | python3 -c "import sys,json;d=json.load(sys.stdin);assert d.get('status')=='ok',d;print('  enabled organization issuer and defaultApplication=$ORG for $ORG')"

# 5. Create the organization-scoped application provisioner once.
PROVISIONER_NAME="vibevarium-app-provisioner"
if ! api GET "/api/get-application?id=admin/$PROVISIONER_NAME" | python3 -c "import sys,json;exit(0 if json.load(sys.stdin).get('data') else 1)"; then
  api POST "/api/add-application" "{\"owner\":\"admin\",\"name\":\"$PROVISIONER_NAME\",\"organization\":\"$ORG\",\"displayName\":\"Vibevarium app provisioner\",\"disableSignin\":true}" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);assert d.get('status')=='ok',d.get('msg');print('  created app provisioner')"
fi

# 6. Give gateway discovery its own OAuth-only service identity.
DISCOVERY_NAME="vibevarium-discovery"
if ! api GET "/api/get-application?id=admin/$DISCOVERY_NAME" | python3 -c "import sys,json;exit(0 if json.load(sys.stdin).get('data') else 1)"; then
  api POST "/api/add-application" "{\"owner\":\"admin\",\"name\":\"$DISCOVERY_NAME\",\"organization\":\"$ORG\",\"displayName\":\"Vibevarium gateway discovery\",\"grantTypes\":[\"client_credentials\"],\"tags\":[\"dcr\"],\"tokenFormat\":\"JWT\",\"expireInHours\":1,\"disableSignin\":true}" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);assert d.get('status')=='ok',d.get('msg');print('  created gateway discovery client')"
fi

# 7. Create or reconcile the public CLI client for browser sign-in with PKCE.
CLI_APP_NAME="vibevarium-cli"
CLI_CLIENT_ID="${CASDOOR_CLI_CLIENT_ID:-e0c1d4118c92dcd9167a}"
CLI_UPDATE=$(api GET "/api/get-organization-applications?organization=$ORG" | python3 -c '
import json, sys

organization, name, client_id = sys.argv[1:]
result = json.load(sys.stdin)
assert result.get("status") == "ok", result.get("msg")
existing = next((app for app in result.get("data") or [] if app["name"] == name), None)
settings = {
    "redirectUris": ["http://127.0.0.1:8919/callback"],
    "grantTypes": ["authorization_code", "refresh_token"],
    "tokenEndpointAuthMethod": "none",
    "disableSignin": False,
}
if existing is None:
    app = {
        "owner": "admin", "name": name, "organization": organization,
        "displayName": "Vibevarium CLI", "clientId": client_id,
        "enablePassword": True, "enableSignUp": False,
    }
    print("/api/add-application")
    print(json.dumps({**app, **settings}))
elif any(existing.get(key) != value for key, value in settings.items()):
    print("/api/update-application?id=admin/" + name)
    print(json.dumps({**existing, **settings}))
' "$ORG" "$CLI_APP_NAME" "$CLI_CLIENT_ID")
if [ -n "$CLI_UPDATE" ]; then
  {
    IFS= read -r cli_endpoint
    IFS= read -r cli_payload
  } <<< "$CLI_UPDATE"
  api POST "$cli_endpoint" "$cli_payload" \
    | python3 -c 'import json, sys; result = json.load(sys.stdin); assert result.get("status") == "ok", result.get("msg"); print("  configured CLI application")'
fi

# 8. Write the control-plane credentials to AWS Secrets Manager (never printed).
if command -v aws >/dev/null 2>&1 && { [ -n "${AWS_PROFILE:-}" ] || [ -n "${AWS_ACCESS_KEY_ID:-}" ]; }; then
  CREDS=$(api GET "/api/get-organization-applications?organization=$ORG" | python3 -c "
import sys,json
d=json.load(sys.stdin)
app=[o for o in (d.get('data') or []) if o.get('name')=='$ORG'][0]
print(app['clientId']); print(app.get('clientSecret',''))
")
  GID=$(echo "$CREDS" | sed -n '1p')
  GSEC=$(echo "$CREDS" | sed -n '2p')
  upsert() {
    aws secretsmanager create-secret --name "$1" --secret-string "$2" >/dev/null 2>&1 \
      || aws secretsmanager put-secret-value --secret-id "$1" --secret-string "$2" >/dev/null
  }
  upsert "/vibevarium/prod/GUI_APP_ID" "$GID" && echo "  stored /vibevarium/prod/GUI_APP_ID"
  upsert "/vibevarium/prod/GUI_APP_SECRET" "$GSEC" && echo "  stored /vibevarium/prod/GUI_APP_SECRET"
  PROVISIONER_CREDS=$(api GET "/api/get-application?id=admin/$PROVISIONER_NAME" | python3 -c "
import sys,json
app=json.load(sys.stdin)['data']
assert app.get('clientId') and app.get('clientSecret') not in (None, '', '***'), 'Provisioner credentials unavailable'
print(app['clientId']); print(app['clientSecret'])
")
  upsert "/vibevarium/prod/CASDOOR_PROVISIONER_CLIENT_ID" "$(echo "$PROVISIONER_CREDS" | sed -n '1p')"
  upsert "/vibevarium/prod/CASDOOR_PROVISIONER_CLIENT_SECRET" "$(echo "$PROVISIONER_CREDS" | sed -n '2p')"
  echo "  stored Casdoor app provisioner credentials"
  DISCOVERY_CREDS=$(api GET "/api/get-application?id=admin/$DISCOVERY_NAME" | python3 -c "
import sys,json
app=json.load(sys.stdin)['data']
assert app.get('clientId') and app.get('clientSecret') not in (None, '', '***'), 'Discovery credentials unavailable'
print(app['clientId']); print(app['clientSecret'])
")
  discovery_changed=false
  for name in DISCOVERY_CLIENT_ID DISCOVERY_CLIENT_SECRET; do
    secret_path="/vibevarium/prod/$name"
    if [ "$name" = DISCOVERY_CLIENT_ID ]; then
      desired=$(echo "$DISCOVERY_CREDS" | sed -n '1p')
    else
      desired=$(echo "$DISCOVERY_CREDS" | sed -n '2p')
    fi
    current=$(aws secretsmanager get-secret-value --secret-id "$secret_path" --query SecretString --output text 2>/dev/null || true)
    if [ "$current" != "$desired" ]; then
      upsert "$secret_path" "$desired"
      discovery_changed=true
    fi
  done
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "discovery_changed=$discovery_changed" >> "$GITHUB_OUTPUT"
  fi
  echo "  reconciled gateway discovery credentials"
else
  echo "  (AWS CLI credentials not set — configure GUI_APP_ID and GUI_APP_SECRET"
  echo "   from $ORG, and CASDOOR_PROVISIONER_CLIENT_ID and"
  echo "   CASDOOR_PROVISIONER_CLIENT_SECRET from $PROVISIONER_NAME,"
  echo "   and DISCOVERY_CLIENT_ID and DISCOVERY_CLIENT_SECRET from $DISCOVERY_NAME.)"
fi
echo "=== Bootstrap complete ==="
