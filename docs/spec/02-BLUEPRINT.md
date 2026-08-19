# BLUEPRINT — Cómo vamos a construirlo

> Documento 2 de 3. Responde **CÓMO** construir lo definido en `01-SPEC.md`.
> Úsalo dentro de **Cursor**. Recomendación del método: pega este Blueprint completo
> a un modelo de razonamiento fuerte y de contexto largo (ej. Claude Opus) para
> generar/ajustar los prompts, y luego ejecuta los prompts uno por uno con tu motor
> diario de código (ej. Codex/GPT) — usa Claude Opus para el diseño de interfaz y
> Gemini para depurar errores difíciles o probar botones en la UI.
>
> **Regla de oro:** un prompt = un paso pequeño. No pegues dos pasos juntos. Espera a
> que el paso compile/corra antes de seguir al siguiente.

---

## 0. Configuración inicial del proyecto y archivo de reglas

### Paso 0.1 — Inicializar repo y stack

```
Crea un nuevo proyecto full-stack con esta estructura:
- /apps/web        → Next.js 14+ con TypeScript, App Router
- /apps/api        → NestJS con TypeScript
- /packages/db     → Prisma como ORM, apuntando a PostgreSQL
- /packages/shared → tipos TypeScript compartidos entre web y api

Configura un monorepo con pnpm workspaces (o npm workspaces si pnpm no está
disponible). Añade ESLint + Prettier en ambos apps. Crea un README.md raíz
explicando cómo levantar el proyecto localmente con docker-compose (Postgres +
Redis). No implementes lógica de negocio todavía, solo el esqueleto que compila y
corre con "hello world" en ambos lados.
```

### Paso 0.2 — Crear archivo de reglas del agente (memoria persistente)

```
Crea un archivo AGENTS.md en la raíz del proyecto. Este archivo se leerá al inicio
de cada sesión de IA. Debe incluir estas secciones vacías, listas para llenarse a
medida que avancemos:

## Contexto del producto
(resumen de una línea del producto y link a SPEC.md y BLUEPRINT.md)

## Convenciones de código
(a llenar)

## Lecciones aprendidas / errores ya resueltos
(cada vez que resolvamos un bug difícil, documentaremos aquí: síntoma, causa raíz,
solución, para nunca repetirlo)

## Decisiones de arquitectura tomadas
(a llenar)

A partir de ahora, cada vez que resolvamos un error no trivial, actualiza este
archivo con la lección aprendida ANTES de continuar.
```

### Paso 0.3 — Pegar el SPEC completo

```
Voy a pegarte la especificación completa del producto (SPEC.md). Léela por completo
y no generes código todavía. Solo confirma que la entendiste resumiéndomela en 10
líneas y señala cualquier ambigüedad que veas antes de que sigamos con el plano de
construcción por fases.

[PEGA AQUÍ EL CONTENIDO COMPLETO DE 01-SPEC.md]
```

---

## Milestone 1 — Fundación (auth, schema, auditoría)

### Paso 1.1 — Esquema de base de datos

```
Usando Prisma, crea el schema.prisma completo con estas tablas (usa los nombres y
campos tal cual, en snake_case para columnas de BD): users, import_batches,
import_issues, orders, hold_rules, shipping_batches, shipping_batch_orders,
shipments, shipment_events, invoices, payment_status_snapshots, anomalies,
audit_log.

Referencia exacta de campos por tabla está en la sección 12 del SPEC.md que ya
leíste. Usa enums de Prisma para: role de usuario (OPERATIONS, ADMIN), estado de
import_batch (UPLOADED, VALIDATING, REJECTED, IMPORTED, IMPORTED_WITH_WARNINGS,
FAILED), order_status (ON_HOLD, READY_TO_SHIP, BATCHED, LABEL_CREATED, IN_TRANSIT,
DELIVERED, HISTORICAL_UNRECONCILED, DELIVERY_EXCEPTION, ADDRESS_CHANGE_REQUIRED,
RETURN_TO_SENDER, CANCELED), y normalized shipment status (NOT_CREATED,
LABEL_CREATED, PRE_TRANSIT, IN_TRANSIT, OUT_FOR_DELIVERY, DELIVERED,
DELIVERY_EXCEPTION, ADDRESS_CHANGE_REQUIRED, RETURN_TO_SENDER, CANCELED, UNKNOWN).

contract_number debe tener constraint único a nivel de base de datos. Genera la
migración inicial y corre prisma generate.
```

