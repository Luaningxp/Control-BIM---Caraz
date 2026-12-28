# Scripts SQL de la base de datos (Supabase)

Cada archivo de esta carpeta es un cambio a la base de datos (una "migración").
Se ejecutan **a mano**, **en orden de número**, en Supabase > SQL Editor > pegar todo el archivo > Run.

## Cómo saber qué falta ejecutar

En la app: **Configuración > Base de datos (scripts SQL)** (solo administradores).
Muestra ✅ lo ejecutado y ⚠️ lo que falta, y qué hacer en cada caso.

Requisito: haber ejecutado una vez `010_control_versiones.sql`. Ese script revisa la base,
detecta cuáles de los scripts 001-009 ya estaban aplicados y los deja registrados.

## Lista

| Nº | Archivo | Nota |
|----|---------|------|
| 001 | `001_manpower_corte_semanal.sql` | |
| 002 | `002_dashboard_ppc_especialidades.sql` | |
| 003 | `003_parametros_app.sql` | |
| 004 | `004_archivar_actividades_cierre.sql` | |
| 005 | `005_manpower_justificar_retraso.sql` | el 006 lo reemplaza |
| 006 | `006_manpower_registro_por_fecha.sql` | versión vigente de las reglas de Manpower |
| 007 | `007_reagrupar_grupos_bim.sql` | **solo una vez**: si ya se ejecutó, se detiene sin cambiar nada |
| 008 | `008_cambio_masivo_grupo.sql` | |
| 009 | `009_espera_bloqueos_ppc_responsable.sql` | el 015 reemplaza el cálculo del PPC |
| 010 | `010_control_versiones.sql` | registro de scripts, revisión y exportar estructura |
| 011 | `011_causas_solo_admin.sql` | catálogo de causas: solo admin lo edita |
| 012 | `012_fotos_ppc_solo_lectura.sql` | fotos semanales del PPC: nadie las edita desde la app |
| 013 | `013_permisos_tablas_abiertas.sql` | Roster, subcontratas, parámetros y planos: solo admin; planos/causas/parámetros de una actividad: quien puede editarla |
| 014 | `014_recursos_actividad.sql` | recursos de actividades: solo admin, coordinador y supervisor |
| 015 | `015_ppc_sin_archivadas.sql` | versión vigente del PPC: las archivadas no cuentan en ninguna semana (recalcula las fotos pasadas una vez) |
| 016 | `016_unir_diseno_planos_modelado.sql` | une los grupos Diseño Planos y Modelado en DISEÑO - RFCS Y REDISEÑOS |
| 017 | `017_modeladores_cierran.sql` | modeladores cierran, reabren y corrigen el cierre de sus actividades; historial con fechas de cierre (solo admin lo lee) |
| 018 | `018_planificar_sin_reprogramar.sql` | opción "Es planificación, no registrar" (solo admin): la línea base pasa a la fecha nueva sin crear reprogramación |
| 019 | `019_manpower_sin_general.sql` | Manpower: nadie registra horas en "General" (sin actividad); lo ya registrado se conserva. Consulta de apoyo: `consulta_hh_general.sql` |
| 020 | `020_rol_visitante_usuarios.sql` | rol visitante (solo lectura: no escribe en ninguna tabla); Configuración > Usuarios: añadir usuario con rol y cambiar rol (solo admin). Al final lista los usuarios sin rol válido, que quedan como visitantes |
| 021 | `021_usuarios_baja_eliminar.sql` | Configuración > Usuarios (solo admin): dar de baja (sin acceso, historial intacto, se reactiva) y eliminar (borra horas, Roster y asignaciones; no se deshace) |
| 022 | `022_revizto_issues.sql` | pestaña Issues Revizto: tablas de issues, conexión (tokens ocultos a la app) y actualización diaria 11 pm Lima. Requiere desplegar la función `supabase/functions/revizto` (ver su LEEME) |
| 023 | `023_revizto_empresas_historial.sql` | Issues Revizto: empresa del asignado/reportador, zona, nivel, enlace al issue y fecha de resolución desde el historial de estados (como la plantilla Power BI de Revizto); corrige fechas 01/01/2000 = sin fecha. Requiere la función `revizto` actualizada |
| 024 | `024_auditoria_modelos.sql` | Auditoría de modelos: resultados semanales por modelo y subcontrata (CSV de LinkParamExtract + bloque manual + historial importado del Excel Resumen general), pesos y listas de validación (solo admin), plantillas de auditoría y borradores temporales (se borran a los 7 días con pg_cron). Suben y auditan admin y supervisores; todos ven |
| 025 | `025_auditoria_nc_categorias.sql` | Auditoría de modelos: tabla de parámetros no definidos (N/C) por categoría |
| 026 | `026_eliminar_reprogramaciones.sql` | eliminar reprogramaciones (solo admin, desde el historial ×N): las fechas actuales no cambian, se recalculan la línea base y las fotos del PPC afectadas; copia en `reprogramaciones_eliminadas` (solo admin la lee). Nadie borra directo en la tabla. Requiere 015 y 018 |
| 027 | `027_visor_plantillas.sql` | Visor 3D: plantillas de auditoría |
| 028 | `028_visor_modelos.sql` | Visor 3D: modelos del proyecto (Cloudflare R2) |
| 029 | `029_fechas_rango_valido.sql` | fechas de actividades con año entre 2020 y 2035 |
| 030 | `030_matriz_restricciones.sql` | Tabla > Importar matriz: guarda en la actividad la clave de la matriz de restricciones (Clasificación + N°) y la última descripción importada |
| 031 | `031_coordinador_permisos_maximos.sql` | el coordinador cambia contraseñas (también la del BIM Manager) y pasa contenedores del CDE a Archived, igual que el admin |
| 032 | `032_bloqueo_visitante_tablas_nuevas.sql` | candado de visitante en las tablas creadas después del 020 (Revizto, visor, N/C); re-ejecutar si se crea otra tabla |
| 033 | `033_notas_personales.sql` | botón flotante Notas: notas personales tipo check (cada usuario ve solo las suyas, ni el admin ve las de otros); guardan el ID de la actividad creada o a la que se llevó la nota |
| 034 | `034_feriado_canjes.sql` | Roster: mover un feriado a otra fecha para una persona (ese día queda T y la nueva fecha FE); solo admin |

