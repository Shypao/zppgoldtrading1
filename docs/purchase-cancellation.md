# Purchase reversal and receipt access

Administrators can open Cash movement and choose **Revert purchase** for a buying transaction. A reason and explicit confirmation are required. This cancels the entire transaction on its original cashflow date, removes its inventory items, and credits only its Cash portion to the current Manila business day (4 AM rollover). Non-cash payments do not increase cash on hand.

A receipt in an unused active pool can be cancelled independently: only its components leave the pool, while unrelated receipts retain their stock and cost. Pool composition and remaining totals are recalculated. A pool with open or completed liquidation allocations must have those operations reversed first. Split, refining, and retail dependencies still prevent cancellation. The server validates this against the current ledger, rather than trusting the visible client state.

## Purchase history

Every signed-in staff account has a **Purchase history** menu for viewing and printing original receipts, including Browser print and RawBT. Staff do not receive edit or reversal controls. Administrators also have **Reverse purchase**, which opens the same reason-and-confirmation workflow as Buying cashflow. If a seller/date row contains several receipts, receipt printing and reversal first select one original transaction; metal buttons remain breakdowns only.

Purchase history reversal sends a transaction ID and returns only removed inventory IDs, updated pool records, the cash returned, and the new ledger revision. It does not upload or download the whole ledger. Its cashflow date comes from the original timestamp using the 4 AM Manila rollover, even for backdated purchase labels.

A reversed receipt's idempotency marker is marked cancelled in the same transaction. Retrying its old Confirm request is rejected, and stale staff full-state saves cannot reinsert archived item IDs. Make a new receipt when recording a corrected purchase.

## Audit and balances

Original purchase rows are archived in a `settings` record keyed by transaction and original cashflow day. They are removed from active inventory and active purchase totals. Cashflow history continues to display them as **Reverted**. The archive contains the original items, total payout, Cash amount returned, cancellation reason, administrator, timestamp, and the affected pool snapshots.

Cashflow balance calculations retain the original cash debits from the archive and apply an explicit `revert` credit. This avoids double refunds when the purchase predates the latest balance set, a movement-counter reset, or a carried-forward opening balance. IN includes reversal credits; OUT retains the original cash movement as an audit trail. A historical cancellation credits today's cash; it does not rewrite a previously reconciled day's cash balance.

If there is no current or previous configured cash balance, a Cash cancellation requires setting cash on hand first. Reversal of non-cash purchases is still possible.

## Atomicity

The inventory removal, audit creation, cashflow update, and ledger revision increment run in one SQLite/libSQL write batch. Guards compare both the expected ledger revision and original cashflow settings value. A conflicting edit aborts the transaction. The unique audit key prevents repeat cancellation. Ordinary cash adjustments also compare their original cashflow value before writing, so a stale adjustment cannot overwrite a reversal.

Tests cover isolated HTTP authentication, admin-only authorization, actual SQLite rollback, repeated requests, cash and non-cash purchases, latest-set baselines, movement resets, historical carry-over, later purchases, and downstream inventory links. They use synthetic data in temporary databases and do not change production records.

## Deployment routing and dialog recovery

The nested cancellation URL has an explicit Vercel entry point at `api/cashflow/cancel-purchase.ts`; the single-segment API fallback does not reliably route nested URLs. An unauthenticated production smoke request must reach the application's JSON 401 response rather than the platform's plain-text 404. Local HTTP tests alone do not verify Vercel filesystem routing.

Reversal and liquidation forms show validation and actual server errors inside their dialogs. Refresh ledger reloads and reviews current records while preserving the user's reason or sale draft; it never automatically replays a financial write. The Record liquidation button is locked only while its save is pending and is restored after a failure.

## A dependency warning is not a reversal

Purchase history now states explicitly when a purchase was **not** reversed and no cash was returned. It identifies open batch IDs or completed liquidation IDs and offers **Open linked Liquidation**. This button only navigates to the relevant batch/sale; it does not return stock, cancel other purchases, or refund cash.

For an open batch, use **Edit batch → Return to Inventory** for the relevant item/pool, then retry **Reverse purchase**. A completed sale must be reversed first. Returns use `POST /api/liquidation-return`, sending only an operation ID, revision, batch ID and optional item ID. A selected pool returns its allocations in that batch together and retains its pool ID and component links. Unrelated batch items remain committed. Whole-batch returns remain supported.

An open-batch return atomically restores inventory and acquisition cost, updates/removes the open batch, and archives its original snapshot/returned allocations. It makes no cashflow or completed-sale change. Only the subsequent confirmed purchase cancellation refunds its Cash portion. This compact return path avoids the full-ledger HTTP 413 limit.

Original purchased items now offer **Reverse purchase** in the inventory/purchase editor rather than a permanent Delete action. Older calls to the inventory Delete handler also open the same receipt-scoped reversal dialog without changing data. The dialog shows the complete original receipt and requires its cancellation reason/confirmation. Recently liquidated Walk-in purchases retain the completed-sale dependency: reverse that liquidation first, then cancel the receipt. Generated split/refining records retain their separate dependency checks.
