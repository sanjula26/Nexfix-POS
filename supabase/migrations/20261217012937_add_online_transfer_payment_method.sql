-- Adds a distinct tender value for customer bank-to-bank / mobile banking transfers.
-- This is additive and does not rewrite any existing payment records.
ALTER TYPE public.payment_method ADD VALUE IF NOT EXISTS 'online_transfer';
