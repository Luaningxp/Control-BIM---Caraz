-- =====================================================================
-- 018 · "ES PLANIFICACIÓN, NO REGISTRAR" (solo administradores)
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/001 (manpower_es_admin) y sql/010 (registro).
--
-- Regla acordada (2026-11-28):
--   Cuando un administrador (BIM Manager / Coordinador, rol admin o
--   coordinador_bim) cambia fechas de una actividad y elige "Es
--   planificación, no registrar":
--     - no se crea registro en reprogramaciones_bim (ni ×N, ni Pareto,
--       ni PPC la cuenta como reprogramada);
--     - la línea base (fecha_inicio_original y fecha_fin_original) pasa a
--       ser la fecha actual de la actividad.
--   Nadie más puede cambiar la línea base: el trigger linea_base_pendientes
--   la sigue bloqueando para cualquier otra actualización.
--   Las reprogramaciones ya registradas y las fotos de PPC congeladas no
--   se tocan.
-- =====================================================================

-- 1) El trigger de línea base deja pasar el cambio SOLO cuando viene de la
--    función planificar_linea_base (marca interna de la transacción, que
--    la app no puede poner).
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
    NEW.fecha_inicio_original := coalesce(OLD.fecha_inicio_original, NEW.fecha_inicio_original, NEW.fecha_inicio_programado);
    NEW.fecha_fin_original    := coalesce(OLD.fecha_fin_original,    NEW.fecha_fin_original,    NEW.fecha_fin);
  else
    NEW.fecha_inicio_original := coalesce(NEW.fecha_inicio_original, NEW.fecha_inicio_programado);
    NEW.fecha_fin_original    := coalesce(NEW.fecha_fin_original,    NEW.fecha_fin);
  end if;
  return NEW;
end;
$function$;

-- 2) Función que usa la app después de guardar las fechas nuevas.
create or replace function public.planificar_linea_base(p_id bigint)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
    if not public.manpower_es_admin() then
        raise exception 'Solo los administradores pueden cambiar fechas sin registrar la reprogramación.';
    end if;
    if not exists (select 1 from public.pendientes_bim where id = p_id) then
        raise exception 'La actividad % no existe.', p_id;
    end if;

    perform set_config('app.planificar_linea_base', 'on', true);
    update public.pendientes_bim set fecha_fin = fecha_fin where id = p_id;
    perform set_config('app.planificar_linea_base', '', true);
end;
$function$;

revoke execute on function public.planificar_linea_base(bigint) from public, anon;
grant  execute on function public.planificar_linea_base(bigint) to authenticated;

select public.registrar_migracion(18, '018_planificar_sin_reprogramar');