**Ojo:** algunos scripts redefinen funciones de otros anteriores (línea base: 018, 026; Manpower: 001, 004, 005, 006;
PPC: 002, 004, 009, 015; huellas: 010, 015; cierre y espera: 004, 009, 017). Si vuelves a ejecutar uno viejo, después vuelve a ejecutar los posteriores.
Configuración > Base de datos te avisa si alguna función quedó en una versión vieja.

## Script nuevo (para quien programa)

1. Nombre: siguiente número, por ejemplo `015_lo_que_hace.sql`. Idempotente (`if not exists`, `create or replace`).
2. Última línea: `select public.registrar_migracion(15, '015_lo_que_hace');`
3. Agregarlo a `MIGRACIONES` en `js/basedatos.js`.
4. Si redefine una función de la tabla de huellas (`bd_huellas` en el 010), actualizar la huella
   y la versión esperada en un script nuevo.

## Pruebas de permisos por rol

`pruebas/pruebas_roles.sql`: pégalo en el SQL Editor y ejecútalo. Crea 4 usuarios ficticios
(admin, coordinador, supervisor, modelador), intenta 41 acciones con cada uno y **deshace todo al final**:
no cambia ningún dato. Muestra una tabla con ✅ / ❌. Para repetirlas: `select * from public.pruebas_roles();`

## Foto de la estructura

Configuración > Base de datos > **Descargar estructura (.sql)** baja la estructura completa
(tablas, columnas, permisos RLS, funciones, triggers; **sin datos**). Se guarda en
`sql/esquema/` del repositorio como referencia. No se ejecuta.
