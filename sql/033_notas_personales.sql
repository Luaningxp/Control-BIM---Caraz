-- =====================================================================
-- 033 · NOTAS PERSONALES (botón flotante "Notas")
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/010 (registrar_migracion) y sql/020 (bloqueo de visitante).
--
-- Reglas:
--   - Cada usuario tiene SUS notas: solo él las ve, edita y elimina.
--     Nadie más las ve, ni siquiera el administrador.
--   - El visitante no escribe (candado de visitante, como toda tabla).
--   - Las notas se conservan siempre; solo se borran si el usuario las
--     elimina (o si se elimina al usuario).
--   - Al usar una nota para crear una actividad o llevarla a la Nota /
--     restricción de una actividad, queda marcada como hecha y guarda el
--     ID de esa actividad (vinculo = 'creada' o 'llevada').
-- =====================================================================

create table if not exists public.notas_personales (
    id           bigint generated always as identity primary key,
    user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
    texto        text not null,
    hecha        boolean not null default false,
    hecha_en     timestamptz,
    actividad_id bigint references public.pendientes_bim (id) on delete set null,
    vinculo      text,
    created_at   timestamptz not null default now(),
    updated_at   timestamptz not null default now(),
    constraint notas_personales_texto_ok check (length(btrim(texto)) between 1 and 2000),
    constraint notas_personales_vinculo_ok check (vinculo is null or vinculo in ('creada', 'llevada'))
);

create index if not exists idx_notas_personales_usuario on public.notas_personales (user_id, hecha, created_at desc);

-- Fecha de "hecha" y de última edición las pone la base
create or replace function public.notas_personales_antes()
returns trigger
language plpgsql
set search_path = public
as $function$
begin
    new.texto := btrim(new.texto);
    if tg_op = 'UPDATE' then
        new.user_id    := old.user_id;      -- una nota no cambia de dueño
        new.created_at := old.created_at;
        new.updated_at := now();
    end if;
    if new.hecha and (tg_op = 'INSERT' or not old.hecha) then
        new.hecha_en := now();
    elsif new.hecha then
        new.hecha_en := old.hecha_en;
    else
        new.hecha_en := null;
    end if;
    return new;
end;
$function$;

drop trigger if exists trg_notas_personales_antes on public.notas_personales;
create trigger trg_notas_personales_antes
    before insert or update on public.notas_personales
    for each row execute function public.notas_personales_antes();

-- Permisos: solo el dueño
alter table public.notas_personales enable row level security;

drop policy if exists notas_select on public.notas_personales;
drop policy if exists notas_insert on public.notas_personales;
drop policy if exists notas_update on public.notas_personales;
drop policy if exists notas_delete on public.notas_personales;

create policy notas_select on public.notas_personales for select to authenticated
    using (user_id = auth.uid());
create policy notas_insert on public.notas_personales for insert to authenticated
    with check (user_id = auth.uid());
create policy notas_update on public.notas_personales for update to authenticated
    using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy notas_delete on public.notas_personales for delete to authenticated
    using (user_id = auth.uid());

revoke all on public.notas_personales from anon;
grant select, insert, update, delete on public.notas_personales to authenticated;

-- Candado de visitante (sql/020): el visitante no escribe en ninguna tabla
drop trigger if exists trg_bloqueo_visitante on public.notas_personales;
create trigger trg_bloqueo_visitante
    before insert or update or delete on public.notas_personales
    for each statement execute function public.bloquear_visitante();

select public.registrar_migracion(33, '033_notas_personales');
