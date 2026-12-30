# V1.9.9 — Costo individual de cuentas importadas desde Excel

## Objetivo

Para las cuentas que entran mediante carga masiva CSV/Excel, el costo individual capturado en la columna `precio_compra` es la fuente de verdad. El costo configurado manualmente en `Productos > costo de compra` ya no debe sustituirlo ni utilizarse como respaldo para esas cuentas.

## Reglas

- `entry_source = bulk_csv`: usar exclusivamente `platform_accounts.purchase_price` de esa fila importada.
- `entry_source = bulk_inferred`: recuperar el costo de la traza `ACCOUNT_CREATED` y, si no está disponible, usar el `purchase_price` guardado en la cuenta.
- Un costo importado igual a 0 se conserva como 0; no se sustituye por el costo manual del producto ni por el costo genérico de la cuenta madre.
- En la carga masiva, `precio_compra` ahora es obligatorio por fila. Se permite 0, pero no se permite dejar la celda vacía.
- Las cuentas agregadas manualmente y los productos/trámites que no usan inventario individual conservan su comportamiento previo.
- Las ventas nuevas guardan el costo calculado desde la cuenta asignada. Los reportes principales de vendedor, rentabilidad, resumen financiero y detalle de usuario priorizan el costo de inventario bulk vinculado, incluso para registros cuyo costo sea 0.

## Importante sobre el histórico

No se actualizan ni reescriben los costos originales de las cuentas ni los pedidos. Los reportes principales vuelven a consultar el costo de la cuenta vinculada para los pedidos que conservan la relación con el inventario. Si un pedido antiguo perdió esa relación, el sistema mantiene el snapshot histórico disponible.

## Pruebas recomendadas

1. Importar una cuenta de perfil con `precio_compra` de 17.50 y verificar que su costo individual sea 17.50 aunque el producto tenga costo manual de 40.
2. Importar una cuenta completa con `precio_compra` de 120 y verificar que su costo sea 120 aunque el producto tenga costo manual de 200.
3. Intentar importar una fila sin `precio_compra`; el sistema debe rechazar esa fila indicando que el dato es obligatorio.
4. Vender una cuenta importada y revisar el costo de la orden, el reporte de rendimiento del vendedor y el resumen financiero.
5. Verificar que un producto manual o trámite sin cuenta de inventario siga utilizando su costo configurado como antes.

## Archivos principales

- `server.js`: fuente de costo para cuentas bulk, validación de carga masiva y reportes.
- `package.json` y `package-lock.json`: versión 1.9.9.
