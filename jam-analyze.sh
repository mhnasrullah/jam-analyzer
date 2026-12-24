#!/bin/bash
# jam-analyze.sh — Jam.dev extraction pipeline (3 tiers)
#   Tier 1: MCP API (structured data, AI analysis, no browser needed)
#   Tier 2: Playwright (video frame screenshots, DevTools visual)
#   Tier 3: curl (SPA shell — bare minimum fallback)
set -euo pipefail

JAM_URL="${1:-}"
OUTPUT_DIR=""
FORCE_TIER=""  # --mcp-only | --playwright-only | --curl-only

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output-dir) OUTPUT_DIR="$2"; shift 2 ;;
    --output-dir=*) OUTPUT_DIR="${1#*=}"; shift ;;
    --mcp-only) FORCE_TIER="mcp"; shift ;;
    --playwright-only) FORCE_TIER="playwright"; shift ;;
    --curl-only) FORCE_TIER="curl"; shift ;;
    *) shift ;;
  esac
done

if [ -z "$JAM_URL" ]; then
  echo "Usage: $0 <jam-url> [--output-dir <dir>] [--mcp-only|--playwright-only|--curl-only]" >&2
  exit 2
fi

JAM_ID=$(echo "$JAM_URL" | grep -oP '/c/\K[^/?#]+' || echo "jam-$(date +%s)")
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# Default output stays inside this folder (git-ignored), owner-only.
umask 077
OUTPUT_DIR="${OUTPUT_DIR:-$SCRIPT_DIR/raw/${JAM_ID:0:8}-$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUTPUT_DIR/frames"
MCP_SCRIPT="$SCRIPT_DIR/jam-mcp-extract.mjs"
PLAYWRIGHT_SCRIPT="$SCRIPT_DIR/jam-extract.mjs"

# ── Tier 1: MCP API extraction (structured data, AI analysis) ──
if [ "$FORCE_TIER" = "" ] || [ "$FORCE_TIER" = "mcp" ]; then
  TOKEN="${JAM_PAT:-}"
  TOKEN_FILE="$HOME/.config/jam-dev-analyzer/token"
  [ -z "$TOKEN" ] && [ -f "$TOKEN_FILE" ] && TOKEN=$(cat "$TOKEN_FILE")

  if [ -n "$TOKEN" ] && command -v node &>/dev/null && [ -f "$MCP_SCRIPT" ]; then
    echo "[jam-analyze] Tier 1: MCP API extraction (structured data + AI analysis)..."
    if JAM_PAT="$TOKEN" node "$MCP_SCRIPT" "$JAM_URL" --output-dir "$OUTPUT_DIR" 2>&1; then
      echo "[jam-analyze] MCP extraction successful."

      # If --mcp-only, skip Playwright
      if [ "$FORCE_TIER" = "mcp" ]; then
        echo "[jam-analyze] --mcp-only set. Skipping Playwright enrichment."
        exit 0
      fi

      # Tier 2: Playwright enrichment (video frame screenshots only)
      if command -v node &>/dev/null && [ -f "$PLAYWRIGHT_SCRIPT" ]; then
        echo ""
        echo "[jam-analyze] Tier 2: Playwright enrichment (video frames + full-page screenshots)..."
        if node "$PLAYWRIGHT_SCRIPT" "$JAM_URL" --output-dir "$OUTPUT_DIR" 2>&1; then
          echo "[jam-analyze] Playwright enrichment successful."
        else
          echo "[jam-analyze] Playwright enrichment failed — MCP data still available."
        fi
      fi
      exit 0
    else
      echo "[jam-analyze] MCP extraction failed."
      [ "$FORCE_TIER" = "mcp" ] && exit 1
    fi
  elif [ "$FORCE_TIER" = "mcp" ]; then
    echo "[jam-analyze] ERROR: --mcp-only but no token or node available." >&2
    exit 1
  fi
fi

