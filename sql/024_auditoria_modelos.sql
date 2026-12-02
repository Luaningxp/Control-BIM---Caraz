-- =====================================================================
-- 024 · Auditoría de modelos (pestaña "Auditoría de modelos")
--
-- Reemplaza el flujo en Excel: se suben los CSV del add-in LinkParamExtract
-- (Param-Gest-… y Param-COBie-…), la web los evalúa y, cuando el auditor
-- valida, guarda SOLO el resultado. El CSV vive como borrador hasta validar
-- (o 7 días como máximo) y luego se borra.
--
-- Qué crea:
--   1. auditoria_puede_auditar(): admin, coordinador o supervisor (activo).
--   2. auditoria_config   : pesos del % ponderado y listas de validación
--                           (edificación, nivel, sectores, unidades).
--                           La leen todos; la edita SOLO admin/coordinador.
--   3. auditoria_modelos  : catálogo de modelos (especialidad y descripción).
--   4. auditoria_plantillas: "pasos de auditoría" guardados por etiqueta
--                           (parámetros evaluados, sufijos, filtro por subcontrata).
--   5. auditoria_borradores: CSV comprimidos mientras dura la auditoría.
--                           Solo auditores; se borran solos a los 7 días.
--   6. auditoria_resultados: un resultado por semana + modelo + subcontrata
--                           (si se vuelve a auditar, el nuevo reemplaza al anterior).
--                           Lo leen todos; escriben auditores; borra solo admin.
--
-- Permisos: ver = todos · subir/auditar = admin, coordinador y supervisor ·
--           pesos y listas = admin y coordinador.
-- Se puede ejecutar varias veces sin perder datos.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. ¿Puede auditar?
-- ---------------------------------------------------------------------
create or replace function public.auditoria_puede_auditar()
returns boolean
language sql
stable security definer
set search_path = public
as $$
    select exists (
        select 1 from public.perfiles
        where id = auth.uid()
          and dado_de_baja_en is null
          and lower(trim(coalesce(rol, ''))) in ('admin', 'coordinador_bim', 'supervisor_bim')
    );
$$;

revoke execute on function public.auditoria_puede_auditar() from public, anon;
grant  execute on function public.auditoria_puede_auditar() to authenticated;

-- ---------------------------------------------------------------------
-- 2. Configuración (una sola fila, id = 1)
-- ---------------------------------------------------------------------
create table if not exists public.auditoria_config (
    id              int primary key default 1 check (id = 1),
    pesos           jsonb not null default '{}'::jsonb,
    listas          jsonb not null default '{}'::jsonb,
    actualizado_en  timestamptz not null default now(),
    actualizado_por uuid
);

-- Pesos y listas tal como estaban en el Excel "Resumen general" y en la
-- tabla de criterios de "Tabla de revisión parámetros gestión".
insert into public.auditoria_config (id, pesos, listas) values (1,
    '{
        "gestion": 0.10, "uniclass": 0.04, "cobie": 0.10,
        "ifc_project_info": 0.05, "hoja_cobie": 0.05, "rfc": 0.05,
        "views": 0.04, "schedules": 0.04, "sheets": 0.04, "opening_sheet": 0.01,
        "model_checker": 0.06, "matriz_interferencias": 0.10, "peb": 0.05, "georreferenciacion": 0.04,
        "categorias_no_asignadas": 0.04, "fase_proyecto": 0.02, "niveles_peb": 0.03, "no_genericos": 0.04,
        "familia": 0.04, "tipo": 0.03, "estandarizacion": 0.03
    }'::jsonb,
    '{
        "edificacion": ["SALA DE CRISIS", "EDIFICIO PRINCIPAL", "EDIFICIO AUXILIAR", "CENTRAL DE GASES", "SALUD AMBIENTAL",
                        "TANQUE GLP", "TANQUE DIESEL", "SUM", "TBC", "CASA MATERNA", "CASETA DE VIGILANCIA 01",
                        "CASETA DE VIGILANCIA 02", "CASETA DE VIGILANCIA 03", "CASETA DE VIGILANCIA 04", "CASETA DE VIGILANCIA 05"],
        "nivel": ["Piso Aisladores", "Piso 1", "Piso 2", "Piso 3", "Azotea"],
        "sector_produccion": ["S1", "S2", "S3", "S4", "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9", "M10", "M11",
                              "C1", "C2", "C3", "C4", "C5"],
        "sector_planimetria": ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10", "S11", "S12", "S13", "S14", "S15", "S16"],
        "unidad_partida": ["empaque", "glb", "kg", "m²", "m³", "mes", "ml", "und", "m", "pto", "ton", "día", "bls", "rll", "kit", "gal", "pza"]
    }'::jsonb)