### Paso 1.2 — Autenticación y roles

```
Implementa autenticación en NestJS con un identity provider OIDC-compatible (usa
next-auth o un adaptador OIDC genérico — pregúntame si necesitas que decida un
proveedor específico). Implementa:
- Login/logout seguro con expiración de sesión
- Guard de roles (OPERATIONS, ADMIN) enforced en el backend, no solo en el frontend
- Registro de logins y logins fallidos en audit_log
No implementes MFA todavía, solo deja el modelo de datos listo para soportarlo
después. Escribe tests unitarios para el guard de roles.
```

### Paso 1.3 — Framework de auditoría

```
Crea un servicio de auditoría reusable (AuditService) en NestJS que cualquier otro
módulo pueda inyectar para escribir en audit_log con: user_id, action, entity_type,
entity_id, previous_values, new_values, reason, timestamp, request_correlation_id.
Debe ser append-only: no expongas ningún endpoint de update o delete sobre
audit_log. Añade middleware que genere un request_correlation_id por request.
```

### Paso 1.4 — Almacenamiento de archivos

```
Configura almacenamiento de objetos compatible con S3 (usa MinIO en docker-compose
para desarrollo local) para guardar los archivos CET originales subidos y los
reportes generados. Crea un StorageService con métodos upload/download/getUrl.
```

### Paso 1.5 — Configuración de reglas de hold (admin)

```
Implementa el CRUD de hold_rules, accesible solo para ADMIN:
- GET /api/v1/admin/hold-rules
- POST /api/v1/admin/hold-rules
- PATCH /api/v1/admin/hold-rules/{ruleId}

Pre-carga (seed) las reglas confirmadas: AZ=0, OR=0, TX=0, WA=13, CA=23, FL=23,
NV=23, todas con effective_from = hoy, active = true. Cada cambio a una regla debe
registrarse en audit_log.
```

---

## Milestone 2 — Importación CET y prevención de duplicados

### Paso 2.1 — Parser de CET

```
Implementa un parser de archivos CET (.xlsx y .csv) según el contrato de datos de
la sección 5 del SPEC.md. Debe:
- Comparar headers de forma case-insensitive e ignorando espacios
- Rechazar archivos con headers ambiguos o duplicados
- Ignorar filas en blanco al final
- Normalizar fechas, estado (mayúsculas), Contract Number (preservar ceros a la
  izquierda), ZIP (preservar formato), teléfono y email
- Preservar el raw_source_row como JSON
Escribe tests unitarios cubriendo: xlsx válido, csv válido, headers con espacios,
headers faltantes, valores requeridos faltantes, fechas inválidas, ZIP+4.
```

### Paso 2.2 — Validación y hash de archivo

```
Añade al flujo de importación:
1. Cálculo de SHA-256 del archivo completo antes de procesar
2. Si el hash ya existe en import_batches, advertir al usuario pero permitir
   continuar si lo confirma, enlazando al import_batch anterior
3. Validación de campos requeridos (contract_number, sale_entry, state con regla de
   hold configurada, dirección de envío usable, zip, al menos un nombre usable) —
   si falla cualquiera, se rechaza el archivo COMPLETO (cero órdenes importadas) y
   se genera un reporte de errores descargable
```

### Paso 2.3 — Motor de duplicados

```
Implementa el motor de duplicados exactamente según la sección 6 del SPEC.md:
duplicado contra orden existente (preservar la existente, crear import_issue tipo
DUPLICATE_EXISTING_ORDER), duplicado dentro del mismo archivo (importar la primera
ocurrencia válida, marcar las demás como DUPLICATE_IN_FILE), y manejo de
conflictos concurrentes vía el constraint único de la base de datos. Escribe tests
para los tres escenarios más el caso de dos uploads simultáneos con el mismo
contract_number.
```

### Paso 2.4 — Modos de importación (operativo vs. histórico)

```
Añade el parámetro import_mode (OPERATIONAL | HISTORICAL_BACKFILL) al endpoint
POST /api/v1/imports/cet. Solo un usuario ADMIN puede usar HISTORICAL_BACKFILL.
En modo histórico: las órdenes se marcan HISTORICAL_UNRECONCILED y NUNCA entran
automáticamente a la cola de envío, sin importar su hold calculado. Escribe un
test que confirme que un CET histórico con órdenes zero-hold NO las mete a la cola.
```

