import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'

const PREFIJO = 'P'
const ANCHO_MINIMO = 5

/**
 * Siguientes `cantidad` códigos de producto de la empresa (P00001, P00002…).
 * Continúa desde el mayor código con formato P + dígitos y respeta su ancho
 * (si ya existe P0001 sigue P0002). El bloqueo consultivo evita duplicados
 * cuando dos usuarios crean o importan productos a la vez; debe llamarse dentro
 * de la transacción que inserta los productos.
 */
export async function siguientesCodigos(
  trx: TransactionClientContract,
  empresaId: number,
  cantidad = 1
): Promise<string[]> {
  await trx.rawQuery('select pg_advisory_xact_lock(7102, ?)', [empresaId])
  const fila = await trx
    .from('productos')
    .where('empresa_id', empresaId)
    .whereRaw('codigo ~ ?', [`^${PREFIJO}[0-9]+$`])
    .select(
      db.raw('coalesce(max(substring(codigo from 2)::bigint), 0) as ultimo'),
      db.raw('coalesce(max(length(codigo)) - 1, 0) as ancho')
    )
    .first()
  const ultimo = Number(fila?.ultimo ?? 0)
  // Sin códigos previos: ancho 5. Con códigos (p. ej. P0001): se mantiene su ancho
  const ancho = Number(fila?.ancho ?? 0) || ANCHO_MINIMO
  return Array.from(
    { length: cantidad },
    (_, i) => `${PREFIJO}${String(ultimo + i + 1).padStart(ancho, '0')}`
  )
}
