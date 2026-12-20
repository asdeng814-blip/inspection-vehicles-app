-- إضافة الموقع الحالي إلى جداول المزامنة.
alter table public.app_inspections
  add column if not exists current_location text,
  add column if not exists current_location_at timestamptz;

alter table public.app_vehicles
  add column if not exists current_location text,
  add column if not exists current_location_at timestamptz;
