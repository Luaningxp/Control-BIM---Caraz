# Revizto: puesta en marcha (una sola vez)

La pestaña **Issues Revizto** lee la tabla `revizto_issues`. La llena esta función
(`index.ts`) una vez al día a las 11:00 pm (hora Lima) o con **Actualizar ahora**.

## 1. Base de datos
Supabase > SQL Editor > pegar `sql/022_revizto_issues.sql` > Run.

## 2. Desplegar la función (sin instalar nada)
1. Supabase > **Edge Functions** > **Deploy a new function** > **Via Editor**.
2. Nombre: `revizto` (exactamente así).
3. Borra el ejemplo, pega todo `supabase/functions/revizto/index.ts` y pulsa **Deploy**.
4. En la función > **Details**: desactiva **Verify JWT** (Enforce JWT verification) y guarda.
   La función valida ella misma que quien la llama es admin, o que es la tarea diaria.

## 3. Conectar (Configuración > Revizto, solo admin)
1. Escribe la región de la cuenta Revizto (`virginia` para Norteamérica, `ireland` para Europa…).
   Si no la sabes: en Revizto Workspace, el nombre del servidor de la licencia.
2. Pulsa **Obtener código de acceso**: abre Revizto. Inicia sesión con la cuenta del
   BIM Manager (licencia Revizto+ con API) y copia el código de acceso. Vence en minutos.
3. Pégalo y pulsa **Conectar**.
4. **Ver proyectos** > elige Caraz > **Usar**. Copia los issues al momento.

Desde ahí la sesión se renueva sola cada día. Si deja de actualizarse más de un mes,
hay que volver a conectar con un código nuevo.

## Opcional: app registrada en el Developer Portal de Revizto
Si el BIM Manager registra una app (Workspace > Tools > Manage account info > Developer Portal),
guarda en Supabase > Edge Functions > **Secrets**: `REVIZTO_CLIENT_ID`, `REVIZTO_CLIENT_SECRET`
y `REVIZTO_REDIRECT_URI`. La función los envía al pedir el token. **Nunca** los pongas en el repositorio.

## Si algo falla
Configuración > Revizto muestra el error de la última actualización y, en *diagnóstico*,
los campos que envía Revizto (sirve para ajustar la lectura si Revizto cambia sus nombres).
