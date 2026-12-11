# Servicios Digitales Peters · V1.9.3

## Corrección de fechas al reemplazar perfiles

### Problema
Al reemplazar una cuenta/perfil, el backend podía usar la fecha de creación del pedido o una relación histórica incompleta en vez de la fecha de entrega que recibió originalmente el cliente.

### Comportamiento corregido
- Primero busca en el mensaje original guardado del pedido la fecha de entrega/compra asociada al correo del perfil reportado.
- En combos, limita la búsqueda al bloque del correo correspondiente.
- Si no encuentra fecha en el mensaje, usa las fechas históricas estructuradas como respaldo.
- Calcula el vencimiento desde la compra original + 28 días naturales.
- Si recupera la fecha desde el mensaje original, repara `order_platform_accounts` para que trazabilidad y futuros reemplazos lean la misma fecha.
- No reinicia la garantía ni modifica saldos, cargos, reembolsos o vigencia de la cuenta madre.

### Ejemplo
Entrega inicial: 21/11/2026
Vencimiento: 19/12/2026
Un reemplazo posterior debe conservar 21/11/2026 y 19/12/2026.

### Validación
- `node --check server.js`
- Probar reemplazo manual y reemplazo desde inventario.
- Confirmar que el mensaje de entrega nuevo conserva la fecha original.
- Verificar `order_platform_accounts.purchase_date` y `expires_at`.
- Confirmar que la cuenta madre mantiene su calendario independiente de 30 días.

### Despliegue
Respaldar PostgreSQL y el proyecto antes de desplegar. No requiere SQL manual.
