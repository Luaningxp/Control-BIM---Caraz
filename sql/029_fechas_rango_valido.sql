-- =====================================================================
-- 029 · FECHAS CON AÑO VÁLIDO (2020–2035) + CORRECCIÓN DE LA ACTIVIDAD #144
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/010 (registrar_migracion) y sql/026 (eliminar_reprogramacion).
--
-- Problema (2026-12-18): la latencia del Dashboard marcaba 21446.9 días.
-- La actividad #144 "EXT-FALSA COLUMNA 2.10m" se creó con fin 08/12/0206
-- (año mal digitado). Al corregirla a 2026 se guardó como reprogramación
-- (#100: 0206-12-08 -> 2026-12-08) y la línea base quedó en el año 0206,
-- así que contaba 664 749 días de atraso.
--
-- Este script:
--   1) Elimina las reprogramaciones cuya fecha anterior tiene un año
--      menor a 2020 (correcciones de digitación, no reprogramaciones
--      reales) con la función de siempre (eliminar_reprogramacion): la
--      línea base pasa a la fecha anterior de la reprogramación real que
--      queda, se recalculan las fotos PPC afectadas y queda copia en
--      reprogramaciones_eliminadas. Para la #144: línea base = 08/12/2026.
--   2) Agrega un CHECK en pendientes_bim: toda fecha de la actividad
--      (inicio, fin, inicio/fin original, cierre) debe estar entre
--      2020-01-01 y 2035-12-31, o vacía. Si aún queda alguna fecha fuera
--      de rango, el CHECK se crea sin validar las filas viejas y se avisa
--      cuáles son (las nuevas y las que se editen sí se validan).
-- =====================================================================

-- 1) Reprogramaciones con fecha anterior de año inválido
do $$
declare
    v_admin uuid;
    r       record;
    v_res   jsonb;
begin
    -- eliminar_reprogramacion exige un administrador: se ejecuta en nombre
    -- del Coordinador BIM (o, si no hay, del BIM Manager).
    select id into v_admin
      from public.perfiles
     where dado_de_baja_en is null
       and lower(trim(coalesce(rol, ''))) in ('coordinador_bim', 'admin')
     order by (lower(trim(rol)) = 'coordinador_bim') desc
     limit 1;

    for r in
        select id, pendiente_id, inicio_anterior, fin_anterior
          from public.reprogramaciones_bim
         where coalesce(es_migrada, false) = false
           and (fin_anterior < date '2020-01-01' or inicio_anterior < date '2020-01-01')
         order by id
    loop
        if v_admin is null then
            raise exception 'No hay un administrador activo para eliminar la reprogramación %.', r.id;
        end if;
        perform set_config('request.jwt.claims',
                           json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
        perform set_config('request.jwt.claim.sub', v_admin::text, true);
        v_res := public.eliminar_reprogramacion(
                    r.id,
                    'Corrección de año mal digitado (sql/029): fecha anterior ' ||
                    coalesce(r.fin_anterior::text, r.inicio_anterior::text));
        raise notice 'Reprogramación % (actividad %) eliminada: %', r.id, r.pendiente_id, v_res;
    end loop;

    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.jwt.claim.sub', '', true);
end $$;

-- 2) CHECK de rango de fechas
do $$
declare
    v_malas text;
begin
    select string_agg(id::text, ', ' order by id) into v_malas
      from public.pendientes_bim
     where least(fecha_inicio_programado, fecha_fin, fecha_inicio_original, fecha_fin_original, fecha_cierre) < date '2020-01-01'
        or greatest(fecha_inicio_programado, fecha_inicio_original, fecha_fin, fecha_fin_original, fecha_cierre) > date '2035-12-31';

    alter table public.pendientes_bim drop constraint if exists pendientes_fechas_rango;
    alter table public.pendientes_bim add constraint pendientes_fechas_rango check (
        (fecha_inicio_programado is null or fecha_inicio_programado between date '2020-01-01' and date '2035-12-31') and
        (fecha_fin               is null or fecha_fin               between date '2020-01-01' and date '2035-12-31') and
        (fecha_inicio_original   is null or fecha_inicio_original   between date '2020-01-01' and date '2035-12-31') and
        (fecha_fin_original      is null or fecha_fin_original      between date '2020-01-01' and date '2035-12-31') and
        (fecha_cierre            is null or fecha_cierre            between date '2020-01-01' and date '2035-12-31')
    ) not valid;

    if v_malas is null then
        alter table public.pendientes_bim validate constraint pendientes_fechas_rango;
        raise notice 'Todas las fechas de actividades están entre 2020 y 2035. CHECK validado.';
    else
        raise warning 'Actividades con fechas fuera de 2020–2035 (corregir a mano): %', v_malas;
    end if;
end $$;

select public.registrar_migracion(29, '029_fechas_rango_valido');
