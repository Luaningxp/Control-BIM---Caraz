-- =====================================================================
-- 027 · Visor 3D: plantillas de auditoría (colorear + tabla)
--
-- Una plantilla guarda cómo colorear y qué mostrar en la tabla del Visor 3D:
--   config (jsonb) = {
--     "modelos":   [ { "modelo_id": "...", "archivo": "PL-000113_EST.rvt" } ],  -- [] = todos los abiertos
--     "parametro": "NOMBRE_PARTIDA_1",          -- o _cat, _fam, _tipo, _nivel
--     "modo":      "auto" | "seleccion" | "rangos",
--     "valores":   { "<valor>": "#RRGGBB", … },   -- modo seleccion
--     "rangos":    [ { "desde": 1, "hasta": 5, "color": "#RRGGBB" }, … ],
--     "resto":     "normal" | "transparente" | "oculto",
--     "columnas":  [ "COD_PARTIDA", … ],          -- parámetros extra de la tabla
--     "vacios":    true                           -- incluir "(vacío)" en el coloreo
--   }
--
-- Permisos: ver = todos · crear = todos menos visitante ·
--           editar y eliminar = su autor o un admin (BIM Manager / coordinador).
-- Se puede ejecutar varias veces sin perder datos.
-- =====================================================================

create table if not exists public.visor_plantillas (
    id           bigint generated always as identity primary key,
    nombre       text not null check (length(trim(nombre)) between 1 and 120),
    config       jsonb not null default '{}'::jsonb,
    creado_por   uuid default auth.uid() references auth.users(id) on delete set null,
    creado_en    timestamptz not null default now(),
    editado_por  uuid default auth.uid(),
    editado_en   timestamptz not null default now()
);

create unique index if not exists visor_plantillas_nombre_uq on public.visor_plantillas (lower(trim(nombre)));

-- El autor no se puede cambiar; editado_por/en se llenan solos.
create or replace function public.visor_plantillas_sellar()
returns trigger
language plpgsql
set search_path = public
as $$
begin
    if tg_op = 'UPDATE' then
        new.creado_por := old.creado_por;
        new.creado_en  := old.creado_en;
    else
        new.creado_por := coalesce(auth.uid(), new.creado_por);
    end if;
    new.editado_por := auth.uid();
    new.editado_en  := now();
    return new;
end $$;

drop trigger if exists trg_visor_plantillas_sellar on public.visor_plantillas;
create trigger trg_visor_plantillas_sellar before insert or update on public.visor_plantillas
    for each row execute function public.visor_plantillas_sellar();

alter table public.visor_plantillas enable row level security;
drop policy if exists visor_plantillas_select on public.visor_plantillas;
drop policy if exists visor_plantillas_insert on public.visor_plantillas;
drop policy if exists visor_plantillas_update on public.visor_plantillas;
drop policy if exists visor_plantillas_delete on public.visor_plantillas;
create policy visor_plantillas_select on public.visor_plantillas
    for select to authenticated using (true);
create policy visor_plantillas_insert on public.visor_plantillas
    for insert to authenticated with check (not public.app_es_visitante());
create policy visor_plantillas_update on public.visor_plantillas
    for update to authenticated
    using (creado_por = auth.uid() or public.manpower_es_admin())
    with check (creado_por = auth.uid() or public.manpower_es_admin());
create policy visor_plantillas_delete on public.visor_plantillas
    for delete to authenticated using (creado_por = auth.uid() or public.manpower_es_admin());

-- Bloqueo de escritura para visitantes (igual que el resto de tablas, sql/020)
drop trigger if exists trg_bloqueo_visitante on public.visor_plantillas;
create trigger trg_bloqueo_visitante before insert or update or delete on public.visor_plantillas
    for each statement execute function public.bloquear_visitante();

grant select, insert, update, delete on public.visor_plantillas to authenticated;

-- ---------------------------------------------------------------------
-- Control de versiones
-- ---------------------------------------------------------------------
select public.registrar_migracion(27, '027_visor_plantillas');
