# Modelos del Visor 3D en Cloudflare R2: puesta en marcha (una sola vez)

Los .glb se guardan en un bucket **privado** de Cloudflare R2 (10 GB gratis, descarga gratis).
La función `visor-modelos` revisa el rol del usuario y entrega enlaces temporales (1 hora)
para subir o bajar los archivos directo entre el navegador y R2.

## 1. Cloudflare R2
1. https://dash.cloudflare.com/sign-up > crear cuenta.
2. **R2 Object Storage** > activar (pide tarjeta; no cobra dentro del plan gratis).
3. **Create bucket**: nombre `visor-modelos`, ubicación Automatic, clase **Standard**.
4. Bucket `visor-modelos` > **Settings** > **CORS Policy** > **Add CORS policy** y pega:
   ```json
   [
     {
       "AllowedOrigins": ["*"],
       "AllowedMethods": ["GET", "PUT", "HEAD"],
       "AllowedHeaders": ["*"],
       "ExposeHeaders": ["Content-Length", "ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
   (`*` es seguro: sin un enlace firmado por la función nadie puede leer ni escribir.)
5. R2 > **Manage API tokens** > **Create API token**: permiso **Object Read & Write**,
   solo para el bucket `visor-modelos`. Anota **Access Key ID** y **Secret Access Key**
   (se muestran una vez) y el **Account ID** (página principal de R2).

## 2. Base de datos
Supabase > SQL Editor > pegar `sql/028_visor_modelos.sql` > Run.

## 3. Secretos
Supabase > Edge Functions > **Secrets** > agregar:
- `R2_ACCOUNT_ID`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET` = `visor-modelos` (opcional, es el valor por defecto)

**Nunca** los pongas en el repositorio ni en el chat.

## 4. Desplegar la función (sin instalar nada)
1. Supabase > **Edge Functions** > **Deploy a new function** > **Via Editor**.
2. Nombre: `visor-modelos` (exactamente así).
3. Borra el ejemplo, pega todo `supabase/functions/visor-modelos/index.ts` y pulsa **Deploy**.
4. En la función > **Details**: desactiva **Verify JWT** y guarda (la función valida al usuario).

## Uso
Visor 3D > **Modelos del proyecto**:
- Todos ven la lista y abren modelos (visitante incluido).
- **Subir .glb**: admin, coordinador y supervisores BIM. Si el modelo (mismo archivo Revit)
  ya existe, se **reemplaza** y el archivo anterior se borra de R2: solo queda la última versión.
- **Eliminar** (papelera): solo admin / coordinador.
- Cada equipo guarda lo descargado en el caché del navegador; solo vuelve a bajar un modelo
  si alguien sube una versión nueva.

## Si algo falla
- "Falta configurar Cloudflare R2": faltan los secretos del paso 3.
- "No se encontró la función": falta el paso 4 o el nombre no es `visor-modelos`.
- "No se pudo conectar con R2" al subir: revisa la política CORS del paso 1.4.
- "R2 respondió 403": la clave no tiene permiso sobre el bucket o el Account ID está mal.
