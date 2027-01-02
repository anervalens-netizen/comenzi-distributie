#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
pids=()
cleanup(){ for pid in "${pids[@]:-}"; do kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; done; }
trap cleanup EXIT
wait_ready(){ local port="$1"; for _ in $(seq 1 40); do curl -fsS "http://127.0.0.1:${port}/api/bootstrap" >/dev/null 2>&1 && return 0; sleep .25; done; return 1; }
start_server(){ local data="$1" port="$2" log="$3"; MOBIUP_DATA_DIR="$data" HOST=127.0.0.1 PORT="$port" NODE_ENV=production node dist/standalone/server.js >"$log" 2>&1 & pids+=("$!"); wait_ready "$port"; }
stop_last(){ local i=$((${#pids[@]}-1)); kill "${pids[$i]}" 2>/dev/null || true; wait "${pids[$i]}" 2>/dev/null || true; unset 'pids[$i]'; pids=("${pids[@]}"); }

node tools/test-request-meter.mjs
node tools/test-sql-adapter.mjs
node tools/test-sql-postgres-faults.mjs

# Business migration: synthetic/native contracts; external PostgreSQL is qualified separately.
node tools/sqlite-migration/test_accuracy_codec.mjs
python3 -W error::ResourceWarning tools/sqlite-migration/test_accuracy_codec.py
python3 -W error::ResourceWarning tools/sqlite-migration/test_business_manifest.py
node tools/sqlite-migration/test_business_pg_transfer.mjs
node tools/sqlite-migration/test_business_pg_wire.mjs
python3 -W error::ResourceWarning tools/sqlite-migration/test_business_wire.py
python3 -W error::ResourceWarning tools/sqlite-migration/test_sqlite_migration.py
node tools/test-application-database.mjs
node tools/test-application-schema.mjs
node tools/test-authority-session-sqlite.mjs
node tools/test-automation-authority.mjs
node tools/test-arsis-zero-activity.mjs
node tools/test-business-cloudflare-boundary.mjs
node tools/test-business-http-errors.mjs
node tools/test-business-import-runtime.mjs
node tools/test-business-import-recovery.mjs
node tools/test-business-projection.mjs
node tools/test-business-projection-cold.mjs
node tools/test-report-publication.mjs
node tools/test-business-projection-verification.mjs
python3 -W error::ResourceWarning tools/test-business-runtime-guard.py
node tools/test-business-runtime-node.mjs
node tools/test-business-runtime.mjs
node tools/test-business-sales-native.mjs
node tools/test-business-storage-codec.mjs
node tools/test-business-synthetic-schema.mjs
node tools/test-catalog-customer-sqlite.mjs
node tools/test-customer-accuracy.mjs
node tools/test-customer-snapshot-types.mjs
node tools/test-customer-source-eligibility.mjs
node tools/test-customer-storage-sqlite.mjs
node tools/test-customer-writes-sqlite.mjs
node tools/test-finalization-fixture-guards.mjs
node tools/test-finalization-shared-inputs.mjs
node tools/test-leave-repository-async.mjs
node tools/test-manager-ai-analysis-projection.mjs
node tools/test-manager-ai-billing-async.mjs
node tools/test-manager-ai-report-reads.mjs
node tools/test-manager-ai-chat-repository-async.mjs
node tools/test-operational-status-postgres.mjs
node tools/test-order-draft-sqlite.mjs
node tools/test-order-export-storage.mjs
node tools/test-order-finalization-sqlite.mjs
node tools/test-order-list-sqlite.mjs
node tools/test-partner-stand-query.mjs
node tools/test-postgres-authority-schema.mjs
node tools/test-postgres-business-schema.mjs
node tools/test-postgres-customer-schema.mjs
node tools/test-postgres-finalization-dependencies.mjs
node tools/test-postgres-order-schema.mjs
node tools/test-postgres-reporting-schema.mjs
node tools/test-postgres-schema-acl.mjs
node tools/test-postgres-usage-chat-schema.mjs
node tools/test-read-settings-fixture.mjs
node tools/test-read-settings-oracles-sqlite.mjs
node tools/test-settings-sqlite.mjs
node tools/test-usage-repository-async.mjs
node tools/test-user-client-counts-sqlite.mjs
python3 -W error::ResourceWarning tools/test_business_import_delta.py

node tools/test-partner-matching.mjs
node tools/test-partner-registration.mjs
node tools/test-push-notifications.mjs
node tools/test-notification-center.mjs
node tools/test-leave-documents.mjs
node tools/test-order-limits.mjs
node tools/test-partner-form.mjs
node tools/test-partner-search.mjs
node tools/test-anaf.mjs
python3 tools/test_crm_location_repair.py
python3 tools/test_crm_master_reconcile.py
python3 tools/test_reconcile_sales_month.py
python3 tools/test_partner_catalog.py
node tools/test-bind-ready.mjs
node tools/test-operational-status.mjs
node tools/test-distribution-rules.mjs
python3 -W error::ResourceWarning tools/test_distribution_configure.py
python3 -W error::ResourceWarning tools/test_activation_versions.py
python3 -W error::ResourceWarning tools/test_digi_operator.py
python3 -W error::ResourceWarning tools/test_activation_chronology.py
python3 -W error::ResourceWarning tools/test_activation_job.py
python3 -W error::ResourceWarning tools/test_import_engine_sim.py
python3 -W error::ResourceWarning tools/test_activation_mail_ingestion.py
node tools/test-import-engine-api.mjs
node tools/test-import-engine-stock.mjs
node tools/test-import-executor-lock.mjs
node tools/test-business-import-phases.mjs
node tools/test-historical-sales.mjs
node tools/test-sales-vat.mjs
node tools/test-distribution-sales.mjs
node tools/test-manager-commerce.mjs
node tools/test-distribution-store.mjs
node tools/test-digi-operator-source.mjs
node tools/test-vodafone-focus.mjs
node tools/test-commercial-focus.mjs
node tools/test-vodafone-focus-runtime.mjs
node tools/test-vodafone-top-locations.mjs
node tools/test-vodafone-bonus.mjs
node tools/test-vodafone-bonus-pending.mjs
node tools/test-vodafone-postgres-warmup.mjs
node tools/test-vodafone-ranking-queue.mjs
node tools/test-manager-ai.mjs
node tools/test-manager-ai-native.mjs
node tools/test-manager-ai-postgres.mjs
node tools/test-manager-ai-card-bounds.mjs
node tools/test-nft-locator.mjs
node tools/test-manager-ai-media.mjs
node tools/test-manager-ai-analysis-provider.mjs
node tools/test-manager-ai-sandbox.mjs
node tools/test-manager-ai-sandbox-broker.mjs
node tools/test-manager-ai-analysis-data.mjs
node tools/test-manager-ai-chat.mjs
node tools/test-activation-partners.mjs
node tools/test-activation-current-window.mjs
node tools/test-activation-membership-schema.mjs
node tools/test-activation-portfolio.mjs
node tools/test-activation-partners-cache.mjs
node tools/test-activation-access.mjs
node tools/test-activation-presentation.mjs
python3 -W error::ResourceWarning tools/test_activations.py
python3 -W error::ResourceWarning tools/test_activation_report.py
python3 -W error::ResourceWarning tools/test_activation_incremental.py
python3 -W error::ResourceWarning tools/test_activation_report_incremental.py
node tools/test-activation-store.mjs
node tools/test-sim-verification.mjs
node tools/test-sim-verification-digi.mjs
python3 tools/test_client_sales_history.py
python3 tools/test_client_history_upload.py
python3 tools/test_import_engine_history.py
python3 -W error::ResourceWarning tools/test_history_revision_backup.py
node tools/test-client-history-import-isolated.mjs
python3 tools/test_client_catalog_plan.py
python3 tools/test_client_catalog_apply.py
python3 tools/test_client_catalog_geography.py
node tools/test-customer-counts.mjs
node tools/test-read-projection-cache.mjs
node tools/test-portfolio-facets.mjs
node tools/test-mobile-read-model.mjs
node tools/test-client-import-worker.mjs
node tools/test-partner-sales-health.mjs
node tools/test-partner-sales-store.mjs
node tools/test-partner-activity.mjs
node tools/test-client-history-incremental.mjs
node tools/test-history-logical-revision.mjs
node tools/test-activity-source-cooperative.mjs
node tools/test-client-sales.mjs
node tools/test-client-sales-portfolio-native.mjs
node tools/test-partner-billing-period.mjs
python3 tools/test-partner-portfolio-schema.py
node tools/test-partner-geocode.mjs
node tools/test-partner-position.mjs
node tools/test-partner-geocode-worker.mjs
node tools/test-public-resources.mjs
node tools/test-release-dsn.mjs
node tools/test-error-reporting.mjs
node tools/test-backend-frame-identity.mjs
node tools/test-backend-source-maps.mjs
node tools/test-private-source-maps.mjs
npm run typecheck
npm run lint
npm run build
node tools/test-cloudflare-module-graph.mjs
node tools/test-stock-cloudflare.mjs
npm run build:server
node tools/test-import-engine-sales.mjs
node tools/test-rsc-assets.mjs
node tools/test-runtime-packaging.mjs
node tools/test-manager-ai-native-runtime.mjs
node tools/test-real-worker-maps.mjs
node tools/test-client-sales-remediation.mjs
node tools/test-pagination-revision.mjs
node tools/test-review-findings.mjs
node tools/test-company-resolved-evidence.mjs
node tools/test-source-guards.mjs
node tools/test-partner-detail-remediation.mjs
node tools/test-partner-detail-http.mjs
node tools/test-performance-lab.mjs
node tools/test-report-probe.mjs
node tools/test-report-observer.mjs
node tools/test-report-observer-data.mjs
node tools/test-client-sales-performance.mjs
node tools/bench-inventory.mjs
node tools/test-pwa-preparation.mjs
node tools/test-runtime-init.mjs
node tools/test-operational-http.mjs
node tools/test-anaf-http.mjs
node tools/test-leave-http.mjs
node tools/test-bucharest-month.mjs
node tools/test-sales-worker.mjs
node tools/test-sales-view-worker.mjs
node tools/test-sales-view-consistency.mjs
node tools/test-stock-worker.mjs
node tools/test-exports.mjs
CHROME_BIN="${CHROME_BIN:-$(command -v google-chrome || command -v chromium || true)}" node tools/test-transfers.mjs
node tools/test-order-read-consistency.mjs
node tools/test-interaction-backend.mjs
node tools/test-interaction-pwa.mjs
node tools/test-interaction-offline.mjs
node tools/test-usage.mjs
node tools/test-usage-http.mjs
node tools/test-activation-http.mjs
node tools/test-commission-preview-http.mjs
node tools/test-sim-verification-http.mjs
node tools/test-distribution-http.mjs
node tools/test-client-api.mjs
node tools/test-partner-map-health.mjs
node tools/test-local-work.mjs
node tools/test-order-draft.mjs
node tools/test-sales-classification.mjs
node tools/test-sales.mjs
node tools/test-sales-audit-fixes.mjs
node tools/test-sales-cache.mjs
node tools/test-sales-location-index.mjs
node tools/test-sales-location.mjs
node tools/test-import-inventory-safety.mjs
node tools/test-r2-imports.mjs
node tools/test-r2-inventory.mjs
node tools/test-r2-interface.mjs
./tools/test-activate-release.sh
python3 -W error::ResourceWarning tools/test-backup.py
python3 -W error::ResourceWarning tools/test_storage_workdir.py
python3 -W error::ResourceWarning tools/test_source_sync.py
python3 -W error::ResourceWarning tools/test-recovery.py
node tools/test-password-race.mjs
node tools/test-agent-account-authorization.mjs
node tools/test-operational-write-authorization.mjs
node tools/test-login-rate-limit.mjs
node tools/test-import-write-authorization.mjs
node tools/test-import-revocation-http.mjs
python3 tools/test_sim_tooling.py
node tools/test-session-persistence.mjs
# API acceptance on isolated SQLite.
rm -rf work/qa work/qa-credentials
mkdir -p work/qa
node tools/test-api.mjs --prepare
start_server "$ROOT/work/qa" 3000 /tmp/comenzi-check-api.log
python3 - <<'PY'
import sqlite3
p='work/qa/mobiup.sqlite'; s='work/qa-credentials/setup.sql'
con=sqlite3.connect(p); con.executescript(open(s).read()); con.commit(); con.close()
PY
node tools/test-api.mjs
node tools/test-order-pagination.mjs
node tools/test-audit-regressions.mjs
node tools/test-partner-portfolio.mjs
node tools/test-partner-account-identity-http.mjs
node tools/test-partner-activity-http.mjs
node tools/test-client-sales-http.mjs
node tools/test-client-history-import-http.mjs
node tools/test-partner-map.mjs
node tools/test-manager-workspace.mjs
node tools/test-plan-recovery.mjs
node tools/test-partner-planning.mjs
stop_last

# Stock + inventory acceptance.
rm -rf work/stock-qa-20260914
node tools/test-stock.mjs --prepare
start_server "$ROOT/work/stock-qa-20260914" 3014 /tmp/comenzi-check-stock.log
node tools/test-stock.mjs --api
node tools/test-inventory.mjs
CHROME_BIN="${CHROME_BIN:-$(command -v google-chrome || command -v chromium || true)}"
if [ -n "$CHROME_BIN" ]; then
  CHROME_BIN="$CHROME_BIN" node tools/test-notification-center-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-manager-ai-concurrency-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-order-approval-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-order-limit-policy-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-leave-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-manager-navigation-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-partner-layout-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-anaf-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-partner-onboarding-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-usage-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-offline-cross-tab-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-private-fence-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-pwa-cross-tab-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-offline-contract-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-finalize-cleanup-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-plan-sync-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-recovery-contract-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-transfer-offline-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-delete-recovery-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-recovery-navigation-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-portfolio-page-error-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-pwa-waiting-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-pwa-role-preload-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-offline-work-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-offline-snapshots-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-offline-upgrade-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-list-pagination-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-order-pagination-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-weekly-limit-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-stock-coverage-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-imports-journal-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-activation-publication-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-report-probe-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-client-sales-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-report-error-recovery-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-client-history-import-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-client-import-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-portfolio-navigation-performance.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-order-result-stock-browser.mjs
  CHROME_BIN="$CHROME_BIN" node tools/test-browser-remediations.mjs
elif [ "${CI:-}" = true ]; then
  echo 'Chrome is required for the complete CI gate.' >&2; exit 1
else
  echo 'SKIP browser: install Chrome or set CHROME_BIN.' >&2
fi
stop_last

# Sales HTTP acceptance.
rm -rf work/sales-acceptance-20260914
node tools/prepare-sales-qa.mjs
start_server "$ROOT/work/sales-acceptance-20260914" 3026 /tmp/comenzi-check-sales.log
node tools/test-sales-http.mjs
stop_last

echo 'PASS: full repository check completed.'
