# Deploy — Agendly (PoC)

Topología del PoC: **Netlify** (frontend Nuxt SSR) + **Render** (backend NestJS en contenedor) + **Neon** (Postgres gestionado). Uploads en **Cloudflare R2** (opcional). Docker se usa idéntico en local y sirve el mismo Dockerfile para Render.

> ⚠️ **Por qué no todo en Netlify:** Netlify no corre contenedores Docker, ni Postgres, ni un servidor NestJS de larga vida. Solo hostea el frontend (estáticos + funciones serverless). El backend va a un host de contenedores (Render) y la BD a un servicio gestionado (Neon).

---

## 1. Local (Docker full-stack)

Todo el stack en tres contenedores:

```bash
docker compose up --build          # db + backend + frontend
# Frontend:  http://localhost:3001
# Backend:   http://localhost:3000
# Postgres:  localhost:5433 (para tooling host: prisma studio, psql)
```

- El backend aplica migraciones al arrancar (`prisma migrate deploy` en el entrypoint) — incluye el `CREATE EXTENSION btree_gist` del constraint anti-doble-reserva.
- Dentro de compose los servicios se hablan por nombre: backend → `db:5432`, SSR del frontend → `backend:3000` (var `NUXT_API_URL_INTERNAL`). El navegador usa `NUXT_PUBLIC_API_URL=http://localhost:3000`; `PUBLIC_APP_URL` y `NUXT_PUBLIC_APP_URL` apuntan a `http://localhost:3001`.
- **Uploads opcionales:** para probar logo/banner definí las 5 `R2_*` en un `.env` en la raíz (compose las lee). Sin ellas todo lo demás funciona; el upload falla lazily.

Comandos útiles:

```bash
docker compose logs -f backend         # ver logs
docker compose exec db psql -U agendly -d agendly    # entrar a la BD
docker compose down                    # frenar (mantiene el volumen pgdata)
docker compose down -v                 # frenar y borrar datos
```

---

## 2. Neon (Postgres)

1. Crear proyecto en https://neon.tech (región cercana, ej. `aws-us-east`).
2. Copiar el **connection string** (formato `postgresql://user:pass@host/db?sslmode=require`). El `sslmode=require` es necesario y `pg`/adapter-pg lo respetan.
3. `btree_gist`: la migración `20260704022123_add_appointment_no_overlap_constraint` crea la extensión y `20261213120000_appointment_buffer_in_no_overlap` actualiza la restricción para incluir el buffer guardado en cada cita. **Neon lo soporta** sin superuser. No hay que hacer nada manual; `prisma migrate deploy` lo crea.
4. Las migraciones se aplican solas cuando arranca el backend en Render (entrypoint). Si querés aplicarlas a mano antes:
   ```bash
   cd packages/backend
   DATABASE_URL="<neon-connection-string>" pnpm db:migrate:deploy
   ```

> Nota futura: si algún día el backend pasa a serverless, usar el **endpoint pooled** de Neon (`-pooler` en el host). Para el backend en contenedor (Render) la conexión directa está bien.

---

## 3. Render (backend)

1. New → **Web Service** → conectar el repo de GitHub, rama `chore/docker-deploy-poc` (o la que mergees).
2. Configuración:
   - **Runtime:** Docker
   - **Dockerfile Path:** `packages/backend/Dockerfile`
   - **Docker Build Context Directory:** `.` (raíz — el build es monorepo)
   - **Health Check Path:** `/health/ready` (verifica que la app y la DB estén arriba)
3. **Environment variables** (see matrix below): `DATABASE_URL` (Neon), `JWT_SECRET` (32+ chars, `openssl rand -hex 32` — the insecure default is rejected), `FRONTEND_URL=https://agendly-admin1.netlify.app`, `PUBLIC_APP_URL=https://agendly-admin1.netlify.app`, and `GOOGLE_CALLBACK_URL=https://agendly-admin1.netlify.app/api/auth/google/callback`. Render injects `PORT`; the entrypoint already respects it.
4. Deploy code and every committed Prisma migration as one atomic release. In particular, the password-reset code requires `prisma/migrations/20260712150109_add_password_reset_token/migration.sql`; never deploy one without the other.
5. Confirm the release runs `prisma migrate deploy` before Nest starts. The current `docker-entrypoint.sh` does this explicitly and fails the container if migration deployment fails.
6. Deploy. The backend origin for this deployment is `https://agendly-backend-u9tt.onrender.com`; this value is private Nitro upstream configuration in Netlify, not public browser config.

