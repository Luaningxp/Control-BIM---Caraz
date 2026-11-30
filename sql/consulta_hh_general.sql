-- =====================================================================
-- CONSULTA (no cambia nada): horas registradas en "General"
-- (registros de Manpower sin actividad), por persona.
-- Cómo usarla: Supabase > SQL Editor > pegar > Run.
-- Las horas usan la misma conversión de la app: 100% del día = 9.33 h.
-- =====================================================================

-- 1) Resumen por persona
select coalesce(p.email, m.usuario_id::text) as persona,
       count(*)                                          as registros,
       round(sum(m.porcentaje_dia)::numeric, 1)          as porcentaje_total,
       round(sum(m.porcentaje_dia * 9.3333 / 100)::numeric, 2) as horas,
       min(m.fecha)                                      as primera_fecha,
       max(m.fecha)                                      as ultima_fecha
from public.manpower_registros m
left join public.perfiles p on p.id = m.usuario_id
where m.pendiente_id is null
group by 1
order by horas desc;

-- 2) Detalle (para reasignar a mano desde Manpower > editar)
select m.id, m.fecha,
       coalesce(p.email, m.usuario_id::text) as persona,
       m.porcentaje_dia,
       round((m.porcentaje_dia * 9.3333 / 100)::numeric, 2) as horas,
       m.descripcion
from public.manpower_registros m
left join public.perfiles p on p.id = m.usuario_id
where m.pendiente_id is null
order by m.fecha desc, persona;
