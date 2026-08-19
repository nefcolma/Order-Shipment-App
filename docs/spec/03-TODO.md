# TO-DOS — Hoja de ruta de construcción

> Documento 3 de 3. Checklist en Markdown que refleja `02-BLUEPRINT.md` paso a paso.
> Cada vez que abras un chat nuevo con tu agente de IA, pégale este archivo tal cual
> está (con lo ya tachado) para que sepa exactamente dónde continuar. No borres los
> pasos completados — el historial tachado es lo que le da memoria al agente.

---

## Milestone 0 — Configuración inicial
- [ ] 0.1 Inicializar monorepo (Next.js + NestJS + Prisma + Postgres)
- [ ] 0.2 Crear `AGENTS.md` (memoria de lecciones aprendidas)
- [ ] 0.3 Pegar SPEC.md completo y confirmar entendimiento

## Milestone 1 — Fundación
- [ ] 1.1 Schema de Prisma con las 13 tablas del modelo de datos
- [ ] 1.2 Autenticación OIDC + guard de roles (OPERATIONS / ADMIN)
- [ ] 1.3 Servicio de auditoría (append-only)
- [ ] 1.4 Almacenamiento de objetos (S3/MinIO) para archivos CET y reportes
- [ ] 1.5 CRUD de hold_rules (admin) + seed de las 7 reglas confirmadas

## Milestone 2 — Importación CET y duplicados
- [ ] 2.1 Parser de CET (.xlsx / .csv) con normalización y tests unitarios
- [ ] 2.2 Hash SHA-256 de archivo + validación de campos requeridos (all-or-nothing)
- [ ] 2.3 Motor de duplicados (contra existente / dentro del archivo / concurrente)
- [ ] 2.4 Modos de importación: OPERATIONAL vs HISTORICAL_BACKFILL (solo admin)
- [ ] 2.5 Endpoint end-to-end `POST /api/v1/imports/cet` + resumen de importación

## Milestone 3 — Motor de hold y cola de envío
- [ ] 3.1 Calendario de festivos federales + `calculateReleaseDate()` con tests
- [ ] 3.2 Override de admin ±1 día (`POST /orders/{id}/hold-override`)
- [ ] 3.3 Worker de liberación a medianoche (idempotente + catch-up)
- [ ] 3.4 UI: páginas `/orders` y `/ship-queue` (Bento Grid, 5 estados, filtros)

## Milestone 4 — Lotes de envío y reportes
- [ ] 4.1 `POST /api/v1/shipping-batches` ("Generate Today's Orders")
- [ ] 4.2 Motor de 4 reportes template-based (XLSX/CSV, versionado, anti-formula-injection)
- [ ] 4.3 Transacción atómica de generación de reportes (todo o nada)
- [ ] 4.4 UI: página `/shipping-batches`

## Milestone 5 — Integración EasyPost
- [ ] 5.1 Modelo de shipments + normalizador de estados
- [ ] 5.2 Webhook de EasyPost + deduplicación/idempotencia de eventos
- [ ] 5.3 Reconciliación programada + manejo de fallos de integración

## Milestone 6 — Dashboard y motor de anomalías
- [ ] 6.1 Capa 1: reglas determinísticas de anomalías
- [ ] 6.2 Capa 2: detección estadística de anomalías
- [ ] 6.3 Capa 3: explicación/priorización por IA (con guardrails de privacidad y de acción)
- [ ] 6.4 UI: `/dashboard` con las 4 áreas + frescura de datos

## Milestone 7 — Facturas y conciliación Odoo
- [ ] 7.1 Importación de facturas CSV/XLSX + match por Contract Number
- [ ] 7.2 Sincronización Odoo (solo lectura)
- [ ] 7.3 Motor de hallazgos de conciliación (10 tipos)
- [ ] 7.4 UI: página `/invoices`

## Milestone 8 — Endurecimiento y lanzamiento
- [ ] 8.1 Suite de tests de seguridad
- [ ] 8.2 Tests E2E de los 4 flujos críticos
- [ ] 8.3 Pruebas de carga y resiliencia (10k filas, caídas simuladas)
- [ ] 8.4 Checklist final contra los 20 criterios de aceptación (sección 21 del SPEC)

---

## Decisiones de negocio pendientes (no bloquean desarrollo, sí bloquean producción)
- [ ] Archivo CET real (.xlsx/.csv), no solo screenshot
- [ ] Las 4 plantillas de reporte finales confirmadas
- [ ] Campo de nombre que será el destinatario de envío
- [ ] Confirmar que ±1 es override manual, no automático
- [ ] Confirmar que duplicados se saltan sin sobreescribir
- [ ] Detalles de cuenta EasyPost + decisión de compra de etiquetas dentro de la app
- [ ] Dirección de origen, detalles de paquete, reglas de carrier
- [ ] Archivo de factura de muestra + definición de campos
- [ ] Detalles de conexión Odoo y mapeo de estado de pago
- [ ] Requisitos de retención de datos y backups
- [ ] Confirmación de que solo aplican festivos federales de EE.UU.

---

### Cómo refrescar la memoria del agente en un chat nuevo
Pega esto al abrir un chat nuevo:

```
Estamos construyendo Smart Cremation Order Management & Shipment App.
Ya completamos: [pega aquí los checkboxes marcados hasta ahora]
Estamos trabajando en: [nombre exacto del paso actual, ej. "Paso 3.3 — Worker de
liberación a medianoche"]
Lee AGENTS.md primero para las lecciones ya aprendidas antes de proponer código.
```
