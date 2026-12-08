-- =====================================================================
-- 027 · REPROGRAMACIONES CON VARIAS CAUSAS (hasta 5)
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
--
-- Regla acordada (2026-12-08):
--   Cada reprogramación puede tener de 1 a 5 causas (motivos) del catálogo
--   causas_incumplimiento.
--     - Nueva columna causas_ids (lista ordenada, sin repetidos, máx. 5).
--     - causa_id se conserva como la causa PRINCIPAL (la primera de la
--       lista): la llave foránea, la regla "causa obligatoria" y lo que ya
--       lee causa_id siguen funcionando igual.
--     - Un trigger mantiene las dos columnas alineadas:
--         · si solo llega causa_id (versión vieja de la app), la lista
--           queda [causa_id];
--         · si llega la lista, causa_id pasa a ser su primer elemento.
--     - Cada id de la lista debe existir en causas_incumplimiento.
--     - Las reprogramaciones que ya existen quedan con [causa_id].
--   Pareto "Reprogramaciones por motivo": cada causa de una reprogramación
--   suma 1 (la app lo calcula; no hay cambios de PPC ni de línea base).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) COLUMNA
-- ---------------------------------------------------------------------
alter table public.reprogramaciones_bim
    add column if not exists causas_ids bigint[] not null default '{}';

alter table public.reprogramaciones_bim
    drop constraint if exists reprog_max_5_causas;
alter table public.reprogramaciones_bim
    add constraint reprog_max_5_causas check (cardinality(causas_ids) <= 5);

-- ---------------------------------------------------------------------
-- 2) TRIGGER: normaliza la lista y la alinea con causa_id
-- ---------------------------------------------------------------------
create or replace function public.reprog_sincronizar_causas()
returns trigger
language plpgsql
as $$
declare
    v_lista    bigint[];
    v_faltante bigint;
begin
    -- ¿Quién manda? Si solo cambió causa_id (app vieja), manda causa_id.
    if tg_op = 'UPDATE'
       and new.causa_id is distinct from old.causa_id
       and new.causas_ids is not distinct from old.causas_ids then
        new.causas_ids := case when new.causa_id is null then '{}'::bigint[]
                               else array[new.causa_id] end;
    elsif coalesce(cardinality(new.causas_ids), 0) = 0 and new.causa_id is not null then
        new.causas_ids := array[new.causa_id];
    end if;

    -- Sin nulos ni repetidos, conservando el orden
    select coalesce(array_agg(x order by pos), '{}'::bigint[]) into v_lista
    from (
        select x, min(pos) as pos
        from unnest(coalesce(new.causas_ids, '{}'::bigint[])) with ordinality as u(x, pos)
        where x is not null
        group by x
    ) s;

    if cardinality(v_lista) > 5 then
        raise exception 'Máximo 5 causas por reprogramación.';
    end if;

    select x into v_faltante
    from unnest(v_lista) as x
    where not exists (select 1 from public.causas_incumplimiento c where c.id = x)
    limit 1;
    if v_faltante is not null then
        raise exception 'La causa % no existe en el catálogo.', v_faltante;
    end if;

    new.causas_ids := v_lista;
    new.causa_id   := v_lista[1];   -- null si la lista está vacía
    return new;
end $$;

drop trigger if exists trg_reprog_sincronizar_causas on public.reprogramaciones_bim;
create trigger trg_reprog_sincronizar_causas
    before insert or update on public.reprogramaciones_bim
    for each row execute function public.reprog_sincronizar_causas();

-- ---------------------------------------------------------------------
-- 3) LO QUE YA EXISTE: lista = [causa_id]
-- ---------------------------------------------------------------------
update public.reprogramaciones_bim
   set causas_ids = array[causa_id]
 where causa_id is not null
   and cardinality(causas_ids) = 0;

create index if not exists idx_reprog_causas_ids
    on public.reprogramaciones_bim using gin (causas_ids);

select public.registrar_migracion(27, '027_reprogramacion_varias_causas');
