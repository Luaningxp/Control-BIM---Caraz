-- =====================================================================
-- 032 · CANDADO DE VISITANTE EN LAS TABLAS NUEVAS
-- Cómo aplicarlo: Supabase > SQL Editor > pegar todo este archivo > Run.
-- Es idempotente: se puede volver a ejecutar sin romper nada.
-- Requiere: sql/010 (registrar_migracion), sql/020 y sql/021.
--
-- La prueba de roles 47 encontró tablas creadas después del 020 sin el
-- bloqueo de escritura para visitantes (y usuarios dados de baja):
-- auditoria_nc_categorias, revizto_config, revizto_issues, revizto_miembros,
-- revizto_secreto y visor_modelos.
-- Este script pone el bloqueo en TODA tabla de public que no lo tenga.
-- No afecta a las funciones del servidor (Revizto, visor): sin usuario
-- conectado no se consideran visitante.
-- Si en el futuro se crea otra tabla, vuelve a ejecutar este script.
-- =====================================================================

do $$
declare
    v_t text;
begin
    for v_t in select * from public.tablas_sin_bloqueo_visitante() loop
        execute format('drop trigger if exists trg_bloqueo_visitante on public.%I', v_t);
        execute format('create trigger trg_bloqueo_visitante before insert or update or delete on public.%I
                        for each statement execute function public.bloquear_visitante()', v_t);
        raise notice 'Bloqueo de visitante agregado a %', v_t;
    end loop;
end $$;

-- Debe salir vacío
select * from public.tablas_sin_bloqueo_visitante();

select public.registrar_migracion(32, '032_bloqueo_visitante_tablas_nuevas');
