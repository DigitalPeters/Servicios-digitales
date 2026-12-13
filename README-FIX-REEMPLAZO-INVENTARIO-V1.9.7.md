# Servicios Digitales Peters V1.9.7

## Corrección de reemplazo desde inventario

Se corrigió el orden de inicialización de `resolvedReportedAccountId` dentro de `POST /api/admin/account-reports/:reportId/replace`. Cuando el sistema detectaba la fecha de compra dentro del mensaje de entrega original, intentaba usar ese identificador antes de declararlo, lo que podía provocar un `ReferenceError` y cancelar la operación.

La declaración ahora se realiza antes de la reparación del vínculo histórico. Se conserva la lógica existente de selección de inventario, fechas de garantía, vínculo de trazabilidad y transacción.

## Validación pendiente

Las comprobaciones de sintaxis de Node.js no sustituyen una prueba con una cuenta reportada y una cuenta disponible real en la base de datos. Probar primero con un reporte de prueba y confirmar que el inventario pase a entregado, el pedido muestre la nueva cuenta y el reporte quede como reemplazado.
