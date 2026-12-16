-- Adds the optional recovery phone used by the login screen.
-- Run once in the Supabase SQL editor before enabling phone recovery.
alter table public.app_user_accounts
  add column if not exists phone text;

create index if not exists app_user_accounts_phone_idx
  on public.app_user_accounts (phone);
