-- =====================================================================
-- 031 · EL COORDINADOR TIENE SIEMPRE LOS PERMISOS MÁXIMOS
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/010 (registrar_migracion), sql/020 y sql/021.
--
-- Regla: admin y coordinador (rol coordinador_bim) tienen los permisos
-- máximos, decididos por ROL (manpower_es_admin) y no por cargo.
-- Dos funciones aún usaban la regla vieja (rol = 'admin' o cargo
-- 'BIM Manager') y dejaban fuera al coordinador:
--   1) admin_update_password: cambiar la contraseña de cualquier usuario
--      (también la del BIM Manager).
--   2) transicionar_cde: pasar un contenedor del CDE a Archived.
-- Un visitante o un usuario dado de baja nunca pasa.
-- =====================================================================

-- 1) Cambiar contraseña: admin o coordinador
create or replace function public.admin_update_password(target_user_id uuid, new_password text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $function$
begin
    if public.app_es_visitante() or not public.manpower_es_admin() then
        return jsonb_build_object('ok', false, 'error', 'Solo el administrador o el coordinador pueden cambiar contraseñas');
    end if;

    if length(coalesce(new_password, '')) < 6 then
        return jsonb_build_object('ok', false, 'error', 'La contraseña debe tener al menos 6 caracteres');
    end if;

    if not exists (select 1 from auth.users where id = target_user_id) then
        return jsonb_build_object('ok', false, 'error', 'Usuario no encontrado');
    end if;

    update auth.users
    set encrypted_password = extensions.crypt(new_password, extensions.gen_salt('bf')),
        updated_at = now()
    where id = target_user_id;

    return jsonb_build_object('ok', true);
end;
$function$;

revoke execute on function public.admin_update_password(uuid, text) from public, anon;
grant execute on function public.admin_update_password(uuid, text) to authenticated;

-- 2) Transiciones del CDE: admin o coordinador pueden cualquier transición
--    (incluido Archived y sacar de Archived). Supervisor: cualquiera menos
--    Archived. Modelador: igual que antes (WIP <-> Shared en lo suyo).
create or replace function public.transicionar_cde(p_pendiente_id bigint, p_estado_nuevo text, p_aptitud_nueva text, p_comentario text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
    v_pendiente record;
    v_rol text;
    v_cargo text;
    v_admin boolean := public.manpower_es_admin();
    v_transicion_valida boolean := false;
begin
    if public.app_es_visitante() then
        return jsonb_build_object('ok', false, 'error', 'Sin permiso: tu usuario es de solo lectura');
    end if;

    select lower(trim(coalesce(rol, ''))), cargo into v_rol, v_cargo
    from public.perfiles where id = auth.uid();

    select * into v_pendiente from public.pendientes_bim where id = p_pendiente_id;
    if not found then
        return jsonb_build_object('ok', false, 'error', 'Contenedor no encontrado');
    end if;

    -- Si es modelador y no es su tarea, rechazar (igual que antes)
    if not v_admin and v_cargo = 'Modelador BIM' and v_pendiente.user_id <> auth.uid() then
        return jsonb_build_object('ok', false, 'error', 'Sin permiso sobre este contenedor');
    end if;

    -- Solo admin o coordinador pueden sacar de Archived
    if v_pendiente.estado_cde = 'Archived' and p_estado_nuevo <> 'Archived' and not v_admin then
        return jsonb_build_object('ok', false, 'error', 'Solo Admin/Coordinador pueden sacar tareas de Archivado');
    end if;

    if v_admin then
        v_transicion_valida := true;
    elsif (v_rol = 'supervisor_bim' or v_cargo = 'Supervisor BIM') and p_estado_nuevo <> 'Archived' then
        v_transicion_valida := true;
    elsif v_pendiente.estado_cde = 'WIP' and p_estado_nuevo = 'Shared' then
        v_transicion_valida := true;
    elsif v_pendiente.estado_cde = 'Shared' and p_estado_nuevo = 'WIP' then
        v_transicion_valida := true;
    end if;

    if not v_transicion_valida then
        return jsonb_build_object('ok', false, 'error',
            format('Transición %s → %s no permitida', v_pendiente.estado_cde, p_estado_nuevo));
    end if;

    update public.pendientes_bim
    set estado_cde = p_estado_nuevo,
        codigo_aptitud = coalesce(p_aptitud_nueva, codigo_aptitud),
        updated_at = now()
    where id = p_pendiente_id;

    if p_comentario is not null then
        update public.transiciones_cde
        set comentario = p_comentario
        where id = (select max(id) from public.transiciones_cde where pendiente_id = p_pendiente_id);
    end if;

    return jsonb_build_object('ok', true);
end;
$function$;

select public.registrar_migracion(31, '031_coordinador_permisos_maximos');
