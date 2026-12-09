-- ─── Per-branch content hash (local sync service) ─────────────────────────────
--
-- Chains often republish a branch's PriceFull under a new file name (a new
-- timestamp) with exactly the same items and prices. The sync service records
-- a hash of the items it last wrote for each branch, and when a new file
-- hashes the same, it only records the new file's name instead of rewriting
-- and re-checking every price.
--   last_price_hash   sha256 of the branch's parsed items as last written by a
--                     full snapshot; null until then. Emptying or resetting a
--                     branch's file columns should reset this too.

alter table stores add column if not exists last_price_hash text;
