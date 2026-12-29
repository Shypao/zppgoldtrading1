# Pooled inventory and liquidation reversal

The existing JSON records in `inventory`, `inventory_pools`, `liquidation_batches`, `liquidations`, and `settings` remain the storage model. No table or column changes are required.

Inventory already consolidates linked source stock into one visible pool row. Liquidation now does the same across mixed purities, retaining separate grade totals and original allocation lines for financial calculations. Administrators can expand component details in the pool editor and completed liquidation details. Original purchase records remain linked to the pool and available to original receipt printing.

## Reversing a liquidation

The administrator's **Reverse liquidation** action calls `POST /api/liquidation-reversal` with the sale ID, expected ledger revision, and a required reason. The server checks allocations, source pool identities, available restoration capacity, and downstream split/refining/retail/open-liquidation dependencies. Later pool changes that replaced the original identity must be undone first. Missing legacy links are rejected safely instead of guessing or unpacking a pool.

Restoration adds only that sale's released weight and cost. The original pool ID, metal/purity classification, components, and inventory classification remain intact; its remaining balance/status is recalculated. Other completed partial sales remain untouched. When a whole pool is restored, original component acquisition shares are restored where their recorded total matches the pool's basis. Full sale cost overrides restore the original acquisition basis; the overridden financial sale is preserved in the audit. Standalone full and partial allocations retain their existing carrying-cost rules.

One SQLite/libSQL write transaction guards the revision, inserts the unique `liquidation_reversal:<sale ID>` settings audit, restores affected stock/pools, removes the sale from active totals, and advances the revision. The audit retains the entire original sale, reason, administrator, and timestamp. No historical record is permanently discarded. Duplicate requests or conflicting writes cannot apply stock/financial changes twice.

The browser changes its ledger only after the server confirms success. Reversed sale IDs remain reserved after refresh and cannot be reintroduced through an old full-state save. Direct full-state removal of a completed liquidation is rejected so cached clients cannot bypass the audited transaction.

## Existing financial rules

Paid liquidation proceeds contribute to the existing sales cash-in/net-cashflow reports; Pending/Partially Paid entries follow the existing status rules. Reversal removes the active sale from those reports once. The existing cash-on-hand calculation is based on buying payouts and configured cash adjustments, and does not itself add liquidation proceeds. Reversal therefore does not introduce a second manual cash adjustment.

Purchase reversal retains its existing current-business-day cash refund, original debit history, 4 AM Manila rollover, baseline/reset/carry-over handling, and non-cash treatment. Only administrators can reverse purchases. Pool snapshots are included in the purchase cancellation archive, including when its final component is cancelled and the empty pool leaves active records.

## Regression verification

Tests use synthetic fixtures and isolated SQLite databases. Coverage includes single-row inventory/liquidation display, source detail visibility, purity breakdowns, entire and partial restoration, cost overrides, component acquisition reconciliation, selected-receipt cancellation, cash/non-cash behavior, downstream dependency rejection, staff authorization, stale revisions, duplicate audits/requests, failure rollback, and reserved sale IDs. Production financial records are not used as test data.

## Batch-only recording

`POST /api/liquidation-complete` accepts only the operation ID, batch ID, expected revision, sale date, total proceeds, payment status, and notes. The server derives weights, acquisition costs, proportional proceeds, pool identities, and the recorded administrator from its current ledger. The browser no longer uploads its full ledger when recording a liquidation, avoiding the production HTTP 413 request-size limit. Existing offline/local storage behavior remains available.

Completion atomically inserts an operation audit (`liquidation_completion:<operation ID>`), updates only the affected inventory/pools, records one sale, removes the open batch, and advances the ledger revision. The source batch is retained in the audit. Duplicate requests and revision conflicts cannot record or consume inventory twice. Sale ID generation reserves archived reversed IDs. Paid/Pending cashflow and pooled reversal rules remain unchanged.
