-- =====================================================================
-- 021 · USUARIOS: DAR DE BAJA, REACTIVAR Y ELIMINAR
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/020 (rol visitante y funciones de usuarios).
--
-- Regla acordada (2026-11-30). Solo rol admin (admin o coordinador).
-- Nadie se lo aplica a sí mismo y nunca se queda la base sin admin activo.
--   Dar de baja (confirmar escribiendo "Dar de baja"):
--     - No puede iniciar sesión (auth.users.banned_until) y, mientras su
--       sesión abierta no venza, no puede modificar nada (cuenta como visitante).
--     - Sale de las listas del equipo. Su historial queda intacto.
--     - Se puede Reactivar.
--   Eliminar (alerta con lo que se borra + escribir "Eliminar"):
--     - Se BORRAN: sus horas de Manpower, descansos, descansos médicos,
--       trabajos extra y sus asignaciones como recurso.
--     - Quedan SIN responsable las actividades donde lo era.
--     - Se conservan sin su nombre: actividades que creó, reprogramaciones,
--       cambios CDE e historial de estados. Las fotos PPC cerradas no cambian.
--     - No se puede deshacer.
-- =====================================================================

-- 1) Marca de baja
alter table public.perfiles add column if not exists dado_de_baja_en timestamptz;
alter table public.perfiles add column if not exists dado_de_baja_por uuid;

-- 2) Un usuario dado de baja, aunque su sesión siga abierta, no escribe nada
create or replace function public.app_es_visitante()
returns boolean
language sql
stable security definer
set search_path = public
as $function$
    select auth.uid() is not null
       and coalesce((select case when p.dado_de_baja_en is not null then 'baja'
                                 else lower(trim(coalesce(p.rol, ''))) end
                     from public.perfiles p where p.id = auth.uid()), '')
           not in ('admin', 'coordinador_bim', 'supervisor_bim', 'operador');
$function$;

-- Un admin dado de baja deja de ser admin
create or replace function public.manpower_es_admin()
returns boolean
language sql
stable security definer
set search_path = public
as $function$
    select exists (
        select 1 from public.perfiles
        where id = auth.uid()
          and dado_de_baja_en is null
          and lower(trim(coalesce(rol, ''))) in ('admin', 'coordinador_bim')
    );
$function$;

-- Mensaje del bloqueo (sql/020) que también cubre al dado de baja
create or replace function public.bloquear_visitante()
returns trigger
language plpgsql
security definer
set search_path = public
as $function$
begin
    if public.app_es_visitante() then
        raise exception 'Tu usuario es visitante (solo lectura) o fue dado de baja: no puede modificar datos.';
    end if;
    return null;
end;
$function$;

-- 3) Validaciones comunes
create or replace function public.usuarios_validar_accion(p_usuario uuid, p_accion text)
returns void
language plpgsql
stable security definer
set search_path = public
as $function$
declare
    v_rol text;
begin
    if not public.manpower_es_admin() then
        raise exception 'Solo los administradores pueden % usuarios.', p_accion;
    end if;
    if p_usuario = auth.uid() then
        raise exception 'No puedes % tu propio usuario.', p_accion;
    end if;
    select lower(trim(coalesce(rol, ''))) into v_rol from public.perfiles where id = p_usuario;
    if not found then
        raise exception 'Usuario no encontrado.';
    end if;
    if v_rol in ('admin', 'coordinador_bim')
       and not exists (select 1 from public.perfiles
                       where id <> p_usuario and dado_de_baja_en is null
                         and lower(trim(coalesce(rol, ''))) in ('admin', 'coordinador_bim')) then
        raise exception 'No se puede % al último administrador.', p_accion;
    end if;
end;
$function$;

revoke execute on function public.usuarios_validar_accion(uuid, text) from public, anon, authenticated;

-- 4) Dar de baja
create or replace function public.admin_dar_de_baja(p_usuario uuid)
returns void
language plpgsql
security definer
set search_path = public
as $function$
begin
    perform public.usuarios_validar_accion(p_usuario, 'dar de baja');
    update public.perfiles
       set dado_de_baja_en = coalesce(dado_de_baja_en, now()), dado_de_baja_por = auth.uid()
     where id = p_usuario;
    update auth.users set banned_until = 'infinity', updated_at = now() where id = p_usuario;
