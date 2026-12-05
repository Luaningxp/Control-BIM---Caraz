-- =====================================================================
-- 026 · ELIMINAR REPROGRAMACIONES (solo administradores)
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/001 (manpower_es_admin), sql/010 (registro), sql/015 (fotos
--           del PPC) y sql/018 (línea base).
--
-- Regla acordada (2026-12-05):
--   Un administrador (BIM Manager / Coordinador: manpower_es_admin) puede
--   eliminar una reprogramación desde el historial ×N de la actividad, por
--   ejemplo cuando fue un error de programación de un supervisor.
--     - Las fechas actuales de la actividad NO cambian: el cambio pasa a
--       considerarse planificación, no reprogramación.
--     - Línea base (fecha_inicio_original / fecha_fin_original):
--         · si quedan reprogramaciones con fechas: la fecha anterior de la
--           más antigua que quede;
--         · si no queda ninguna: la fecha actual de la actividad (igual que
--           "Es planificación, no registrar");
--         · si solo quedan reprogramaciones migradas (sin fechas): no cambia.
--     - Si se elimina una reprogramación intermedia o la última, la
--       reprogramación anterior hereda su fecha nueva (la secuencia de
--       fechas no se rompe).
--     - PPC: se recalcula al momento la semana en curso (vista viva) y las
--       fotos de semanas cerradas donde la actividad aparecía antes o
--       aparece ahora (incluido el PPC por responsable).
--     - Deja de contar en el Pareto, el contador ×N y "Reprogramadas".
--     - Antes de borrarla se guarda una copia completa en
--       reprogramaciones_eliminadas (quién, cuándo, motivo opcional).
--       Solo los admins la leen. No hay botón para restaurar.
--   Nadie puede borrar reprogramaciones directamente en la tabla
--   (ni supervisores, ni admins): solo con la función eliminar_reprogramacion.
-- =====================================================================

do $$
begin
    if to_regprocedure('public.ppc_actualizar_foto(date, jsonb)') is null then
        raise exception 'Falta ejecutar sql/015_ppc_sin_archivadas.sql antes de este script.';
    end if;
    if to_regprocedure('public.planificar_linea_base(bigint)') is null then
        raise exception 'Falta ejecutar sql/018_planificar_sin_reprogramar.sql antes de este script.';
    end if;
end $$;

-- ---------------------------------------------------------------------
-- 1) AUDITORÍA: copia de cada reprogramación eliminada
-- ---------------------------------------------------------------------
create table if not exists public.reprogramaciones_eliminadas (
    id                  bigint generated always as identity primary key,
    reprogramacion_id   bigint not null,
    pendiente_id        bigint not null,
    datos               jsonb  not null,          -- copia completa del registro borrado
    motivo              text,
    linea_base_antes    jsonb,
    linea_base_despues  jsonb,
    heredada_por        bigint,                   -- reprogramación anterior que heredó su fecha nueva
    eliminado_por       uuid default auth.uid(),
    eliminado_en        timestamptz not null default now()
);

create index if not exists reprogramaciones_eliminadas_pendiente_idx
    on public.reprogramaciones_eliminadas (pendiente_id);

alter table public.reprogramaciones_eliminadas enable row level security;

drop policy if exists reprog_elim_select on public.reprogramaciones_eliminadas;
create policy reprog_elim_select on public.reprogramaciones_eliminadas
    for select to authenticated using (public.manpower_es_admin());
-- Sin políticas de escritura: solo la función eliminar_reprogramacion escribe.
revoke insert, update, delete on public.reprogramaciones_eliminadas from anon, authenticated;

-- Bloqueo de escritura para visitantes (igual que el resto de tablas, sql/020)
do $$
begin
    if to_regprocedure('public.bloquear_visitante()') is not null then
        execute 'drop trigger if exists trg_bloqueo_visitante on public.reprogramaciones_eliminadas';
        execute 'create trigger trg_bloqueo_visitante before insert or update or delete on public.reprogramaciones_eliminadas
                 for each statement execute function public.bloquear_visitante()';
    end if;
end $$;

-- ---------------------------------------------------------------------
-- 2) NADIE BORRA REPROGRAMACIONES DIRECTAMENTE
--    (antes: is_admin_o_coordinador, que incluía al Supervisor BIM)
-- ---------------------------------------------------------------------
drop policy if exists reprog_delete on public.reprogramaciones_bim;

-- ---------------------------------------------------------------------
-- 3) TRIGGER DE LÍNEA BASE: además de "planificar" (018), acepta una
--    línea base fijada por eliminar_reprogramacion (marca interna de la
--    transacción, que la app no puede poner).
-- ---------------------------------------------------------------------
create or replace function public.trg_pendientes_linea_base()
returns trigger
language plpgsql
as $function$
begin
  if TG_OP = 'UPDATE' then
    if coalesce(current_setting('app.planificar_linea_base', true), '') = 'on' then
      NEW.fecha_inicio_original := NEW.fecha_inicio_programado;
      NEW.fecha_fin_original    := NEW.fecha_fin;
      return NEW;
    end if;
    if coalesce(current_setting('app.linea_base_fija', true), '') = 'on' then
      NEW.fecha_inicio_original := nullif(current_setting('app.linea_base_inicio', true), '')::date;
      NEW.fecha_fin_original    := nullif(current_setting('app.linea_base_fin', true), '')::date;
      return NEW;
    end if;
    NEW.fecha_inicio_original := coalesce(OLD.fecha_inicio_original, NEW.fecha_inicio_original, NEW.fecha_inicio_programado);
    NEW.fecha_fin_original    := coalesce(OLD.fecha_fin_original,    NEW.fecha_fin_original,    NEW.fecha_fin);
  else
    NEW.fecha_inicio_original := coalesce(NEW.fecha_inicio_original, NEW.fecha_inicio_programado);
    NEW.fecha_fin_original    := coalesce(NEW.fecha_fin_original,    NEW.fecha_fin);
  end if;
  return NEW;
