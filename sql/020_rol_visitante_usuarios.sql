-- =====================================================================
-- 020 · ROL VISITANTE (SOLO LECTURA) + CREAR USUARIOS Y CAMBIAR ROL
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/010 (registro de scripts).
--
-- Regla acordada (2026-11-30):
--   Visitante = solo visualización.
--   - No escribe en NINGUNA tabla de la base: ni directo, ni a través de
--     funciones (archivar, CDE, planificar, Manpower, etc.). Un disparador
--     por tabla lo detiene antes de cualquier cambio, aunque otra regla lo
--     permita o la función salte las políticas (security definer).
--   - Usuario sin rol o con un rol desconocido = visitante (mínimo privilegio).
--   - Las tareas automáticas (pg_cron) y el SQL Editor no tienen usuario:
--     no se bloquean.
--   Usuarios (Configuración > Usuarios, solo rol admin: admin o coordinador):
--   - admin_crear_usuario: correo + contraseña inicial + rol + cargo.
--     Queda confirmado, sin enviar correo.
--   - admin_cambiar_rol: cambia el rol de otro usuario. Nadie cambia su
--     propio rol y nunca se queda la base sin administradores.
--   - El rol ya no se puede cambiar con un UPDATE directo desde la app:
--     solo a través de admin_cambiar_rol.
--   - admin_update_password: un visitante nunca cambia contraseñas.
-- =====================================================================

-- 1) Rol válido nuevo
alter table public.perfiles drop constraint if exists perfiles_rol_check;
alter table public.perfiles add constraint perfiles_rol_check
    check (rol is null or rol = any (array['admin', 'coordinador_bim', 'supervisor_bim', 'operador', 'visitante']));

-- 2) ¿El usuario que llama es visitante? (sin usuario = SQL Editor / pg_cron = no)
create or replace function public.app_es_visitante()
returns boolean
language sql
stable security definer
set search_path = public
as $function$
    select auth.uid() is not null
       and coalesce((select lower(trim(coalesce(p.rol, '')))
                     from public.perfiles p where p.id = auth.uid()), '')
           not in ('admin', 'coordinador_bim', 'supervisor_bim', 'operador');
$function$;

grant execute on function public.app_es_visitante() to authenticated;

-- 3) Bloqueo de escritura para visitante en TODAS las tablas de public
create or replace function public.bloquear_visitante()
returns trigger
language plpgsql
security definer
set search_path = public
as $function$
begin
    if public.app_es_visitante() then
        raise exception 'Tu usuario es visitante (solo lectura): no puede modificar datos.';
    end if;
    return null;
end;
$function$;

do $$
declare
    r record;
begin
    for r in
        select c.relname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p')
          and not c.relispartition
    loop
        execute format('drop trigger if exists trg_bloqueo_visitante on public.%I', r.relname);
        execute format('create trigger trg_bloqueo_visitante before insert or update or delete on public.%I
                        for each statement execute function public.bloquear_visitante()', r.relname);
    end loop;
end;
$$;

-- Tablas de public que NO tienen el bloqueo (debe quedar vacío; lo usan las pruebas de roles)
create or replace function public.tablas_sin_bloqueo_visitante()
returns setof text
language sql
stable security definer
set search_path = public
as $function$
    select c.relname::text
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
      and not exists (select 1 from pg_trigger tg
                      where tg.tgrelid = c.oid and tg.tgname = 'trg_bloqueo_visitante'
                        and tg.tgenabled <> 'D')
    order by 1;
$function$;

revoke execute on function public.tablas_sin_bloqueo_visitante() from public, anon, authenticated;

-- 4) El rol solo cambia vía admin_cambiar_rol / admin_crear_usuario
create or replace function public.perfiles_rol_protegido()
returns trigger
language plpgsql
as $function$
begin
    if auth.uid() is not null
       and new.rol is distinct from old.rol
       and coalesce(current_setting('app.cambio_rol', true), '') <> 'on' then
        raise exception 'El rol solo se cambia desde Configuración > Usuarios (administradores).';
    end if;
    return new;
end;
$function$;

drop trigger if exists trg_perfiles_rol_protegido on public.perfiles;
create trigger trg_perfiles_rol_protegido
    before update on public.perfiles
    for each row execute function public.perfiles_rol_protegido();

-- 5) Cambiar el rol de otro usuario (solo admin / coordinador)
create or replace function public.admin_cambiar_rol(p_usuario uuid, p_rol text)
returns void
language plpgsql
security definer
set search_path = public
as $function$
declare
    v_rol text := lower(trim(coalesce(p_rol, '')));
    v_actual text;