> El free tier de Render duerme el servicio tras inactividad (primer request lento). Suficiente para un PoC.

---

## 4. Netlify (frontend)

1. Add new site → import del repo → misma rama.
2. Netlify lee `netlify.toml` (raíz): build `pnpm --filter @agendly/frontend build`, publish `packages/frontend/dist`, Node 24. Usa pnpm automáticamente (detecta `packageManager` del root).
3. **Environment variables** (Site settings → Environment):
   - `NUXT_PUBLIC_API_URL` = `/api`.
   - `NUXT_API_PROXY_TARGET` = `https://agendly-backend-u9tt.onrender.com`. This is private Nitro runtime config; never use a `NUXT_PUBLIC_*` name for it.
   - `NUXT_PUBLIC_APP_URL` = `https://agendly-admin1.netlify.app` while the temporary Netlify domain is active. Public booking pages resolve as `https://agendly-admin1.netlify.app/<slug>`.
   - **Do not** set `NUXT_API_URL_INTERNAL` on Netlify (local Docker only).
4. Apply those exact values to the production context. The production build/runtime validation rejects a direct public backend URL, a missing/non-HTTPS/non-Render upstream, or an internal API override.
5. Deploy. Nitro autodetecta `NETLIFY` → preset `netlify` → función serverless SSR + estáticos. Browser and Netlify SSR API calls use `/api/**`; Nitro strips `/api`, forwards to the fixed Render origin, and returns status, headers, redirects, and all `Set-Cookie` values.

Google OAuth must also stay on the same origin. Configure both Render's `GOOGLE_CALLBACK_URL` and the Google Cloud authorized redirect URI as `https://agendly-admin1.netlify.app/api/auth/google/callback`. Login starts at `/api/auth/google`; the callback returns through Netlify so its auth cookies belong to the Netlify host.

**Gotcha conocido (monorepo + SSR):** si en el primer deploy las rutas SSR dan 404 (los estáticos cargan pero `/[slug]` no renderiza server-side), es que el catch-all a la función SSR no se registró. Fix: verificar en el build log que Netlify detectó Nuxt/Nitro; si no, agregar el módulo oficial `@netlify/nuxt` o un `_redirects` con `/* /.netlify/functions/server 200`. En un build local con `NITRO_PRESET=netlify` se generan `packages/frontend/dist/` (estáticos) y `packages/frontend/.netlify/functions-internal/server/server.mjs` (la función) — esa es la salida esperada.

---

## 5. CORS

The backend builds its CORS allowlist from `FRONTEND_URL` and `PUBLIC_APP_URL` (`main.ts` via `src/config/cors.ts`); both values are normalized to their origin, so a trailing path is tolerated but the origins must match the browser's exactly. The backend also uses `PUBLIC_APP_URL` for customer-facing booking links in emails. The frontend uses `NUXT_PUBLIC_APP_URL` for the same booking-link base in the browser. For this rollout, both public-app variables should point to `https://agendly-admin1.netlify.app`.

---

## Matriz de variables de entorno

### Backend (Docker local + Render)

