-- =====================================================================
-- 019 · MANPOWER: NADIE REGISTRA HORAS EN "GENERAL"
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/010 (registro de scripts).
--
-- Regla acordada (2026-11-30):
--   "General" = registro de Manpower sin actividad (pendiente_id vacío).
--   - Ningún rol (admin incluido) puede crear un registro sin actividad.
--   - Ningún registro puede quedar sin actividad al editarlo: un registro
--     viejo de General solo se puede reasignar a una actividad real
--     (con las reglas de justificación de siempre) o eliminar.
--   - Las horas ya registradas en General se conservan y siguen contando
--     (Recursos: barra "General (sin actividad)"). No se borran ni se
--     reasignan solas.
-- =====================================================================

create or replace function public.manpower_sin_general()
returns trigger
language plpgsql
as $function$
begin
    if new.pendiente_id is null then
        if TG_OP = 'UPDATE' and old.pendiente_id is null then
            raise exception 'Este registro está en "General", que ya no admite horas. Reasígnalo a una actividad o elimínalo.';
        end if;
        raise exception 'No se pueden registrar horas en "General": elige una actividad.';
    end if;
    return new;
end;
$function$;

drop trigger if exists trg_manpower_sin_general on public.manpower_registros;
create trigger trg_manpower_sin_general
    before insert or update on public.manpower_registros
    for each row execute function public.manpower_sin_general();

select public.registrar_migracion(19, '019_manpower_sin_general');
