# SPEC — Smart Cremation Order Management & Shipment App

> Documento 1 de 3 del método "Spec → Blueprint → To-dos". Este archivo responde
> **QUÉ vamos a construir**. Pégalo completo al inicio de cualquier chat nuevo con
> tu agente de IA (Cursor / Codex / Claude / Gemini) para darle contexto total del producto.

---

## 1. Resumen del producto

**Nombre:** Smart Cremation — Order Management & Shipment App
**Tipo:** Aplicación web interna (no pública)
**Propósito:** Convertirse en el sistema de registro operativo para recibir órdenes de
Smart Cremation desde hojas de cálculo CET, calcular períodos de espera ("hold") por
estado, preparar órdenes elegibles para envío, rastrear envíos vía EasyPost, conciliar
facturas contra estados de pago en Odoo, y detectar anomalías operativas automáticamente.

La app **no reemplaza** a CET, EasyPost ni Odoo — es la capa que orquesta y audita todo
lo que pasa entre esos tres sistemas.

### Dueños de la verdad (source of truth)

| Dato | Fuente autoritativa |
|---|---|
| Información original de la orden | Hoja de cálculo CET |
| Identidad del número de contrato | CET, forzado como único por la app |
| Elegibilidad de hold | La aplicación |
| Lotes de envío e historial de reportes | La aplicación |
| Eventos de tracking del carrier | EasyPost |
| Estado de pago | Odoo |
| Información de factura subida | Archivo de factura, conciliado contra app + Odoo |
| Anomalías y hallazgos operativos | La aplicación |

---

## 2. Usuarios y roles

**v1 soporta mínimo 2 usuarios:**

### Operaciones (ej. William Gupton)
Puede: subir CET diario, ver resultados de importación, buscar/ver órdenes, ver
cálculos de hold, ver la cola de envío, generar reportes diarios, crear/asociar
shipments, ver estados de EasyPost y Odoo, ver y resolver anomalías, exportar reportes permitidos.

No puede: administrar usuarios, cambiar reglas globales de hold, cambiar credenciales
de integración, borrar historial de auditoría, sobreescribir automáticamente una orden
duplicada, modificar configuración de seguridad del sistema.

### Administrador
Todo lo de Operaciones, más: gestión de usuarios, configurar reglas de hold, aplicar
overrides de ±1 día, corregir/fusionar duplicados (con auditoría), configurar campos
requeridos, configurar plantillas de reporte, configurar integraciones EasyPost/Odoo,
reintentar jobs fallidos, ver logs completos, gestionar comportamiento de importación
histórica, configurar umbrales de anomalías.

### Autenticación
- Sin registro público.
- Política de contraseñas segura o identity provider gestionado (OIDC).
- MFA recomendado para administradores.
- Expiración de sesión y logout seguro.
- Auditoría de logins y logins fallidos.
- Los permisos de rol se validan en el backend, nunca solo en el frontend.

---

## 3. Reglas de negocio confirmadas

| Tema | Regla confirmada |
|---|---|
| Fecha de inicio del hold | `Sale Entry` del CET (no `Sale Date`, no fecha de subida) |
| Días hábiles | Lunes a viernes, excluyendo días festivos federales de EE.UU. |
| Zona horaria | Central Time, zona IANA `America/Chicago` (maneja horario de verano) |
| Hora de liberación normal | Medianoche Central del día de elegibilidad |
| Órdenes zero-hold | Entran a la cola inmediatamente tras la importación (no esperan medianoche) |
| Aprobación manual | No se requiere antes de que una orden entre a la cola |
| Campos requeridos | Se validan en la subida del CET; filas incompletas no entran |
| Llave de duplicado | `Contract Number` — único y global |

### Períodos de hold por estado

| Estado | Días hábiles nominales |
|---|---|
| AZ | 0 |
| OR | 0 |
| TX | 0 |
| WA | 13 |
| CA | 23 |
| FL | 23 |
| NV | 23 |

- El "±1 día hábil" mencionado en el documento fuente se implementa como un
  **override manual, solo-admin**, nunca automático. Requiere: fecha revisada, motivo,
  usuario admin, timestamp, y valores originales/nuevos en el log de auditoría.
- Un estado con 0 días de hold nunca puede tener un hold negativo.
- Cada orden guarda una "foto" (snapshot) de la regla de hold aplicada al momento de
  importar. Un cambio posterior a la regla **no** recalcula órdenes existentes.

---

## 4. Flujos principales (v1)

1. **Subida diaria de CET** → validación completa → detección de duplicados → creación
   de órdenes canónicas → asignación de hold → órdenes zero-hold van a la cola,
   positivas van a `ON_HOLD` → resumen de importación → motor de anomalías evalúa.
2. **Liberación automática (medianoche Central)** → mueve órdenes elegibles de
   `ON_HOLD` a `READY_TO_SHIP` → idempotente → se recupera automáticamente si el
   servicio estuvo caído ("catch-up").
