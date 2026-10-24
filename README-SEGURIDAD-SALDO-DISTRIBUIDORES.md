# Seguridad de saldo para distribuidores

- Los distribuidores pueden seguir creando y administrando sus vendedores, pero ya no pueden aumentar su saldo.
- `POST /api/distributor/add-balance` devuelve HTTP 403 `ADMIN_BALANCE_ONLY` y no modifica la base de datos. Se conserva la ruta para clientes antiguos.
- Los ajustes administrativos siguen disponibles en `POST /api/admin/add-balance` y `POST /api/admin/remove-balance`, protegidos por `adminMiddleware`.
- La pantalla de distribuidores ya no presenta un formulario para agregar saldo; explica que deben solicitarlo al administrador principal.
- Esta corrección no elimina ni modifica saldos existentes. No se requiere migración SQL.