end;
$function$;

-- ---------------------------------------------------------------------
-- 4) FUNCIÓN QUE USA LA APP
-- ---------------------------------------------------------------------
create or replace function public.eliminar_reprogramacion(p_id bigint, p_motivo text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
    r        public.reprogramaciones_bim%rowtype;
    t        record;
    v_prev   bigint;
    v_oldest record;
    v_ini    date;
    v_fin    date;
    v_fijar  boolean := true;
    v_antes  date[] := '{}';
    v_calc   jsonb;
    v_fotos  int := 0;
    w        record;
begin
    if not public.manpower_es_admin() then
        raise exception 'Solo los administradores pueden eliminar reprogramaciones.';
    end if;

    select * into r from public.reprogramaciones_bim where id = p_id for update;
    if not found then
        raise exception 'La reprogramación % no existe.', p_id;
    end if;

    select id, fecha_inicio_programado, fecha_fin, fecha_inicio_original, fecha_fin_original
      into t
      from public.pendientes_bim where id = r.pendiente_id for update;

    -- Semanas congeladas donde la actividad aparece ANTES de eliminar
    for w in select semana::date as lunes from public.snapshots_semanales where version = 2 loop
        v_calc := public.ppc_calcular_semana(w.lunes);
        if exists (select 1 from jsonb_array_elements_text(coalesce(v_calc->'ids_ppc', '[]'::jsonb)) x
                   where x::bigint = r.pendiente_id) then
            v_antes := v_antes || w.lunes;
        end if;
    end loop;

    -- La reprogramación anterior (con fechas) hereda la fecha nueva
    if not coalesce(r.es_migrada, false) then
        select p.id into v_prev
          from public.reprogramaciones_bim p
         where p.pendiente_id = r.pendiente_id and p.id <> r.id
           and coalesce(p.es_migrada, false) = false
           and (p.created_at, p.id) < (r.created_at, r.id)
         order by p.created_at desc, p.id desc
         limit 1;
        if v_prev is not null then
            update public.reprogramaciones_bim
               set fin_nuevo    = coalesce(r.fin_nuevo, fin_nuevo),
                   inicio_nuevo = coalesce(r.inicio_nuevo, inicio_nuevo)
             where id = v_prev;
        end if;
    end if;

    delete from public.reprogramaciones_bim where id = r.id;

    -- Nueva línea base
    select p.inicio_anterior, p.fin_anterior into v_oldest
      from public.reprogramaciones_bim p
     where p.pendiente_id = r.pendiente_id and coalesce(p.es_migrada, false) = false
     order by p.created_at asc, p.id asc
     limit 1;
    if found then
        v_ini := coalesce(v_oldest.inicio_anterior, t.fecha_inicio_programado);
        v_fin := coalesce(v_oldest.fin_anterior, t.fecha_fin);
    elsif exists (select 1 from public.reprogramaciones_bim p
                  where p.pendiente_id = r.pendiente_id and coalesce(p.es_migrada, false)) then
        v_fijar := false;   -- solo quedan migradas: la línea base no cambia
        v_ini := t.fecha_inicio_original;
        v_fin := t.fecha_fin_original;
    else
        v_ini := t.fecha_inicio_programado;
        v_fin := t.fecha_fin;
    end if;

    if v_fijar then
        perform set_config('app.linea_base_fija', 'on', true);
        perform set_config('app.linea_base_inicio', coalesce(v_ini::text, ''), true);
        perform set_config('app.linea_base_fin', coalesce(v_fin::text, ''), true);
        update public.pendientes_bim set fecha_fin = fecha_fin where id = r.pendiente_id;
        perform set_config('app.linea_base_fija', '', true);
        perform set_config('app.linea_base_inicio', '', true);
        perform set_config('app.linea_base_fin', '', true);
    end if;

    insert into public.reprogramaciones_eliminadas
        (reprogramacion_id, pendiente_id, datos, motivo, linea_base_antes, linea_base_despues, heredada_por, eliminado_por)
    values
        (r.id, r.pendiente_id, to_jsonb(r), nullif(trim(coalesce(p_motivo, '')), ''),
         jsonb_build_object('inicio', t.fecha_inicio_original, 'fin', t.fecha_fin_original),
         jsonb_build_object('inicio', v_ini, 'fin', v_fin),
         v_prev, auth.uid());

    -- Recalcular las fotos donde aparecía antes o aparece ahora
    for w in select semana::date as lunes from public.snapshots_semanales where version = 2 loop
        v_calc := public.ppc_calcular_semana(w.lunes);
        if w.lunes = any (v_antes)
           or exists (select 1 from jsonb_array_elements_text(coalesce(v_calc->'ids_ppc', '[]'::jsonb)) x
                      where x::bigint = r.pendiente_id) then
            perform public.ppc_actualizar_foto(w.lunes, v_calc);
            v_fotos := v_fotos + 1;
        end if;
    end loop;

    return jsonb_build_object(
        'ok', true,
        'fecha_inicio_original', v_ini,
        'fecha_fin_original', v_fin,
        'heredada_por', v_prev,
        'fotos_recalculadas', v_fotos);
end;
$function$;

revoke execute on function public.eliminar_reprogramacion(bigint, text) from public, anon;
grant  execute on function public.eliminar_reprogramacion(bigint, text) to authenticated;

select public.registrar_migracion(26, '026_eliminar_reprogramaciones');