3. **Generar Órdenes de Hoy** → toma todas las `READY_TO_SHIP` no asignadas a un lote
   activo → confirmación previa → crea snapshot inmutable del lote → genera 4 reportes
   → marca órdenes como `BATCHED` → previene doble-click / lotes duplicados.
4. **Procesamiento y tracking de envíos** → integración EasyPost → estados normalizados
   → return-to-sender y address-change son de alta prioridad y generan anomalía
   inmediata → nunca regresa un estado a uno anterior.
5. **Conciliación de facturas y pagos** → sube factura → match por `Contract Number`
   → jala estado de pago de Odoo (solo lectura) → muestra orden+factura+Odoo juntos →
   discrepancias crean hallazgos de conciliación.

---

## 5. Contrato de datos del CET

Columnas del archivo CET de ejemplo: `Contract No.`, `Sale Date`, `Purchaser Name`,
`Primary Street Address`, `Secondary Address`, `City`, `State`, `Zip`, `Primary Phone No.`,
`E-Mail Address`, `Beneficiary Name`, `Beneficiary - Last/First/Middle Name`,
`Beneficiary - Prefix`, `Sale Entry`, `Sales type Cd`, `Sales Status Cd`,
`Sales Need type Cd`, `Special Comments`.

Reglas clave:
- `Contract No.` es requerido, único, se preservan ceros a la izquierda.
- `Sale Entry` es requerido y es el campo canónico para el cálculo de hold.
- `State` se normaliza a mayúsculas y debe tener una regla de hold configurada.
- Se preservan **tanto** los valores originales del CET **como** los valores normalizados.
- El nombre del destinatario de envío (`shipping_recipient_name`) es configurable
  (`shipping_recipient_source`) — no se asume automáticamente comprador o beneficiario
  hasta que el negocio confirme el mapeo.
- Formatos soportados en v1: `.xlsx`, `.csv`. Se rechazan archivos protegidos con
  contraseña, con macros, con contenido ejecutable, headers ambiguos/duplicados, y
  `.xls` legacy salvo que se demuestre necesario.

---

## 6. Manejo de duplicados (reglas finales)

- Restricción única en base de datos sobre `contract_number`.
- **Duplicado contra orden existente:** se preserva la orden original, no se inserta
  una segunda, no se sobreescribe nada automáticamente, se crea un hallazgo de
  duplicado con pantalla de comparación, un admin puede corregir después (auditado).
- **Duplicado dentro del mismo archivo:** se importa la primera ocurrencia válida, se
  saltan las demás y se marcan; si hay conflicto de datos entre duplicados, severidad más alta.
- **Subidas simultáneas:** la restricción de unicidad en BD es la protección final.
- **Mismo archivo subido dos veces:** se calcula hash SHA-256; se advierte al usuario,
  no se crean duplicados, se enlaza al import batch anterior.

---

## 7. Modos de importación

- **Operativo:** para CET diarios actuales. Aplica hold normal, envía zero-hold a la
  cola inmediatamente, libera positivos automáticamente, incluye en operación diaria.
- **Backfill histórico:** para CET anteriores. Solo para historial/analítica, **no**
  entra automáticamente a la cola activa, se marca `HISTORICAL_UNRECONCILED`, se puede
  asociar a shipments/Odoo históricos, se excluye de métricas de "recibido pero no
  enviado" salvo activación explícita. **Solo un admin puede seleccionar este modo.**

---

## 8. Modelo de estados

```
ON_HOLD → READY_TO_SHIP → BATCHED → LABEL_CREATED → IN_TRANSIT → DELIVERED
```
Estados de excepción/terminales: `HISTORICAL_UNRECONCILED`, `DELIVERY_EXCEPTION`,
`ADDRESS_CHANGE_REQUIRED`, `RETURN_TO_SENDER`, `CANCELED`.

Reglas: una orden solo puede estar en un lote de envío activo a la vez; crear un lote
cambia `READY_TO_SHIP` → `BATCHED`; crear la etiqueta no cuenta como enviado; la
posesión del carrier establece `shipped_at`; eventos fuera de orden del proveedor
nunca regresan el estado canónico; toda corrección manual requiere motivo auditado.

---

## 9. Dashboard (homepage)

Cuatro áreas obligatorias:
1. **Órdenes recibidas pero no enviadas** — conteo total, antigüedad de la más vieja,
   conteo por estado, link a lista filtrada.
2. **Órdenes enviadas año a la fecha** — total, comparación opcional año anterior,
   tendencia mensual.
3. **Desglose por estado** — recibidas / pendientes / enviadas por estado, con filtro de rango de fechas.
4. **Top 5 posibles errores** — cada hallazgo con severidad, título corto, explicación
   en lenguaje simple, evidencia, # de registros afectados, primera/última detección,
   acción recomendada, link, y acción de resolver/descartar. **Nunca se inventan
   hallazgos para llenar el panel.**