| Var                            | Req  | Local (compose)                                                    | Prod (Render)                                                                                                                                                                                  |
| ------------------------------ | ---- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                 | ✅   | `postgresql://agendly:agendly_dev@db:5432/agendly` (ya en compose) | Neon (`...?sslmode=require`)                                                                                                                                                                   |
| `JWT_SECRET`                   | ✅   | local válido en compose                                            | secreto fuerte 32+ chars (`openssl rand -hex 32`); el default inseguro es rechazado al boot. También firma los links "cancelar mi cita" de los correos: rotarlo invalida los links ya enviados |
| `ACCESS_TOKEN_TTL`             | ○    | `15m` (default)                                                    | `15m` (default)                                                                                                                                                                                |
| `REFRESH_TOKEN_TTL`            | ○    | `7d` (default)                                                     | `7d` (default)                                                                                                                                                                                 |
| `REFRESH_ABSOLUTE_TTL`         | ○    | `30d` (default)                                                    | `30d` (default)                                                                                                                                                                                |
| `FRONTEND_URL`                 | ○→✅ | `http://localhost:3001`                                            | `https://agendly-admin1.netlify.app`                                                                                                                                                           |
| `PUBLIC_APP_URL`               | ○→✅ | `http://localhost:3001`                                            | `https://agendly-admin1.netlify.app`                                                                                                                                                           |
| `PORT`                         | ○    | `3000` (compose)                                                   | Render lo inyecta                                                                                                                                                                              |
| `R2_ACCOUNT_ID`                | ○    | —                                                                  | Cloudflare R2                                                                                                                                                                                  |
| `R2_ACCESS_KEY_ID`             | ○    | —                                                                  | Cloudflare R2                                                                                                                                                                                  |
| `R2_SECRET_ACCESS_KEY`         | ○    | —                                                                  | Cloudflare R2                                                                                                                                                                                  |
| `R2_BUCKET_NAME`               | ○    | —                                                                  | Cloudflare R2                                                                                                                                                                                  |
| `R2_PUBLIC_URL`                | ○    | —                                                                  | URL pública del bucket                                                                                                                                                                         |
| `RESEND_API_KEY`               | ○    | —                                                                  | para emails reales (si no, se loguean)                                                                                                                                                         |
| `EMAIL_FROM`                   | ○    | —                                                                  | remitente en un dominio verificado en Resend, ej. `Agendly <hola@tudominio.mx>` (default `noreply@agendly.mx`)                                                                                 |
| `GOOGLE_CLIENT_ID` / `_SECRET` | ○    | —                                                                  | OAuth Google (no-op si faltan)                                                                                                                                                                 |
| `GOOGLE_CALLBACK_URL`          | ○    | —                                                                  | `https://agendly-admin1.netlify.app/api/auth/google/callback`                                                                                                                                  |
| `LOG_LEVEL`                    | ○    | `info`                                                             | `info` (o `debug` para diagnosticar)                                                                                                                                                           |
| `SENTRY_DSN`                   | ○    | —                                                                  | error tracking backend (ver OBSERVABILITY.md)                                                                                                                                                  |
| `CRON_SECRET`                  | ○    | —                                                                  | 32+ chars (`openssl rand -hex 32`). Activa `POST /reminders/run` y `POST /account/purge/run`; sin él no se envían recordatorios ni se purgan cuentas                                           |
| `BILLING_ENFORCED`             | ○    | sin definir (gratis)                                               | **sin definir** mientras Agendly sea gratis. Solo `true` bloquea negocios con la prueba vencida                                                                                                |

### Frontend (Docker local + Netlify)

| Var                         | Req          | Local (compose)                              | Prod (Netlify)                                                                             |
| --------------------------- | ------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `NUXT_PUBLIC_API_URL`       | ✅           | `http://localhost:3000` (already in compose) | `/api`                                                                                     |
| `NUXT_API_PROXY_TARGET`     | Netlify only | —                                            | `https://agendly-backend-u9tt.onrender.com` (private; never expose under `public`)         |
| `NUXT_PUBLIC_APP_URL`       | ✅           | `http://localhost:3001`                      | `https://agendly-admin1.netlify.app` (temporary public frontend base URL)                  |
| `NUXT_API_URL_INTERNAL`     | local only   | `http://backend:3000` (already in compose)   | **do not set**                                                                             |
| `NUXT_PUBLIC_SENTRY_DSN`    | ○            | —                                            | error tracking frontend (ver OBSERVABILITY.md)                                             |
| `NUXT_PUBLIC_LEGAL_NAME`    | ✅ prod      | —                                            | nombre del responsable (persona física o razón social) para Términos / Aviso de Privacidad |
| `NUXT_PUBLIC_LEGAL_ADDRESS` | ✅ prod      | —                                            | domicilio para oír y recibir notificaciones (lo exige la LFPDPPP)                          |
| `NUXT_PUBLIC_LEGAL_EMAIL`   | ✅ prod      | —                                            | correo de privacidad/ARCO **que sí revises**                                               |
| `NUXT_PUBLIC_SUPPORT_URL`   | ○            | —                                            | Stripe Payment Link de aportación voluntaria; vacío = sin botón                            |

Sin las `NUXT_PUBLIC_LEGAL_*` las páginas legales muestran "[pendiente de configurar]" y el server loguea un warning al arrancar.

Vars de Stripe (backend, opcionales; sin ellas billing responde 503 y la UI muestra "contáctanos"):

