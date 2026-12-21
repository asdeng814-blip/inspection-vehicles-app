-- فحص المركبات — إضافة جدول مزامنة المركبات
-- نفّذ هذا الملف في SQL Editor داخل مشروع Supabase بعد schema.sql.
-- يجب أن تكون دالة public.app_is_sync_user() موجودة؛ نفّذ supabase-security-migration.sql إن لم تكن.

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

create index if not exists app_vehicles_updated_idx
  on public.app_vehicles (updated_at desc);

create index if not exists app_vehicles_deleted_idx
  on public.app_vehicles (deleted_at);

create index if not exists app_vehicles_plate_key_idx
  on public.app_vehicles (plate_key);

alter table public.app_vehicles enable row level security;
revoke all on public.app_vehicles from anon;
grant select, insert, update, delete on public.app_vehicles to authenticated;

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

drop trigger if exists app_vehicles_touch_updated_at on public.app_vehicles;
create trigger app_vehicles_touch_updated_at
  before update on public.app_vehicles
  for each row execute function public.app_touch_updated_at();