### Paso 2.5 — Endpoint de importación end-to-end + resumen

```
Conecta todo el flujo de importación en el endpoint POST /api/v1/imports/cet
siguiendo la secuencia de validación de la sección 7.1 del SPEC.md. Al final debe
devolver: total de filas, órdenes importadas, filas duplicadas, errores
bloqueantes, órdenes agregadas inmediatamente a la cola, y órdenes puestas en
espera. Todo el commit de órdenes debe ocurrir dentro de una transacción de base
de datos.
```

---

## Milestone 3 — Motor de hold y cola de envío

### Paso 3.1 — Calendario de festivos federales + calculadora de días hábiles

```
Implementa un HolidayCalendarService con los festivos federales de EE.UU. (fijos y
móviles, ej. Thanksgiving el 4to jueves de noviembre) y una función
isBusinessDay(date). Luego implementa calculateReleaseDate(saleEntryDate, holdDays)
exactamente con la lógica pseudocódigo de la sección 3 del SPEC.md, usando la zona
IANA America/Chicago. Escribe tests cubriendo: hold de 0, 13, 23 días, fines de
semana, festivos consecutivos, Sale Entry en fin de semana, Sale Entry en festivo,
año bisiesto, cambio de año, cambios de horario de verano en Central Time.
```

### Paso 3.2 — Override de admin ±1 día

```
Implementa POST /api/v1/orders/{orderId}/hold-override, solo para ADMIN. Debe
requerir: fecha revisada, motivo, y debe registrar en audit_log el usuario, fecha,
y valores original/nuevo. Nunca permitir un hold negativo para un estado de 0 días.
```

### Paso 3.3 — Worker de liberación a medianoche

```
Implementa un background job con BullMQ que corre a las 12:00 a.m. America/Chicago
todos los días: busca órdenes ON_HOLD cuyo eligible_ship_at ya llegó, las mueve a
READY_TO_SHIP, registra queue_entered_at, escribe evento de auditoría, dispara
checks de anomalías relevantes. El job debe ser idempotente (nunca mete la misma
orden dos veces) y debe tener un "catch-up" que corra al iniciar la aplicación y
periódicamente, para recuperar liberaciones perdidas por downtime.
```

### Paso 3.4 — UI: página de Órdenes y Cola de envío

```
Construye la página /orders y /ship-queue en Next.js. Sigue ESTRICTAMENTE la guía
de estilo UI/UX de la sección 12 del SPEC.md: Bento Grid con container queries,
Inter, escala tipográfica en rem, los 5 estados por componente (Initial/Empty,
Loading con skeletons, Success, Error con retry, Active/Focused), glassmorphism
2.0 sutil, menú lateral estilo ChatGPT, acento burgundy, light mode. La tabla de
órdenes debe soportar los filtros de búsqueda de la sección 18 del SPEC.md
(Contract Number, nombre, estado, fechas, order status, etc.).
```

---

## Milestone 4 — Lotes de envío y motor de 4 reportes

### Paso 4.1 — "Generate Today's Orders"

```
Implementa POST /api/v1/shipping-batches siguiendo la sección 5.3 del SPEC.md:
selecciona todas las READY_TO_SHIP no asignadas a un lote activo (fecha de negocio
Central Time actual), muestra resumen de confirmación antes de generar, crea un
snapshot inmutable del lote con número único, y marca las órdenes incluidas como
BATCHED. Previene doble-click/lotes duplicados (usa idempotency key).
```

### Paso 4.2 — Motor de reportes con plantillas

```
Implementa un motor de reportes template-based con 4 definiciones de reporte
configurables (placeholders por ahora: Report Template 1-4, sabiendo que al menos
uno será la lista de envío calificada por hold). Genera XLSX/CSV en el
almacenamiento de objetos, guarda versión, checksum, timestamp, usuario creador.
Un reporte solo puede regenerarse como nueva versión; las versiones previas quedan
disponibles. IMPORTANTE: aplica la protección contra formula injection de la
sección 17 — escapa valores que empiecen con =, +, -, @ al exportar.
```

### Paso 4.3 — Transacción de fallo de generación de reportes

