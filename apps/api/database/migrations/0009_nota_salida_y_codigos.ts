import { BaseSchema } from '@adonisjs/lucid/schema'

/**
 * - Configurador de documentos de venta por empresa (Boleta, Factura, Nota de salida).
 * - Numeración interna de la Nota de salida (no se envía a SUNAT).
 */
export default class extends BaseSchema {
  async up() {
    this.schema.alterTable('empresas', (t) => {
      t.jsonb('documentos_venta')
        .notNullable()
        .defaultTo(JSON.stringify(['03', '01']))
      t.string('documento_venta_predeterminado', 2).notNullable().defaultTo('03')
    })
    this.schema.alterTable('ventas', (t) => {
      t.string('serie_interna', 4).nullable()
      t.integer('correlativo_interno').nullable()
      t.string('numero_interno', 20).nullable()
      t.unique(['empresa_id', 'serie_interna', 'correlativo_interno'])
    })
  }

  async down() {
    this.schema.alterTable('ventas', (t) => {
      t.dropUnique(['empresa_id', 'serie_interna', 'correlativo_interno'])
      t.dropColumn('numero_interno')
      t.dropColumn('correlativo_interno')
      t.dropColumn('serie_interna')
    })
    this.schema.alterTable('empresas', (t) => {
      t.dropColumn('documento_venta_predeterminado')
      t.dropColumn('documentos_venta')
    })
  }
}