on conflict (id) do nothing;

alter table public.auditoria_config enable row level security;
drop policy if exists auditoria_config_select on public.auditoria_config;
drop policy if exists auditoria_config_update on public.auditoria_config;
create policy auditoria_config_select on public.auditoria_config
    for select to authenticated using (true);
create policy auditoria_config_update on public.auditoria_config
    for update to authenticated
    using (public.manpower_es_admin()) with check (public.manpower_es_admin());
revoke insert, delete, truncate, references, trigger on public.auditoria_config from anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. Catálogo de modelos
-- ---------------------------------------------------------------------
create table if not exists public.auditoria_modelos (
    codigo          text primary key,      -- Link Origen, sin ".rvt"
    especialidad    text,
    descripcion     text,
    actualizado_en  timestamptz not null default now()
);

alter table public.auditoria_modelos enable row level security;
drop policy if exists auditoria_modelos_select on public.auditoria_modelos;
drop policy if exists auditoria_modelos_insert on public.auditoria_modelos;
drop policy if exists auditoria_modelos_update on public.auditoria_modelos;
drop policy if exists auditoria_modelos_delete on public.auditoria_modelos;
create policy auditoria_modelos_select on public.auditoria_modelos
    for select to authenticated using (true);
create policy auditoria_modelos_insert on public.auditoria_modelos
    for insert to authenticated with check (public.auditoria_puede_auditar());
create policy auditoria_modelos_update on public.auditoria_modelos
    for update to authenticated
    using (public.auditoria_puede_auditar()) with check (public.auditoria_puede_auditar());
create policy auditoria_modelos_delete on public.auditoria_modelos
    for delete to authenticated using (public.manpower_es_admin());

-- ---------------------------------------------------------------------
-- 4. Plantillas (pasos de auditoría por etiqueta)
-- ---------------------------------------------------------------------
create table if not exists public.auditoria_plantillas (
    id              bigint generated always as identity primary key,
    nombre          text not null unique,
    config          jsonb not null default '{}'::jsonb,
    creado_por      uuid default auth.uid(),
    actualizado_en  timestamptz not null default now()
);

alter table public.auditoria_plantillas enable row level security;
drop policy if exists auditoria_plantillas_select on public.auditoria_plantillas;
drop policy if exists auditoria_plantillas_escribir on public.auditoria_plantillas;
create policy auditoria_plantillas_select on public.auditoria_plantillas
    for select to authenticated using (true);
create policy auditoria_plantillas_escribir on public.auditoria_plantillas
    for all to authenticated
    using (public.auditoria_puede_auditar()) with check (public.auditoria_puede_auditar());

-- ---------------------------------------------------------------------
-- 5. Borradores (CSV comprimidos mientras dura la auditoría)
-- ---------------------------------------------------------------------
create table if not exists public.auditoria_borradores (
    id              bigint generated always as identity primary key,
    modelo          text,
    subcontrata     text,
    archivos        jsonb not null default '[]'::jsonb,  -- [{tipo, nombre, fecha, gz (base64)}]
    estado          jsonb not null default '{}'::jsonb,  -- plantilla, manual, subcontrata…
    creado_por      uuid default auth.uid(),
    creado_en       timestamptz not null default now(),
    actualizado_en  timestamptz not null default now()
);

alter table public.auditoria_borradores enable row level security;
drop policy if exists auditoria_borradores_todo on public.auditoria_borradores;
create policy auditoria_borradores_todo on public.auditoria_borradores
    for all to authenticated
    using (public.auditoria_puede_auditar()) with check (public.auditoria_puede_auditar());

