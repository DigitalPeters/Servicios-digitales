# Servicios Digitales Peters — V1.9.0

## Cambios incluidos

### 1. Garantía por venta (28 días)
- `order_platform_accounts` ahora conserva `purchase_date` y `expires_at` por cada relación pedido-perfil.
- Las fechas se calculan desde la fecha local del pedido: compra + 28 días naturales.
- Los reemplazos heredan las fechas exactas de la relación original; no reinician la garantía.
- La entrega reconstruida, el historial de pedidos del vendedor y las alertas de Renovaciones 3 días consultan primero estas fechas por venta.
- Las relaciones históricas existentes se rellenan automáticamente durante el inicio del servidor.

### 2. Cuenta madre (30 días)
- La vigencia de la cuenta madre permanece en `mother_accounts.original_purchase_date` y `mother_accounts.expiration_date`.
- No se utiliza la fecha de la cuenta madre para calcular los 28 días de garantía del perfil vendido.
- La cuarentena muestra por separado la fecha de vencimiento del perfil y la de la cuenta madre.

### 3. Clasificación de reemplazos
Al reemplazar una cuenta, el administrador selecciona el motivo:
- `mother_failure`: marca el perfil reportado como fallido y retira del inventario los perfiles hermanos disponibles de esa cuenta madre/ciclo.
- `profile_failure`: bloquea únicamente el perfil reportado; los demás perfiles disponibles no se modifican.
- `customer_device`: permite devolver el acceso anterior al inventario, mantenerlo bloqueado en cuarentena o marcarlo como fallido.
- `other`: conserva el acceso anterior bloqueado para revisión.

La opción de devolver a inventario debe usarse únicamente después de verificar que el acceso funciona. Al devolverlo, se conserva la relación histórica como `returned_inventory`, pero se excluye de la entrega original y de futuras búsquedas de reportes para ese pedido.

### 4. Reportes de fallas y vínculos faltantes
- La resolución histórica pedido-perfil incluye relaciones guardadas en `order_platform_accounts`, `orders.assigned_platform_account_id`, `platform_accounts.assigned_order_id` y el historial de recuperación.
- Si un acceso de inventario fue entregado manualmente y quedó sin vínculo histórico, el reporte intenta identificarlo por correo, producto, propietario y pedido; si encuentra una coincidencia válida, repara la relación antes de guardar el reporte.

### 5. Renovaciones 3 días
- La alerta ahora muestra cada perfil como una venta independiente.
- Incluye producto, correo, contraseña, perfil, vendedor, fecha de compra, vencimiento y días restantes.
- Se excluyen los trámites.

### 6. Reporte de cuentas vigentes
- Nuevo botón en Inventario: **Cuentas vigentes sin fallas**.
- Permite filtrar por producto y proveedor.
- Excluye cuentas reportadas como fallas, perfiles vencidos y cuentas madre vencidas.

## Archivos principales modificados
- `server.js`
- `public/app.js`
- `public/user-orders-balance.js`
- `public/quarantine.js`
- `public/index.html`
- `package.json`
- `package-lock.json`

## Despliegue
1. Respaldar la base de datos antes de desplegar.
2. Reemplazar el código del proyecto con el contenido de este paquete, conservando las variables de entorno existentes.
3. No subir `.env`, `.git` ni `node_modules`.
4. Desplegar normalmente. Las columnas nuevas y el relleno de fechas se aplican automáticamente al iniciar el servidor; no ejecutar SQL manual.
5. Verificar que el servidor inicie sin errores antes de probar operaciones.

## Pruebas funcionales recomendadas
1. Abrir un pedido histórico y verificar que la fecha de compra y vencimiento coincidan en la trazabilidad y en Mis pedidos.
2. Probar un reemplazo por falla de perfil: solo debe bloquearse ese perfil.
3. Probar un reemplazo por falla de cuenta madre: deben retirarse del inventario los perfiles hermanos disponibles del mismo ciclo.
4. Probar un reemplazo por dispositivo y elegir “devolver a inventario” después de verificar que funciona; confirmar que el acceso anterior ya no aparece en la entrega original y vuelve a estar disponible.
5. Probar “mantener bloqueado” y confirmar que el acceso anterior aparece en cuarentena.
6. Abrir Renovaciones 3 días y verificar correo, contraseña, perfil, vendedor y fecha exacta por cada perfil.
7. Abrir Cuentas vigentes sin fallas y probar ambos filtros.
8. Comparar una cuenta madre con su fecha de alta + 30 días contra las garantías de sus ventas, que deben ser individuales de 28 días.

## Alcance de validación
Se validó la sintaxis de todos los archivos JavaScript y se revisaron las rutas y migraciones en el código. Este entorno no tiene conexión a la base PostgreSQL de producción, por lo que las pruebas de consulta, migración y operaciones reales deben ejecutarse después del despliegue en una copia de la base o en producción con respaldo.