```
Implementa la lógica de la sección 16.4 del SPEC.md: reservar el set elegible de
órdenes, generar y guardar los 4 reportes, y SOLO comitear el batch y cambiar los
estados de las órdenes si los 4 reportes se generaron con éxito. Si cualquier
reporte requerido falla, rollback completo o marcar el batch como failed sin dejar
órdenes en un estado ambiguo.
```

### Paso 4.4 — UI: página de Shipping Batches

```
Construye /shipping-batches siguiendo la guía de estilo de la sección 12. Debe
mostrar el historial de lotes, permitir descargar los 4 reportes en una sola
acción, mostrar versiones previas, y mostrar claramente cuándo un batch fue
anulado (voided) con su razón.
```

---

## Milestone 5 — Integración EasyPost

### Paso 5.1 — Modelo de shipments y normalización de estados

```
Implementa el servicio de shipments con los campos de la sección 5.4 del SPEC.md.
Crea un normalizador que mapee estados crudos de EasyPost a los estados
normalizados de la lista de la sección 5.4. Guarda siempre el provider_status
crudo junto al normalizado.
```

### Paso 5.2 — Webhook de EasyPost e idempotencia de eventos

```
Implementa POST /api/v1/webhooks/easypost. Deduplica eventos por
provider_event_id. Nunca permite que un evento antiguo o fuera de orden regrese el
estado canónico de un shipment a uno anterior (usa event_time + precedencia de
estado para resolver el estado canónico). Un evento return-to-sender crea
inmediatamente una anomalía de alta prioridad. Un evento address-change NUNCA
sobreescribe la dirección original del CET: marca el shipment, preserva el mensaje
del carrier, notifica al usuario de operaciones, y requiere confirmación auditada.
```

### Paso 5.3 — Reconciliación y manejo de fallos de integración

```
Implementa un job de reconciliación programado que revisa shipments con
sincronización obsoleta o faltante. Sigue las reglas de la sección 16.2 del
SPEC.md: nunca perder la orden/factura, mantener el último estado válido conocido,
marcar datos como "stale", reintentar con backoff exponencial, evitar creación
duplicada de shipments, mostrar última sincronización exitosa, crear anomalía tras
umbrales configurables, permitir reintento manual por un admin.
```

---

## Milestone 6 — Dashboard y motor de anomalías

### Paso 6.1 — Capa 1: reglas determinísticas de anomalías

```
Implementa el motor de anomalías Capa 1 (reglas determinísticas) de la sección 11
del SPEC.md: Contract Number duplicado, subida diaria ausente, órdenes vencidas
para envío, órdenes elegibles no incluidas en un batch, return-to-sender, address
change, fallo de sync EasyPost/Odoo, fechas de shipment lógicamente inconsistentes,
reporte no generado a tiempo. Cada hallazgo debe tener evidencia concreta —
NUNCA se inventa un hallazgo.
```

### Paso 6.2 — Capa 2: detección estadística

```
Implementa detección de anomalías estadísticas basada en datos históricos: volumen
diario inusual, caída/pico inesperado por estado, un estado que normalmente
envía pero hoy no mostró envíos (solo si tiene órdenes elegibles esperando o el
histórico establece expectativa razonable), retrasos de hold-a-envío inusuales,
tiempos de entrega fuera de patrón, tasas de return-to-sender más altas de lo
normal. Debe considerar fines de semana y festivos federales para evitar alertas
ruidosas.
```

### Paso 6.3 — Capa 3: explicación por IA (con guardrails de privacidad)

```
Implementa un servicio que tome los hallazgos estructurados de las Capas 1 y 2 y
use un modelo de lenguaje SOLO para: generar una explicación concisa, resumir
causas probables, sugerir pasos de investigación, y priorizar. El modelo NUNCA
debe recibir permisos ni tools para alterar órdenes, liberar holds, comprar
etiquetas, cambiar direcciones, resolver hallazgos, ni tocar Odoo/facturas.
IMPORTANTE — privacidad: nunca envíes nombres, direcciones, teléfonos o emails
crudos al proveedor de IA externo; usa solo Contract Number / order ID y features
no-PII. Registra qué modelo/regla produjo cada hallazgo. Si el servicio de IA no
está disponible, el resto de la app debe seguir funcionando con normalidad.
```

### Paso 6.4 — Dashboard UI

