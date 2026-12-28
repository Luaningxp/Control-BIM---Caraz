-- =====================================================================
-- 034 · CANJE DE FERIADOS POR PERSONA (Roster)
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/010 (registrar_migracion), sql/013 (manpower_es_admin)
--           y sql/020 (bloqueo de visitante).
--
-- Regla acordada (2026-12-27):
--   - Un feriado se puede MOVER a otra fecha solo para una persona:
--     ese día del feriado pasa a ser T (laborable) para ella y la nueva
--     fecha pasa a ser FE. El resto del equipo sigue con el feriado en
--     su fecha.
--   - Un feriado se canjea una sola vez por persona.
--   - La nueva fecha no puede ser domingo, ni otro feriado, ni la misma
--     fecha del feriado. (La app además exige que sea un día T de esa
--     persona: sin descanso, descanso médico ni trabajo extra.)
--   - Si se borra el feriado o la persona, sus canjes se borran solos.
--   - Permisos iguales al resto del Roster: todos leen, solo admin
--     (admin y coordinador_bim) crea, edita o borra.
--   - "Trabajó el feriado" NO usa esta tabla: es un trabajo extra (TE).
-- =====================================================================

create table if not exists public.feriado_canjes (
    id          bigint generated always as identity primary key,
    feriado_id  bigint not null references public.feriados (id) on delete cascade,
    usuario_id  uuid   not null references public.perfiles (id) on delete cascade,
    fecha_nueva date   not null,
    creado_por  uuid   default auth.uid(),
    created_at  timestamptz not null default now(),
    constraint feriado_canjes_unico unique (feriado_id, usuario_id),
    constraint feriado_canjes_fecha_unica unique (usuario_id, fecha_nueva)
);

create index if not exists idx_feriado_canjes_usuario on public.feriado_canjes (usuario_id);

-- Valida la nueva fecha
create or replace function public.feriado_canjes_validar()
returns trigger
language plpgsql
set search_path = public
as $function$
declare
    v_fecha_feriado date;
begin
    select fecha into v_fecha_feriado from public.feriados where id = new.feriado_id;
    if v_fecha_feriado is null then
        raise exception 'El feriado no existe';
    end if;
    if new.fecha_nueva = v_fecha_feriado then
        raise exception 'La nueva fecha debe ser distinta a la del feriado';
    end if;
    if extract(dow from new.fecha_nueva) = 0 then
        raise exception 'La nueva fecha no puede ser domingo';
    end if;
    if exists (select 1 from public.feriados where fecha = new.fecha_nueva) then
        raise exception 'La nueva fecha ya es feriado';
    end if;
    if tg_op = 'UPDATE' then
        new.creado_por := old.creado_por;
        new.created_at := old.created_at;
    end if;
    return new;
end;
$function$;

drop trigger if exists trg_feriado_canjes_validar on public.feriado_canjes;
create trigger trg_feriado_canjes_validar
    before insert or update on public.feriado_canjes
    for each row execute function public.feriado_canjes_validar();

-- Permisos: todos leen, solo admin escribe (igual que feriados)
alter table public.feriado_canjes enable row level security;

drop policy if exists feriado_canjes_select on public.feriado_canjes;
drop policy if exists feriado_canjes_admin_write on public.feriado_canjes;

create policy feriado_canjes_select on public.feriado_canjes for select to authenticated
    using (true);
create policy feriado_canjes_admin_write on public.feriado_canjes for all to authenticated
    using (public.manpower_es_admin()) with check (public.manpower_es_admin());

revoke all on public.feriado_canjes from anon;
grant select, insert, update, delete on public.feriado_canjes to authenticated;

-- Candado de visitante (sql/020)
drop trigger if exists trg_bloqueo_visitante on public.feriado_canjes;
create trigger trg_bloqueo_visitante
    before insert or update or delete on public.feriado_canjes
    for each statement execute function public.bloquear_visitante();

select public.registrar_migracion(34, '034_feriado_canjes');