begin
    if not public.manpower_es_admin() then
        raise exception 'Solo los administradores pueden cambiar roles.';
    end if;
    if v_rol not in ('admin', 'coordinador_bim', 'supervisor_bim', 'operador', 'visitante') then
        raise exception 'Rol no válido: %', p_rol;
    end if;
    if p_usuario = auth.uid() then
        raise exception 'No puedes cambiar tu propio rol.';
    end if;
    select lower(trim(coalesce(rol, ''))) into v_actual from public.perfiles where id = p_usuario;
    if not found then
        raise exception 'Usuario no encontrado.';
    end if;
    if v_actual in ('admin', 'coordinador_bim') and v_rol not in ('admin', 'coordinador_bim')
       and not exists (select 1 from public.perfiles
                       where id <> p_usuario
                         and lower(trim(coalesce(rol, ''))) in ('admin', 'coordinador_bim')) then
        raise exception 'No se puede quitar el último administrador.';
    end if;

    perform set_config('app.cambio_rol', 'on', true);
    update public.perfiles set rol = v_rol where id = p_usuario;
    perform set_config('app.cambio_rol', 'off', true);
end;
$function$;

revoke execute on function public.admin_cambiar_rol(uuid, text) from public, anon;
grant execute on function public.admin_cambiar_rol(uuid, text) to authenticated;

-- 6) Crear un usuario ya confirmado (solo admin / coordinador)
create or replace function public.admin_crear_usuario(p_email text, p_password text, p_rol text, p_cargo text default null)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $function$
declare
    v_email text := lower(trim(coalesce(p_email, '')));
    v_rol   text := lower(trim(coalesce(p_rol, '')));
    v_cargo text := nullif(trim(coalesce(p_cargo, '')), '');
    v_id    uuid := gen_random_uuid();
begin
    if not public.manpower_es_admin() then
        raise exception 'Solo los administradores pueden crear usuarios.';
    end if;
    if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
        raise exception 'Correo no válido.';
    end if;
    if length(coalesce(p_password, '')) < 6 then
        raise exception 'La contraseña debe tener al menos 6 caracteres.';
    end if;
    if v_rol not in ('admin', 'coordinador_bim', 'supervisor_bim', 'operador', 'visitante') then
        raise exception 'Rol no válido: %', p_rol;
    end if;
    if exists (select 1 from auth.users u where lower(u.email) = v_email) then
        raise exception 'Ya existe un usuario con el correo %.', v_email;
    end if;

    insert into auth.users (
        instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
        raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
        confirmation_token, recovery_token, email_change, email_change_token_new,
        email_change_token_current, phone_change, phone_change_token, reauthentication_token)
    values (
        '00000000-0000-0000-0000-000000000000', v_id, 'authenticated', 'authenticated', v_email,
        crypt(p_password, gen_salt('bf')), now(),
        '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb, now(), now(),
        '', '', '', '', '', '', '', '');

    insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
    values (gen_random_uuid(), v_id, v_id::text,
            jsonb_build_object('sub', v_id::text, 'email', v_email, 'email_verified', true),
            'email', now(), now(), now());

    -- handle_new_user ya creó el perfil como operador: se fija el rol y cargo elegidos
    perform set_config('app.cambio_rol', 'on', true);
    insert into public.perfiles (id, email, rol, cargo)
    values (v_id, v_email, v_rol, v_cargo)
    on conflict (id) do update set rol = excluded.rol, cargo = excluded.cargo;
    perform set_config('app.cambio_rol', 'off', true);

    return v_id;
end;
$function$;

revoke execute on function public.admin_crear_usuario(text, text, text, text) from public, anon;
grant execute on function public.admin_crear_usuario(text, text, text, text) to authenticated;

-- 7) Cambiar contraseña: igual que antes, pero un visitante nunca puede
CREATE OR REPLACE FUNCTION public.admin_update_password(target_user_id uuid, new_password text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
    caller_rol TEXT;
    caller_cargo TEXT;
BEGIN
    -- Verificar que el que llama es admin (y nunca un visitante)
    SELECT rol, cargo INTO caller_rol, caller_cargo
    FROM public.perfiles WHERE id = auth.uid();

    IF public.app_es_visitante() OR (coalesce(caller_rol, '') <> 'admin' AND coalesce(caller_cargo, '') <> 'BIM Manager') THEN
        RETURN jsonb_build_object('ok', false, 'error', 'Solo el administrador puede cambiar contraseñas');
    END IF;

    IF length(new_password) < 6 THEN
        RETURN jsonb_build_object('ok', false, 'error', 'La contraseña debe tener al menos 6 caracteres');
    END IF;

    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = target_user_id) THEN
        RETURN jsonb_build_object('ok', false, 'error', 'Usuario no encontrado');
    END IF;

    UPDATE auth.users
    SET encrypted_password = crypt(new_password, gen_salt('bf')),
        updated_at = NOW()
    WHERE id = target_user_id;

    RETURN jsonb_build_object('ok', true);
END;
$function$;

select public.registrar_migracion(20, '020_rol_visitante_usuarios');

-- Revisión: usuarios que desde ahora son SOLO LECTURA porque no tienen un rol válido.
-- Si aparece alguien que no debería, cámbiale el rol en Configuración > Usuarios.
select p.email, coalesce(p.rol, '(vacío)') as rol_actual, 'queda como visitante' as efecto
from public.perfiles p
where lower(trim(coalesce(p.rol, ''))) not in ('admin', 'coordinador_bim', 'supervisor_bim', 'operador');
