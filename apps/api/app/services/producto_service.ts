import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'

export const PREFIJO_CODIGO = 'P'
/** Dígitos fijos del correlativo: P0000000001 … P9999999999 (10 000 millones por empresa). */
export const DIGITOS_CODIGO = 10
/**
 * Mayor número de dígitos que se considera al buscar el último correlativo.
 * 15 dígitos caben exactos en un número de JavaScript (< 2^53) y en bigint;
 * un código más largo cargado a mano se ignora en vez de romper la creación.
 */
const DIGITOS_MAXIMOS = 15

/**
 * Siguientes `cantidad` códigos de producto de la empresa (P0000000001, P0000000002…).
 * Siempre con ancho fijo para que ordenen bien como texto, en el Excel y en
 * reportes. Continúa desde el mayor correlativo con formato P + dígitos, sin
 * importar su ancho (un antiguo P3 hace que siga P0000000004). El bloqueo
 * consultivo evita duplicados cuando dos usuarios crean o importan a la vez;
 * debe llamarse dentro de la transacción que inserta los productos.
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
    .whereRaw('codigo ~ ?', [`^${PREFIJO_CODIGO}[0-9]{1,${DIGITOS_MAXIMOS}}$`])
    .select(db.raw('coalesce(max(substring(codigo from 2)::bigint), 0) as ultimo'))
    .first()
  const ultimo = Number(fila?.ultimo ?? 0)
  if (ultimo + cantidad >= 10 ** DIGITOS_MAXIMOS) {
    throw new Error('Se agotó la numeración automática de productos.')
  }
  return Array.from(
    { length: cantidad },
    (_, i) => `${PREFIJO_CODIGO}${String(ultimo + i + 1).padStart(DIGITOS_CODIGO, '0')}`
  )
}