# ── Tier 2: Playwright extraction (full browser automation) ──
if [ "$FORCE_TIER" = "" ] || [ "$FORCE_TIER" = "playwright" ]; then
  if command -v node &>/dev/null && [ -f "$PLAYWRIGHT_SCRIPT" ]; then
    echo "[jam-analyze] Tier 2: Playwright extraction (video frames + DevTools)..."
    if node "$PLAYWRIGHT_SCRIPT" "$JAM_URL" --output-dir "$OUTPUT_DIR" 2>&1; then
      echo "[jam-analyze] Playwright extraction successful."
      exit 0
    else
      echo "[jam-analyze] Playwright extraction failed, falling back to curl..."
    fi
  elif [ "$FORCE_TIER" = "playwright" ]; then
    echo "[jam-analyze] ERROR: --playwright-only but node/playwright not available." >&2
    exit 1
  fi
fi

# ── Tier 3: curl fallback (SPA shell only, no video) ──
echo "[jam-analyze] Tier 3: curl fallback extractor (limited data)..."

echo "[1/3] Fetching Jam page..."
HTML=$(curl -sS -L --max-time 30 \
  -H "User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" \
  "$JAM_URL" 2>&1) || {
    echo "WARNING: curl fetch failed or timed out" >&2
    HTML=""
  }

PAGE_HTML="$OUTPUT_DIR/page.html"
echo "$HTML" > "$PAGE_HTML"
echo "  Saved page.html ($(wc -c < "$PAGE_HTML") bytes)"

# Extract visible text
VISIBLE_TEXT=$(echo "$HTML" | \
  sed -n '/<body/,/<\/body>/p' | \
  sed 's/<[^>]*>//g' | \
  sed '/^[[:space:]]*$/d' | \
  sed 's/&amp;/\&/g; s/&lt;/</g; s/&gt;/>/g; s/&quot;/"/g; s/&#39;/'"'"'/g' | \
  head -200)

TITLE=$(echo "$HTML" | grep -oP '<title>\K[^<]+' | head -1 || echo "")
CREATOR=$(echo "$VISIBLE_TEXT" | grep -i "created this Jam" | head -1 | sed 's/ created this Jam.*//' | xargs || echo "")
CREATED_AT=$(echo "$VISIBLE_TEXT" | grep -oP '\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}\s*(AM|PM|GMT[+-]\d+)' | head -1 || echo "")
APP_URL=$(echo "$VISIBLE_TEXT" | grep -oP 'https?://[^\s"]+' | grep -v "jam.dev" | head -1 || echo "")
OS=$(echo "$VISIBLE_TEXT" | grep -oP 'Windows|macOS|Linux|Android|iOS' | head -1 || echo "")
BROWSER=$(echo "$VISIBLE_TEXT" | grep -oP 'Chrome\s+\d+|Firefox\s+\d+|Safari\s+\d+|Edge\s+\d+' | head -1 || echo "")
WINDOW_SIZE=$(echo "$VISIBLE_TEXT" | grep -oP '\d{3,5}x\d{3,5}' | head -1 || echo "")

cat > "$OUTPUT_DIR/metadata.json" <<JSONEOF
{
  "jamId": "$JAM_ID",
  "jamUrl": "$JAM_URL",
  "title": "$TITLE",
  "creator": "$CREATOR",
  "createdAt": "$CREATED_AT",
  "duration": "",
  "appUrl": "$APP_URL",
  "os": "$OS",
  "browser": "$BROWSER",
  "windowSize": "$WINDOW_SIZE",
  "visitedUrls": "",
  "extractionMethod": "curl",
  "extractedAt": "$(date -Iseconds)"
}
JSONEOF

cat > "$OUTPUT_DIR/text-highlights.txt" <<EOF
=== JAM PAGE TEXT (curl fallback — limited, no JS) ===
$VISIBLE_TEXT
EOF

echo ""
echo "Artifacts written to: $OUTPUT_DIR"
echo "  - metadata.json"
echo "  - page.html ($(wc -c < "$PAGE_HTML") bytes)"
echo "  - text-highlights.txt ($(wc -l < "$OUTPUT_DIR/text-highlights.txt") lines)"
echo "  - frames/ (empty — curl cannot capture screenshots)"
echo ""
echo "EXTRACTOR_STATUS=completed"
exit 0
