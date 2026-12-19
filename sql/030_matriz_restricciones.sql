-- =====================================================================
-- 030 · IMPORTAR MATRIZ DE RESTRICCIONES (Excel de Oficina Técnica)
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/010 (registrar_migracion).
--
-- La app (Tabla > "Importar matriz") lee el Excel en el navegador y crea o
-- actualiza actividades. Para reconocer una actividad ya importada guarda en
-- ella la clave de la matriz: Clasificación + N° (el N° solo se repite entre
-- clasificaciones). También guarda la última descripción importada, para
-- avisar si la numeración se rompe (renumeración o N° reutilizado).
--
-- No cambia permisos: crear/editar actividades sigue con las reglas de
-- siempre (admin, coordinador y supervisor).
-- =====================================================================

alter table public.pendientes_bim add column if not exists matriz_clasificacion text;
alter table public.pendientes_bim add column if not exists matriz_numero        text;
alter table public.pendientes_bim add column if not exists matriz_descripcion   text;
alter table public.pendientes_bim add column if not exists matriz_importado_en  timestamptz;

comment on column public.pendientes_bim.matriz_clasificacion is 'Matriz de restricciones: Clasificación (clave junto con matriz_numero)';
comment on column public.pendientes_bim.matriz_numero        is 'Matriz de restricciones: N° de la fila';
comment on column public.pendientes_bim.matriz_descripcion   is 'Matriz de restricciones: última descripción importada (para detectar renumeraciones)';
comment on column public.pendientes_bim.matriz_importado_en  is 'Matriz de restricciones: última vez que la importación creó o actualizó la actividad';

-- Una misma fila de la matriz no puede quedar vinculada a dos actividades
-- (la clasificación se compara sin mayúsculas ni espacios extra).
create unique index if not exists idx_pendientes_matriz_clave
    on public.pendientes_bim (upper(btrim(matriz_clasificacion)), btrim(matriz_numero))
    where matriz_clasificacion is not null and matriz_numero is not null;

select public.registrar_migracion(30, '030_matriz_restricciones');