-- ---------------------------------------------------------------------
-- 6. Resultados
-- ---------------------------------------------------------------------
create table if not exists public.auditoria_resultados (
    id                  bigint generated always as identity primary key,
    semana              int  not null,          -- S1 = semana del lunes 29/12/2025
    fecha               date not null,
    modelo              text not null,          -- Link Origen, sin ".rvt"
    subcontrata         text not null default '',
    especialidad        text,
    descripcion         text,
    elementos_gestion   int,
    elementos_cobie     int,
    -- Porcentajes como fracción (0 a 1)
    pct_gestion         numeric,
    pct_cobie           numeric,
    pct_uniclass        numeric,
    pct_parametros      numeric,
    pct_presentaciones  numeric,
    pct_browser         numeric,
    pct_qaqc            numeric,
    pct_nomenclatura    numeric,
    pct_total           numeric,
    pct_valorizado_acum numeric,
    areas               jsonb not null default '{}'::jsonb,  -- {BIM: 0.8, COSTOS: …}
    parametros          jsonb not null default '{}'::jsonb,  -- {CSII_X: [pct, cumple, evaluados, n_c, area]}
    cobie               jsonb not null default '{}'::jsonb,  -- {COBie.X: [pct, cumple, evaluados, n_c, grupo]}
    manual              jsonb not null default '{}'::jsonb,  -- {views: 0.95, …}
    config              jsonb not null default '{}'::jsonb,  -- plantilla usada
    observaciones       text,
    origen              text not null default 'csv' check (origen in ('csv', 'historial')),
    auditado_por        uuid default auth.uid(),
    auditado_en         timestamptz not null default now(),
    unique (semana, modelo, subcontrata)
);

create index if not exists auditoria_resultados_modelo_idx on public.auditoria_resultados (modelo, subcontrata, semana);

alter table public.auditoria_resultados enable row level security;
drop policy if exists auditoria_resultados_select on public.auditoria_resultados;
drop policy if exists auditoria_resultados_insert on public.auditoria_resultados;
drop policy if exists auditoria_resultados_update on public.auditoria_resultados;
drop policy if exists auditoria_resultados_delete on public.auditoria_resultados;
create policy auditoria_resultados_select on public.auditoria_resultados
    for select to authenticated using (true);
create policy auditoria_resultados_insert on public.auditoria_resultados
    for insert to authenticated with check (public.auditoria_puede_auditar());
create policy auditoria_resultados_update on public.auditoria_resultados
    for update to authenticated
    using (public.auditoria_puede_auditar()) with check (public.auditoria_puede_auditar());
create policy auditoria_resultados_delete on public.auditoria_resultados
    for delete to authenticated using (public.manpower_es_admin());

-- ---------------------------------------------------------------------
-- 7. Bloqueo de escritura para visitantes (igual que el resto de tablas, sql/020)
-- ---------------------------------------------------------------------
do $$
declare
    v_t text;
begin
    foreach v_t in array array['auditoria_config', 'auditoria_modelos', 'auditoria_plantillas',
                               'auditoria_borradores', 'auditoria_resultados'] loop
        execute format('drop trigger if exists trg_bloqueo_visitante on public.%I', v_t);
        execute format('create trigger trg_bloqueo_visitante before insert or update or delete on public.%I
                        for each statement execute function public.bloquear_visitante()', v_t);
    end loop;
end $$;

-- ---------------------------------------------------------------------
-- 8. Borradores con más de 7 días: se borran solos (cada día 3:15 am Lima)
-- ---------------------------------------------------------------------
do $$
begin
    if exists (select 1 from pg_extension where extname = 'pg_cron') then
        perform cron.unschedule(jobid) from cron.job where jobname = 'auditoria_borradores_limpieza';
        perform cron.schedule('auditoria_borradores_limpieza', '15 8 * * *',
            $q$delete from public.auditoria_borradores where actualizado_en < now() - interval '7 days'$q$);
    else
        raise notice 'pg_cron no está activado: los borradores viejos no se borrarán solos.';
    end if;
end $$;

-- ---------------------------------------------------------------------
-- Control de versiones
-- ---------------------------------------------------------------------
select public.registrar_migracion(24, '024_auditoria_modelos');