| Var                     | Dónde obtenerla                                                |
| ----------------------- | -------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`     | Stripe → Developers → API keys (usa la **test** `sk_test_...`) |
| `STRIPE_PRICE_ID`       | Stripe → Products → tu plan → Price ID (`price_...`)           |
| `STRIPE_WEBHOOK_SECRET` | del endpoint de webhook (`whsec_...`, ver abajo)               |

---

## Recordatorios por correo (GitHub Actions — $0)

Render free se duerme, así que el job vive en `.github/workflows/reminders.yml` (cada hora, minuto 17) y llama al backend:

1. Generar un secreto: `openssl rand -hex 32` → `CRON_SECRET` en Render.
2. GitHub → Settings → Secrets and variables → Actions → New repository secret:
   - `AGENDLY_API_URL` = `https://agendly-backend-u9tt.onrender.com`
   - `CRON_SECRET` = el mismo valor.
3. Probar: Actions → Reminders → Run workflow. La respuesta muestra `{candidates, sent, failed}`.

Reglas: citas `CONFIRMED` con correo, que empiezan en 1–24 h y se reservaron hace ≥ 12 h; máximo 50 por corrida (Resend free = 100/día). Requiere `RESEND_API_KEY` y que `EMAIL_FROM` use un dominio verificado en Resend; sin la key solo se loguean.

## Eliminación de cuentas (GitHub Actions — $0)

El dueño elimina su cuenta desde `/admin/account`: el negocio queda desactivado (sin página pública, reservas ni recordatorios) y tiene 30 días para reactivarlo. `.github/workflows/account-purge.yml` (diario, 09:41 UTC) llama a `POST /account/purge/run` con los **mismos** secrets `AGENDLY_API_URL` y `CRON_SECRET` de los recordatorios y borra definitivamente los negocios vencidos (cascade en BD + imágenes en R2 + cancela la suscripción de Stripe si existía). Probar: Actions → Account purge → Run workflow → `{due, purged, failed}`.

> GitHub desactiva los workflows programados tras 60 días sin actividad en el repo: si eso pasa, reactívalos en la pestaña Actions.

## Apoyo voluntario (modo actual, sin suscripción)

Mientras Agendly sea gratis, **no** se configura `BILLING_ENFORCED` ni las vars de Stripe del backend. `/admin/subscription` se muestra como "Apoya Agendly":

1. Stripe → Payment Links → New → producto "Apoyo a Agendly" con **"Let customers choose what to pay"** (monto libre, pago único, MXN).
2. Copiar la URL (`https://buy.stripe.com/...`) → `NUXT_PUBLIC_SUPPORT_URL` en Netlify.
3. En la descripción del producto aclarar: aportación voluntaria, no deducible, no otorga beneficios. Mantener el texto alineado con la sección 8 de `/terminos`.

## Stripe (suscripción SaaS — desactivada)

> Requiere `BILLING_ENFORCED=true`. No activar hasta tener términos de pago, política de reembolsos y facturación (CFDI) definidos.

Modelo: un plan mensual flat (el precio se define en Stripe, no en el código). Trial de 14 días automático al registrarse; al vencer sin pago, el admin se bloquea (redirige a `/admin/subscription`) y el negocio deja de tomar reservas públicas.

**Setup (test mode, una sola vez):**