```
Construye la página /dashboard (homepage) con las 4 áreas de la sección 9 del
SPEC.md, en Bento Grid: (1) Órdenes recibidas pero no enviadas, (2) Enviadas año a
la fecha, (3) Desglose por estado, (4) Top 5 posibles errores — muestra menos de 5
si no hay suficientes hallazgos válidos, nunca rellenes artificialmente. Incluye
el bloque de "frescura de datos" (última subida, última liberación, últimas
sincronizaciones). Sigue estrictamente la guía de estilo de la sección 12
(glassmorphism, burgundy, light mode, skeleton loaders, sidebar tipo ChatGPT).
```

---

## Milestone 7 — Facturas y conciliación con Odoo

### Paso 7.1 — Importación de facturas (CSV/XLSX)

```
Implementa POST /api/v1/imports/invoices para archivos CSV/XLSX estructurados
(NO PDF todavía — la sección 5.5 del SPEC.md indica que PDF no es confiable hasta
tener una plantilla real). Match de líneas de factura a órdenes por
Contract Number como llave primaria.
```

### Paso 7.2 — Sincronización Odoo (solo lectura)

```
Implementa el servicio de sincronización con Odoo, EXCLUSIVAMENTE de solo lectura
en v1 — la app nunca debe postear pagos, alterar facturas, ni actualizar registros
financieros en Odoo. Guarda snapshots en payment_status_snapshots con
raw_odoo_status, normalized_payment_status, synced_at.
```

### Paso 7.3 — Motor de hallazgos de conciliación

```
Implementa la detección de los tipos de discrepancia de la sección 5.5 del
SPEC.md: línea de factura sin orden correspondiente, orden sin factura esperada,
número de factura duplicado, contrato duplicado en factura, monto de factura
distinto a Odoo, factura pagada pero Odoo no lo refleja (y viceversa), pago
parcial, pago vencido, registro Odoo cancelado/revertido, fallo de sincronización
Odoo.
```

### Paso 7.4 — UI: Invoices and Payments

```
Construye /invoices siguiendo la guía de estilo de la sección 12. Debe mostrar
orden + factura + estado Odoo lado a lado, con badge de discrepancia cuando
aplique, y permitir resolver un hallazgo de conciliación con notas auditadas.
```

---

## Milestone 8 — Endurecimiento y lanzamiento

### Paso 8.1 — Suite de tests de seguridad

```
Escribe tests automatizados para: intentos de acceso por rol incorrecto, acceso
directo a la API sin permiso, protección contra fuerza bruta en login, expiración
de sesión, subida de archivos inseguros, formula injection en exports, SQL/command
injection, XSS, CSRF, exposición de secretos, fuga de PII en logs, intentos de
modificar audit_log, restauración de backup.
```

### Paso 8.2 — Tests end-to-end de los 4 flujos críticos

```
Escribe tests E2E (Playwright) para los 4 flujos de la sección 20.3 del SPEC.md:
flujo diario completo (login → subir CET → generar órdenes de hoy → 4 reportes →
shipment → tracking → dashboard), flujo de duplicados, flujo de excepción
(return-to-sender), flujo financiero (factura → match → Odoo → conciliación).
```

### Paso 8.3 — Pruebas de carga y resiliencia

```
Simula: importación de 10,000 filas válidas (debe completar en < 2 min), archivo
con miles de duplicados, generación de reportes para una cola grande, reinicio del
worker durante la liberación de medianoche, caídas simuladas de EasyPost y Odoo,
verificación de catch-up sin duplicar batches u órdenes.
```

### Paso 8.4 — Checklist final de aceptación

```
Revisa uno por uno los 20 criterios de aceptación de la sección 21 del SPEC.md y
confírmame explícitamente cuáles pasan y cuáles no, con evidencia (test, captura,
o log) para cada uno.
```

---

## Cómo usar este documento con el archivo de To-dos

1. Abre `03-TODO.md` junto a este Blueprint.
2. Ejecuta un paso a la vez, en orden.
3. Cuando un paso funcione, marca su checkbox en `03-TODO.md`.
4. Cuando resuelvas un error difícil, documenta la lección en `AGENTS.md` (Paso 0.2)
   antes de seguir.
5. Cada vez que abras un chat nuevo (porque la IA "pierde memoria"), pega:
   - El resumen del producto (2-3 líneas)
   - El estado actual de `03-TODO.md` (qué está tachado)
   - El paso exacto en el que te quedaste
