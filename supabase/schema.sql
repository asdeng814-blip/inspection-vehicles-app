-- فحص المركبات — مخطط مزامنة Supabase
-- نفّذ هذا الملف في SQL Editor داخل مشروع Supabase.
--
-- قبل التفعيل:
-- 1) Authentication > Users > Add user: أنشئ حساب مزامنة واحدًا (بريد + كلمة مرور) وأكّد بريده.
-- 2) لا تستخدم مفتاح service_role داخل التطبيق؛ التطبيق يستخدم publishable key + تسجيل دخول Auth.
-- 3) الحساب الإداري (مدير النظام) لا يُخزَّن هنا إطلاقًا؛ يبقى في localStorage على الجهاز.

create table if not exists public.app_user_accounts (
  id text primary key,
  name text not null,
  role text not null check (role in ('fleet', 'supervisor', 'inspector', 'user', 'entry', 'tech', 'viewer')),
  active boolean not null default true,
  perms jsonb not null default '{}'::jsonb,
  pin_hash text,
  pin_salt text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint app_user_accounts_not_admin check (id <> 'u-owner')
);

create table if not exists public.app_inspections (
  id text primary key,
  visit_id text,
  type text,
  type_name text,
  plate text not null,
  driver text,
  location text,
  date timestamptz not null,
  liters numeric,
  diesel_odometer numeric,
  form_expiry date,
  inspection_expiry date,
  items jsonb not null default '{}'::jsonb,
  item_notes jsonb not null default '{}'::jsonb,
  item_photos jsonb not null default '{}'::jsonb,
  notes text,
  current_location text,
  current_location_at timestamptz,
  photos jsonb not null default '[]'::jsonb,
  user_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by text,
  deleted_at timestamptz
);

create table if not exists public.app_vehicles (
  id text primary key,
  plate text not null,
  plate_key text,
  type text,
  type_name text,
  driver text,
  notes text,
  current_location text,
  current_location_at timestamptz,
  vehicle_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index if not exists app_user_accounts_updated_idx
  on public.app_user_accounts (updated_at desc);

create index if not exists app_user_accounts_deleted_idx
  on public.app_user_accounts (deleted_at);

create index if not exists app_inspections_updated_idx
  on public.app_inspections (updated_at desc);

create index if not exists app_inspections_deleted_idx
  on public.app_inspections (deleted_at);

create index if not exists app_inspections_plate_idx
  on public.app_inspections (plate);

create index if not exists app_inspections_visit_idx
  on public.app_inspections (visit_id);

create index if not exists app_vehicles_updated_idx
  on public.app_vehicles (updated_at desc);

create index if not exists app_vehicles_deleted_idx
  on public.app_vehicles (deleted_at);

create index if not exists app_vehicles_plate_key_idx
  on public.app_vehicles (plate_key);

alter table public.app_user_accounts enable row level security;
alter table public.app_inspections enable row level security;
alter table public.app_vehicles enable row level security;

-- لا وصول للمفتاح العام (anon). المزامنة تعمل فقط بعد تسجيل دخول حساب المزامنة.
revoke all on public.app_user_accounts from anon;
revoke all on public.app_inspections from anon;
revoke all on public.app_vehicles from anon;

grant select, insert, update, delete on public.app_user_accounts to authenticated;
grant select, insert, update, delete on public.app_inspections to authenticated;
grant select, insert, update, delete on public.app_vehicles to authenticated;

drop policy if exists "authenticated read user accounts" on public.app_user_accounts;
create policy "authenticated read user accounts"
  on public.app_user_accounts for select
  to authenticated
  using (true);

drop policy if exists "authenticated insert user accounts" on public.app_user_accounts;
create policy "authenticated insert user accounts"
  on public.app_user_accounts for insert
  to authenticated
  with check (id <> 'u-owner');

drop policy if exists "authenticated update user accounts" on public.app_user_accounts;
create policy "authenticated update user accounts"
  on public.app_user_accounts for update
  to authenticated
  using (id <> 'u-owner')
  with check (id <> 'u-owner');

drop policy if exists "authenticated delete user accounts" on public.app_user_accounts;
create policy "authenticated delete user accounts"
  on public.app_user_accounts for delete
  to authenticated
  using (id <> 'u-owner');

drop policy if exists "authenticated read inspections" on public.app_inspections;
create policy "authenticated read inspections"
  on public.app_inspections for select
  to authenticated
  using (true);

drop policy if exists "authenticated insert inspections" on public.app_inspections;
create policy "authenticated insert inspections"
  on public.app_inspections for insert
  to authenticated
  with check (true);

drop policy if exists "authenticated update inspections" on public.app_inspections;
create policy "authenticated update inspections"
  on public.app_inspections for update
  to authenticated
  using (true)
  with check (true);

drop policy if exists "authenticated delete inspections" on public.app_inspections;
create policy "authenticated delete inspections"
  on public.app_inspections for delete
  to authenticated
  using (true);

drop policy if exists "authenticated read vehicles" on public.app_vehicles;
create policy "authenticated read vehicles"
  on public.app_vehicles for select
  to authenticated
  using (true);

drop policy if exists "authenticated insert vehicles" on public.app_vehicles;
create policy "authenticated insert vehicles"
  on public.app_vehicles for insert
  to authenticated
  with check (true);

drop policy if exists "authenticated update vehicles" on public.app_vehicles;
create policy "authenticated update vehicles"
  on public.app_vehicles for update
  to authenticated
  using (true)
  with check (true);

drop policy if exists "authenticated delete vehicles" on public.app_vehicles;
create policy "authenticated delete vehicles"
  on public.app_vehicles for delete
  to authenticated
  using (true);

-- تحديث updated_at تلقائيًا عند كل تعديل.
create or replace function public.app_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists app_user_accounts_touch_updated_at on public.app_user_accounts;
create trigger app_user_accounts_touch_updated_at
  before update on public.app_user_accounts
  for each row execute function public.app_touch_updated_at();

drop trigger if exists app_inspections_touch_updated_at on public.app_inspections;
create trigger app_inspections_touch_updated_at
  before update on public.app_inspections
  for each row execute function public.app_touch_updated_at();

drop trigger if exists app_vehicles_touch_updated_at on public.app_vehicles;
create trigger app_vehicles_touch_updated_at
  before update on public.app_vehicles
  for each row execute function public.app_touch_updated_at();