1. Crear cuenta en https://stripe.com (modo **Test** activado, sin verificación de negocio para probar).
2. **Product + Price**: Products → Add product → nombre "Agendly Profesional" → precio **recurrente mensual** en MXN (ej. $299) → guardar → copiar el **Price ID** (`price_...`) → `STRIPE_PRICE_ID`.
3. **API key**: Developers → API keys → copiar la **Secret key** de test (`sk_test_...`) → `STRIPE_SECRET_KEY`.
4. **Webhook**:
   - **Prod (Render)**: Developers → Webhooks → Add endpoint → URL `https://agendly-backend-u9tt.onrender.com/billing/webhook` → eventos: `customer.subscription.*`, `invoice.paid`, `invoice.payment_failed` → copiar el **Signing secret** (`whsec_...`) → `STRIPE_WEBHOOK_SECRET` en Render. Stripe may target Render directly; it does not use browser cookies.
   - **Local**: instalar [Stripe CLI](https://stripe.com/docs/stripe-cli) → `stripe listen --forward-to localhost:3000/billing/webhook` → imprime el `whsec_...` → ponerlo en el `.env` de compose.
5. **Probar el flujo**: login → `/admin/subscription` → Suscribirme → Checkout de Stripe (tarjeta test `4242 4242 4242 4242`, cualquier fecha futura/CVC) → el webhook activa la suscripción (`ACTIVE`). Probar fallo con `stripe trigger invoice.payment_failed`.

El webhook verifica la firma sobre el body crudo; el resto de la API valida DTOs normalmente. El "Customer Portal" (gestionar/cancelar) se habilita en Stripe → Settings → Billing → Customer portal.

---

## Cloudflare R2 (imágenes: logos y banners)

**¿Vale la pena?** Sí: el código ya está escrito para R2 (`storage.service.ts`, S3-compatible), el free tier da **10 GB de storage, 10M lecturas/mes, 1M escrituras/mes**, y el **egreso es $0** — servir las imágenes a los clientes no cuesta nunca (a diferencia de S3). Además el backend optimiza cada imagen antes de subir (sharp: resize + WebP), así que 10 GB alcanzan para decenas de miles de negocios.

Pasos (una sola vez):

1. Crear cuenta en https://dash.cloudflare.com (el plan free alcanza). Al activar **R2 Object Storage** pide una tarjeta de verificación — **no cobra** mientras estés dentro del free tier.
2. R2 → **Create bucket** → nombre `agendly-media`, ubicación automática.
3. Acceso público para servir las imágenes: en el bucket → **Settings → Public access → R2.dev subdomain → Allow**. La URL que te da (ej. `https://pub-xxxx.r2.dev`) es tu `R2_PUBLIC_URL`.
   - Para producción real conviene un **custom domain** (ej. `media.agendly.mx`) con caché CDN de Cloudflare; para el PoC el subdominio r2.dev alcanza.
4. Credenciales: R2 → **Manage R2 API Tokens → Create API Token** → permiso **Object Read & Write**, scoped al bucket `agendly-media` → te da `R2_ACCESS_KEY_ID` y `R2_SECRET_ACCESS_KEY`. El `R2_ACCOUNT_ID` aparece en la home del dashboard de R2.
5. Setear las 5 variables:
   - **Render**: Environment → agregar `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME=agendly-media`, `R2_PUBLIC_URL`.
   - **Local**: en un `.env` en la raíz del repo (compose las inyecta al backend).

Sin estas variables todo funciona igual, excepto subir logo/banner (falla con error controlado al intentarlo).

**Optimización automática:** toda imagen subida pasa por sharp (`packages/backend/src/profile/image-processor.ts`): rotación EXIF, resize (logo máx 512×512, banner máx 1600×900, sin agrandar) y conversión a **WebP** — típicamente 70-90% menos peso que el original sin pérdida visible. Se aceptan JPEG, PNG y WebP de entrada.

---

## Auto-deploy (sin GitHub Actions de deploy — $0)

Las integraciones git nativas hacen todo; no hay que escribir workflows de deploy:

- **Render**: en el servicio → Settings → **Auto-Deploy: On Commit** para la rama `main`. Opcional y recomendado: **"Wait for CI to pass"** — Render espera el check verde de GitHub Actions antes de deployar. Push a main → CI → deploy automático.
- **Netlify**: auto-deploy on push viene activado por defecto al conectar el repo. Activá también **Deploy Previews** (Site configuration → Build & deploy → Deploy Previews) — cada PR obtiene una URL de preview gratis.
- **Protección de la rama main**: en repo **público** es gratis (Settings → Branches → require status checks antes de merge). En repo **privado** free no está disponible — el "Wait for CI" de Render cubre lo esencial (nunca se deploya un build con CI rojo).
- Si algún día se quiere deploy orquestado desde Actions (por ejemplo, para correr migraciones como paso separado): Render y Netlify exponen **Deploy Hooks** (una URL a la que se hace POST) — se agrega un job al final del CI que los llama. No hace falta para el PoC.

El CI (`.github/workflows/ci.yml`) corre en cada push/PR a `main`: typecheck + lint + tests (backend con Postgres real) + build de los tres packages. Costo: $0 (repo público ilimitado; privado 2,000 min/mes vs ~5 min/run).

---

## Limitaciones conocidas (PoC)

- **Migraciones en el arranque:** OK con un solo contenedor. Si escalás a múltiples instancias en Render, mover `prisma migrate deploy` a un job de release separado.
- **Datos legacy de logo:** tenants que subieron logo antes de la migración a R2 tienen `logoUrl` relativo (`/uploads/...`) servido por el static mount deprecado del backend; basta resubir el logo para migrarlos.
