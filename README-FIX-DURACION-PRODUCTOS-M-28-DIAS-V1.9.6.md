# Servicios Digitales Peters V1.9.6 — duración por meses de 28 días

## Regla
- Si el nombre del producto contiene un número seguido de `M` como unidad independiente (por ejemplo, `Prime perfil 6M`), la duración de garantía/servicio se calcula como ese número multiplicado por 28 días.
- `6M` = 168 días naturales desde la fecha original de compra.
- `1M` = 28 días. Los productos sin número + `M` mantienen 28 días.
- Se limita la lectura a 1–120 meses para evitar valores accidentales o excesivos.

## Cambios
- Los datos de entrega automática muestran la fecha de vencimiento calculada con la duración del producto.
- Los combos también usan la duración indicada en el nombre del producto del combo.
- La relación histórica `order_platform_accounts` guarda la fecha de vencimiento calculada desde la fecha de compra del pedido.
- La vista de pedidos del cliente calcula la garantía usando el mismo sufijo `NM`.
- Los reemplazos conservan la fecha original de compra y calculan el vencimiento según la duración del producto original; no reinician el periodo.
- Los productos sin sufijo `NM` conservan el comportamiento anterior de 28 días.

## Ejemplo
Compra de `Prime perfil 6M` el 12/12/2026:
- Duración: 6 × 28 = 168 días.
- Fecha base: 12/12/2026.
- Vencimiento: 29/05/2027.

## Validación realizada
- `node --check server.js`
- `node --check public/app.js`
- Verificación de patrones: `Prime perfil 6M` → 168 días; `Netflix 1M` → 28 días; producto sin sufijo → 28 días.

No se ejecutó una compra real ni se conectó a la base de datos de producción. Las ventas históricas no se recalculan automáticamente; la regla aplica a nuevas compras y a los reemplazos relacionados que se procesen con esta versión.
