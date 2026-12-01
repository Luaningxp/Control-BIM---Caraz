-- =====================================================================
-- 022 · Dashboard de issues de Revizto (pestaña "Issues Revizto")
--
-- Qué hace:
--   1. revizto_config  : proyecto elegido, región y resultado de la última
--                        actualización. Lo LEEN todos los usuarios; nadie lo
--                        escribe desde la app (solo la función "revizto").
--   2. revizto_secreto : tokens de Revizto y la clave de la tarea diaria.
--                        NADIE lo lee ni escribe desde la app (sin políticas RLS);
--                        solo la función "revizto" con la service role.
--   3. revizto_issues  : copia de los issues del proyecto (solo los campos del
--                        dashboard + el JSON original). Lectura para todos.
--   4. Tarea diaria 11:00 pm Lima (04:00 UTC) que llama a la función
--      "revizto" para actualizar los issues (pg_cron + pg_net).
--
-- Requisitos: pg_cron activado (ya lo está desde el 002). pg_net se activa aquí.
-- Se puede ejecutar varias veces sin perder datos.
-- =====================================================================

create extension if not exists pgcrypto with schema extensions;
create extension if not exists pg_net;

-- ---------------------------------------------------------------------
-- 1. Configuración (una sola fila, id = 1)
-- ---------------------------------------------------------------------
create table if not exists public.revizto_config (
    id                   int primary key default 1 check (id = 1),
    region               text,                 -- p. ej. virginia, ireland, frankfurt
    proyecto_uuid        text,
    proyecto_nombre      text,
    conectado_por        uuid,
    conectado_en         timestamptz,
    url_funcion          text,                 -- URL de la Edge Function "revizto"
    ultima_sync          timestamptz,
    ultima_sync_estado   text,                 -- 'ok' | 'error: ...'
    ultima_sync_detalle  jsonb
);

insert into public.revizto_config (id, url_funcion)
values (1, 'https://zsrczkdpluafuoczfokw.supabase.co/functions/v1/revizto')
on conflict (id) do nothing;

alter table public.revizto_config enable row level security;
drop policy if exists revizto_config_select on public.revizto_config;
create policy revizto_config_select on public.revizto_config
    for select to authenticated using (true);
revoke insert, update, delete, truncate, references, trigger on public.revizto_config from anon, authenticated;

-- ---------------------------------------------------------------------
-- 2. Secretos (una sola fila). Sin políticas: invisible para la app.
-- ---------------------------------------------------------------------
create table if not exists public.revizto_secreto (
    id             int primary key default 1 check (id = 1),
    access_token   text,
    refresh_token  text,
    expira_en      timestamptz,
    cron_secret    text not null default encode(extensions.gen_random_bytes(24), 'hex')
);

insert into public.revizto_secreto (id) values (1) on conflict (id) do nothing;

alter table public.revizto_secreto enable row level security;
drop policy if exists revizto_secreto_nada on public.revizto_secreto;
revoke all on public.revizto_secreto from anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. Issues
-- ---------------------------------------------------------------------
create table if not exists public.revizto_issues (
    uuid             text primary key,
    numero           int,
    titulo           text,
    estado           text,
    cerrado          boolean not null default false,
    prioridad        text,
    asignado         text,
    autor            text,
    sello            text,       -- abreviatura del sello (especialidad)
    sello_nombre     text,
    tags             text[] not null default '{}',
    subcontratas     text[] not null default '{}',   -- etiquetas A-
    tipos            text[] not null default '{}',   -- etiquetas B-
    especialista     text,                           -- 'Sí' | 'No' | null (etiquetas C-)
    creado           timestamptz,
    actualizado      timestamptz,
    vence            date,
    cerrado_en       timestamptz,
    datos            jsonb,                          -- issue original de Revizto
    sincronizado_en  timestamptz not null default now()
);

create index if not exists revizto_issues_cerrado_idx on public.revizto_issues (cerrado);
create index if not exists revizto_issues_sello_idx on public.revizto_issues (sello);

alter table public.revizto_issues enable row level security;
drop policy if exists revizto_issues_select on public.revizto_issues;
create policy revizto_issues_select on public.revizto_issues
    for select to authenticated using (true);
revoke insert, update, delete, truncate, references, trigger on public.revizto_issues from anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. Tarea diaria
-- ---------------------------------------------------------------------
create or replace function public.revizto_disparar_sync()
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
    v_url    text;
    v_secret text;
begin
    select url_funcion into v_url from public.revizto_config where id = 1;
    select cron_secret into v_secret from public.revizto_secreto where id = 1;
    if v_url is null or v_secret is null then
        return null;
    end if;
    return net.http_post(
        url     := v_url,
        headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', v_secret),
        body    := jsonb_build_object('accion', 'sincronizar', 'origen', 'cron'),
        timeout_milliseconds := 120000
    );
end $$;

revoke all on function public.revizto_disparar_sync() from public, anon, authenticated;

do $$
begin
    if exists (select 1 from pg_extension where extname = 'pg_cron') then
        perform cron.unschedule(jobid) from cron.job where jobname = 'revizto_sync_diaria';
        -- 04:00 UTC = 11:00 pm hora Lima
        perform cron.schedule('revizto_sync_diaria', '0 4 * * *',
                              'select public.revizto_disparar_sync();');
    else
        raise notice 'pg_cron no está activado: la actualización diaria de Revizto no quedó programada.';
    end if;
end $$;

-- ---------------------------------------------------------------------
-- Control de versiones
-- ---------------------------------------------------------------------
select public.registrar_migracion(22, '022_revizto_issues');