end;
$function$;

-- 5) Reactivar
create or replace function public.admin_reactivar_usuario(p_usuario uuid)
returns void
language plpgsql
security definer
set search_path = public
as $function$
begin
    if not public.manpower_es_admin() then
        raise exception 'Solo los administradores pueden reactivar usuarios.';
    end if;
    update public.perfiles set dado_de_baja_en = null, dado_de_baja_por = null where id = p_usuario;
    if not found then
        raise exception 'Usuario no encontrado.';
    end if;
    update auth.users set banned_until = null, updated_at = now() where id = p_usuario;
end;
$function$;

-- 6) Lo que se borraría / quedaría sin nombre al eliminar (para la alerta)
create or replace function public.admin_resumen_eliminar(p_usuario uuid)
returns jsonb
language plpgsql
stable security definer
set search_path = public
as $function$
begin
    if not public.manpower_es_admin() then
        raise exception 'Solo los administradores pueden eliminar usuarios.';
    end if;
    return jsonb_build_object(
        'horas_registros',   (select count(*) from public.manpower_registros where usuario_id = p_usuario),
        'horas_total',       (select coalesce(round(sum(coalesce(horas, porcentaje_dia * 9.33 / 100))::numeric, 1), 0)
                              from public.manpower_registros where usuario_id = p_usuario),
        'descansos',         (select count(*) from public.descansos where usuario_id = p_usuario),
        'descansos_medicos', (select count(*) from public.descansos_medicos where usuario_id = p_usuario),
        'trabajos_extra',    (select count(*) from public.trabajos_extra where usuario_id = p_usuario),
        'recurso_en',        (select count(*) from public.actividad_recursos where usuario_id = p_usuario),
        'responsable_de',    (select count(*) from public.pendientes_bim where responsable_id = p_usuario),
        'actividades_creadas', (select count(*) from public.pendientes_bim where user_id = p_usuario),
        'reprogramaciones',  (select count(*) from public.reprogramaciones_bim where usuario_id = p_usuario),
        'cambios_cde',       (select count(*) from public.transiciones_cde where usuario_id = p_usuario)
    );
end;
$function$;

-- 7) Eliminar (borrado real, no se puede deshacer)
create or replace function public.admin_eliminar_usuario(p_usuario uuid)
returns void
language plpgsql
security definer
set search_path = public
as $function$
declare
    v_sub    text := current_setting('request.jwt.claim.sub', true);
    v_claims text := current_setting('request.jwt.claims', true);
begin
    perform public.usuarios_validar_accion(p_usuario, 'eliminar');

    -- Borrado como tarea interna: las reglas de Manpower (semana cerrada,
    -- justificación) y de cierre no aplican a una limpieza ordenada por el admin.
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claims', '', true);

    -- Se conservan sin su nombre
    update public.pendientes_bim set user_id = null where user_id = p_usuario;
    update public.transiciones_cde set usuario_id = null where usuario_id = p_usuario;

    -- Se borran (o quedan sin responsable) por las llaves de la base:
    -- manpower_registros, descansos, descansos_medicos, trabajos_extra,
    -- actividad_recursos (borrar) · pendientes_bim.responsable_id,
    -- reprogramaciones_bim.usuario_id (vaciar)
    delete from public.perfiles where id = p_usuario;
    delete from auth.users where id = p_usuario;

    perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
    perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
end;
$function$;

revoke execute on function public.admin_dar_de_baja(uuid) from public, anon;
revoke execute on function public.admin_reactivar_usuario(uuid) from public, anon;
revoke execute on function public.admin_resumen_eliminar(uuid) from public, anon;
revoke execute on function public.admin_eliminar_usuario(uuid) from public, anon;
grant execute on function public.admin_dar_de_baja(uuid) to authenticated;
grant execute on function public.admin_reactivar_usuario(uuid) to authenticated;
grant execute on function public.admin_resumen_eliminar(uuid) to authenticated;
grant execute on function public.admin_eliminar_usuario(uuid) to authenticated;

select public.registrar_migracion(21, '021_usuarios_baja_eliminar');
