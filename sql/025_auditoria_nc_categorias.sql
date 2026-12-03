-- =====================================================================
-- 025 · Auditoría de modelos: tabla N/C por categoría
--
-- Guarda, al validar una auditoría, la tabla "categorías vs parámetros no
-- definidos" (celdas N/C del CSV) de cada modelo + subcontrata.
-- Solo se conserva la ÚLTIMA revisión: una fila por modelo + subcontrata.
-- Una validación de una semana más antigua que la guardada no la reemplaza.
--
-- matriz (jsonb):
--   { "gestion": { "elementos": 44115,
--                  "categorias": { "Pipes": 1200, … },          -- elementos por categoría
--                  "celdas": { "Pipes": { "CSII_NIVEL": 1200 } } -- N/C por categoría y parámetro
--                },
--     "cobie":   { …mismo formato… } }
--
-- Permisos: ver = todos · guardar = admin, coordinador y supervisor
--           (auditoria_puede_auditar) · borrar = solo admin.
-- Se puede ejecutar varias veces sin perder datos.
-- =====================================================================

create table if not exists public.auditoria_nc_categorias (
    modelo        text not null,
    subcontrata   text not null default '',
    semana        int  not null,
    fecha         date not null,
    matriz        jsonb not null default '{}'::jsonb,
    guardado_por  uuid default auth.uid(),
    guardado_en   timestamptz not null default now(),
    primary key (modelo, subcontrata)
);

alter table public.auditoria_nc_categorias enable row level security;
drop policy if exists auditoria_nc_select on public.auditoria_nc_categorias;
drop policy if exists auditoria_nc_insert on public.auditoria_nc_categorias;
drop policy if exists auditoria_nc_update on public.auditoria_nc_categorias;
drop policy if exists auditoria_nc_delete on public.auditoria_nc_categorias;
create policy auditoria_nc_select on public.auditoria_nc_categorias
    for select to authenticated using (true);
create policy auditoria_nc_insert on public.auditoria_nc_categorias
    for insert to authenticated with check (public.auditoria_puede_auditar());
-- Solo se reemplaza con una revisión de la misma semana o más nueva.
create policy auditoria_nc_update on public.auditoria_nc_categorias
    for update to authenticated
    using (public.auditoria_puede_auditar()) with check (public.auditoria_puede_auditar());
create policy auditoria_nc_delete on public.auditoria_nc_categorias
    for delete to authenticated using (public.manpower_es_admin());

-- Guarda la revisión solo si es igual o más nueva que la guardada.
create or replace function public.auditoria_guardar_nc(
    p_modelo text, p_subcontrata text, p_semana int, p_fecha date, p_matriz jsonb)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
    v_ok boolean;
begin
    if not public.auditoria_puede_auditar() then
        raise exception 'Sin permiso para guardar la tabla N/C';
    end if;
    insert into public.auditoria_nc_categorias as t (modelo, subcontrata, semana, fecha, matriz)
    values (p_modelo, coalesce(p_subcontrata, ''), p_semana, p_fecha, coalesce(p_matriz, '{}'::jsonb))
    on conflict (modelo, subcontrata) do update
        set semana = excluded.semana, fecha = excluded.fecha, matriz = excluded.matriz,
            guardado_por = auth.uid(), guardado_en = now()
        where t.semana <= excluded.semana
    returning true into v_ok;
    return coalesce(v_ok, false);
end $$;

revoke execute on function public.auditoria_guardar_nc(text, text, int, date, jsonb) from public, anon;
grant  execute on function public.auditoria_guardar_nc(text, text, int, date, jsonb) to authenticated;

-- ---------------------------------------------------------------------
-- Control de versiones
-- ---------------------------------------------------------------------
select public.registrar_migracion(25, '025_auditoria_nc_categorias');
