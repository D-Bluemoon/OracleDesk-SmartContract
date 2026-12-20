#!/bin/bash
# Emergency treasury evacuation: bring yield capital home and open the
# depositors' own exit.
#
# Since #500 the treasury has no admin withdraw: no call moves collateral to
# an admin-chosen address. Evacuating means (1) recalling what sits in the
# yield venue, (2) pausing, and (3) declaring an emergency, which opens
# `emergency_withdraw` so each holder takes their pro-rata share of idle
# collateral themselves (#501). Moving open positions to a successor is the
# custody migration (begin_migration / migrate_markets), not this script.
#
# Usage: ./scripts/emergency/evacuate-treasury.sh <reason> [--dry-run] [--yes]
#   <reason>  short Soroban symbol recorded on-chain (e.g. core_broken)

set -euo pipefail
source "$(dirname "$0")/lib.sh"

if [[ $# -lt 1 ]]; then
    echo "Usage: $0 <reason> [--dry-run] [--yes]" >&2
    exit 1
fi

REASON="$1"
shift

SKIP_CONFIRM=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run)
            DRY_RUN=true
            shift
            ;;
        --yes)
            SKIP_CONFIRM=true
            shift
            ;;
        *)
            echo "Unknown option: $1" >&2
            exit 1
            ;;
    esac
done
export SKIP_CONFIRM

if ! [[ "$REASON" =~ ^[A-Za-z0-9_]{1,32}$ ]]; then
    echo "ERROR: reason must be 1-32 characters of [A-Za-z0-9_]" >&2
    exit 1
fi

verify_deployments

echo "Treasury evacuation (reason: $REASON)"
confirm "Recall yield, pause the treasury and declare an emergency?"

echo ""
echo "1. Recalling yield principal..."
PRINCIPAL=$(read_only "treasury" capital_breakdown 2>/dev/null | jq -r '.yield_principal // 0' 2>/dev/null || echo 0)
if [[ "$PRINCIPAL" =~ ^[0-9]+$ ]] && [[ "$PRINCIPAL" -gt 0 ]]; then
    invoke "treasury" recall_from_yield --amount "$PRINCIPAL"
else
    echo "   Nothing allocated to yield (or unreadable); skipping."
fi

echo ""
echo "2. Pausing the treasury..."
invoke "treasury" pause --reason "$REASON"

echo ""
echo "3. Declaring an emergency (opens emergency_withdraw for holders)..."
invoke "treasury" declare_emergency --reason "$REASON"

log_incident "evacuate_treasury" "{\"reason\": \"$REASON\", \"yield_recalled\": \"$PRINCIPAL\", \"status\": \"emergency_declared\"}"

echo ""
echo "✓ Treasury in emergency mode"
echo "  - Holders exit with emergency_withdraw(owner, shares) (pro-rata idle collateral)."
echo "  - Queued tickets stay claimable with claim_withdraw."
echo "  - end_emergency() returns to the pause; unpause() resumes."
