-- =====================================================================
-- 023 · Issues Revizto: datos para dashboards tipo Power BI
--
-- Qué hace:
--   1. revizto_issues: columnas nuevas
--        asignado_email / autor_email     correo en Revizto (asignado / autor)
--        empresa_asignado / empresa_autor empresa según los miembros del proyecto
--        zona / nivel / area              ubicación del issue (positionProperties)
--        resuelto_en                      primera vez que pasó a Solved según el
--                                         historial (si nunca pasó, fecha de cierre).
--                                         Igual que la plantilla Power BI de Revizto
--        cambios_estado                   historial de cambios de estado
--        historial_en                     cuándo se leyó el historial
--        enlace                           enlace web al issue en Revizto
--   2. revizto_miembros: miembros del proyecto (correo, nombre, empresa).
--      Solo la función "revizto" la usa (sin políticas: invisible a la app).
--   3. Corrige datos ya copiados: Revizto pone 01/01/2000 cuando NO hay fecha
--      (vence y fechas de cierre); cerrado_en = fecha real del último cambio de
--      estado (status.timestamp), no la última modificación del issue.
--
-- Se puede ejecutar varias veces sin perder datos. Requiere el 022.
-- =====================================================================

alter table public.revizto_issues
    add column if not exists asignado_email   text,
    add column if not exists autor_email      text,
    add column if not exists empresa_asignado text,
    add column if not exists empresa_autor    text,
    add column if not exists zona             text,
    add column if not exists nivel            text,
    add column if not exists area             text,
    add column if not exists resuelto_en      timestamptz,
    add column if not exists cambios_estado   jsonb,
    add column if not exists historial_en     timestamptz,
    add column if not exists enlace           text;

create index if not exists revizto_issues_historial_idx on public.revizto_issues (historial_en) where cerrado;

create table if not exists public.revizto_miembros (
    email          text primary key,
    nombre         text,
    empresa        text,
    departamento   text,
    actualizado_en timestamptz not null default now()
);
alter table public.revizto_miembros enable row level security;
revoke all on public.revizto_miembros from anon, authenticated;

-- Corrección de los datos ya copiados (la función los recalcula en la próxima
-- actualización; esto deja bien el dashboard desde ya).
update public.revizto_issues set vence = null where vence < date '2001-01-01';

update public.revizto_issues r
set cerrado_en  = case when r.cerrado then (r.datos #>> '{status,timestamp}')::timestamp at time zone 'UTC' end,
    resuelto_en = case
        when r.datos #>> '{status,value}' in ('solved', 'closed')
        then (r.datos #>> '{status,timestamp}')::timestamp at time zone 'UTC' end
where r.historial_en is null
  and r.datos #>> '{status,timestamp}' is not null
  and r.datos #>> '{status,timestamp}' >= '2001';

-- ---------------------------------------------------------------------
-- Control de versiones
-- ---------------------------------------------------------------------
select public.registrar_migracion(23, '023_revizto_empresas_historial');
