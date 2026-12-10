-- =====================================================================
-- 028 · Visor 3D: modelos del proyecto guardados en Cloudflare R2
--
-- Los archivos .glb viven en un bucket PRIVADO de Cloudflare R2. Esta tabla
-- guarda solo sus datos (uno por modelo, SOLO LA ÚLTIMA VERSIÓN).
-- Subir, reemplazar y eliminar pasa por la Edge Function "visor-modelos",
-- que revisa el rol y firma enlaces temporales a R2
-- (supabase/functions/visor-modelos). La app solo LEE esta tabla.
--
-- Permisos:
--   ver y descargar      = todos (visitante incluido)
--   subir / reemplazar   = admin, coordinador BIM y supervisores BIM
--   eliminar             = admin y coordinador BIM
--
-- clave = identificador del modelo: scene.extras.modelo_id del .glb (UniqueId de
-- ProjectInformation) o, si no viene, el nombre del archivo Revit. Subir otro
-- .glb con la misma clave REEMPLAZA al anterior (el archivo viejo se borra de R2).
-- Se puede ejecutar varias veces sin perder datos.
-- =====================================================================

create table if not exists public.visor_modelos (
    id                bigint generated always as identity primary key,
    clave             text not null check (length(trim(clave)) between 1 and 300),
    nombre            text not null,                -- nombre mostrado (archivo Revit o .glb)
    archivo_glb       text not null,                -- nombre del .glb subido
    objeto            text not null,                -- ruta del archivo dentro del bucket R2
    peso              bigint not null default 0,    -- bytes
    fecha_export      text,                         -- tal como viene en scene.extras
    version_addin     text,
    elementos         integer,
    extras            jsonb not null default '{}'::jsonb,  -- scene.extras sin listas largas
    subido_por        uuid references auth.users(id) on delete set null,
    subido_por_nombre text,
    subido_en         timestamptz not null default now()
);

create unique index if not exists visor_modelos_clave_uq on public.visor_modelos (clave);

alter table public.visor_modelos enable row level security;
drop policy if exists visor_modelos_select on public.visor_modelos;
create policy visor_modelos_select on public.visor_modelos
    for select to authenticated using (true);

-- Solo lectura para la app: escribe la Edge Function (service role)
revoke insert, update, delete on public.visor_modelos from authenticated, anon;
grant select on public.visor_modelos to authenticated;

-- ---------------------------------------------------------------------
-- Control de versiones
-- ---------------------------------------------------------------------
select public.registrar_migracion(28, '028_visor_modelos');
