-- فحص المركبات — تقييد RLS بحساب المزامنة فقط
-- نفّذ هذا الملف من SQL Editor (صلاحية postgres) بعد schema.sql أو بعد أي ترحيل سابق.
--
-- قبل التنفيذ:
--   1) Authentication > Providers > Email > Disable signups
--      (أو Authentication > Settings > Disable new users signups)
--   2) أنشئ/اختر حساب المزامنة الواحد، وانسخ UUID الخاص به من Authentication > Users.
--
-- بعد التنفيذ أضف حساب المزامنة إلى قائمة السماح:
--   insert into public.app_sync_users (user_id, email)
--   values ('<UUID-حساب-المزامنة>', '<بريد-حساب-المزامنة>')
--   on conflict (user_id) do nothing;
--
-- لا تُضف أي حساب آخر. بدون صف في app_sync_users لن تستطيع المزامنة القراءة أو الكتابة.

create table if not exists public.app_sync_users (
  user_id uuid primary key,
  email text,
  note text,
  created_at timestamptz not null default now()
);

alter table public.app_sync_users enable row level security;
revoke all on public.app_sync_users from anon, authenticated;

create or replace function public.app_is_sync_user()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.app_sync_users where user_id = auth.uid()
  );
$$;

revoke all on function public.app_is_sync_user() from public;
grant execute on function public.app_is_sync_user() to authenticated;

grant select, insert, update, delete on public.app_user_accounts to authenticated;
grant select, insert, update, delete on public.app_inspections to authenticated;
grant select, insert, update, delete on public.app_vehicles to authenticated;

drop policy if exists "authenticated read user accounts" on public.app_user_accounts;
create policy "authenticated read user accounts"
  on public.app_user_accounts for select
  to authenticated
  using (public.app_is_sync_user());

drop policy if exists "authenticated insert user accounts" on public.app_user_accounts;
create policy "authenticated insert user accounts"
  on public.app_user_accounts for insert
  to authenticated
  with check (public.app_is_sync_user() and id <> 'u-owner');

drop policy if exists "authenticated update user accounts" on public.app_user_accounts;
create policy "authenticated update user accounts"
  on public.app_user_accounts for update
  to authenticated
  using (public.app_is_sync_user() and id <> 'u-owner')
  with check (public.app_is_sync_user() and id <> 'u-owner');

drop policy if exists "authenticated delete user accounts" on public.app_user_accounts;
create policy "authenticated delete user accounts"
  on public.app_user_accounts for delete
  to authenticated
  using (public.app_is_sync_user() and id <> 'u-owner');

drop policy if exists "authenticated read inspections" on public.app_inspections;
create policy "authenticated read inspections"
  on public.app_inspections for select
  to authenticated
  using (public.app_is_sync_user());

drop policy if exists "authenticated insert inspections" on public.app_inspections;
create policy "authenticated insert inspections"
  on public.app_inspections for insert
  to authenticated
  with check (public.app_is_sync_user());

drop policy if exists "authenticated update inspections" on public.app_inspections;
create policy "authenticated update inspections"
  on public.app_inspections for update
  to authenticated
  using (public.app_is_sync_user())
  with check (public.app_is_sync_user());

drop policy if exists "authenticated delete inspections" on public.app_inspections;
create policy "authenticated delete inspections"
  on public.app_inspections for delete
  to authenticated
  using (public.app_is_sync_user());

drop policy if exists "authenticated read vehicles" on public.app_vehicles;
create policy "authenticated read vehicles"
  on public.app_vehicles for select
  to authenticated
  using (public.app_is_sync_user());

drop policy if exists "authenticated insert vehicles" on public.app_vehicles;
create policy "authenticated insert vehicles"
  on public.app_vehicles for insert
  to authenticated
  with check (public.app_is_sync_user());

drop policy if exists "authenticated update vehicles" on public.app_vehicles;
create policy "authenticated update vehicles"
  on public.app_vehicles for update
  to authenticated
  using (public.app_is_sync_user())
  with check (public.app_is_sync_user());

drop policy if exists "authenticated delete vehicles" on public.app_vehicles;
create policy "authenticated delete vehicles"
  on public.app_vehicles for delete
  to authenticated
  using (public.app_is_sync_user());