También muestra "frescura de datos": última subida CET, última liberación de
medianoche, última sincronización EasyPost, última sincronización Odoo, última
corrida del motor de anomalías.

---

## 10. Motor de anomalías / "AI Overseer" (guardrails obligatorios)

Arquitectura de 3 capas — **no** es un chatbot libre tomando decisiones:

1. **Capa 1 — Reglas determinísticas** (ej. Contract Number duplicado, subida diaria
   ausente, órdenes vencidas para envío, return-to-sender, fallo de sync).
2. **Capa 2 — Detección estadística de anomalías** (volumen inusual, caídas/picos por
   estado, retrasos de hold-a-envío inusuales, tasas de return-to-sender altas).
3. **Capa 3 — Explicación y priorización por IA** — el modelo SOLO puede: convertir
   evidencia en explicación, resumir causas probables, sugerir pasos de investigación,
   priorizar hallazgos.

**El modelo de IA NUNCA puede:** alterar una orden, liberar un hold, comprar una
etiqueta, cambiar una dirección, resolver un hallazgo, cambiar factura/Odoo, ni borrar datos.

**Privacidad:** no se envían nombres/direcciones/teléfonos/emails crudos a un proveedor
de IA externo sin aprobación explícita; los hallazgos referencian `Contract Number` o
ID interno; se registra qué modelo/regla produjo cada hallazgo; la app sigue
funcionando si el servicio de IA no está disponible.

---

## 11. Requisitos no funcionales (objetivos iniciales)

| Área | Objetivo propuesto |
|---|---|
| Usuarios concurrentes | ≤ 10 inicialmente |
| Tamaño de lote CET | Al menos 10,000 filas |
| Procesamiento de importación | < 2 min para 10,000 filas válidas |
| Respuesta de dashboard | < 2s en percentil 95 |
| Búsqueda de órdenes | < 2s para filtros comunes |
| Disponibilidad | 99.5% mensual (fuera de mantenimiento planeado) |
| Auditoría | Retención configurable, sin borrado automático |

---

## 12. Guía de estilo UI/UX (obligatoria para todo el frontend)

### Tipografía y layout
- **Bento Grid** modular usando **CSS container queries** (no solo breakpoints de pantalla).
- Fuente principal: **Inter**.
- Escala tipográfica estricta en `rem`:
  - H1/Títulos: 32px–40px, line-height 1.2
  - Cuerpo: 16px, line-height 1.6
  - UI Meta/Labels: 14px
  - Micro-copy: 12px

### Estados e interacción
Todo componente debe manejar explícitamente **5 estados** desde el día uno:
`Initial/Empty`, `Loading` (skeleton loaders, **nunca spinners**), `Success`, `Error`
(texto amigable + acción de reintentar), `Active/Focused`.
- Motion funcional y estructural (slide/fade) para establecer profundidad espacial.
- Overlays de vidrio esmerilado sutiles (**Glassmorphism 2.0**) con drop-shadows
  precisos para definir capas.

### Navegación y tema
- Navegación: **menú lateral estilo ChatGPT**.
- Color de acento principal: **burgundy**.
- Tema: **Light mode**.

---

## 13. Fuera de alcance para v1 (explícitamente pospuesto)

- Escritura en Odoo (v1 es solo lectura).
- Extracción confiable de facturas en PDF (solo CSV/XLSX estructurado en v1).
- Compra de etiquetas de envío dentro de la app (pendiente de decisión — ver sección 14).
- Chatbot libre de IA con capacidad de acción.
- Microservicios (v1 usa monolito modular).

---

## 14. Decisiones abiertas que requieren confirmación del negocio antes de producción

1. Archivo CET real en `.xlsx`/`.csv` (no solo captura de pantalla).
2. Las 4 plantillas de reporte finales (nombres, columnas, orden, agrupación, formato).
3. Qué campo de nombre del CET se convierte en el destinatario de envío.
4. Confirmación de que el ±1 es override de admin, no variación automática.
5. Confirmación de que subidas duplicadas se saltan sin actualizar la orden existente.
6. Detalles de cuenta EasyPost y si las etiquetas se compran dentro de la app o solo se rastrean.
7. Dirección de origen, detalles de paquete, reglas de carrier/servicio si se generan etiquetas.
8. Archivo de factura de muestra y definición de sus campos.
9. Detalles de conexión Odoo, identificadores de registro, mapeo de estado de pago.
10. Requisitos de retención de datos y backups.
11. Confirmación de que solo se usan días festivos federales de EE.UU. (el lenguaje
    fuente menciona festivos de otros países).

> Empieza a construir con lo que ya está confirmado (secciones 1–13). Estas 11
> decisiones pendientes no bloquean el desarrollo de la base, pero sí bloquean el
> "acceptance testing" final.
